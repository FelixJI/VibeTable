package filehistory

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// Version 3 binds recovery to the directory where the files were changed.
// Version 2 claims the actual working file before any replacement or removal.
// Version 1 journals record only a pre-application copy of that file.
const materializerJournalVersion = 3

var (
	ErrImportRecoveryRequired   = errors.New("filehistory.import_recovery_required")
	ErrMoveRecoveryRequired     = errors.New("filehistory.move_recovery_required")
	ErrExclusiveMoveUnavailable = errors.New("filehistory.exclusive_move_unavailable")
	ErrMaterializerCorrupt      = errors.New("filehistory.materializer_corrupt")
	ErrUnsafeFilePath           = errors.New("filehistory.unsafe_file_path")
)

type materializerJournal struct {
	Version          int                     `json:"version"`
	WorkspaceID      string                  `json:"workspaceId"`
	FilesRootID      string                  `json:"filesRootId,omitempty"`
	MutationRevision uint64                  `json:"mutationRevision"`
	SessionEpoch     uint64                  `json:"sessionEpoch"`
	FenceEpoch       uint64                  `json:"fenceEpoch"`
	ClaimID          string                  `json:"claimId"`
	State            string                  `json:"state"`
	Transaction      string                  `json:"transaction"`
	Operations       []materializerOperation `json:"operations"`
}

func (j materializerJournal) changesFiles() bool {
	for _, op := range j.Operations {
		if op.Desired || op.Existed || op.MoveFrom != "" {
			return true
		}
	}
	return false
}

type materializerOperation struct {
	stagedOriginal os.FileInfo // Used only by apply. Recovery returns the claim itself.
	afterRemoval   bool        // A case-only rename has one original, owned by the removal.
	requireMissing bool        // Precondition only. Recovery relies on Existed.

	ExclusiveCreate bool   `json:"exclusiveCreate,omitempty"`
	MoveFrom        string `json:"moveFrom,omitempty"`
	Path            string `json:"path"`
	Desired         bool   `json:"desired"`
	Existed         bool   `json:"existed"`
	Stage           string `json:"stage,omitempty"`
	Backup          string `json:"backup,omitempty"`
	ObjectID        string `json:"objectId,omitempty"`
	ContentHash     string `json:"contentHash,omitempty"`
	Size            int64  `json:"size,omitempty"`
}

type materializedLeaf struct {
	DocumentID  string
	RevisionID  string
	ObjectID    objectrepo.ObjectID
	ContentHash string
	Size        int64
}

// Materializer publishes changes to effective leaves under files/.
// The journal is independent from the topology head so startup can prove
// which side of the commit boundary won.
type Materializer struct {
	filesRoot   string
	openedRoot  os.FileInfo
	journalRoot string
	journalPath string
	repository  objectrepo.Repository
}

func OpenMaterializer(
	filesRoot string,
	journalRoot string,
	repository objectrepo.Repository,
) (*Materializer, error) {
	if repository == nil {
		return nil, errors.New("filehistory.materializer_repository_required")
	}
	filesRoot, err := cleanAbsoluteRoot(filesRoot)
	if err != nil {
		return nil, err
	}
	journalRoot, err = cleanAbsoluteRoot(journalRoot)
	if err != nil {
		return nil, err
	}
	if filesRoot == journalRoot || pathWithin(filesRoot, journalRoot) ||
		pathWithin(journalRoot, filesRoot) {
		return nil, errors.New("filehistory.materializer_roots_overlap")
	}
	if err := ensureSafeDirectory(filesRoot); err != nil {
		return nil, err
	}
	if err := ensureSafeDirectory(journalRoot); err != nil {
		return nil, err
	}
	// Keep the physical directory observed at open. A same-named replacement
	// is not evidence that a previously tracked leaf was removed.
	openedRoot, err := openedFileInfo(filesRoot)
	if err != nil || !openedRoot.IsDir() {
		return nil, errors.Join(ErrUnsafeFilePath, err)
	}
	return &Materializer{
		filesRoot:   filesRoot,
		openedRoot:  openedRoot,
		journalRoot: journalRoot,
		journalPath: filepath.Join(journalRoot, "journal.json"),
		repository:  repository,
	}, nil
}

// Keep the directory handle during each short disk operation. A reopened
// materializer also needs the binding from the interrupted transaction:
// its own openedRoot may already describe a substitute directory.
func (m *Materializer) checkedRoot(expectedID string) (*os.File, error) {
	if m == nil || m.openedRoot == nil {
		return nil, ErrStateCorrupt
	}
	root, err := os.Open(m.filesRoot)
	if err != nil {
		return nil, errors.Join(ErrPathStale, err)
	}
	info, err := root.Stat()
	if err != nil || !info.IsDir() || pathHasReparsePoint(m.filesRoot) || !os.SameFile(info, m.openedRoot) {
		return nil, errors.Join(ErrPathStale, err, root.Close())
	}
	if expectedID != "" {
		id, err := materializerRootID(root)
		if err != nil || id != expectedID {
			return nil, errors.Join(ErrPathStale, err, root.Close())
		}
	}
	return root, nil
}

func (materializer *Materializer) PrepareAndApply(
	ctx context.Context,
	intent writecoordinator.WriteIntent,
	current map[string]Document,
	next map[string]Document,
) error {
	if materializer == nil {
		return nil
	}
	return materializer.prepareLeaves(ctx, intent, current, next, reconcileFiles)
}

func (materializer *Materializer) prepareLeaves(
	ctx context.Context,
	intent writecoordinator.WriteIntent,
	current, next map[string]Document,
	mode materializationMode,
) error {
	if mode == observeFile {
		// Observations verify repository bytes without creating a transaction
		// directory or materializing anything under files/.
		if _, err := materializer.plan(ctx, current, next, mode, ""); err != nil {
			return err
		}
		return materializer.checkNoJournal()
	}
	return materializer.prepareTransaction(ctx, intent, func(transaction string) ([]materializerOperation, error) {
		return materializer.plan(ctx, current, next, mode, transaction)
	})
}

// Imports and moves arrive with their own exclusive operations.
func (materializer *Materializer) prepare(ctx context.Context, intent writecoordinator.WriteIntent, operations []materializerOperation) error {
	if len(operations) == 0 {
		return materializer.checkNoJournal()
	}
	return materializer.prepareTransaction(ctx, intent, func(string) ([]materializerOperation, error) {
		return operations, nil
	})
}

func (materializer *Materializer) checkNoJournal() error {
	if _, err := os.Lstat(materializer.journalPath); err == nil {
		return errors.Join(ErrMaterializerCorrupt, errors.New("journal already exists"))
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (materializer *Materializer) prepareTransaction(
	ctx context.Context,
	intent writecoordinator.WriteIntent,
	plan func(string) ([]materializerOperation, error),
) error {
	if err := materializer.checkNoJournal(); err != nil {
		return err
	}
	transaction := fmt.Sprintf("txn-%020d", intent.MutationRevision)
	transactionPath, err := materializer.transactionPath(transaction)
	if err != nil {
		return err
	}
	if err := os.Mkdir(transactionPath, 0o700); err != nil {
		return err
	}
	operations, err := plan(transactionPath)
	if err != nil || len(operations) == 0 {
		return errors.Join(err, removeTransaction(transactionPath))
	}
	journal := materializerJournal{
		Version:          materializerJournalVersion,
		WorkspaceID:      intent.Token.WorkspaceID,
		MutationRevision: intent.MutationRevision,
		SessionEpoch:     intent.Token.SessionEpoch,
		FenceEpoch:       intent.Token.FenceEpoch,
		ClaimID:          intent.Token.ClaimID,
		State:            "prepared",
		Transaction:      transaction,
		Operations:       operations,
	}
	if err := materializer.stage(ctx, transactionPath, &journal); err != nil {
		return errors.Join(err, removeTransaction(transactionPath))
	}
	if err := materializer.writeJournal(journal); err != nil {
		return errors.Join(err, removeTransaction(transactionPath))
	}
	if err := materializer.apply(transactionPath, journal); err != nil {
		rollbackErr := materializer.rollback(transactionPath, journal)
		if rollbackErr != nil && journal.Operations[0].MoveFrom != "" {
			return errors.Join(ErrMoveRecoveryRequired, err, rollbackErr)
		}
		return errors.Join(err, rollbackErr)
	}
	journal.State = "applied"
	if err := materializer.writeJournal(journal); err != nil {
		rollbackErr := materializer.rollback(transactionPath, journal)
		if rollbackErr != nil && journal.Operations[0].MoveFrom != "" {
			return errors.Join(ErrMoveRecoveryRequired, err, rollbackErr)
		}
		return errors.Join(err, rollbackErr)
	}
	return nil
}

func (materializer *Materializer) Rollback(
	mutationRevision uint64,
) error {
	if materializer == nil {
		return nil
	}
	journal, found, err := materializer.loadJournal()
	if err != nil || !found {
		return err
	}
	if journal.MutationRevision != mutationRevision {
		return ErrMaterializerCorrupt
	}
	transactionPath, err := materializer.transactionPath(journal.Transaction)
	if err != nil {
		return err
	}
	return materializer.rollback(transactionPath, journal)
}

func (materializer *Materializer) Finalize(
	mutationRevision uint64,
) error {
	if materializer == nil {
		return nil
	}
	journal, found, err := materializer.loadJournal()
	if err != nil || !found {
		return err
	}
	if journal.MutationRevision != mutationRevision || journal.State != "applied" {
		return ErrMaterializerCorrupt
	}
	transactionPath, err := materializer.transactionPath(journal.Transaction)
	if err != nil {
		return err
	}
	return materializer.removeJournalAndTransaction(transactionPath)
}

func (materializer *Materializer) Recover(
	head CurrentHead,
	found bool,
) error {
	if materializer == nil {
		return nil
	}
	journal, journalFound, err := materializer.loadJournal()
	if err != nil || !journalFound {
		return err
	}
	transactionPath, err := materializer.transactionPath(journal.Transaction)
	if err != nil {
		return err
	}
	committed := found &&
		head.WorkspaceID == journal.WorkspaceID &&
		head.MutationRevision == journal.MutationRevision &&
		head.SessionEpoch == journal.SessionEpoch &&
		head.FenceEpoch == journal.FenceEpoch &&
		head.ClaimID == journal.ClaimID
	if committed {
		if journal.State != "applied" {
			return ErrMaterializerCorrupt
		}
		return materializer.removeJournalAndTransaction(transactionPath)
	}
	return materializer.rollback(transactionPath, journal)
}

// Capture only failures of the live working paths. Repository, journal and
// topology errors cannot be attributed to individual observations.
type observedPathFailures struct {
	byDocument map[string]error
}

func (e *observedPathFailures) Error() string { return ErrUnsafeFilePath.Error() }

func (e *observedPathFailures) Unwrap() []error {
	errs := make([]error, 0, len(e.byDocument))
	for _, err := range e.byDocument {
		errs = append(errs, err)
	}
	return errs
}

func (materializer *Materializer) plan(
	ctx context.Context,
	current map[string]Document,
	next map[string]Document,
	mode materializationMode,
	transaction string,
) ([]materializerOperation, error) {
	currentLeaves, err := activeLeaves(current)
	if err != nil {
		return nil, err
	}
	nextLeaves, err := activeLeaves(next)
	if err != nil {
		return nil, err
	}
	pathSet := make(map[string]struct{}, len(currentLeaves)+len(nextLeaves))
	for relative := range currentLeaves {
		pathSet[relative] = struct{}{}
	}
	for relative := range nextLeaves {
		pathSet[relative] = struct{}{}
	}
	paths := make([]string, 0, len(pathSet))
	for relative := range pathSet {
		paths = append(paths, relative)
	}
	sort.Strings(paths)
	operations := make([]materializerOperation, 0, len(paths))
	removedKeys := make(map[string]struct{})
	// Case-only renames share one Windows path, so removals must precede writes.
	for _, relative := range paths {
		if _, exists := nextLeaves[relative]; exists {
			continue
		}
		if mode == observeFile {
			return nil, ErrStateCorrupt
		}
		key, _ := windowsPathKey(relative) // activeLeaves already validated every path.
		removedKeys[key] = struct{}{}
		op := materializerOperation{Path: relative, requireMissing: mode == confirmMissing}
		if !op.requireMissing {
			if _, err := materializer.planDestination(transaction, len(operations), &op); err != nil {
				return nil, err
			}
		}
		operations = append(operations, op)
	}

	// Finish capturing every working file before opening even a matching
	// repository object. Each read can outlive an external save to another path.
	var verify []materializedLeaf
	var invalid map[string]error
	for _, relative := range paths {
		leaf, exists := nextLeaves[relative]
		if !exists {
			continue
		}
		previous, existed := currentLeaves[relative]
		unchanged := existed && previous == leaf
		if unchanged && mode == observeFile {
			continue
		}
		if !unchanged && mode == confirmObserved {
			// A confirmed target is evidence for publication. Never give a
			// later occupant to the repair or replacement machinery.
			verify = append(verify, leaf)
			continue
		}
		if unchanged || mode == observeFile {
			_, present, err := materializer.workingFile(relative)
			if err != nil {
				if mode != observeFile || !errors.Is(err, ErrUnsafeFilePath) {
					return nil, err
				}
				if invalid == nil {
					invalid = make(map[string]error)
				}
				invalid[leaf.DocumentID] = err
				continue
			}
			if mode == observeFile {
				// Verify the captured object even if the observation is already stale.
				verify = append(verify, leaf)
				continue
			}
			if present {
				continue // Repair missing unchanged leaves without reading live edits.
			}
		}
		key, _ := windowsPathKey(relative)
		_, removed := removedKeys[key]
		op := materializerOperation{
			Path: relative, Desired: true, ExclusiveCreate: unchanged || removed, afterRemoval: removed,
			ObjectID: string(leaf.ObjectID), ContentHash: leaf.ContentHash, Size: leaf.Size,
		}
		if !op.ExclusiveCreate {
			matches, err := materializer.planDestination(transaction, len(operations), &op)
			if err != nil {
				return nil, err
			}
			if matches {
				verify = append(verify, leaf)
				continue
			}
		}
		operations = append(operations, op)
	}
	if len(invalid) != 0 {
		return nil, &observedPathFailures{byDocument: invalid}
	}
	for _, leaf := range verify {
		reader, err := materializer.repository.Open(ctx, leaf.ObjectID)
		if err != nil {
			return nil, err
		}
		verifyErr := copyAndVerifyContent(io.Discard, reader, leaf.Size, leaf.ContentHash)
		if err := errors.Join(verifyErr, reader.Close()); err != nil {
			return nil, err
		}
	}
	return operations, nil
}

func activeLeaves(
	documents map[string]Document,
) (map[string]materializedLeaf, error) {
	result := make(map[string]materializedLeaf)
	seen := make(map[string]struct{})
	for _, document := range documents {
		if document.Status != DocumentActive {
			continue
		}
		relative, err := normalizePath(document.RelativePath)
		if err != nil || relative != document.RelativePath {
			return nil, ErrUnsafeFilePath
		}
		revision := revisionByID(document, document.EffectiveRevisionID)
		if revision == nil {
			return nil, ErrStateCorrupt
		}
		key, err := windowsPathKey(relative)
		if err != nil {
			return nil, ErrUnsafeFilePath
		}
		if _, exists := seen[key]; exists {
			return nil, ErrPathConflict
		}
		seen[key] = struct{}{}
		result[relative] = materializedLeaf{
			DocumentID: document.DocumentID, RevisionID: revision.RevisionID,
			ObjectID: revision.ObjectID, ContentHash: revision.ContentHash,
			Size: revision.Size,
		}
	}
	return result, nil
}

func (materializer *Materializer) stage(
	ctx context.Context,
	transactionPath string,
	journal *materializerJournal,
) error {
	for index := range journal.Operations {
		operation := &journal.Operations[index]
		if operation.requireMissing {
			// No removal or backup: apply checks for a returning occupant.
			continue
		}
		if operation.MoveFrom != "" {
			if err := materializer.stageMove(transactionPath, index, *operation); err != nil {
				return err
			}
			continue
		}
		if operation.ExclusiveCreate && !operation.afterRemoval {
			if err := materializer.checkMoveDestination(operation.Path, false); err != nil {
				return err
			}
		}
		if operation.Desired {
			operation.Stage = fmt.Sprintf("stage-%06d", index)
			reader, err := materializer.repository.Open(
				ctx, objectrepo.ObjectID(operation.ObjectID),
			)
			if err != nil {
				return err
			}
			stagePath := filepath.Join(transactionPath, operation.Stage)
			copyErr := copyReaderVerified(
				reader, stagePath, operation.Size, operation.ContentHash,
			)
			closeErr := reader.Close()
			if err := errors.Join(copyErr, closeErr); err != nil {
				return err
			}
			// Rollback keeps the journal if it cannot prove ownership.
			if _, err := pinIfSupported(stagePath, moveSlot(transactionPath, index, "pin")); err != nil {
				return err
			}
		}
	}
	if journal.changesFiles() {
		root, err := materializer.checkedRoot("")
		if err != nil {
			return err
		}
		journal.FilesRootID, err = materializerRootID(root)
		if err := errors.Join(err, root.Close()); err != nil {
			return err
		}
	}
	return syncDirectoryDurable(transactionPath)
}

func (materializer *Materializer) apply(
	transactionPath string,
	journal materializerJournal,
) error {
	root, err := materializer.checkedRoot(journal.FilesRootID)
	if err != nil {
		return err
	}
	defer root.Close()
	for index, operation := range journal.Operations {
		if operation.MoveFrom != "" {
			if err := materializer.applyMove(transactionPath, index, operation); err != nil {
				return err
			}
			continue
		}
		target, err := materializer.targetPath(operation.Path)
		if err != nil {
			return err
		}
		if operation.Existed {
			if err := materializer.claimOriginal(transactionPath, index, operation, target); err != nil {
				return err
			}
		}
		if !operation.Desired {
			if operation.Existed {
				continue
			}
			// An empty slot at staging never authorized deleting a later occupant.
			info, err := safeLstat(target, materializer.filesRoot)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return err
			}
			if !info.Mode().IsRegular() {
				return ErrUnsafeFilePath
			}
			if operation.requireMissing {
				return ErrPathStale
			}
			return ErrPathConflict
		}
		if err := materializer.installStage(transactionPath, operation, target); err != nil {
			return err
		}
	}
	return nil
}

func (materializer *Materializer) installStage(transactionPath string, operation materializerOperation, target string) error {
	if err := ensureSafeParent(materializer.filesRoot, target); err != nil {
		return err
	}
	if operation.ExclusiveCreate {
		if err := materializer.checkMoveDestination(operation.Path, false); err != nil {
			return err
		}
	}
	if err := moveExclusive(filepath.Join(transactionPath, operation.Stage), target); err != nil {
		if _, occupied := os.Lstat(target); occupied == nil {
			return errors.Join(ErrPathConflict, err)
		}
		return err
	}
	return errors.Join(syncDirectoryDurable(filepath.Dir(target)), syncDirectoryDurable(transactionPath))
}

func (materializer *Materializer) rollback(
	transactionPath string,
	journal materializerJournal,
) error {
	// A missing-only confirmation changed nothing on disk and can always
	// release its journal. Otherwise neither a vacant name nor a successful
	// restore in a substitute directory proves recovery of the original.
	if journal.changesFiles() {
		root, err := materializer.checkedRoot(journal.FilesRootID)
		if err != nil {
			return errors.Join(writecoordinator.ErrRecoveryRequired, err)
		}
		defer root.Close()
	}
	for index := len(journal.Operations) - 1; index >= 0; index-- {
		operation := journal.Operations[index]
		if operation.ExclusiveCreate {
			if err := materializer.undoImport(transactionPath, index, operation); err != nil {
				return errors.Join(ErrImportRecoveryRequired, err)
			}
			continue
		}
		if operation.MoveFrom != "" {
			if err := materializer.undoMove(transactionPath, index, operation); err != nil {
				return err
			}
			continue
		}
		if !operation.Desired && !operation.Existed {
			// No file was removed, even if the path is now occupied.
			continue
		}
		if err := materializer.undoOriginal(transactionPath, index, journal); err != nil {
			return errors.Join(writecoordinator.ErrRecoveryRequired, err)
		}
	}
	return materializer.removeJournalAndTransaction(transactionPath)
}

func (materializer *Materializer) targetPath(relative string) (string, error) {
	normalized, err := normalizePath(relative)
	if err != nil || normalized != relative {
		return "", ErrUnsafeFilePath
	}
	target := filepath.Join(
		materializer.filesRoot,
		filepath.FromSlash(normalized),
	)
	if !pathWithin(materializer.filesRoot, target) {
		return "", ErrUnsafeFilePath
	}
	return target, nil
}

func (materializer *Materializer) transactionPath(
	transaction string,
) (string, error) {
	if !strings.HasPrefix(transaction, "txn-") ||
		filepath.Base(transaction) != transaction {
		return "", ErrMaterializerCorrupt
	}
	result := filepath.Join(materializer.journalRoot, transaction)
	if !pathWithin(materializer.journalRoot, result) {
		return "", ErrMaterializerCorrupt
	}
	return result, nil
}

func (materializer *Materializer) writeJournal(
	journal materializerJournal,
) error {
	return materializer.writeJournalWithReplace(journal, replaceMaterializedFile)
}

func (materializer *Materializer) writeJournalWithReplace(
	journal materializerJournal,
	replaceFile func(source string, destination string) error,
) error {
	raw, err := json.Marshal(journal)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(materializer.journalRoot, "journal.json.tmp-")
	if err != nil {
		return err
	}
	temp := file.Name()
	defer os.Remove(temp)
	_, writeErr := file.Write(raw)
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		_ = os.Remove(temp)
		return err
	}
	if err := replaceFile(temp, materializer.journalPath); err != nil {
		_ = os.Remove(temp)
		return err
	}
	return nil
}

func (materializer *Materializer) loadJournal() (materializerJournal, bool, error) {
	raw, err := os.ReadFile(materializer.journalPath)
	if errors.Is(err, os.ErrNotExist) {
		return materializerJournal{}, false, nil
	}
	if err != nil {
		return materializerJournal{}, false, err
	}
	var journal materializerJournal
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&journal); err != nil {
		return materializerJournal{}, false, ErrMaterializerCorrupt
	}
	if journal.Version < 1 || journal.Version > materializerJournalVersion ||
		(journal.Version >= 3 && journal.changesFiles()) != (journal.FilesRootID != "") ||
		!validUUID(journal.WorkspaceID) ||
		journal.MutationRevision == 0 ||
		journal.SessionEpoch == 0 ||
		journal.FenceEpoch == 0 ||
		strings.TrimSpace(journal.ClaimID) == "" ||
		(journal.State != "prepared" && journal.State != "applied") ||
		len(journal.Operations) == 0 {
		return materializerJournal{}, false, ErrMaterializerCorrupt
	}
	for index, operation := range journal.Operations {
		if _, err := materializer.targetPath(operation.Path); err != nil {
			return materializerJournal{}, false, ErrMaterializerCorrupt
		}
		if operation.MoveFrom != "" {
			if _, err := materializer.targetPath(operation.MoveFrom); err != nil || operation.Desired || operation.Existed || operation.ContentHash == "" || operation.Size < 0 {
				return materializerJournal{}, false, ErrMaterializerCorrupt
			}
		}
		if operation.ExclusiveCreate && (!operation.Desired || operation.Existed || operation.MoveFrom != "") {
			return materializerJournal{}, false, ErrMaterializerCorrupt
		}
		if operation.Desired &&
			(operation.Stage != fmt.Sprintf("stage-%06d", index) || operation.ObjectID == "" ||
				operation.ContentHash == "" || operation.Size < 0) {
			return materializerJournal{}, false, ErrMaterializerCorrupt
		}
		if operation.Existed && operation.Backup != fmt.Sprintf("backup-%06d", index) {
			return materializerJournal{}, false, ErrMaterializerCorrupt
		}
		if journal.Version >= 2 && operation.Desired && !operation.Existed && !operation.ExclusiveCreate {
			return materializerJournal{}, false, ErrMaterializerCorrupt
		}
	}
	return journal, true, nil
}

func (materializer *Materializer) removeJournalAndTransaction(
	transactionPath string,
) error {
	if !pathWithin(materializer.journalRoot, transactionPath) {
		return ErrMaterializerCorrupt
	}
	removeJournalErr := os.Remove(materializer.journalPath)
	if errors.Is(removeJournalErr, os.ErrNotExist) {
		removeJournalErr = nil
	}
	removeTransactionErr := removeTransaction(transactionPath)
	syncErr := syncDirectoryDurable(materializer.journalRoot)
	return errors.Join(removeJournalErr, removeTransactionErr, syncErr)
}

func copyReaderVerified(
	reader io.Reader,
	destination string,
	expectedSize int64,
	expectedHash string,
) error {
	if expectedSize < 0 {
		return ErrStateCorrupt
	}
	file, err := os.OpenFile(
		destination, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600,
	)
	if err != nil {
		return err
	}
	copyErr := copyAndVerifyContent(file, reader, expectedSize, expectedHash)
	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(copyErr, syncErr, closeErr); err != nil {
		_ = os.Remove(destination)
		return err
	}
	return nil
}

func copyAndVerifyContent(destination io.Writer, reader io.Reader, expectedSize int64, expectedHash string) error {
	if expectedSize < 0 {
		return ErrStateCorrupt
	}
	_, matches, err := copyMatchingContent(destination, reader, expectedSize, expectedHash)
	if err != nil {
		return err
	}
	if !matches {
		return ErrStateCorrupt
	}
	return nil
}

func copyMatchingContent(destination io.Writer, reader io.Reader, expectedSize int64, expectedHash string) (int64, bool, error) {
	hasher := sha256.New()
	written, err := io.Copy(io.MultiWriter(destination, hasher), io.LimitReader(reader, expectedSize+1))
	actualHash := "sha256:" + hex.EncodeToString(hasher.Sum(nil))
	return written, written == expectedSize && actualHash == expectedHash, err
}

func cleanAbsoluteRoot(value string) (string, error) {
	if strings.TrimSpace(value) == "" {
		return "", ErrUnsafeFilePath
	}
	absolute, err := filepath.Abs(value)
	if err != nil {
		return "", err
	}
	return filepath.Clean(absolute), nil
}

func pathWithin(root string, candidate string) bool {
	relative, err := filepath.Rel(root, filepath.Clean(candidate))
	return err == nil && relative != "." &&
		relative != ".." &&
		!strings.HasPrefix(relative, ".."+string(filepath.Separator)) &&
		!filepath.IsAbs(relative)
}

func ensureSafeDirectory(directory string) error {
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return err
	}
	info, err := os.Lstat(directory)
	if err != nil || !info.IsDir() || pathHasReparsePoint(directory) {
		return errors.Join(ErrUnsafeFilePath, err)
	}
	return nil
}

func ensureSafeParent(root string, target string) error {
	parent := filepath.Dir(target)
	if !pathWithin(root, target) {
		return ErrUnsafeFilePath
	}
	relative, err := filepath.Rel(root, parent)
	if err != nil {
		return err
	}
	current := root
	for _, component := range strings.FieldsFunc(
		relative,
		func(value rune) bool {
			return value == '/' || value == '\\'
		},
	) {
		current = filepath.Join(current, component)
		info, err := os.Lstat(current)
		if errors.Is(err, os.ErrNotExist) {
			if err := os.Mkdir(current, 0o700); err != nil {
				return err
			}
			info, err = os.Lstat(current)
		}
		if err != nil || !info.IsDir() || pathHasReparsePoint(current) {
			return errors.Join(ErrUnsafeFilePath, err)
		}
	}
	return nil
}

func safeLstat(path string, root string) (os.FileInfo, error) {
	if !pathWithin(root, path) {
		return nil, ErrUnsafeFilePath
	}
	if err := verifyExistingParents(root, filepath.Dir(path)); err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	if err == nil && pathHasReparsePoint(path) {
		return nil, ErrUnsafeFilePath
	}
	return info, err
}

func verifyExistingParents(root string, parent string) error {
	for current := parent; current != root; current = filepath.Dir(current) {
		if !pathWithin(root, current) {
			return ErrUnsafeFilePath
		}
		info, err := os.Lstat(current)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !info.IsDir() || pathHasReparsePoint(current) {
			return errors.Join(ErrUnsafeFilePath, err)
		}
	}
	return nil
}

func removeTransaction(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || !info.IsDir() || pathHasReparsePoint(path) {
		return errors.Join(ErrMaterializerCorrupt, err)
	}
	return os.RemoveAll(path)
}
