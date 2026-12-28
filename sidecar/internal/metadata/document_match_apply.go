package metadata

import (
	"context"
	"errors"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

type DocumentMatchReceipt struct {
	ReceiptTrace
	Applied int `json:"applied"`
}

// The workspace business gate serializes this transaction with file writes.
// Consult the durable receipt before rechecking the preview: creating links
// invalidates the selection version of the very batch that just succeeded.
func (s *ContentService) ApplyDocumentMatches(ctx context.Context, request ApplyDocumentMatchesRequest) (DocumentMatchReceipt, error) {
	const method = "recordDocumentLink.applyMatches"
	if s.matchSource == nil || !request.valid() {
		return DocumentMatchReceipt{}, staleMatches()
	}
	key := request.IdempotencyKey
	requestHash, err := contentRequestHash(method, request)
	if err != nil {
		return DocumentMatchReceipt{}, err
	}
	receipt, err := executeIdempotent(s.store, ctx, key, requestHash, func(tx core.App) (DocumentMatchReceipt, []metadataChange, error) {
		changes, applyErr := s.applyMatches(ctx, tx, request)
		return DocumentMatchReceipt{ReceiptTrace: ReceiptTrace{Status: StatusApplied}, Applied: len(changes)}, changes, applyErr
	}, func(r *DocumentMatchReceipt, id string, events []string) {
		r.ChangeSetID, r.EmittedEvents = id, events
	}, func(r *DocumentMatchReceipt) { r.Status = StatusReplayed }, func() error { return contentBusinessReplay(ctx, method, key) })
	if err != nil && err != writecoordinator.ErrBusinessReplay {
		failure := writecoordinator.ClassifyPocketBaseTransactionError(ctx, s.store.app, err)
		if errors.Is(failure, writecoordinator.ErrExternalCommitted) {
			return DocumentMatchReceipt{}, failure
		}
		return DocumentMatchReceipt{}, contentPersistenceError(failure, false)
	}
	return receipt, err
}

func (s *ContentService) applyMatches(ctx context.Context, tx core.App, request ApplyDocumentMatchesRequest) ([]metadataChange, error) {
	if request.FileVersion != s.matchSource.DocumentMatchVersion() {
		return nil, staleMatches()
	}
	records, err := s.readMatchRecords(ctx, tx, request.Preview)
	if err != nil {
		return nil, err
	}
	files, err := s.matchSource.DocumentMatchFiles(ctx)
	if err != nil {
		return nil, linkReadError(ctx)
	}
	items, _ := matchDocumentNames(records, files)
	ready := make(map[string]*DocumentMatchFile)
	for _, item := range items {
		if item.State == "ready" {
			ready[item.RecordID] = item.Document
		}
	}
	changes := make([]metadataChange, 0, len(request.Items))
	for _, pick := range request.Items {
		doc := ready[pick.RecordID]
		if doc == nil || doc.DocumentID != pick.DocumentID || doc.RevisionID != pick.RevisionID {
			return nil, staleMatches()
		}
		link := workbench.RecordDocumentLink{
			ContractVersion: "1.0", LinkId: s.store.newID("link"), TableId: request.Preview.RecordScope.TableID,
			RecordId: pick.RecordID, DocumentId: doc.DocumentID, Role: request.Role,
		}
		if request.VersionMode == "pinned" {
			link.RevisionId = &doc.RevisionID
		}
		if err := s.validateLinkTarget(ctx, tx, link, nil); err != nil {
			return nil, err
		}
		_, change, err := s.replace(tx, NamespaceRecordDocumentLinks, link.LinkId, link, "", "record_document_link.edit_conflict")
		if err != nil {
			return nil, err
		}
		changes = append(changes, change)
	}
	if request.FileVersion != s.matchSource.DocumentMatchVersion() {
		return nil, staleMatches()
	}
	return changes, ctx.Err()
}
