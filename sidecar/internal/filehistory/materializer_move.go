package filehistory

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// Organizing changes names only. In particular it must never reconcile unrelated
// working files from the repository while they await ingestion by the watcher.
func (m *Materializer) prepareMoves(ctx context.Context, intent writecoordinator.WriteIntent, current, next map[string]Document) error {
	var operations []materializerOperation
	for id, before := range current {
		after := next[id]
		if before.RelativePath == after.RelativePath {
			continue
		}
		revision := revisionByID(before, before.EffectiveRevisionID)
		if revision == nil {
			return ErrStateCorrupt
		}
		operations = append(operations, materializerOperation{MoveFrom: before.RelativePath, Path: after.RelativePath, Size: revision.Size, ContentHash: revision.ContentHash})
	}
	sort.Slice(operations, func(i, j int) bool { return operations[i].Path < operations[j].Path })
	return m.prepare(ctx, intent, operations)
}

// A case alias in a case-sensitive directory cannot safely be treated as a
// second Windows name. The final no-replace rename also checks the destination
// atomically after this preflight.
func (m *Materializer) checkMoveDestination(relative string, directory bool) error {
	current := m.filesRoot
	parts := strings.Split(relative, "/")
	for index, part := range parts {
		children, err := os.ReadDir(current)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		found := false
		for _, child := range children {
			if !strings.EqualFold(child.Name(), part) {
				continue
			}
			if (index == len(parts)-1 && !directory) || child.Name() != part || !child.IsDir() {
				return ErrPathConflict
			}
			found = true
		}
		if !found {
			return nil
		}
		current = filepath.Join(current, part)
		if pathHasReparsePoint(current) {
			return ErrUnsafeFilePath
		}
	}
	return nil
}

// Read directories only, without creating the destination or following
// aliases. Late arrivals are checked again by stageMove and applyMove.
func (m *Materializer) moveDestinationEntries(folder string) ([]os.DirEntry, error) {
	dir := m.filesRoot
	if pathHasReparsePoint(dir) {
		return nil, ErrUnsafeFilePath
	}
	if folder != "" {
		if err := m.checkMoveDestination(folder, true); err != nil {
			return nil, err
		}
		target, err := m.targetPath(folder)
		if err != nil {
			return nil, err
		}
		dir = target
	}
	children, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	return children, err
}

func moveSlot(transaction string, index int, name string) string {
	return filepath.Join(transaction, fmt.Sprintf("move-%06d-%s", index, name))
}

func (m *Materializer) moveSource(relative string) (string, error) {
	source, err := m.targetPath(relative)
	if err != nil {
		return "", err
	}
	info, err := safeLstat(source, m.filesRoot)
	if err != nil || !info.Mode().IsRegular() {
		return "", errors.Join(ErrPathStale, err)
	}
	return source, nil
}

// Selected files already at their destination have no journal operation.
// Check those originals too, without reconciling unrelated working files.
func (m *Materializer) verifyStationarySource(doc Document) error {
	revision := revisionByID(doc, doc.EffectiveRevisionID)
	if revision == nil {
		return ErrStateCorrupt
	}
	source, err := m.moveSource(doc.RelativePath)
	if err != nil {
		return err
	}
	if err := verifyMoveContents(source, materializerOperation{Size: revision.Size, ContentHash: revision.ContentHash}); err != nil {
		return errors.Join(ErrPathStale, err)
	}
	return nil
}

func (m *Materializer) stageMove(transaction string, index int, op materializerOperation) error {
	if err := m.checkMoveDestination(op.Path, false); err != nil {
		return err
	}
	source, err := m.moveSource(op.MoveFrom)
	if err != nil {
		return err
	}
	// A retained hard link identifies this exact working file without equating
	// two different files with identical bytes. Unsupported volumes fail closed.
	stage := moveSlot(transaction, index, "stage")
	if err := os.Link(source, stage); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return errors.Join(ErrPathStale, err)
		}
		return errors.Join(ErrExclusiveMoveUnavailable, err)
	}
	if err := verifyMoveContents(stage, op); err != nil {
		return errors.Join(ErrPathStale, err)
	}
	return nil
}

func verifyMoveContents(path string, op materializerOperation) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	return errors.Join(copyAndVerifyContent(io.Discard, f, op.Size, op.ContentHash), f.Close())
}

func (m *Materializer) applyMove(transaction string, index int, op materializerOperation) error {
	target, err := m.targetPath(op.Path)
	if err != nil {
		return err
	}
	if err := m.checkMoveDestination(op.Path, false); err != nil {
		return err
	}
	if err := ensureSafeParent(m.filesRoot, target); err != nil {
		return err
	}
	source, err := m.moveSource(op.MoveFrom)
	if err != nil {
		return err
	}
	claim := moveSlot(transaction, index, "claim")
	stage := moveSlot(transaction, index, "stage")
	if err := moveExclusive(source, claim); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return errors.Join(ErrPathStale, err)
		}
		return err
	}
	claimed, err := os.Lstat(claim)
	if err != nil {
		return err
	}
	staged, err := os.Lstat(stage)
	if err != nil {
		return err
	}
	if !claimed.Mode().IsRegular() || !os.SameFile(claimed, staged) {
		return ErrPathStale
	}
	if err := verifyMoveContents(claim, op); err != nil {
		return errors.Join(ErrPathStale, err)
	}
	if err := moveExclusive(stage, target); err != nil {
		if _, occupied := os.Lstat(target); occupied == nil {
			return errors.Join(ErrPathConflict, err)
		}
		return err
	}
	return errors.Join(syncDirectoryDurable(filepath.Dir(source)), syncDirectoryDurable(filepath.Dir(target)), syncDirectoryDurable(transaction))
}

func (m *Materializer) undoMove(transaction string, index int, op materializerOperation) error {
	source, err := m.targetPath(op.MoveFrom)
	if err != nil {
		return err
	}
	target, err := m.targetPath(op.Path)
	if err != nil {
		return err
	}
	claim := moveSlot(transaction, index, "claim")
	stage := moveSlot(transaction, index, "stage")
	undo := moveSlot(transaction, index, "undo")
	claimed, err := os.Lstat(claim)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	} // Unstarted or already restored.
	if err != nil {
		return err
	}
	if _, err := os.Lstat(stage); errors.Is(err, os.ErrNotExist) {
		// Consuming the stage proves publication succeeded. Never remove a
		// later occupant, even if it has the same bytes as the moved file.
		installed, err := safeLstat(target, m.filesRoot)
		if err == nil && os.SameFile(claimed, installed) {
			if err := moveExclusive(target, undo); err != nil {
				return err
			}
		} else if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	} else if err != nil {
		return err
	}
	if captured, err := os.Lstat(undo); err == nil {
		if !os.SameFile(claimed, captured) {
			// Another process replaced the target between the identity check
			// and rename. Return those bytes only into a vacant name.
			if err := moveExclusive(undo, target); err != nil {
				return err
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := ensureSafeParent(m.filesRoot, source); err != nil {
		return err
	}
	// A newly created source remains untouched. Keep the claim and journal
	// for recovery if the original location can no longer be restored.
	if err := moveExclusive(claim, source); err != nil {
		return err
	}
	return errors.Join(syncDirectoryDurable(filepath.Dir(source)), syncDirectoryDurable(filepath.Dir(target)), syncDirectoryDurable(transaction))
}
