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

const materializerJournalVersion = 1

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
	MutationRevision uint64                  `json:"mutationRevision"`
	SessionEpoch     uint64                  `json:"sessionEpoch"`
	FenceEpoch       uint64                  `json:"fenceEpoch"`
	ClaimID          string                  `json:"claimId"`
	State            string                  `json:"state"`
	Transaction      string                  `json:"transaction"`
	Operations       []materializerOperation `json:"operations"`
}

type materializerOperation struct {
	requireMissing  bool   // Precondition only. Recovery relies on Existed.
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
	return &Materializer{
		filesRoot:   filesRoot,
		journalRoot: journalRoot,
		journalPath: filepath.Join(journalRoot, "journal.json"),
		repository:  repository,
	}, nil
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
	operations, err := materializer.plan(ctx, current, next, mode)
	if err != nil {
		return err
	}
	if mode == observeFile && len(operations) != 0 {
		return ErrStateCorrupt
	}
	return materializer.prepare(ctx, intent, operations)
}

func (materializer *Materializer) prepare(ctx context.Context, intent writecoordinator.WriteIntent, operations []materializerOperation) error {
	if _, err := os.Lstat(materializer.journalPath); err == nil {
		return errors.Join(ErrMaterializerCorrupt, errors.New("journal already exists"))
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if len(operations) == 0 {
		return nil
	}
	transaction := fmt.Sprintf("txn-%020d", intent.MutationRevision)
	transactionPath, err := materializer.transactionPath(transaction)
	if err != nil {
		return err
	}
	if err := os.Mkdir(transactionPath, 0o700); err != nil {
		return err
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
		_ = removeTransaction(transactionPath)
		return err
	}
	if err := materializer.writeJournal(journal); err != nil {
		_ = removeTransaction(transactionPath)
		return err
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

func (materializer *Materializer) plan(
	ctx context.Context,
	current map[string]Document,
	next map[string]Document,
	mode materializationMode,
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
		if _, exists := nextLeaves[relative]; !exists {
			key, _ := windowsPathKey(relative) // activeLeaves already validated every path.
			removedKeys[key] = struct{}{}
			operations = append(operations, materializerOperation{
				Path: relative, requireMissing: mode == confirmMissing,
			})
		}
	}
	for _, relative := range paths {
		newLeaf, newExists := nextLeaves[relative]
		// Scanning must not recreate a missing file. Confirmed transactions
		// still repair missing active leaves, without replacing anyone else's
		// edits. Same-content new revisions still install their own target.
		previous, existed := currentLeaves[relative]
		unchanged := existed && previous == newLeaf
		if !newExists || (unchanged && mode == observeFile) {
			continue
		}
		key, _ := windowsPathKey(relative)
		_, removed := removedKeys[key]
		action := replaceLeaf
		// External ingestion may already have installed the exact desired bytes.
		if !removed {
			action, err = materializer.planLeaf(relative, newLeaf, unchanged)
			if err != nil {
				return nil, err
			}
			if action == keepLeaf && unchanged {
				continue
			}
			// A scan records an observation. Even if a newer edit or removal
			// raced it, verify the captured object and never write it back.
			if action == keepLeaf || mode == observeFile {
				// Disk bytes cannot replace proof of the referenced repository content.
				reader, err := materializer.repository.Open(ctx, newLeaf.ObjectID)
				if err != nil {
					return nil, err
				}
				verifyErr := copyAndVerifyContent(io.Discard, reader, newLeaf.Size, newLeaf.ContentHash)
				closeErr := reader.Close()
				if err := errors.Join(verifyErr, closeErr); err != nil {
					return nil, err
				}
				continue
			}
		}
		operations = append(operations, materializerOperation{
			Path: relative, Desired: true, ExclusiveCreate: action == createLeaf, ObjectID: string(newLeaf.ObjectID),
			ContentHash: newLeaf.ContentHash, Size: newLeaf.Size,
		})
	}
	return operations, nil
}

type leafAction uint8

const (
	keepLeaf leafAction = iota
	createLeaf
	replaceLeaf
)

func (materializer *Materializer) planLeaf(
	relative string,
	leaf materializedLeaf,
	unchanged bool,
) (leafAction, error) {
	target, err := materializer.targetPath(relative)
	if err != nil {
		return 0, err
	}
	info, err := safeLstat(target, materializer.filesRoot)
	if errors.Is(err, os.ErrNotExist) {
		return createLeaf, nil
	}
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() {
		return 0, ErrUnsafeFilePath
	}
	if unchanged {
		return keepLeaf, nil
	}
	if info.Size() != leaf.Size {
		return replaceLeaf, nil
	}
	file, err := os.Open(target)
	if err != nil {
		return 0, err
	}
	hasher := sha256.New()
	written, copyErr := io.Copy(
		hasher,
		io.LimitReader(file, leaf.Size+1),
	)
	closeErr := file.Close()
	if err := errors.Join(copyErr, closeErr); err != nil {
		return 0, err
	}
	actual := "sha256:" + hex.EncodeToString(hasher.Sum(nil))
	if written == leaf.Size && actual == leaf.ContentHash {
		return keepLeaf, nil
	}
	return replaceLeaf, nil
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
		target, err := materializer.targetPath(operation.Path)
		if err != nil {
			return err
		}
		if operation.ExclusiveCreate {
			if err := materializer.checkMoveDestination(operation.Path, false); err != nil {
				return err
			}
		}
		info, err := safeLstat(target, materializer.filesRoot)
		switch {
		case err == nil:
			if operation.ExclusiveCreate {
				return ErrPathConflict
			}
			if !info.Mode().IsRegular() {
				return ErrUnsafeFilePath
			}
			operation.Existed = true
			operation.Backup = fmt.Sprintf("backup-%06d", index)
			if err := copyRegularFile(
				target,
				filepath.Join(transactionPath, operation.Backup),
				-1,
				"",
			); err != nil {
				return err
			}
		case errors.Is(err, os.ErrNotExist):
			// A target can also disappear between planning and staging.
			// Never replace a file which arrives after we saw an empty slot.
			operation.ExclusiveCreate = operation.Desired
		default:
			return err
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
			if operation.ExclusiveCreate {
				// A retained identity permits rollback without deleting later occupants.
				// Volumes without hard links can still publish by exclusive rename.
				_ = os.Link(stagePath, moveSlot(transactionPath, index, "pin"))
			}
		}
	}
	return syncDirectoryDurable(transactionPath)
}

func (materializer *Materializer) apply(
	transactionPath string,
	journal materializerJournal,
) error {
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
		if operation.Desired {
			if err := ensureSafeParent(materializer.filesRoot, target); err != nil {
				return err
			}
			stage := filepath.Join(transactionPath, operation.Stage)
			if operation.ExclusiveCreate {
				if err := materializer.checkMoveDestination(operation.Path, false); err != nil {
					return err
				}
				if err := moveExclusive(stage, target); err != nil {
					if _, occupied := os.Lstat(target); occupied == nil {
						return ErrPathConflict
					}
					return err
				}
				if err := errors.Join(syncDirectoryDurable(filepath.Dir(target)), syncDirectoryDurable(transactionPath)); err != nil {
					return err
				}
				continue
			}
			if err := replaceMaterializedFile(stage, target); err != nil {
				return err
			}
		} else {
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
			// An empty slot at staging never authorized deleting a later occupant.
			if !operation.Existed {
				return ErrPathConflict
			}
			if err := os.Remove(target); err != nil {
				return err
			}
			if err := syncDirectoryDurable(filepath.Dir(target)); err != nil {
				return err
			}
		}
	}
	return nil
}

func (materializer *Materializer) rollback(
	transactionPath string,
	journal materializerJournal,
) error {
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
		if operation.Desired && journal.State == "prepared" {
			// A replacement consumes its staging file by rename. While the
			// source still exists, the destination was never ours to undo.
			if _, err := os.Lstat(filepath.Join(transactionPath, operation.Stage)); err == nil {
				continue
			} else if !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
		target, err := materializer.targetPath(operation.Path)
		if err != nil {
			return err
		}
		if operation.Existed {
			if err := ensureSafeParent(materializer.filesRoot, target); err != nil {
				return err
			}
			backup := filepath.Join(transactionPath, operation.Backup)
			restoreCopy := filepath.Join(
				transactionPath,
				fmt.Sprintf("restore-%06d", index),
			)
			if err := copyRegularFile(backup, restoreCopy, -1, ""); err != nil {
				return err
			}
			if err := replaceMaterializedFile(restoreCopy, target); err != nil {
				return err
			}
			continue
		}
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
		if err := os.Remove(target); err != nil {
			return err
		}
		if err := syncDirectoryDurable(filepath.Dir(target)); err != nil {
			return err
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
	if journal.Version != materializerJournalVersion ||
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
		if operation.Existed && operation.Backup == "" {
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
	hasher := sha256.New()
	written, err := io.Copy(io.MultiWriter(destination, hasher), io.LimitReader(reader, expectedSize+1))
	if err != nil {
		return err
	}
	actualHash := "sha256:" + hex.EncodeToString(hasher.Sum(nil))
	if written != expectedSize || actualHash != expectedHash {
		return ErrStateCorrupt
	}
	return nil
}

func copyRegularFile(
	source string,
	destination string,
	maxSize int64,
	expectedHash string,
) error {
	sourceFile, err := os.Open(source)
	if err != nil {
		return err
	}
	info, err := sourceFile.Stat()
	if err != nil || !info.Mode().IsRegular() {
		_ = sourceFile.Close()
		return errors.Join(ErrUnsafeFilePath, err)
	}
	if maxSize < 0 {
		maxSize = info.Size()
	}
	err = copyReaderVerified(
		sourceFile,
		destination,
		min(info.Size(), maxSize),
		hashOrComputed(expectedHash, source),
	)
	closeErr := sourceFile.Close()
	return errors.Join(err, closeErr)
}

func hashOrComputed(expected string, source string) string {
	if expected != "" {
		return expected
	}
	file, err := os.Open(source)
	if err != nil {
		return ""
	}
	defer file.Close()
	hasher := sha256.New()
	if _, err := io.Copy(hasher, file); err != nil {
		return ""
	}
	return "sha256:" + hex.EncodeToString(hasher.Sum(nil))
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
