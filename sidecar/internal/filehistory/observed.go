package filehistory

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// FileObservation binds the bytes read for a pending decision to the working
// file that supplied them. File IDs protect physical operations only. The
// caller still selects a document and an effective revision explicitly.
type FileObservation struct {
	Content  []byte
	path     string
	target   os.FileInfo
	source   MoveEntry
	move     bool
	original os.FileInfo // nil for a move whose old name was already vacant
}

func observedSource(source Document) MoveEntry {
	return MoveEntry{DocumentID: source.DocumentID, ExpectedPath: source.RelativePath, ExpectedRevisionID: source.EffectiveRevisionID}
}

// ReadForConfirmation snapshots the old name of a move before reading the
// target. The watcher holds the same read lock as for ordinary stable reads.
func (w *Watcher) ReadForConfirmation(ctx context.Context, path string, source *Document, move bool) (*FileObservation, error) {
	o := &FileObservation{path: path, move: move}
	if source != nil {
		o.source = observedSource(*source)
	}
	if move && (source == nil || strings.EqualFold(source.RelativePath, path)) {
		return nil, ErrPathStale
	}
	content, err := w.readRelative(ctx, path, o)
	if err != nil {
		return nil, err
	}
	o.Content = content
	return o, nil
}

// ConfirmFile creates a separate identity for an explicitly confirmed new
// file or copy. A pending observation never authorizes writing the target.
func (s *Service) ConfirmFile(ctx context.Context, request SaveRequest, o *FileObservation) (SaveResult, error) {
	if o == nil || o.move || o.target == nil {
		return SaveResult{}, ErrPathStale
	}
	request.CreateOnly = true
	request.Path = o.path
	request.Content = o.Content
	return s.save(ctx, request, publicationFiles{mode: confirmObserved, observed: o})
}

// ConfirmMove changes the selected document's path while preserving its
// revision tree. Only the observed old file can be withdrawn.
func (s *Service) ConfirmMove(ctx context.Context, token writecoordinator.Token, o *FileObservation) (MutationResult, error) {
	if o == nil || !o.move || o.target == nil {
		return MutationResult{}, ErrPathStale
	}
	return s.rename(ctx, token, o.source.DocumentID, o.path, &o.source.ExpectedRevisionID, publicationFiles{mode: confirmObserved, observed: o})
}

func (m *Materializer) observedFile(relative string) (os.FileInfo, error) {
	path, present, err := m.workingFile(relative)
	if err != nil || !present {
		return nil, err
	}
	return openedFileInfo(path)
}

func openedFileInfo(path string) (os.FileInfo, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	return info, errors.Join(err, file.Close())
}

func (m *Materializer) verifyMissing(relative string) error {
	if m == nil || m.openedRoot == nil {
		return ErrStateCorrupt
	}
	root, err := os.Lstat(m.filesRoot)
	if err != nil || !root.IsDir() || pathHasReparsePoint(m.filesRoot) || !os.SameFile(root, m.openedRoot) {
		return errors.Join(ErrPathStale, err)
	}
	_, present, err := m.workingFile(relative)
	if err != nil || present {
		return errors.Join(ErrPathStale, err)
	}
	return nil
}

func (o *FileObservation) verifyTarget(m *Materializer) error {
	target, present, err := m.workingFile(o.path)
	if err != nil || !present {
		return errors.Join(ErrPathStale, err)
	}
	return verifyObservedFile(target, o.target, o.Content)
}

func verifyObservedFile(path string, expected os.FileInfo, content []byte) error {
	file, err := os.Open(path)
	if err != nil {
		return errors.Join(ErrPathStale, err)
	}
	if expected != nil {
		info, err := file.Stat()
		if err != nil || !os.SameFile(expected, info) {
			return errors.Join(ErrPathStale, err, file.Close())
		}
	}
	if err := errors.Join(compareBackup(file, bytes.NewReader(content)), file.Close()); err != nil {
		return errors.Join(ErrPathStale, err)
	}
	return nil
}

func (m *Materializer) prepareObserved(ctx context.Context, intent writecoordinator.WriteIntent, current, next map[string]Document, o *FileObservation) error {
	return m.prepareTransaction(ctx, intent, func(tx string) ([]materializerOperation, error) {
		ops, err := m.plan(ctx, current, next, confirmObserved, tx)
		if err != nil {
			return nil, err
		}
		if o.move {
			// The only removal precedes any unrelated repairs. Bind its
			// independent snapshot to the file observed before the write gate.
			if len(ops) == 0 || ops[0].Desired || ops[0].Path != o.source.ExpectedPath {
				return nil, ErrStateCorrupt
			}
			old := &ops[0]
			if o.original == nil {
				if old.Existed {
					return nil, ErrPathStale
				}
				old.requireMissing = true
			} else {
				if !old.Existed || !os.SameFile(o.original, old.stagedOriginal) {
					return nil, ErrPathStale
				}
				if err := verifyObservedFile(filepath.Join(tx, old.Backup), nil, o.Content); err != nil {
					return nil, err
				}
			}
		}
		// Reject stale reads before applying repairs or building any receipt.
		if err := o.verifyTarget(m); err != nil {
			return nil, err
		}
		return ops, nil
	})
}

// Check again after staging, any unrelated repairs and receipt projection,
// immediately before publishing the head. Never write the observed target.
func (o *FileObservation) verifyPublication(m *Materializer) error {
	if err := o.verifyTarget(m); err != nil {
		return err
	}
	if o.move {
		_, present, err := m.workingFile(o.source.ExpectedPath)
		if err != nil || present {
			return errors.Join(ErrPathStale, err)
		}
	}
	return nil
}
