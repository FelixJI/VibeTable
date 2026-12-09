package filehistory

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// Imports create one new identity and must not reconcile other working files.
// The watcher's Save path continues to accept bytes previously written to disk.
func (m *Materializer) prepareImport(ctx context.Context, intent writecoordinator.WriteIntent, current, next map[string]Document) error {
	var operation materializerOperation
	for id, doc := range next {
		if _, exists := current[id]; exists {
			continue
		}
		revision := revisionByID(doc, doc.EffectiveRevisionID)
		if operation.Desired || revision == nil || doc.Status != DocumentActive {
			return ErrStateCorrupt
		}
		operation = materializerOperation{Path: doc.RelativePath, Desired: true, ExclusiveCreate: true, ObjectID: string(revision.ObjectID), Size: revision.Size, ContentHash: revision.ContentHash}
	}
	if !operation.Desired {
		return ErrStateCorrupt
	}
	return m.prepare(ctx, intent, []materializerOperation{operation})
}

func (m *Materializer) undoImport(transaction string, index int, op materializerOperation) error {
	stage := filepath.Join(transaction, op.Stage)
	if _, err := os.Lstat(stage); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	target, err := m.targetPath(op.Path)
	if err != nil {
		return err
	}
	undo := moveSlot(transaction, index, "undo")
	pin, pinErr := os.Lstat(moveSlot(transaction, index, "pin"))
	if _, err := os.Lstat(undo); errors.Is(err, os.ErrNotExist) {
		live, err := safeLstat(target, m.filesRoot)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		// Keep the journal when the volume cannot prove ownership.
		if pinErr != nil {
			return pinErr
		}
		// Another file occupies the name.
		if !os.SameFile(live, pin) {
			return nil
		}
		if err := moveExclusive(target, undo); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	captured, err := os.Lstat(undo)
	if err != nil {
		return err
	}
	// Only our unchanged, proven publication can be discarded. If the user
	// replaced or edited it, put their file back without replacing any new one.
	if pinErr != nil || !os.SameFile(captured, pin) || verifyMoveContents(undo, op) != nil {
		if err := moveExclusive(undo, target); err != nil {
			return err
		}
	}
	return errors.Join(syncDirectoryDurable(filepath.Dir(target)), syncDirectoryDurable(transaction))
}
