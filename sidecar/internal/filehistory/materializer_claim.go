package filehistory

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

func (m *Materializer) workingFile(relative string) (string, bool, error) {
	target, err := m.targetPath(relative)
	if err != nil {
		return "", false, err
	}
	info, err := safeLstat(target, m.filesRoot)
	if errors.Is(err, os.ErrNotExist) {
		return target, false, nil
	}
	if err != nil || !info.Mode().IsRegular() {
		return "", false, errors.Join(ErrUnsafeFilePath, err)
	}
	return target, true, nil
}

// Plan a deletion or replacement from the same open file that supplies its
// backup. Staging may never adopt a later occupant or turn a replacement into
// a creation. The claim still verifies the actual file taken at apply time.
func (m *Materializer) planDestination(transaction string, index int, op *materializerOperation) (bool, error) {
	target, present, err := m.workingFile(op.Path)
	if err != nil {
		return false, err
	}
	if !present {
		op.ExclusiveCreate = op.Desired
		return false, nil
	}
	// Where supported, keep an unlinked original's file ID from being
	// recycled before the claim. Its independent backup still detects edits.
	slot := moveSlot(transaction, index, "original")
	source, err := pinIfSupported(target, slot)
	if err != nil {
		return false, err
	}
	op.Existed = true
	op.Backup = fmt.Sprintf("backup-%06d", index)
	backup := filepath.Join(transaction, op.Backup)
	matches, err := op.backupOriginal(source, backup)
	if err != nil || !matches {
		return false, err
	}
	// Matching bytes need no operation. Release only our transaction slots
	// so the next operation can reuse this journal index.
	if source == slot {
		if err := os.Remove(slot); err != nil {
			return false, err
		}
	}
	return true, os.Remove(backup)
}

// A volume without hard links can still publish by exclusive rename. Never
// mistake an occupied transaction slot for proof of ownership, though.
func pinIfSupported(source, slot string) (string, error) {
	if err := os.Link(source, slot); err != nil {
		if _, probe := os.Lstat(slot); !errors.Is(probe, os.ErrNotExist) {
			return "", errors.Join(err, probe)
		}
		return source, nil
	}
	return slot, nil
}

func (op *materializerOperation) backupOriginal(target, backup string) (bool, error) {
	source, err := os.Open(target)
	if err != nil {
		return false, err
	}
	// On Windows Lstat can defer looking up the file ID until SameFile.
	// Snapshot it from the same open handle that supplies the backup bytes.
	info, err := source.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return false, errors.Join(ErrUnsafeFilePath, err, source.Close())
	}
	dest, err := os.OpenFile(backup, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return false, errors.Join(err, source.Close())
	}
	op.stagedOriginal = info
	var written int64
	var matches bool
	if op.Desired && info.Size() == op.Size {
		// Reuse the existing content check while capturing the original.
		written, matches, err = copyMatchingContent(dest, source, op.Size, op.ContentHash)
	} else {
		written, err = io.Copy(dest, io.LimitReader(source, info.Size()+1))
	}
	if written != info.Size() {
		err = errors.Join(ErrPathConflict, err)
	}
	return matches, errors.Join(err, source.Close(), dest.Sync(), dest.Close())
}

// Take the name first, then verify the actual file we took. Any failure,
// including interruption before verification, returns that file on rollback.
func (m *Materializer) claimOriginal(transaction string, index int, op materializerOperation, target string) error {
	info, err := safeLstat(target, m.filesRoot)
	if errors.Is(err, os.ErrNotExist) {
		return ErrPathConflict
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return ErrUnsafeFilePath
	}
	claim := moveSlot(transaction, index, "claim")
	if err := moveExclusive(target, claim); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return errors.Join(ErrPathConflict, err)
		}
		return err
	}
	if err := errors.Join(syncDirectoryDurable(filepath.Dir(target)), syncDirectoryDurable(transaction)); err != nil {
		return err
	}
	captured, err := safeLstat(claim, transaction)
	if err != nil {
		return err
	}
	if !captured.Mode().IsRegular() || !os.SameFile(captured, op.stagedOriginal) {
		return ErrPathConflict
	}
	actual, err := os.Open(claim)
	if err != nil {
		return err
	}
	backup, err := os.Open(filepath.Join(transaction, op.Backup))
	if err != nil {
		return errors.Join(err, actual.Close())
	}
	return errors.Join(compareBackup(actual, backup), actual.Close(), backup.Close())
}

func compareBackup(actual, backup io.Reader) error {
	var left, right [32 * 1024]byte
	for {
		n, readErr := io.ReadFull(actual, left[:])
		m, backupErr := io.ReadFull(backup, right[:])
		for _, err := range []error{readErr, backupErr} {
			if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
				return err
			}
		}
		if !bytes.Equal(left[:n], right[:m]) {
			return ErrPathConflict
		}
		if n < len(left) {
			return nil
		}
	}
}

func (m *Materializer) undoOriginal(transaction string, index int, journal materializerJournal) error {
	op := journal.Operations[index]
	if !op.Existed {
		// Pre-exclusive v1 creations also lack proof of a later occupant.
		return m.undoImport(transaction, index, op)
	}
	legacy := journal.Version == 1
	unstarted := journal.State == "prepared"
	if unstarted && op.Desired {
		_, err := os.Lstat(filepath.Join(transaction, op.Stage))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		unstarted = err == nil
		if legacy && unstarted {
			return nil // v1 never claimed a file before installing its stage.
		}
	}

	backup := filepath.Join(transaction, op.Backup)
	claim := moveSlot(transaction, index, "claim")
	if legacy {
		claim = backup
	}
	restoring := moveSlot(transaction, index, "restoring")
	info, err := safeLstat(claim, transaction)
	if errors.Is(err, os.ErrNotExist) {
		if !legacy && unstarted {
			return nil
		}
		// A completed restore consumes the claim. Without the restore
		// marker, an applied operation missing its original needs repair.
		return checkRestoreMarker(transaction, restoring)
	}
	if err != nil || !info.Mode().IsRegular() {
		return errors.Join(ErrMaterializerCorrupt, err)
	}
	if !legacy {
		if snapshot, err := safeLstat(backup, transaction); err != nil || !snapshot.Mode().IsRegular() {
			return errors.Join(ErrMaterializerCorrupt, err)
		}
	}
	if op.Desired {
		if err := m.undoImport(transaction, index, op); err != nil {
			return err
		}
	}
	target, err := m.targetPath(op.Path)
	if err != nil {
		return err
	}
	if err := ensureSafeParent(m.filesRoot, target); err != nil {
		return err
	}

	// Record the handoff before the exclusive rename, so a later operation
	// blocking the batch does not prevent retrying an already restored entry.
	if err := markRestoring(transaction, restoring); err != nil {
		return err
	}
	if err := moveExclusive(claim, target); err != nil {
		// A failed handoff is not evidence that the original was restored.
		return errors.Join(err, os.Remove(restoring), syncDirectoryDurable(transaction))
	}
	return errors.Join(syncDirectoryDurable(filepath.Dir(target)), syncDirectoryDurable(transaction))
}

func markRestoring(transaction, path string) error {
	marker, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if errors.Is(err, os.ErrExist) {
		// The process may have stopped between creating the marker and moving the claim.
		return checkRestoreMarker(transaction, path)
	}
	if err != nil {
		return err
	}
	return errors.Join(marker.Sync(), marker.Close(), syncDirectoryDurable(transaction))
}

func checkRestoreMarker(transaction, path string) error {
	info, err := safeLstat(path, transaction)
	if err != nil || !info.Mode().IsRegular() || info.Size() != 0 {
		return errors.Join(ErrMaterializerCorrupt, err)
	}
	return nil
}
