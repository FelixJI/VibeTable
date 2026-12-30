// Package filehistory owns the authoritative document topology and immutable
// revision tree. File bytes and tree roots are committed through objectrepo.
package filehistory

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"path"
	"reflect"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/vibetable/vibetable/sidecar/internal/auditledger"
	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
	"github.com/vibetable/vibetable/sidecar/internal/protocolv2"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

const (
	rootFormatVersion = 3
	contractVersion   = "2.0"

	// A FileHistory root is part of the snapshot bundle closure. Keep its
	// aggregate entry limits aligned with the bundle's 10,000-entry ceiling,
	// while bounding a single pathological ancestor walk more tightly.
	MaxRootDocuments      = 10_000
	MaxRootRevisions      = 10_000
	MaxRevisionChainDepth = 4_096
)

var (
	ErrDocumentNotFound       = errors.New("filehistory.document_not_found")
	ErrRevisionNotFound       = errors.New("filehistory.revision_not_found")
	ErrRevisionConflict       = errors.New("filehistory.revision_conflict")
	ErrEffectiveRevisionStale = errors.New(
		"filehistory.effective_revision_stale",
	)
	ErrNotLeaf              = errors.New("filehistory.revision_not_leaf")
	ErrHeadRecoveryUnproven = errors.New(
		"filehistory.head_recovery_unproven",
	)
	ErrDocumentDeleted = errors.New("filehistory.document_deleted")
	ErrPathInvalid     = errors.New("filehistory.path_invalid")
	ErrPathConflict    = errors.New("filehistory.path_conflict")
	ErrPathStale       = errors.New("filehistory.path_stale")
	ErrStateCorrupt    = errors.New("filehistory.state_corrupt")
	ErrResourceLimit   = errors.New("filehistory.resource_limit")
	errNoOp            = errors.New("filehistory.no_op")
)

type RevisionKind string

const (
	RevisionAutosave RevisionKind = "autosave"
	RevisionFormal   RevisionKind = "formal"
	RevisionRestore  RevisionKind = "restore"
)

type Revision struct {
	ContractVersion        string       `json:"contractVersion"`
	RevisionID             string       `json:"revisionId"`
	DocumentID             string       `json:"documentId"`
	ParentRevisionID       *string      `json:"parentRevisionId"`
	RestoredFromRevisionID *string      `json:"restoredFromRevisionId"`
	Kind                   RevisionKind `json:"kind"`
	RevisionOrdinal        uint64       `json:"revisionOrdinal"`
	// LocalSequence is allocated by a provisional writer before a revision
	// enters the canonical tree. It remains immutable after acceptance so a
	// replicated candidate keeps its original device-local identity.
	LocalSequence *uint64             `json:"localSequence,omitempty"`
	FormalVersion *uint64             `json:"formalVersion"`
	ObjectID      objectrepo.ObjectID `json:"objectId"`
	ContentHash   string              `json:"contentHash"`
	Size          int64               `json:"size"`
	MimeType      string              `json:"mimeType"`
	CreatedAt     time.Time           `json:"createdAt"`
	CreatedBy     string              `json:"createdBy"`
	DeviceID      string              `json:"deviceId"`
	Comment       *string             `json:"comment"`
}

func (revision Revision) VersionLabel() string {
	if revision.FormalVersion == nil {
		return ""
	}
	return fmt.Sprintf("V%d", *revision.FormalVersion)
}

type DocumentStatus string

const (
	DocumentActive  DocumentStatus = "active"
	DocumentDeleted DocumentStatus = "deleted"
)

type Document struct {
	ContractVersion     string         `json:"contractVersion"`
	WorkspaceID         string         `json:"workspaceId"`
	DocumentID          string         `json:"documentId"`
	RelativePath        string         `json:"relativePath"`
	Status              DocumentStatus `json:"status"`
	TopologyRevision    uint64         `json:"topologyRevision"`
	EffectiveRevisionID string         `json:"effectiveRevisionId"`
	NextRevisionOrdinal uint64         `json:"nextRevisionOrdinal"`
	NextFormalVersion   uint64         `json:"nextFormalVersion"`
	Revisions           []Revision     `json:"revisions"`
}

type SaveRequest struct {
	// CreateOnly reserves a new identity. Explicit imports also require an empty disk slot.
	CreateOnly                bool
	Token                     writecoordinator.Token
	DocumentID                string
	Path                      string
	ParentRevisionID          string
	ExpectedEffectiveRevision *string
	Kind                      RevisionKind
	// Provisional records a durable local candidate without consuming either
	// the document's canonical revision ordinal or its formal Vn.
	Provisional bool
	Content     []byte
	MimeType    string
	CreatedBy   string
	DeviceID    string
	Comment     string
}

type SaveResult struct {
	Document         Document
	Revision         Revision
	Root             objectrepo.ManifestID
	MutationRevision uint64
	NoOp             bool
}

// DiffPair holds read handles for two immutable revisions selected under the
// same file-history read lock. Object identities remain private to the
// repository boundary; callers materialize only the returned byte streams.
type DiffPair struct {
	DocumentID         string
	HistoricalRevision Revision
	EffectiveRevision  Revision
	HistoricalContent  io.ReadCloser
	EffectiveContent   io.ReadCloser
}

func (pair DiffPair) Close() error {
	var err error
	if pair.HistoricalContent != nil {
		err = errors.Join(err, pair.HistoricalContent.Close())
	}
	if pair.EffectiveContent != nil {
		err = errors.Join(err, pair.EffectiveContent.Close())
	}
	return err
}

// AcceptProvisionalRequest selects one provisional leaf for canonical
// acceptance. The service accepts its complete provisional ancestor closure
// in deterministic parent-first order, preserving every unselected branch.
type AcceptProvisionalRequest struct {
	Token               writecoordinator.Token
	DocumentID          string
	CandidateRevisionID string
}

type RestoreRequest struct {
	Token                     writecoordinator.Token
	DocumentID                string
	TargetRevisionID          string
	ExpectedEffectiveRevision *string
	CreatedBy                 string
	DeviceID                  string
	Comment                   string
}

type MutationResult struct {
	Document         Document
	Root             objectrepo.ManifestID
	MutationRevision uint64
	NoOp             bool
}

// StagedSnapshotRestore is an immutable candidate publication. Creating it
// commits only repository objects/manifests; the authoritative head and the
// materialized files remain untouched until an offline restore installer
// publishes NextHead.
type StagedSnapshotRestore struct {
	PreviousHead CurrentHead
	NextHead     CurrentHead
	Documents    []Document
	Audit        auditledger.Envelope
}

type SnapshotRestoreDiff struct {
	FoldersToCreate       []string
	FoldersToRemove       []string
	EffectivePointerPaths []string
	AddedAfterSnapshot    []string
}

type rootPayload struct {
	FormatVersion int        `json:"formatVersion"`
	WorkspaceID   string     `json:"workspaceId"`
	Documents     []Document `json:"documents"`
	Folders       []string   `json:"folders,omitempty"`
}

type Option func(*Service)

func WithClock(clock func() time.Time) Option {
	return func(service *Service) {
		if clock != nil {
			service.now = clock
		}
	}
}

func WithIDGenerator(generator func() (string, error)) Option {
	return func(service *Service) {
		if generator != nil {
			service.newID = generator
		}
	}
}

func WithHeadStore(store HeadStore) Option {
	return func(service *Service) {
		if store != nil {
			service.headStore = store
		}
	}
}

func WithMaterializer(materializer *Materializer) Option {
	return func(service *Service) {
		service.materializer = materializer
	}
}

// WithAuditLedger preserves the source used before an upgrade or replica
// recovery. The outbox alone is insufficient: replicas restore the ledger
// prefix and head, not the drained outbox.
func WithAuditLedger(ledger *auditledger.Ledger) Option {
	return func(service *Service) { service.auditLedger = ledger }
}

func (service *Service) headAuditSource(workspaceID string) string {
	// Older workspaces with only table conflicts advanced the head under
	// this epoch. Continue it for all publications, including ordinary saves.
	legacy := "conflict:" + workspaceID
	if service.auditLedger != nil && service.auditLedger.HasSource(legacy) {
		return legacy
	}
	return "filehistory:" + workspaceID
}

type Service struct {
	auditLedger  *auditledger.Ledger
	repository   objectrepo.Repository
	coordinator  *writecoordinator.WorkspaceWriteCoordinator
	now          func() time.Time
	newID        func() (string, error)
	headStore    HeadStore
	materializer *Materializer

	mu                   sync.RWMutex
	documents            map[string]Document
	folders              []string
	folderPreview        *folderBatch
	root                 objectrepo.ManifestID
	headRevision         uint64
	headMutationRevision uint64
	headSessionEpoch     uint64
	headFenceEpoch       uint64
	headClaimID          string

	claimModeMu       sync.RWMutex
	provisionalClaims map[string]struct{}
}

func New(
	repository objectrepo.Repository,
	coordinator *writecoordinator.WorkspaceWriteCoordinator,
	options ...Option,
) (*Service, error) {
	if repository == nil || coordinator == nil {
		return nil, errors.New("filehistory.dependencies_required")
	}
	service := &Service{
		repository:        repository,
		coordinator:       coordinator,
		now:               func() time.Time { return time.Now().UTC() },
		newID:             randomRevisionID,
		headStore:         newMemoryHeadStore(),
		documents:         map[string]Document{},
		provisionalClaims: map[string]struct{}{},
	}
	for _, option := range options {
		option(service)
	}
	token, _ := coordinator.Current()
	if !validUUID(token.WorkspaceID) {
		return nil, errors.New("filehistory.workspace_id_invalid")
	}
	return service, nil
}

// ConfigureClaimMode binds a lease claim to the revision allocation policy.
// The claim ID is the narrow seam shared with ReplicaSync: every Save carrying
// that token automatically uses provisional identity until the claim is
// replaced, including watcher and import paths that do not know about leases.
func (service *Service) ConfigureClaimMode(
	claimID string,
	provisional bool,
) error {
	if service == nil || strings.TrimSpace(claimID) == "" {
		return errors.New("filehistory.claim_mode_invalid")
	}
	service.claimModeMu.Lock()
	defer service.claimModeMu.Unlock()
	if provisional {
		service.provisionalClaims[claimID] = struct{}{}
	} else {
		delete(service.provisionalClaims, claimID)
	}
	return nil
}

func (service *Service) isProvisionalClaim(claimID string) bool {
	service.claimModeMu.RLock()
	defer service.claimModeMu.RUnlock()
	_, found := service.provisionalClaims[claimID]
	return found
}

func Open(
	ctx context.Context,
	repository objectrepo.Repository,
	coordinator *writecoordinator.WorkspaceWriteCoordinator,
	root objectrepo.ManifestID,
	options ...Option,
) (*Service, error) {
	service, err := New(repository, coordinator, options...)
	if err != nil {
		return nil, err
	}
	record, err := repository.GetManifest(ctx, root)
	if err != nil {
		return nil, err
	}
	if record.Labels["type"] != "filehistory-root" {
		return nil, ErrStateCorrupt
	}
	var payload rootPayload
	if err := decodeStrict(record.Payload, &payload); err != nil {
		return nil, errors.Join(ErrStateCorrupt, err)
	}
	token, counters := coordinator.Current()
	if !supportedRootFormat(payload.FormatVersion) ||
		payload.WorkspaceID != token.WorkspaceID {
		return nil, ErrStateCorrupt
	}
	if err := validateRootVersion(payload); err != nil {
		return nil, errors.Join(ErrStateCorrupt, err)
	}
	if err := validateRootResourceLimits(payload); err != nil {
		return nil, errors.Join(ErrStateCorrupt, err)
	}
	documents := make(map[string]Document, len(payload.Documents))
	for _, document := range payload.Documents {
		if document.WorkspaceID != token.WorkspaceID {
			return nil, ErrStateCorrupt
		}
		if err := validateDocument(document); err != nil {
			return nil, errors.Join(ErrStateCorrupt, err)
		}
		if _, exists := documents[document.DocumentID]; exists {
			return nil, ErrStateCorrupt
		}
		documents[document.DocumentID] = cloneDocument(document)
	}
	if err := validatePaths(documents); err != nil {
		return nil, errors.Join(ErrStateCorrupt, err)
	}
	if err := validateLocalSequences(documents); err != nil {
		return nil, errors.Join(ErrStateCorrupt, err)
	}
	roots := reachableObjects(documents)
	report, err := repository.Verify(ctx, roots)
	if err != nil {
		return nil, err
	}
	if !report.Valid {
		return nil, ErrStateCorrupt
	}
	if err := verifyRevisionObjects(
		ctx, repository, documents,
	); err != nil {
		return nil, err
	}
	service.documents = documents
	service.folders = payload.Folders
	service.root = root
	head, found, err := service.headStore.Load(ctx, token.WorkspaceID)
	if err != nil {
		return nil, err
	}
	if found {
		if head.Root != root {
			return nil, ErrHeadConflict
		}
		service.installHeadLocked(head)
	} else {
		if counters.MutationRevision == 0 {
			return nil, ErrStateCorrupt
		}
		nextHead := CurrentHead{
			WorkspaceID:      token.WorkspaceID,
			Root:             root,
			Revision:         1,
			MutationRevision: counters.MutationRevision,
			SessionEpoch:     token.SessionEpoch,
			FenceEpoch:       token.FenceEpoch,
			ClaimID:          token.ClaimID,
		}
		head, err = service.headStore.CompareAndSwap(
			ctx,
			CurrentHead{WorkspaceID: token.WorkspaceID},
			nextHead,
		)
		if err != nil {
			return nil, err
		}
		service.installHeadLocked(head)
	}
	return service, nil
}

func OpenCurrent(
	ctx context.Context,
	repository objectrepo.Repository,
	coordinator *writecoordinator.WorkspaceWriteCoordinator,
	headStore HeadStore,
	options ...Option,
) (*Service, error) {
	return openCurrent(
		ctx, repository, coordinator, headStore, false, options...,
	)
}

// OpenCurrentForPreparedRecovery opens the last committed head while an exact
// prepared mutation is being rolled forward. It is intentionally separate
// from OpenCurrent so normal callers continue to fail closed on an unproven
// pending write.
func OpenCurrentForPreparedRecovery(
	ctx context.Context,
	repository objectrepo.Repository,
	coordinator *writecoordinator.WorkspaceWriteCoordinator,
	headStore HeadStore,
	options ...Option,
) (*Service, error) {
	return openCurrent(
		ctx, repository, coordinator, headStore, true, options...,
	)
}

func openCurrent(
	ctx context.Context,
	repository objectrepo.Repository,
	coordinator *writecoordinator.WorkspaceWriteCoordinator,
	headStore HeadStore,
	allowPrepared bool,
	options ...Option,
) (*Service, error) {
	if repository == nil || coordinator == nil || headStore == nil {
		return nil, errors.New("filehistory.head_store_required")
	}
	recovery := coordinator.RecoveryState()
	if !validUUID(recovery.Token.WorkspaceID) {
		return nil, errors.New("filehistory.workspace_id_invalid")
	}
	head, found, err := headStore.Load(ctx, recovery.Token.WorkspaceID)
	if err != nil {
		return nil, err
	}
	var materializer *Materializer
	probe, err := New(repository, coordinator, options...)
	if err != nil {
		return nil, err
	}
	materializer = probe.materializer
	if materializer != nil {
		if err := materializer.Recover(head, found); err != nil {
			return nil, err
		}
	}
	if recovery.PendingMutationRevision != 0 {
		headProvesPrepared := found &&
			head.MutationRevision == recovery.PendingMutationRevision &&
			head.WorkspaceID == recovery.Token.WorkspaceID &&
			head.SessionEpoch == recovery.Token.SessionEpoch &&
			head.FenceEpoch == recovery.Token.FenceEpoch &&
			head.ClaimID == recovery.Token.ClaimID
		if !headProvesPrepared && !allowPrepared {
			return nil, fmt.Errorf(
				"%w: mutationRevision=%d",
				errors.Join(
					ErrHeadRecoveryUnproven,
					writecoordinator.ErrRecoveryRequired,
				),
				recovery.PendingMutationRevision,
			)
		}
		if headProvesPrepared {
			if err := coordinator.ResolvePreparedMutation(
				ctx,
				recovery.Token,
				recovery.PendingMutationRevision,
				true,
			); err != nil {
				return nil, err
			}
		}
		// Do not resolve an older head when allowPrepared is true. The caller
		// must replay the exact prepared intent through the coordinator.
	}
	options = append(options, WithHeadStore(headStore))
	if !found {
		return New(repository, coordinator, options...)
	}
	if head.Root == "" {
		service, err := New(repository, coordinator, options...)
		if err != nil {
			return nil, err
		}
		service.installHeadLocked(head)
		return service, nil
	}
	return Open(
		ctx,
		repository,
		coordinator,
		head.Root,
		options...,
	)
}

func (service *Service) Save(
	ctx context.Context,
	request SaveRequest,
) (SaveResult, error) {
	mode := reconcileFiles
	if request.CreateOnly {
		mode = importNewFile
	}
	return service.save(ctx, request, publicationFiles{mode: mode})
}

func (service *Service) save(
	ctx context.Context,
	request SaveRequest,
	files publicationFiles,
) (SaveResult, error) {
	if err := validateSaveRequest(request); err != nil {
		return SaveResult{}, errors.New("filehistory.save_invalid")
	}
	provisional := request.Provisional ||
		service.isProvisionalClaim(request.Token.ClaimID)
	var result SaveResult
	stage := func(next map[string]Document, intent writecoordinator.WriteIntent) ([]objectrepo.ObjectInput, error) {
		var stageErr error
		result, stageErr = service.stageSave(next, request, provisional, intent)
		if stageErr != nil {
			return nil, stageErr
		}
		return []objectrepo.ObjectInput{{Name: "content", Content: request.Content}}, nil
	}
	head, err := service.publishSaves(ctx, request.Token, files, stage)
	if err == errNoOp {
		return result, nil
	}
	if err != nil {
		return SaveResult{}, err
	}
	result.Root = head.Root
	result.MutationRevision = head.MutationRevision
	return result, nil
}

// Keep the prospective documents private until both head publication and
// the coordinator's durable mutation have completed.
func (service *Service) publishSaves(
	ctx context.Context, token writecoordinator.Token, files publicationFiles,
	stage func(map[string]Document, writecoordinator.WriteIntent) ([]objectrepo.ObjectInput, error),
) (CurrentHead, error) {
	var pendingDocuments map[string]Document
	var pendingHead CurrentHead
	var stateLocked bool
	receipt, err := service.coordinator.Write(ctx, token, func(ctx context.Context, intent writecoordinator.WriteIntent) error {
		service.mu.Lock()
		stateLocked = true
		next := cloneDocuments(service.documents)
		objects, err := stage(next, intent)
		if err != nil {
			return err
		}
		head, err := service.commitTopology(ctx, intent, next, service.folders, objects, files)
		if err != nil {
			return err
		}
		pendingDocuments, pendingHead = next, head
		return nil
	})
	if stateLocked {
		defer service.mu.Unlock()
	}
	if err != nil {
		return CurrentHead{}, err
	}
	service.documents = pendingDocuments
	service.installHeadLocked(pendingHead)
	if service.materializer != nil {
		_ = service.materializer.Finalize(receipt.MutationRevision)
	}
	return pendingHead, nil
}

func (service *Service) stageSave(
	next map[string]Document, request SaveRequest, provisional bool, intent writecoordinator.WriteIntent,
) (SaveResult, error) {
	document, exists := next[request.DocumentID]
	if request.CreateOnly && exists {
		return SaveResult{}, ErrPathConflict
	}
	if !exists {
		normalized, err := normalizePath(request.Path)
		if err != nil {
			return SaveResult{}, err
		}
		if request.ParentRevisionID != "" {
			return SaveResult{}, ErrRevisionNotFound
		}
		document = Document{
			ContractVersion:     contractVersion,
			WorkspaceID:         request.Token.WorkspaceID,
			DocumentID:          request.DocumentID,
			RelativePath:        normalized,
			Status:              DocumentActive,
			TopologyRevision:    1,
			NextRevisionOrdinal: 1,
			NextFormalVersion:   1,
			Revisions:           []Revision{},
		}
	} else {
		if document.Status == DocumentDeleted {
			return SaveResult{}, ErrDocumentDeleted
		}
		if err := requireExpected(document, request.ExpectedEffectiveRevision); err != nil {
			return SaveResult{}, err
		}
		if request.Path != "" {
			requestKey, keyErr := windowsPathKey(request.Path)
			if keyErr != nil {
				return SaveResult{}, keyErr
			}
			documentKey, keyErr := windowsPathKey(
				document.RelativePath,
			)
			if keyErr != nil {
				return SaveResult{}, keyErr
			}
			if requestKey != documentKey {
				return SaveResult{}, ErrPathConflict
			}
		}
	}
	if err := pathAvailable(
		next, document.DocumentID, document.RelativePath,
	); err != nil {
		return SaveResult{}, err
	}

	parentID := request.ParentRevisionID
	if exists && parentID == "" {
		parentID = document.EffectiveRevisionID
	}
	var parent *Revision
	if parentID != "" {
		found := revisionByID(document, parentID)
		if found == nil {
			return SaveResult{}, ErrRevisionNotFound
		}
		parent = found
	}
	contentID := contentObjectID(request.Content)
	if parent != nil &&
		parent.RevisionID == document.EffectiveRevisionID &&
		parent.ContentHash == contentHash(request.Content) &&
		request.Kind == RevisionAutosave {
		return SaveResult{
			Document:         cloneDocument(document),
			Revision:         *cloneRevision(parent),
			Root:             service.root,
			MutationRevision: intent.MutationRevision - 1,
			NoOp:             true,
		}, errNoOp
	}

	revisionID, err := service.newID()
	if err != nil || !validUUID(revisionID) {
		if err == nil {
			err = errors.New("invalid revision id")
		}
		return SaveResult{}, fmt.Errorf("create file revision id: %w", err)
	}
	if revisionByID(document, revisionID) != nil {
		return SaveResult{}, errors.New("filehistory.revision_id_conflict")
	}
	revision := Revision{
		ContractVersion: contractVersion,
		RevisionID:      revisionID,
		DocumentID:      document.DocumentID,
		Kind:            request.Kind,
		ObjectID:        contentID,
		ContentHash:     contentHash(request.Content),
		Size:            int64(len(request.Content)),
		MimeType:        request.MimeType,
		CreatedAt:       service.now().UTC(),
		CreatedBy:       request.CreatedBy,
		DeviceID:        request.DeviceID,
		Comment:         optionalString(request.Comment),
	}
	if provisional {
		localSequence, err := nextLocalSequence(next, request.DeviceID)
		if err != nil {
			return SaveResult{}, err
		}
		revision.LocalSequence = uint64Pointer(localSequence)
	} else {
		revision.RevisionOrdinal = document.NextRevisionOrdinal
		document.NextRevisionOrdinal++
	}
	if parent != nil {
		revision.ParentRevisionID = stringPointer(parent.RevisionID)
	}
	if request.Kind == RevisionFormal && !provisional {
		revision.FormalVersion = uint64Pointer(
			document.NextFormalVersion,
		)
		document.NextFormalVersion++
	}
	document.Revisions = append(document.Revisions, revision)
	document.EffectiveRevisionID = revision.RevisionID
	next[document.DocumentID] = document
	return SaveResult{Document: cloneDocument(document), Revision: revision}, nil
}

// AcceptProvisional serially assigns canonical ordinals (and Vn for
// formal/restore revisions) to one candidate's complete provisional ancestor
// chain. Revision IDs, local sequences, object references and parent links are
// never rewritten; competing leaves remain durable and discoverable.
func (service *Service) AcceptProvisional(
	ctx context.Context,
	request AcceptProvisionalRequest,
) (MutationResult, error) {
	if !validUUID(request.DocumentID) ||
		!validUUID(request.CandidateRevisionID) {
		return MutationResult{}, errors.New(
			"filehistory.provisional_accept_invalid",
		)
	}
	return service.mutateDocument(
		ctx,
		request.Token,
		request.DocumentID,
		nil,
		false,
		publicationFiles{mode: reconcileFiles},
		func(document *Document, _ map[string]Document) (bool, error) {
			return acceptProvisionalCandidate(
				document, request.CandidateRevisionID,
			)
		},
	)
}

// AcceptPublishedProvisional canonicalizes every effective provisional branch
// covered by one verified publication. A publication may finish after newer
// local saves have advanced the live root; in that case only the immutable
// prefix present in the published root is accepted and the newer tail remains
// provisional.
func (service *Service) AcceptPublishedProvisional(
	ctx context.Context,
	token writecoordinator.Token,
	expectedRoot objectrepo.ManifestID,
) (MutationResult, error) {
	if expectedRoot == "" {
		return MutationResult{}, errors.New(
			"filehistory.provisional_root_invalid",
		)
	}
	published, _, err := loadDocumentsFromRoot(
		ctx,
		service.repository,
		token.WorkspaceID,
		expectedRoot,
	)
	if err != nil {
		return MutationResult{}, err
	}
	var (
		result           MutationResult
		pendingDocuments map[string]Document
		pendingHead      CurrentHead
		stateLocked      bool
	)
	receipt, err := service.coordinator.Write(
		ctx,
		token,
		func(ctx context.Context, intent writecoordinator.WriteIntent) error {
			service.mu.Lock()
			stateLocked = true
			next := cloneDocuments(service.documents)
			changed := false
			for documentID, publishedDocument := range published {
				document, exists := next[documentID]
				if !exists || !publishedDocumentCoveredByCurrent(
					publishedDocument,
					document,
				) {
					return errors.New(
						"filehistory.provisional_root_not_ancestor",
					)
				}
				effective := revisionByID(
					publishedDocument,
					publishedDocument.EffectiveRevisionID,
				)
				if effective == nil {
					return ErrStateCorrupt
				}
				if effective.RevisionOrdinal != 0 {
					continue
				}
				accepted, err := acceptProvisionalChain(
					&document,
					effective.RevisionID,
					false,
					false,
				)
				if err != nil {
					return err
				}
				if accepted {
					next[documentID] = document
					changed = true
				}
			}
			if !changed {
				result = MutationResult{
					Root:             service.root,
					MutationRevision: intent.MutationRevision - 1,
					NoOp:             true,
				}
				return errNoOp
			}
			head, err := service.commit(ctx, intent, next)
			if err != nil {
				return err
			}
			pendingDocuments = next
			pendingHead = head
			result = MutationResult{Root: head.Root}
			return nil
		},
	)
	if stateLocked {
		defer service.mu.Unlock()
	}
	if errors.Is(err, errNoOp) {
		return result, nil
	}
	if err != nil {
		return MutationResult{}, err
	}
	service.documents = pendingDocuments
	service.installHeadLocked(pendingHead)
	result.MutationRevision = receipt.MutationRevision
	if service.materializer != nil {
		_ = service.materializer.Finalize(receipt.MutationRevision)
	}
	return result, nil
}

func acceptProvisionalCandidate(
	document *Document,
	candidateRevisionID string,
) (bool, error) {
	return acceptProvisionalChain(
		document,
		candidateRevisionID,
		true,
		true,
	)
}

func acceptProvisionalChain(
	document *Document,
	candidateRevisionID string,
	requireLeaf bool,
	makeEffective bool,
) (bool, error) {
	candidate := revisionByID(*document, candidateRevisionID)
	if candidate == nil {
		return false, ErrRevisionNotFound
	}
	if requireLeaf && !isLeaf(*document, candidate.RevisionID) {
		return false, ErrNotLeaf
	}
	if candidate.RevisionOrdinal != 0 {
		return false, nil
	}

	indices := make(map[string]int, len(document.Revisions))
	for index := range document.Revisions {
		indices[document.Revisions[index].RevisionID] = index
	}
	chain := make([]int, 0, MaxRevisionChainDepth)
	current := candidate.RevisionID
	for current != "" {
		index, exists := indices[current]
		if !exists {
			return false, ErrStateCorrupt
		}
		revision := document.Revisions[index]
		if revision.RevisionOrdinal != 0 {
			break
		}
		if revision.LocalSequence == nil ||
			*revision.LocalSequence == 0 {
			return false, ErrStateCorrupt
		}
		if len(chain) == MaxRevisionChainDepth {
			return false, errors.Join(
				ErrStateCorrupt, ErrResourceLimit,
			)
		}
		chain = append(chain, index)
		if revision.ParentRevisionID == nil {
			break
		}
		current = *revision.ParentRevisionID
	}
	if len(chain) == 0 {
		return false, ErrStateCorrupt
	}
	for left, right := 0, len(chain)-1; left < right; left, right =
		left+1, right-1 {
		chain[left], chain[right] = chain[right], chain[left]
	}
	for _, index := range chain {
		if document.NextRevisionOrdinal == math.MaxUint64 {
			return false, errors.Join(
				ErrResourceLimit,
				errors.New("filehistory.revision_ordinal_exhausted"),
			)
		}
		revision := &document.Revisions[index]
		revision.RevisionOrdinal = document.NextRevisionOrdinal
		document.NextRevisionOrdinal++
		if revision.Kind != RevisionAutosave {
			if document.NextFormalVersion == math.MaxUint64 {
				return false, errors.Join(
					ErrResourceLimit,
					errors.New("filehistory.formal_version_exhausted"),
				)
			}
			revision.FormalVersion = uint64Pointer(
				document.NextFormalVersion,
			)
			document.NextFormalVersion++
		}
	}
	if makeEffective {
		document.EffectiveRevisionID = candidate.RevisionID
	}
	return true, nil
}

func publishedDocumentCoveredByCurrent(
	published Document,
	current Document,
) bool {
	for _, publishedRevision := range published.Revisions {
		currentRevision := revisionByID(
			current,
			publishedRevision.RevisionID,
		)
		if currentRevision == nil ||
			!publishedRevisionMatchesCurrent(
				publishedRevision,
				*currentRevision,
			) {
			return false
		}
	}
	return revisionByID(
		current,
		published.EffectiveRevisionID,
	) != nil
}

func publishedRevisionMatchesCurrent(
	published Revision,
	current Revision,
) bool {
	if published.RevisionOrdinal == 0 &&
		current.RevisionOrdinal != 0 {
		current.RevisionOrdinal = 0
		current.FormalVersion = nil
	}
	return reflect.DeepEqual(published, current)
}

func (service *Service) Restore(
	ctx context.Context,
	request RestoreRequest,
) (SaveResult, error) {
	if !validUUID(request.DocumentID) ||
		!validUUID(request.TargetRevisionID) ||
		(request.ExpectedEffectiveRevision != nil &&
			!validUUID(*request.ExpectedEffectiveRevision)) ||
		strings.TrimSpace(request.CreatedBy) == "" ||
		!validUUID(request.DeviceID) {
		return SaveResult{}, errors.New("filehistory.restore_invalid")
	}
	provisional := service.isProvisionalClaim(request.Token.ClaimID)
	var (
		result           SaveResult
		pendingDocuments map[string]Document
		pendingHead      CurrentHead
		stateLocked      bool
	)
	receipt, err := service.coordinator.Write(
		ctx,
		request.Token,
		func(ctx context.Context, intent writecoordinator.WriteIntent) error {
			service.mu.Lock()
			stateLocked = true

			next := cloneDocuments(service.documents)
			document, exists := next[request.DocumentID]
			if !exists {
				return ErrDocumentNotFound
			}
			if document.Status == DocumentDeleted {
				return ErrDocumentDeleted
			}
			if err := requireExpected(document, request.ExpectedEffectiveRevision); err != nil {
				return err
			}
			target := revisionByID(document, request.TargetRevisionID)
			if target == nil {
				return ErrRevisionNotFound
			}
			parent := revisionByID(document, document.EffectiveRevisionID)
			if parent == nil {
				return ErrStateCorrupt
			}
			revisionID, err := service.newID()
			if err != nil || !validUUID(revisionID) {
				if err == nil {
					err = errors.New("invalid revision id")
				}
				return fmt.Errorf("create restore revision id: %w", err)
			}
			if revisionByID(document, revisionID) != nil {
				return errors.New("filehistory.revision_id_conflict")
			}
			revision := Revision{
				ContractVersion:        contractVersion,
				RevisionID:             revisionID,
				DocumentID:             document.DocumentID,
				ParentRevisionID:       stringPointer(parent.RevisionID),
				RestoredFromRevisionID: stringPointer(target.RevisionID),
				Kind:                   RevisionRestore,
				ObjectID:               target.ObjectID,
				ContentHash:            target.ContentHash,
				Size:                   target.Size,
				MimeType:               target.MimeType,
				CreatedAt:              service.now().UTC(),
				CreatedBy:              request.CreatedBy,
				DeviceID:               request.DeviceID,
				Comment:                optionalString(request.Comment),
			}
			if provisional {
				localSequence, err := nextLocalSequence(next, request.DeviceID)
				if err != nil {
					return err
				}
				revision.LocalSequence = uint64Pointer(localSequence)
			} else {
				revision.RevisionOrdinal = document.NextRevisionOrdinal
				revision.FormalVersion = uint64Pointer(
					document.NextFormalVersion,
				)
				document.NextRevisionOrdinal++
				document.NextFormalVersion++
			}
			document.Revisions = append(document.Revisions, revision)
			document.EffectiveRevisionID = revision.RevisionID
			next[document.DocumentID] = document
			head, err := service.commit(ctx, intent, next)
			if err != nil {
				return err
			}
			pendingDocuments = next
			pendingHead = head
			result = SaveResult{
				Document: cloneDocument(document),
				Revision: revision,
				Root:     head.Root,
			}
			return nil
		},
	)
	if stateLocked {
		defer service.mu.Unlock()
	}
	if err != nil {
		return SaveResult{}, err
	}
	service.documents = pendingDocuments
	service.installHeadLocked(pendingHead)
	result.MutationRevision = receipt.MutationRevision
	if service.materializer != nil {
		_ = service.materializer.Finalize(receipt.MutationRevision)
	}
	return result, nil
}

func (service *Service) ActivateLeaf(
	ctx context.Context,
	token writecoordinator.Token,
	documentID string,
	revisionID string,
	expectedEffective *string,
) (MutationResult, error) {
	if !validUUID(documentID) || !validUUID(revisionID) {
		return MutationResult{}, ErrRevisionNotFound
	}
	return service.mutateDocument(
		ctx, token, documentID, expectedEffective, false, publicationFiles{mode: reconcileFiles},
		func(document *Document, _ map[string]Document) (bool, error) {
			if revisionByID(*document, revisionID) == nil {
				return false, ErrRevisionNotFound
			}
			if !isLeaf(*document, revisionID) {
				return false, ErrNotLeaf
			}
			if document.EffectiveRevisionID == revisionID {
				return false, nil
			}
			document.EffectiveRevisionID = revisionID
			return true, nil
		},
	)
}

func (service *Service) Rename(
	ctx context.Context,
	token writecoordinator.Token,
	documentID string,
	newPath string,
	expectedEffective *string,
) (MutationResult, error) {
	return service.rename(ctx, token, documentID, newPath, expectedEffective, publicationFiles{mode: reconcileFiles})
}

func (service *Service) rename(
	ctx context.Context,
	token writecoordinator.Token,
	documentID string,
	newPath string,
	expectedEffective *string,
	files publicationFiles,
) (MutationResult, error) {
	if !validUUID(documentID) {
		return MutationResult{}, ErrDocumentNotFound
	}
	normalized, err := normalizePath(newPath)
	if err != nil {
		return MutationResult{}, err
	}
	return service.mutateDocument(
		ctx, token, documentID, expectedEffective, false, files,
		func(document *Document, documents map[string]Document) (bool, error) {
			if files.observed != nil && document.RelativePath != files.observed.source.ExpectedPath {
				return false, ErrPathStale
			}
			if document.RelativePath == normalized {
				return false, nil
			}
			if err := pathAvailable(documents, document.DocumentID, normalized); err != nil {
				return false, err
			}
			document.RelativePath = normalized
			document.TopologyRevision++
			return true, nil
		},
	)
}

func (service *Service) Delete(
	ctx context.Context,
	token writecoordinator.Token,
	documentID string,
	expectedEffective *string,
	expectedPath ...string,
) (MutationResult, error) {
	return service.deleteDocument(ctx, token, documentID, expectedEffective, reconcileFiles, expectedPath...)
}

// ConfirmMissing records an observed absence. Unlike Delete, this cannot
// authorize removal of a file that appeared after the user's observation.
func (service *Service) ConfirmMissing(
	ctx context.Context,
	token writecoordinator.Token,
	documentID string,
	expectedEffective *string,
	expectedPath string,
) (MutationResult, error) {
	return service.deleteDocument(ctx, token, documentID, expectedEffective, confirmMissing, expectedPath)
}

func (service *Service) deleteDocument(
	ctx context.Context,
	token writecoordinator.Token,
	documentID string,
	expectedEffective *string,
	mode materializationMode,
	expectedPath ...string,
) (MutationResult, error) {
	if !validUUID(documentID) {
		return MutationResult{}, ErrDocumentNotFound
	}
	if len(expectedPath) > 1 {
		return MutationResult{}, ErrPathInvalid
	}
	hasExpectedPath := len(expectedPath) == 1
	var boundPath string
	if hasExpectedPath {
		var err error
		boundPath, err = normalizePath(expectedPath[0])
		if err != nil {
			return MutationResult{}, err
		}
	}
	return service.mutateDocument(
		ctx, token, documentID, expectedEffective, true, publicationFiles{mode: mode, missingPath: boundPath},
		func(document *Document, _ map[string]Document) (bool, error) {
			if hasExpectedPath && document.RelativePath != boundPath {
				return false, ErrPathStale
			}
			if document.Status == DocumentDeleted {
				return false, nil
			}
			document.Status = DocumentDeleted
			document.TopologyRevision++
			return true, nil
		},
	)
}

func (service *Service) Inspect(documentID string) (Document, error) {
	service.mu.RLock()
	defer service.mu.RUnlock()
	document, exists := service.documents[documentID]
	if !exists {
		return Document{}, ErrDocumentNotFound
	}
	return cloneDocument(document), nil
}

// HasActiveDocument checks identity only, without loading or copying revisions.
func (service *Service) HasActiveDocument(workspaceID, documentID string) bool {
	service.mu.RLock()
	defer service.mu.RUnlock()
	document, ok := service.documents[documentID]
	return ok && document.WorkspaceID == workspaceID && document.Status == DocumentActive
}

// ValidateDocumentLink checks one active link target. Unlike OpenRevision,
// links cannot read tombstones. A nil selection follows the effective leaf;
// a pin never falls back to that leaf, even when its object cannot be read.
func (service *Service) ValidateDocumentLink(ctx context.Context, workspaceID, documentID string, revisionID *string, unchangedPin bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	service.mu.RLock()
	defer service.mu.RUnlock()
	if workspaceID != service.coordinatorWorkspaceID() {
		return ErrDocumentNotFound
	}
	return service.validateLinkTarget(ctx, service.documents[documentID], workspaceID, documentID, revisionID, unchangedPin)
}

func (service *Service) validateLinkTarget(ctx context.Context, document Document, workspaceID, documentID string, revisionID *string, unchangedPin bool) error {
	if document.DocumentID == "" || document.DocumentID != documentID || document.WorkspaceID != workspaceID {
		return ErrDocumentNotFound
	}
	if document.Status != DocumentActive {
		return ErrDocumentDeleted
	}
	target := document.EffectiveRevisionID
	if revisionID != nil {
		target = *revisionID
	}
	revision := revisionByID(document, target)
	if revision == nil || revision.DocumentID != documentID {
		return ErrRevisionNotFound
	}
	// A later rename must not invalidate a role edit on an existing pin.
	// Its original object is still verified below, regardless of current path.
	if revisionID != nil && !unchangedPin && !canPinRevision(document.RelativePath, revision.MimeType) {
		return errors.New("file_history.unsupported_revision_type")
	}
	reader, err := service.repository.Open(ctx, revision.ObjectID)
	if err != nil {
		return err
	}
	// Repository streams can fail after Open. Verify the selected immutable
	// object against its revision without materializing it or opening the leaf.
	verifyErr := copyAndVerifyContent(io.Discard, reader, revision.Size, revision.ContentHash)
	return errors.Join(verifyErr, reader.Close(), ctx.Err())
}

// Use the selected object's type, not the latest upload's. A format change
// can leave the original path intact. Following links remain valid locators.
var linkMediaTypes = map[string]string{
	".pdf":  "application/pdf",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".txt":  "text/plain", ".md": "text/markdown", ".json": "application/json", ".csv": "text/csv",
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
}

// SourceMediaType gives supported sources a stable format across desktop,
// watcher, upgrade, and replica ingestion regardless of the Windows registry.
func SourceMediaType(relativePath string) string {
	ext := strings.ToLower(path.Ext(relativePath))
	if known, ok := linkMediaTypes[ext]; ok {
		return known
	}
	if value := mime.TypeByExtension(ext); value != "" {
		return value
	}
	return "application/octet-stream"
}

func canPinRevision(relativePath, contentType string) bool {
	expected, supported := linkMediaTypes[strings.ToLower(path.Ext(relativePath))]
	actual, _, err := mime.ParseMediaType(contentType)
	return supported && err == nil && actual == expected
}

// OpenRevision exposes one immutable revision to derived consumers such as
// WorkspaceSearch. It keeps repository object identities private and permits
// historical reads for soft-deleted documents without changing the effective
// leaf or materialized file.
func (service *Service) OpenRevision(
	ctx context.Context,
	documentID string,
	revisionID string,
) (Revision, io.ReadCloser, error) {
	if !validUUID(documentID) || !validUUID(revisionID) {
		return Revision{}, nil, errors.New("file_history.request_invalid")
	}
	if err := ctx.Err(); err != nil {
		return Revision{}, nil, err
	}
	service.mu.RLock()
	defer service.mu.RUnlock()
	document, exists := service.documents[documentID]
	if !exists {
		return Revision{}, nil, ErrDocumentNotFound
	}
	if document.WorkspaceID != service.coordinatorWorkspaceID() {
		return Revision{}, nil, ErrStateCorrupt
	}
	for index := range document.Revisions {
		revision := &document.Revisions[index]
		if revision.DocumentID != documentID {
			return Revision{}, nil, ErrStateCorrupt
		}
		if revision.RevisionID != revisionID {
			continue
		}
		content, err := service.repository.Open(ctx, revision.ObjectID)
		if err != nil {
			return Revision{}, nil, err
		}
		return *cloneRevision(revision), content, nil
	}
	return Revision{}, nil, ErrRevisionNotFound
}

// OpenDiffPair validates the historical target and expected effective
// revision against one authoritative document snapshot, then opens both
// immutable objects before releasing the read lock.
func (service *Service) OpenDiffPair(
	ctx context.Context,
	documentID string,
	historicalRevisionID string,
	expectedEffectiveRevisionID string,
) (DiffPair, error) {
	return service.openPair(ctx, documentID, historicalRevisionID, expectedEffectiveRevisionID, true)
}

// OpenLinkedRevision retains the effective metadata for the post-read CAS,
// but only opens the requested immutable object, even when it is effective.
func (service *Service) OpenLinkedRevision(ctx context.Context, documentID, historicalRevisionID, expectedEffectiveRevisionID string) (DiffPair, error) {
	return service.openPair(ctx, documentID, historicalRevisionID, expectedEffectiveRevisionID, false)
}

func (service *Service) openPair(ctx context.Context, documentID, historicalRevisionID, expectedEffectiveRevisionID string, includeEffectiveContent bool) (DiffPair, error) {
	if !validUUID(documentID) ||
		!validUUID(historicalRevisionID) ||
		!validUUID(expectedEffectiveRevisionID) {
		return DiffPair{}, errors.New("file_history.request_invalid")
	}
	if err := ctx.Err(); err != nil {
		return DiffPair{}, err
	}

	service.mu.RLock()
	defer service.mu.RUnlock()
	document, exists := service.documents[documentID]
	if !exists {
		return DiffPair{}, ErrDocumentNotFound
	}
	if document.Status != DocumentActive {
		return DiffPair{}, ErrDocumentDeleted
	}
	if document.WorkspaceID != service.coordinatorWorkspaceID() {
		return DiffPair{}, ErrStateCorrupt
	}
	if document.EffectiveRevisionID != expectedEffectiveRevisionID {
		return DiffPair{}, ErrEffectiveRevisionStale
	}

	var historical, effective *Revision
	for index := range document.Revisions {
		revision := &document.Revisions[index]
		if revision.DocumentID != documentID {
			return DiffPair{}, ErrStateCorrupt
		}
		if revision.RevisionID == historicalRevisionID {
			historical = revision
		}
		if revision.RevisionID == expectedEffectiveRevisionID {
			effective = revision
		}
	}
	if historical == nil || effective == nil {
		return DiffPair{}, ErrRevisionNotFound
	}

	historicalContent, err := service.repository.Open(ctx, historical.ObjectID)
	if err != nil {
		return DiffPair{}, err
	}
	var effectiveContent io.ReadCloser
	if includeEffectiveContent {
		effectiveContent, err = service.repository.Open(ctx, effective.ObjectID)
		if err != nil {
			_ = historicalContent.Close()
			return DiffPair{}, err
		}
	}
	return DiffPair{
		DocumentID:         documentID,
		HistoricalRevision: *cloneRevision(historical),
		EffectiveRevision:  *cloneRevision(effective),
		HistoricalContent:  historicalContent,
		EffectiveContent:   effectiveContent,
	}, nil
}

// AssertDiffPair is the post-comparison CAS. It deliberately uses the same
// stable stale outcome as OpenDiffPair so callers never publish a result for
// a revision pair whose identity or immutable content changed.
func (service *Service) AssertDiffPair(
	documentID string,
	historicalRevisionID string,
	expectedHistoricalContentHash string,
	expectedEffectiveRevisionID string,
	expectedEffectiveContentHash string,
) error {
	if !validUUID(documentID) ||
		!validUUID(historicalRevisionID) ||
		!validContentHash(expectedHistoricalContentHash) ||
		!validUUID(expectedEffectiveRevisionID) ||
		!validContentHash(expectedEffectiveContentHash) {
		return errors.New("file_history.request_invalid")
	}
	service.mu.RLock()
	defer service.mu.RUnlock()
	document, exists := service.documents[documentID]
	if !exists {
		return ErrDocumentNotFound
	}
	if document.Status != DocumentActive {
		return ErrDocumentDeleted
	}
	if document.WorkspaceID != service.coordinatorWorkspaceID() {
		return ErrStateCorrupt
	}
	if document.EffectiveRevisionID != expectedEffectiveRevisionID {
		return ErrEffectiveRevisionStale
	}
	var historical, effective *Revision
	for index := range document.Revisions {
		revision := &document.Revisions[index]
		if revision.DocumentID != documentID {
			return ErrStateCorrupt
		}
		if revision.RevisionID == historicalRevisionID {
			historical = revision
		}
		if revision.RevisionID == expectedEffectiveRevisionID {
			effective = revision
		}
	}
	if historical == nil || effective == nil ||
		historical.ContentHash != expectedHistoricalContentHash ||
		effective.ContentHash != expectedEffectiveContentHash {
		return ErrEffectiveRevisionStale
	}
	return nil
}

func (service *Service) List() []Document {
	service.mu.RLock()
	defer service.mu.RUnlock()
	result := make([]Document, 0, len(service.documents))
	for _, document := range service.documents {
		result = append(result, cloneDocument(document))
	}
	sort.Slice(result, func(left, right int) bool {
		return result[left].DocumentID < result[right].DocumentID
	})
	return result
}

func (service *Service) Root() objectrepo.ManifestID {
	service.mu.RLock()
	defer service.mu.RUnlock()
	return service.root
}

// Head returns the published root and its workspace-wide revision together.
// Document topology revisions are independent and cannot identify this head.
func (service *Service) Head() (objectrepo.ManifestID, uint64) {
	service.mu.RLock()
	defer service.mu.RUnlock()
	return service.root, service.headRevision
}

// PreviewSnapshotRestore compares the immutable snapshot root with the
// current authoritative file-history projection without creating repository
// objects or changing the published head.
func (service *Service) PreviewSnapshotRestore(
	ctx context.Context,
	sourceRoot objectrepo.ManifestID,
) (SnapshotRestoreDiff, error) {
	source := map[string]Document{}
	var sourceFolders []string
	if sourceRoot != "" {
		var err error
		source, sourceFolders, err = loadDocumentsFromRoot(
			ctx,
			service.repository,
			service.coordinatorWorkspaceID(),
			sourceRoot,
		)
		if err != nil {
			return SnapshotRestoreDiff{}, err
		}
	}
	service.mu.RLock()
	current := cloneDocuments(service.documents)
	liveFolders := visibleFolderPaths(service.folders, current)
	service.mu.RUnlock()
	targetFolders := visibleFolderPaths(sourceFolders, source)
	result := SnapshotRestoreDiff{FoldersToCreate: missingFolderPaths(targetFolders, liveFolders), FoldersToRemove: missingFolderPaths(liveFolders, targetFolders)}
	for documentID, live := range current {
		target, exists := source[documentID]
		if !exists {
			if live.Status == DocumentActive {
				result.AddedAfterSnapshot = append(
					result.AddedAfterSnapshot,
					live.RelativePath,
				)
				result.EffectivePointerPaths = append(
					result.EffectivePointerPaths,
					live.RelativePath,
				)
			}
			continue
		}
		if live.Status != target.Status ||
			live.EffectiveRevisionID != target.EffectiveRevisionID ||
			live.RelativePath != target.RelativePath {
			path := live.RelativePath
			if path == "" {
				path = target.RelativePath
			}
			result.EffectivePointerPaths = append(
				result.EffectivePointerPaths,
				path,
			)
		}
		delete(source, documentID)
	}
	for _, target := range source {
		if target.Status == DocumentActive {
			result.EffectivePointerPaths = append(
				result.EffectivePointerPaths,
				target.RelativePath,
			)
		}
	}
	sort.Strings(result.EffectivePointerPaths)
	sort.Strings(result.AddedAfterSnapshot)
	return result, nil
}

func (service *Service) coordinatorWorkspaceID() string {
	token, _ := service.coordinator.Current()
	return token.WorkspaceID
}

func (service *Service) StageSnapshotRestore(
	ctx context.Context,
	intent writecoordinator.WriteIntent,
	sourceRoot objectrepo.ManifestID,
) (StagedSnapshotRestore, error) {
	if intent.Token.WorkspaceID == "" ||
		intent.MutationRevision == 0 {
		return StagedSnapshotRestore{}, ErrStateCorrupt
	}
	sourceDocuments := map[string]Document{}
	var sourceFolders []string
	if sourceRoot != "" {
		var err error
		sourceDocuments, sourceFolders, err = loadDocumentsFromRoot(
			ctx,
			service.repository,
			intent.Token.WorkspaceID,
			sourceRoot,
		)
		if err != nil {
			return StagedSnapshotRestore{}, err
		}
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	next := cloneDocuments(service.documents)
	for documentID, current := range next {
		source, exists := sourceDocuments[documentID]
		if !exists {
			if current.Status == DocumentActive {
				current.Status = DocumentDeleted
				current.TopologyRevision++
				next[documentID] = current
			}
			continue
		}
		merged, mergeErr := mergeSnapshotDocument(
			service,
			current,
			source,
			intent.Token.ClaimID,
		)
		if mergeErr != nil {
			return StagedSnapshotRestore{}, mergeErr
		}
		next[documentID] = merged
		delete(sourceDocuments, documentID)
	}
	for documentID, source := range sourceDocuments {
		restored, restoreErr := mergeSnapshotDocument(
			service,
			Document{},
			source,
			intent.Token.ClaimID,
		)
		if restoreErr != nil {
			return StagedSnapshotRestore{}, restoreErr
		}
		next[documentID] = restored
	}
	if err := validatePaths(next); err != nil {
		return StagedSnapshotRestore{}, err
	}
	// Separate valid branches may reuse a device sequence on different
	// documents, including a document that became a tombstone in this merge.
	if err := validateLocalSequences(next); err != nil {
		return StagedSnapshotRestore{}, err
	}
	documents := sortedDocuments(next)
	payload := rootPayload{
		FormatVersion: rootFormatVersion,
		WorkspaceID:   intent.Token.WorkspaceID,
		Documents:     documents,
		Folders:       sourceFolders,
	}
	if err := validateRootResourceLimits(payload); err != nil {
		return StagedSnapshotRestore{}, err
	}
	var root objectrepo.ManifestID
	if len(documents) != 0 || len(sourceFolders) != 0 {
		raw, err := encodeRootPayload(payload)
		if err != nil {
			return StagedSnapshotRestore{}, err
		}
		receipt, err := service.repository.Commit(
			ctx,
			objectrepo.CommitRequest{
				Authority: intent.Token.Authority(),
				Manifests: []objectrepo.ManifestInput{{
					Name: "filehistory-root",
					Labels: map[string]string{
						"type":        "filehistory-root",
						"workspaceId": intent.Token.WorkspaceID,
					},
					Payload: raw,
				}},
			},
		)
		if err != nil {
			return StagedSnapshotRestore{}, err
		}
		root = receipt.Manifests["filehistory-root"]
		if !receipt.Durable || root == "" {
			return StagedSnapshotRestore{},
				errors.New("filehistory.root_missing")
		}
	}
	previous := CurrentHead{
		WorkspaceID:      intent.Token.WorkspaceID,
		Root:             service.root,
		Revision:         service.headRevision,
		MutationRevision: service.headMutationRevision,
		SessionEpoch:     service.headSessionEpoch,
		FenceEpoch:       service.headFenceEpoch,
		ClaimID:          service.headClaimID,
	}
	nextHead := CurrentHead{
		WorkspaceID:      intent.Token.WorkspaceID,
		Root:             root,
		Revision:         previous.Revision + 1,
		MutationRevision: intent.MutationRevision,
		SessionEpoch:     intent.Token.SessionEpoch,
		FenceEpoch:       intent.Token.FenceEpoch,
		ClaimID:          intent.Token.ClaimID,
	}
	auditPayload, err := json.Marshal(map[string]any{
		"type":             "fileHistory.snapshotRestored",
		"workspaceId":      intent.Token.WorkspaceID,
		"mutationRevision": intent.MutationRevision,
		"previousRoot":     previous.Root,
		"root":             nextHead.Root,
		"headRevision":     nextHead.Revision,
		"documentCount":    len(next),
	})
	if err != nil {
		return StagedSnapshotRestore{}, err
	}
	envelope, err := auditledger.NewEnvelope(
		fmt.Sprintf(
			"filehistory-head:%s:%020d",
			intent.Token.WorkspaceID,
			nextHead.Revision,
		),
		service.headAuditSource(intent.Token.WorkspaceID),
		nextHead.Revision,
		fmt.Sprintf(
			"filehistory:%s:%d:%d:%s:%d",
			intent.Token.WorkspaceID,
			intent.Token.SessionEpoch,
			intent.Token.FenceEpoch,
			intent.Token.ClaimID,
			intent.MutationRevision,
		),
		auditPayload,
		service.now().UTC(),
	)
	if err != nil {
		return StagedSnapshotRestore{}, err
	}
	return StagedSnapshotRestore{
		PreviousHead: previous,
		NextHead:     nextHead,
		Documents:    documents,
		Audit:        envelope,
	}, nil
}

func mergeSnapshotDocument(
	service *Service,
	current Document,
	source Document,
	deviceID string,
) (Document, error) {
	hadCurrent := current.DocumentID != ""
	sourceRevision := revisionByID(source, source.EffectiveRevisionID)
	if (source.Status != DocumentActive &&
		source.Status != DocumentDeleted) ||
		sourceRevision == nil {
		return Document{}, ErrStateCorrupt
	}
	if current.DocumentID == "" {
		current = cloneDocument(source)
	} else {
		if current.DocumentID != source.DocumentID ||
			current.WorkspaceID != source.WorkspaceID {
			return Document{}, ErrStateCorrupt
		}
		known := make(map[string]int, len(current.Revisions))
		for index, revision := range current.Revisions {
			known[revision.RevisionID] = index
		}
		for _, revision := range source.Revisions {
			if index, ok := known[revision.RevisionID]; ok {
				// A published offline revision may have acquired its canonical
				// numbers since the snapshot. Never roll those numbers back.
				existing := current.Revisions[index]
				if publishedRevisionMatchesCurrent(revision, existing) {
					continue
				}
				if !publishedRevisionMatchesCurrent(existing, revision) {
					return Document{}, ErrStateCorrupt
				}
				current.Revisions[index] = *cloneRevision(&revision)
				continue
			}
			current.Revisions = append(current.Revisions, *cloneRevision(&revision))
		}
		// The next restore revision must follow both histories, even for an
		// active document brought forward from a newer replica.
		current.TopologyRevision = max(current.TopologyRevision, source.TopologyRevision)
		current.NextRevisionOrdinal = max(current.NextRevisionOrdinal, source.NextRevisionOrdinal)
		current.NextFormalVersion = max(current.NextFormalVersion, source.NextFormalVersion)
	}
	if source.Status == DocumentDeleted {
		if current.DocumentID != source.DocumentID ||
			current.WorkspaceID != source.WorkspaceID {
			return Document{}, ErrStateCorrupt
		}
		if !hadCurrent {
			if err := validateDocument(current); err != nil {
				return Document{}, err
			}
			return current, nil
		}
		current.RelativePath = source.RelativePath
		current.Status = DocumentDeleted
		parent := current.EffectiveRevisionID
		revisionID, err := service.newID()
		if err != nil {
			return Document{}, err
		}
		formalVersion := current.NextFormalVersion
		restoredFrom := sourceRevision.RevisionID
		tombstone := Revision{
			ContractVersion:        contractVersion,
			RevisionID:             revisionID,
			DocumentID:             current.DocumentID,
			ParentRevisionID:       optionalString(parent),
			RestoredFromRevisionID: &restoredFrom,
			Kind:                   RevisionRestore,
			RevisionOrdinal:        current.NextRevisionOrdinal,
			FormalVersion:          &formalVersion,
			ObjectID:               sourceRevision.ObjectID,
			ContentHash:            sourceRevision.ContentHash,
			Size:                   sourceRevision.Size,
			MimeType:               sourceRevision.MimeType,
			CreatedAt:              service.now().UTC(),
			CreatedBy:              "snapshot-restore",
			DeviceID:               deviceID,
		}
		current.TopologyRevision++
		current.EffectiveRevisionID = revisionID
		current.NextRevisionOrdinal++
		current.NextFormalVersion++
		current.Revisions = append(current.Revisions, tombstone)
		if err := validateDocument(current); err != nil {
			return Document{}, err
		}
		return current, nil
	}
	parent := current.EffectiveRevisionID
	revisionID, err := service.newID()
	if err != nil {
		return Document{}, err
	}
	formalVersion := current.NextFormalVersion
	restoredFrom := sourceRevision.RevisionID
	restore := Revision{
		ContractVersion:        contractVersion,
		RevisionID:             revisionID,
		DocumentID:             current.DocumentID,
		ParentRevisionID:       optionalString(parent),
		RestoredFromRevisionID: &restoredFrom,
		Kind:                   RevisionRestore,
		RevisionOrdinal:        current.NextRevisionOrdinal,
		FormalVersion:          &formalVersion,
		ObjectID:               sourceRevision.ObjectID,
		ContentHash:            sourceRevision.ContentHash,
		Size:                   sourceRevision.Size,
		MimeType:               sourceRevision.MimeType,
		CreatedAt:              service.now().UTC(),
		CreatedBy:              "snapshot-restore",
		DeviceID:               deviceID,
	}
	current.RelativePath = source.RelativePath
	current.Status = DocumentActive
	current.TopologyRevision++
	current.EffectiveRevisionID = revisionID
	current.NextRevisionOrdinal++
	current.NextFormalVersion++
	current.Revisions = append(current.Revisions, restore)
	if err := validateDocument(current); err != nil {
		return Document{}, err
	}
	return current, nil
}

func loadDocumentsFromRoot(
	ctx context.Context,
	repository objectrepo.Repository,
	workspaceID string,
	root objectrepo.ManifestID,
) (map[string]Document, []string, error) {
	record, err := repository.GetManifest(ctx, root)
	if err != nil {
		return nil, nil, err
	}
	if record.Labels["type"] != "filehistory-root" {
		return nil, nil, ErrStateCorrupt
	}
	var payload rootPayload
	if err := decodeStrict(record.Payload, &payload); err != nil ||
		!supportedRootFormat(payload.FormatVersion) ||
		payload.WorkspaceID != workspaceID {
		return nil, nil, errors.Join(ErrStateCorrupt, err)
	}
	if err := validateRootVersion(payload); err != nil {
		return nil, nil, errors.Join(ErrStateCorrupt, err)
	}
	if err := validateRootResourceLimits(payload); err != nil {
		return nil, nil, errors.Join(ErrStateCorrupt, err)
	}
	documents := make(map[string]Document, len(payload.Documents))
	for _, document := range payload.Documents {
		if document.WorkspaceID != workspaceID ||
			validateDocument(document) != nil {
			return nil, nil, ErrStateCorrupt
		}
		if _, exists := documents[document.DocumentID]; exists {
			return nil, nil, ErrStateCorrupt
		}
		documents[document.DocumentID] = cloneDocument(document)
	}
	if err := validatePaths(documents); err != nil {
		return nil, nil, errors.Join(ErrStateCorrupt, err)
	}
	if err := validateLocalSequences(documents); err != nil {
		return nil, nil, errors.Join(ErrStateCorrupt, err)
	}
	report, err := repository.Verify(ctx, reachableObjects(documents))
	if err != nil {
		return nil, nil, err
	}
	if !report.Valid {
		return nil, nil, ErrStateCorrupt
	}
	if err := verifyRevisionObjects(ctx, repository, documents); err != nil {
		return nil, nil, err
	}
	return documents, payload.Folders, nil
}

func (service *Service) mutateDocument(
	ctx context.Context,
	token writecoordinator.Token,
	documentID string,
	expectedEffective *string,
	allowDeleted bool,
	files publicationFiles,
	mutate func(*Document, map[string]Document) (bool, error),
) (MutationResult, error) {
	if !validUUID(documentID) ||
		(expectedEffective != nil &&
			!validUUID(*expectedEffective)) {
		return MutationResult{}, ErrRevisionConflict
	}
	var (
		result           MutationResult
		pendingDocuments map[string]Document
		pendingHead      CurrentHead
		stateLocked      bool
	)
	receipt, err := service.coordinator.Write(
		ctx,
		token,
		func(ctx context.Context, intent writecoordinator.WriteIntent) error {
			service.mu.Lock()
			stateLocked = true
			next := cloneDocuments(service.documents)
			document, exists := next[documentID]
			if !exists {
				return ErrDocumentNotFound
			}
			if document.Status == DocumentDeleted && !allowDeleted {
				return ErrDocumentDeleted
			}
			if err := requireExpected(document, expectedEffective); err != nil {
				return err
			}
			changed, err := mutate(&document, next)
			if err != nil {
				return err
			}
			if !changed {
				result = MutationResult{
					Document:         cloneDocument(document),
					Root:             service.root,
					MutationRevision: intent.MutationRevision - 1,
					NoOp:             true,
				}
				return errNoOp
			}
			if !isLeaf(document, document.EffectiveRevisionID) {
				return ErrNotLeaf
			}
			next[documentID] = document
			head, err := service.commitTopology(
				ctx, intent, next, service.folders, nil, files,
			)
			if err != nil {
				return err
			}
			pendingDocuments = next
			pendingHead = head
			result = MutationResult{
				Document: cloneDocument(document), Root: head.Root,
			}
			return nil
		},
	)
	if stateLocked {
		defer service.mu.Unlock()
	}
	if errors.Is(err, errNoOp) {
		return result, nil
	}
	if err != nil {
		return MutationResult{}, err
	}
	service.documents = pendingDocuments
	service.installHeadLocked(pendingHead)
	result.MutationRevision = receipt.MutationRevision
	if service.materializer != nil {
		_ = service.materializer.Finalize(receipt.MutationRevision)
	}
	return result, nil
}

func (service *Service) commit(
	ctx context.Context,
	intent writecoordinator.WriteIntent,
	documents map[string]Document,
) (CurrentHead, error) {
	return service.commitTopology(ctx, intent, documents, service.folders, nil, publicationFiles{mode: reconcileFiles})
}

type materializationMode int

const (
	reconcileFiles materializationMode = iota
	moveFiles
	importNewFile
	observeFile
	confirmMissing
	confirmObserved
	createDirectories
)

type publicationFiles struct {
	mode        materializationMode
	observed    *FileObservation
	missingPath string
	batch       *folderBatch
}

func (service *Service) commitTopology(
	ctx context.Context,
	intent writecoordinator.WriteIntent,
	documents map[string]Document,
	folders []string,
	objects []objectrepo.ObjectInput,
	files publicationFiles,
) (CurrentHead, error) {
	if files.mode == confirmMissing {
		if err := service.materializer.verifyMissing(files.missingPath); err != nil {
			return CurrentHead{}, err
		}
	}
	if files.mode == confirmObserved {
		if files.observed == nil || service.materializer == nil {
			return CurrentHead{}, ErrStateCorrupt
		}
		if source := files.observed.source; source.DocumentID != "" {
			if _, err := checkedMoveSource(service.documents, map[string]bool{}, source); err != nil {
				return CurrentHead{}, err
			}
		}
	}
	authority := intent.Token.Authority()
	if err := validatePaths(documents); err != nil {
		return CurrentHead{}, err
	}
	for _, document := range documents {
		if document.WorkspaceID != authority.WorkspaceID {
			return CurrentHead{}, ErrStateCorrupt
		}
		if err := validateDocument(document); err != nil {
			return CurrentHead{}, err
		}
	}
	if err := validateLocalSequences(documents); err != nil {
		return CurrentHead{}, err
	}
	payload := rootPayload{
		FormatVersion: rootFormatVersion,
		WorkspaceID:   authority.WorkspaceID,
		Documents:     sortedDocuments(documents),
		Folders:       folders,
	}
	if err := validateRootResourceLimits(payload); err != nil {
		return CurrentHead{}, err
	}
	raw, err := encodeRootPayload(payload)
	if err != nil {
		return CurrentHead{}, fmt.Errorf(
			"encode file history root: %w", err,
		)
	}
	request := objectrepo.CommitRequest{
		Authority: authority,
		Objects:   objects,
		Manifests: []objectrepo.ManifestInput{{
			Name: "filehistory-root",
			Labels: map[string]string{
				"type":        "filehistory-root",
				"workspaceId": authority.WorkspaceID,
			},
			Payload: raw,
		}},
	}
	if err := ctx.Err(); err != nil {
		return CurrentHead{}, err
	}
	receipt, err := service.repository.Commit(ctx, request)
	if err != nil {
		return CurrentHead{}, err
	}
	if !receipt.Durable ||
		receipt.WorkspaceID != authority.WorkspaceID ||
		receipt.FenceEpoch != authority.FenceEpoch ||
		receipt.ClaimID != authority.ClaimID {
		return CurrentHead{}, errors.New(
			"filehistory.repository_receipt_invalid",
		)
	}
	root, exists := receipt.Manifests["filehistory-root"]
	if !exists || root == "" {
		return CurrentHead{}, errors.New("filehistory.root_missing")
	}
	for _, object := range objects {
		expected := contentObjectID(object.Content)
		if receipt.Objects[object.Name] != expected {
			return CurrentHead{}, errors.New(
				"filehistory.content_receipt_invalid",
			)
		}
	}
	expectedHead := CurrentHead{
		WorkspaceID:      authority.WorkspaceID,
		Root:             service.root,
		Revision:         service.headRevision,
		MutationRevision: service.headMutationRevision,
		SessionEpoch:     service.headSessionEpoch,
		FenceEpoch:       service.headFenceEpoch,
		ClaimID:          service.headClaimID,
	}
	nextHead := CurrentHead{
		WorkspaceID:      authority.WorkspaceID,
		Root:             root,
		Revision:         service.headRevision + 1,
		MutationRevision: intent.MutationRevision,
		SessionEpoch:     intent.Token.SessionEpoch,
		FenceEpoch:       intent.Token.FenceEpoch,
		ClaimID:          intent.Token.ClaimID,
	}
	auditPayload, err := json.Marshal(map[string]any{
		"type":             "fileHistory.headPublished",
		"workspaceId":      authority.WorkspaceID,
		"mutationRevision": intent.MutationRevision,
		"previousRoot":     expectedHead.Root,
		"root":             nextHead.Root,
		"headRevision":     nextHead.Revision,
		"documentCount":    len(documents),
	})
	if err != nil {
		return CurrentHead{}, err
	}
	envelope, err := auditledger.NewEnvelope(
		fmt.Sprintf(
			"filehistory-head:%s:%020d",
			authority.WorkspaceID,
			nextHead.Revision,
		),
		service.headAuditSource(authority.WorkspaceID),
		nextHead.Revision,
		fmt.Sprintf(
			"filehistory:%s:%d:%d:%s:%d",
			authority.WorkspaceID,
			intent.Token.SessionEpoch,
			intent.Token.FenceEpoch,
			intent.Token.ClaimID,
			intent.MutationRevision,
		),
		auditPayload,
		service.now().UTC(),
	)
	if err != nil {
		return CurrentHead{}, err
	}
	if m := service.materializer; m != nil {
		switch files.mode {
		case createDirectories:
			err = m.checkNoJournal()
		case moveFiles:
			err = m.prepareMoves(ctx, intent, service.documents, documents)
		case importNewFile:
			err = m.prepareImport(ctx, intent, service.documents, documents)
		case confirmObserved:
			err = m.prepareObserved(ctx, intent, service.documents, documents, files.observed)
		case reconcileFiles, observeFile, confirmMissing:
			err = m.prepareLeaves(ctx, intent, service.documents, documents, files.mode)
		default:
			return CurrentHead{}, ErrStateCorrupt
		}
		if err != nil {
			return CurrentHead{}, err
		}
	}
	rollback := func(cause error) (CurrentHead, error) {
		if err := service.materializer.Rollback(intent.MutationRevision); err != nil {
			return CurrentHead{}, errors.Join(cause, err)
		}
		return CurrentHead{}, cause
	}
	var operationReceipt protocolv2.OperationReceipt
	builder, requested := operationReceiptBuilder(ctx)
	store, supportsReceipts := service.headStore.(OperationReceiptHeadStore)
	if requested {
		if !supportsReceipts {
			return rollback(errors.New("filehistory.operation_receipt_store_required"))
		}
		var receiptErr error
		operationReceipt, receiptErr = builder(Publication{
			Head:      nextHead,
			Documents: sortedDocuments(documents),
		})
		if receiptErr != nil {
			return rollback(receiptErr)
		}
	}
	// A repair or the receipt builder can outlive the original observation.
	if files.mode == confirmMissing {
		if err := service.materializer.verifyMissing(files.missingPath); err != nil {
			return rollback(err)
		}
	}
	if files.observed != nil {
		if err := files.observed.verifyPublication(service.materializer); err != nil {
			return rollback(err)
		}
	}
	// An observation has no working-file writes to undo. The repository may
	// already contain objects, but they are unreachable until the head CAS.
	if files.mode == observeFile {
		if err := ctx.Err(); err != nil {
			return CurrentHead{}, err
		}
	}
	// Delay directory creation until validation, durable manifest storage and
	// receipt construction have succeeded. No file operations are staged.
	if files.mode == createDirectories {
		if err := files.batch.materialize(ctx, service.materializer); err != nil {
			return CurrentHead{}, err
		}
	}
	var head CurrentHead
	if requested {
		head, err = store.CompareAndSwapWithAuditAndReceipt(
			ctx,
			expectedHead,
			nextHead,
			envelope,
			operationReceipt,
		)
	} else if audited, ok := service.headStore.(AuditedHeadStore); ok {
		head, err = audited.CompareAndSwapWithAudit(
			ctx, expectedHead, nextHead, envelope,
		)
	} else {
		head, err = service.headStore.CompareAndSwap(
			ctx, expectedHead, nextHead,
		)
	}
	if err != nil {
		return rollback(err)
	}
	if head.WorkspaceID != authority.WorkspaceID ||
		head.Root != root ||
		head != nextHead {
		return CurrentHead{}, ErrHeadConflict
	}
	return head, nil
}

func (service *Service) installHeadLocked(head CurrentHead) {
	service.root = head.Root
	service.headRevision = head.Revision
	service.headMutationRevision = head.MutationRevision
	service.headSessionEpoch = head.SessionEpoch
	service.headFenceEpoch = head.FenceEpoch
	service.headClaimID = head.ClaimID
}

func requireExpected(document Document, expected *string) error {
	if expected != nil && *expected != document.EffectiveRevisionID {
		return ErrRevisionConflict
	}
	return nil
}

func normalizePath(value string) (string, error) {
	if value == "" ||
		strings.Contains(value, "\\") ||
		strings.Contains(value, "\x00") ||
		strings.Contains(value, ":") ||
		strings.HasPrefix(value, "/") {
		return "", ErrPathInvalid
	}
	normalized := path.Clean(value)
	if normalized == "." ||
		normalized == ".." ||
		strings.HasPrefix(normalized, "../") ||
		normalized != value {
		return "", ErrPathInvalid
	}
	for _, component := range strings.Split(normalized, "/") {
		if !validWindowsPathComponent(component) {
			return "", ErrPathInvalid
		}
	}
	return normalized, nil
}

func validWindowsPathComponent(component string) bool {
	if component == "" ||
		strings.HasSuffix(component, ".") ||
		strings.HasSuffix(component, " ") {
		return false
	}
	for _, character := range component {
		if character < 32 || strings.ContainsRune(`<>:"|?*`, character) {
			return false
		}
	}
	device := component
	if separator := strings.IndexByte(device, '.'); separator >= 0 {
		device = device[:separator]
	}
	device = strings.ToUpper(strings.TrimRight(device, " "))
	switch device {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return false
	}
	if len(device) == 4 &&
		(device[:3] == "COM" || device[:3] == "LPT") &&
		device[3] >= '1' && device[3] <= '9' {
		return false
	}
	if len(device) == 5 &&
		(device[:3] == "COM" || device[:3] == "LPT") &&
		(device[3:] == "¹" || device[3:] == "²" || device[3:] == "³") {
		return false
	}
	return true
}

func windowsPathKey(value string) (string, error) {
	normalized, err := normalizePath(value)
	if err != nil {
		return "", err
	}
	components := strings.Split(normalized, "/")
	for index := range components {
		components[index] = strings.ToUpper(components[index])
	}
	return strings.Join(components, "/"), nil
}

func pathAvailable(
	documents map[string]Document,
	documentID string,
	candidate string,
) error {
	candidateKey, err := windowsPathKey(candidate)
	if err != nil {
		return err
	}
	for id, document := range documents {
		documentKey, keyErr := windowsPathKey(document.RelativePath)
		if keyErr != nil {
			return keyErr
		}
		if id != documentID && documentKey == candidateKey {
			return ErrPathConflict
		}
	}
	return nil
}

func validatePaths(documents map[string]Document) error {
	seen := map[string]string{}
	for id, document := range documents {
		key, err := windowsPathKey(document.RelativePath)
		if err != nil {
			return ErrPathInvalid
		}
		if other, exists := seen[key]; exists &&
			other != id {
			return ErrPathConflict
		}
		seen[key] = id
	}
	return nil
}

func supportedRootFormat(version int) bool {
	return version == rootFormatVersion
}

func validateRootVersion(root rootPayload) error {
	if !supportedRootFormat(root.FormatVersion) {
		return ErrStateCorrupt
	}
	return nil
}

func nextLocalSequence(
	documents map[string]Document,
	deviceID string,
) (uint64, error) {
	var maximum uint64
	for _, document := range documents {
		for _, revision := range document.Revisions {
			if revision.DeviceID == deviceID &&
				revision.LocalSequence != nil &&
				*revision.LocalSequence > maximum {
				maximum = *revision.LocalSequence
			}
		}
	}
	if maximum == math.MaxUint64 {
		return 0, errors.Join(
			ErrResourceLimit,
			errors.New("filehistory.local_sequence_exhausted"),
		)
	}
	return maximum + 1, nil
}

func validateLocalSequences(documents map[string]Document) error {
	type localIdentity struct {
		deviceID string
		sequence uint64
	}
	seen := make(map[localIdentity]string)
	for _, document := range documents {
		for _, revision := range document.Revisions {
			if revision.LocalSequence == nil {
				continue
			}
			identity := localIdentity{
				deviceID: revision.DeviceID,
				sequence: *revision.LocalSequence,
			}
			if previous, exists := seen[identity]; exists &&
				previous != revision.RevisionID {
				return ErrStateCorrupt
			}
			seen[identity] = revision.RevisionID
		}
	}
	return nil
}

func validateDocument(document Document) error {
	if document.ContractVersion != contractVersion ||
		!validUUID(document.WorkspaceID) ||
		!validUUID(document.DocumentID) ||
		(document.Status != DocumentActive &&
			document.Status != DocumentDeleted) ||
		document.TopologyRevision == 0 ||
		len(document.Revisions) == 0 ||
		document.NextRevisionOrdinal == 0 ||
		document.NextFormalVersion == 0 {
		return ErrStateCorrupt
	}
	if len(document.Revisions) > MaxRootRevisions {
		return errors.Join(ErrStateCorrupt, ErrResourceLimit)
	}
	revisions := map[string]Revision{}
	children := map[string]int{}
	sequences := map[uint64]struct{}{}
	formalVersions := map[uint64]struct{}{}
	var maxSequence uint64
	var maxFormal uint64
	roots := 0
	for _, revision := range document.Revisions {
		if revision.ContractVersion != contractVersion ||
			!validUUID(revision.RevisionID) ||
			revision.DocumentID != document.DocumentID ||
			revision.ObjectID == "" ||
			!validContentHash(revision.ContentHash) ||
			revision.ObjectID != objectIDFromHash(revision.ContentHash) ||
			revision.Size < 0 ||
			!validMimeType(revision.MimeType) ||
			revision.CreatedAt.IsZero() ||
			strings.TrimSpace(revision.CreatedBy) == "" ||
			!validUUID(revision.DeviceID) ||
			(revision.Kind != RevisionAutosave &&
				revision.Kind != RevisionFormal &&
				revision.Kind != RevisionRestore) {
			return ErrStateCorrupt
		}
		provisional := revision.RevisionOrdinal == 0
		if (provisional && revision.LocalSequence == nil) ||
			(revision.LocalSequence != nil &&
				*revision.LocalSequence == 0) {
			return ErrStateCorrupt
		}
		if _, exists := revisions[revision.RevisionID]; exists {
			return ErrStateCorrupt
		}
		if !provisional {
			if _, exists := sequences[revision.RevisionOrdinal]; exists {
				return ErrStateCorrupt
			}
			sequences[revision.RevisionOrdinal] = struct{}{}
		}
		if revision.Kind == RevisionAutosave &&
			revision.FormalVersion != nil {
			return ErrStateCorrupt
		}
		if !provisional &&
			revision.Kind != RevisionAutosave &&
			(revision.FormalVersion == nil ||
				*revision.FormalVersion == 0) {
			return ErrStateCorrupt
		}
		if provisional && revision.FormalVersion != nil {
			return ErrStateCorrupt
		}
		if revision.FormalVersion != nil {
			formalVersion := *revision.FormalVersion
			if _, exists := formalVersions[formalVersion]; exists {
				return ErrStateCorrupt
			}
			formalVersions[formalVersion] = struct{}{}
		}
		if revision.ParentRevisionID == nil {
			roots++
		}
		revisions[revision.RevisionID] = revision
		if !provisional && revision.RevisionOrdinal > maxSequence {
			maxSequence = revision.RevisionOrdinal
		}
		if revision.FormalVersion != nil &&
			*revision.FormalVersion > maxFormal {
			maxFormal = *revision.FormalVersion
		}
	}
	for _, revision := range document.Revisions {
		if revision.ParentRevisionID != nil {
			if _, exists := revisions[*revision.ParentRevisionID]; !exists ||
				*revision.ParentRevisionID == revision.RevisionID {
				return ErrStateCorrupt
			}
			children[*revision.ParentRevisionID]++
		}
		if revision.RestoredFromRevisionID != nil {
			if revision.Kind != RevisionRestore {
				return ErrStateCorrupt
			}
			if _, exists := revisions[*revision.RestoredFromRevisionID]; !exists {
				return ErrStateCorrupt
			}
			if *revision.RestoredFromRevisionID == revision.RevisionID {
				return ErrStateCorrupt
			}
		} else if revision.Kind == RevisionRestore {
			return ErrStateCorrupt
		}
		if revision.ParentRevisionID != nil {
			parent := revisions[*revision.ParentRevisionID]
			if parent.CreatedAt.After(revision.CreatedAt) {
				return ErrStateCorrupt
			}
			if revision.RevisionOrdinal != 0 &&
				(parent.RevisionOrdinal == 0 ||
					parent.RevisionOrdinal >= revision.RevisionOrdinal) {
				return ErrStateCorrupt
			}
			if parent.DeviceID == revision.DeviceID &&
				parent.LocalSequence != nil &&
				revision.LocalSequence != nil &&
				*parent.LocalSequence >= *revision.LocalSequence {
				return ErrStateCorrupt
			}
		}
	}
	if roots != 1 ||
		maxSequence != uint64(len(sequences)) ||
		maxFormal != uint64(len(formalVersions)) {
		return ErrStateCorrupt
	}
	if err := validateRevisionAncestry(revisions); err != nil {
		return err
	}
	if _, exists := revisions[document.EffectiveRevisionID]; !exists ||
		children[document.EffectiveRevisionID] != 0 ||
		document.NextRevisionOrdinal != maxSequence+1 ||
		document.NextFormalVersion != maxFormal+1 {
		return ErrStateCorrupt
	}
	return nil
}

// validateRevisionAncestry proves every parent chain exactly once. The
// previous implementation restarted at every revision and was quadratic for
// a long valid chain. The tri-state walk below memoizes completed depths, so
// both cycle detection and depth enforcement are O(number of revisions).
func validateRevisionAncestry(revisions map[string]Revision) error {
	const (
		revisionUnvisited uint8 = iota
		revisionVisiting
		revisionValidated
	)
	states := make(map[string]uint8, len(revisions))
	depths := make(map[string]int, len(revisions))
	stack := make([]string, 0, min(len(revisions), MaxRevisionChainDepth))
	for revisionID := range revisions {
		if states[revisionID] == revisionValidated {
			continue
		}
		stack = stack[:0]
		current := revisionID
		baseDepth := 0
	walk:
		for {
			switch states[current] {
			case revisionVisiting:
				return ErrStateCorrupt
			case revisionValidated:
				baseDepth = depths[current]
				break walk
			}
			states[current] = revisionVisiting
			stack = append(stack, current)
			parent := revisions[current].ParentRevisionID
			if parent == nil {
				break walk
			}
			current = *parent
		}
		for index := len(stack) - 1; index >= 0; index-- {
			baseDepth++
			if baseDepth > MaxRevisionChainDepth {
				return errors.Join(ErrStateCorrupt, ErrResourceLimit)
			}
			current = stack[index]
			depths[current] = baseDepth
			states[current] = revisionValidated
		}
	}
	return nil
}

func revisionByID(document Document, revisionID string) *Revision {
	for index := range document.Revisions {
		if document.Revisions[index].RevisionID == revisionID {
			return &document.Revisions[index]
		}
	}
	return nil
}

func isLeaf(document Document, revisionID string) bool {
	if revisionByID(document, revisionID) == nil {
		return false
	}
	for _, revision := range document.Revisions {
		if revision.ParentRevisionID != nil &&
			*revision.ParentRevisionID == revisionID {
			return false
		}
	}
	return true
}

func sortedDocuments(documents map[string]Document) []Document {
	result := make([]Document, 0, len(documents))
	for _, document := range documents {
		result = append(result, cloneDocument(document))
	}
	sort.Slice(result, func(left, right int) bool {
		return result[left].DocumentID < result[right].DocumentID
	})
	return result
}

func reachableObjects(documents map[string]Document) []objectrepo.ObjectID {
	unique := map[objectrepo.ObjectID]struct{}{}
	for _, document := range documents {
		for _, revision := range document.Revisions {
			unique[revision.ObjectID] = struct{}{}
		}
	}
	result := make([]objectrepo.ObjectID, 0, len(unique))
	for id := range unique {
		result = append(result, id)
	}
	sort.Slice(result, func(left, right int) bool {
		return result[left] < result[right]
	})
	return result
}

// rootPayloadCounter counts the exact encoded length without retaining any
// of the encoded bytes.
type rootPayloadCounter struct{ total int }

func (counter *rootPayloadCounter) Write(chunk []byte) (int, error) {
	counter.total += len(chunk)
	return len(chunk), nil
}

// encodeRootPayload preserves json.Marshal bytes while counting before
// allocating the output. The Go 1.27 bytes.Buffer encoder also requires
// 25% spare capacity after Flush.
func encodeRootPayload(payload rootPayload) ([]byte, error) {
	counter := &rootPayloadCounter{}
	if err := jsonv2.MarshalWrite(
		counter, payload, json.DefaultOptionsV1(),
	); err != nil {
		return nil, err
	}
	length := counter.total
	// Avoid overflowing the output capacity calculation.
	if length > (math.MaxInt-1)*4/5 {
		return nil, errors.New("filehistory.root_payload_too_large")
	}
	var buffer bytes.Buffer
	buffer.Grow(length + (length+3)/4)
	err := jsonv2.MarshalWrite(&buffer, payload, json.DefaultOptionsV1())
	return buffer.Bytes(), err
}

func cloneDocuments(source map[string]Document) map[string]Document {
	result := make(map[string]Document, len(source))
	for id, document := range source {
		result[id] = cloneDocument(document)
	}
	return result
}

func cloneDocument(document Document) Document {
	source := document.Revisions
	document.Revisions = make([]Revision, len(source))
	for index, revision := range source {
		document.Revisions[index] = *cloneRevision(&revision)
	}
	return document
}

func cloneRevision(revision *Revision) *Revision {
	if revision == nil {
		return nil
	}
	result := *revision
	if revision.ParentRevisionID != nil {
		result.ParentRevisionID = stringPointer(*revision.ParentRevisionID)
	}
	if revision.RestoredFromRevisionID != nil {
		result.RestoredFromRevisionID = stringPointer(*revision.RestoredFromRevisionID)
	}
	if revision.FormalVersion != nil {
		result.FormalVersion = uint64Pointer(*revision.FormalVersion)
	}
	if revision.LocalSequence != nil {
		result.LocalSequence = uint64Pointer(*revision.LocalSequence)
	}
	if revision.Comment != nil {
		result.Comment = stringPointer(*revision.Comment)
	}
	return &result
}

func contentObjectID(content []byte) objectrepo.ObjectID {
	sum := sha256.Sum256(content)
	return objectrepo.ObjectID("obj_" + hex.EncodeToString(sum[:]))
}

func contentHash(content []byte) string {
	sum := sha256.Sum256(content)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func objectIDFromHash(hash string) objectrepo.ObjectID {
	return objectrepo.ObjectID("obj_" + strings.TrimPrefix(hash, "sha256:"))
}

func randomRevisionID() (string, error) {
	return uuid.NewString(), nil
}

func stringPointer(value string) *string {
	return &value
}

func uint64Pointer(value uint64) *uint64 {
	return &value
}

func optionalString(value string) *string {
	if value == "" {
		return nil
	}
	return stringPointer(value)
}

func decodeStrict(raw []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		if err == nil {
			return errors.New("unexpected trailing JSON")
		}
		return err
	}
	return nil
}

func validateSaveRequest(request SaveRequest) error {
	if !validUUID(request.Token.WorkspaceID) ||
		!validUUID(request.DocumentID) ||
		(request.ParentRevisionID != "" &&
			!validUUID(request.ParentRevisionID)) ||
		(request.ExpectedEffectiveRevision != nil &&
			!validUUID(*request.ExpectedEffectiveRevision)) ||
		(request.Kind != RevisionAutosave &&
			request.Kind != RevisionFormal) ||
		!validMimeType(request.MimeType) ||
		strings.TrimSpace(request.CreatedBy) == "" ||
		!validUUID(request.DeviceID) {
		return errors.New("filehistory.save_invalid")
	}
	return nil
}

func verifyRevisionObjects(
	ctx context.Context,
	repository objectrepo.Repository,
	documents map[string]Document,
) error {
	type objectMetadata struct {
		hash string
		size int64
	}
	verified := map[objectrepo.ObjectID]objectMetadata{}
	for _, document := range documents {
		for _, revision := range document.Revisions {
			if metadata, found := verified[revision.ObjectID]; found {
				if metadata.hash != revision.ContentHash ||
					metadata.size != revision.Size {
					return ErrStateCorrupt
				}
				continue
			}
			reader, err := repository.Open(ctx, revision.ObjectID)
			if err != nil {
				return errors.Join(ErrStateCorrupt, err)
			}
			content, readErr := io.ReadAll(reader)
			closeErr := reader.Close()
			if err := errors.Join(readErr, closeErr); err != nil {
				return errors.Join(ErrStateCorrupt, err)
			}
			if int64(len(content)) != revision.Size ||
				contentHash(content) != revision.ContentHash {
				return ErrStateCorrupt
			}
			verified[revision.ObjectID] = objectMetadata{
				hash: revision.ContentHash,
				size: revision.Size,
			}
		}
	}
	return nil
}

func validUUID(value string) bool {
	parsed, err := uuid.Parse(value)
	return err == nil && parsed != uuid.Nil
}

func validMimeType(value string) bool {
	if strings.TrimSpace(value) == "" {
		return false
	}
	_, _, err := mime.ParseMediaType(value)
	return err == nil
}

func validContentHash(value string) bool {
	const prefix = "sha256:"
	if len(value) != len(prefix)+sha256.Size*2 ||
		!strings.HasPrefix(value, prefix) {
		return false
	}
	_, err := hex.DecodeString(value[len(prefix):])
	return err == nil
}
