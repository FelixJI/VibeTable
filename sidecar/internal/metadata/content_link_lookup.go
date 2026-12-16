package metadata

import (
	"context"
	"errors"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

// Keep the document expression aligned with migration 2026110702. The fallback
// keeps links stored with legacy snake-case DTO property names discoverable.
const linkDocumentSQL = `(CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json, '$.documentId'), json_extract(payload_json, '$.document_id')) END)`

const documentLinksWhere = ` FROM vibetable_record_document_links WHERE ` + linkDocumentSQL + ` = {:documentId}`
const documentLinksPage = `SELECT payload_json` + documentLinksWhere + ` ORDER BY logical_id LIMIT {:limit} OFFSET {:offset}`

func (service *ContentService) ListLinksByDocument(ctx context.Context, request workbench.RecordDocumentLinkByDocumentRequest) (workbench.RecordDocumentLinkByDocumentResult, error) {
	result := workbench.RecordDocumentLinkByDocumentResult{Items: []workbench.RecordDocumentReference{}}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if !validDocumentLinkPage(request) {
		return result, contentError("record_document_link.invalid_page", "Invalid document link page.")
	}
	err := service.store.app.RunInTransaction(func(tx core.App) error {
		params := dbx.Params{"documentId": request.DocumentId}
		if err := tx.DB().NewQuery(`SELECT COUNT(*)` + documentLinksWhere).WithContext(ctx).Bind(params).Row(&result.Total); err != nil {
			return linkReadError(ctx)
		}
		if request.Offset >= result.Total {
			return ctx.Err()
		}
		params["limit"], params["offset"] = request.Limit, request.Offset
		var rows []struct {
			Payload string `db:"payload_json"`
		}
		if err := tx.DB().NewQuery(documentLinksPage).WithContext(ctx).Bind(params).All(&rows); err != nil {
			return linkReadError(ctx)
		}
		recordIDs := make(map[string]map[string]bool)
		for _, row := range rows {
			payload, revision, err := canonicalPayload([]byte(row.Payload))
			if err != nil {
				return linkReadError(ctx)
			}
			snapshot, err := linkSnapshot(Item{Payload: payload, Revision: revision})
			if err != nil {
				return err
			}
			result.Items = append(result.Items, workbench.RecordDocumentReference{Link: snapshot.Link, Revision: snapshot.Revision})
			if recordIDs[snapshot.Link.TableId] == nil {
				recordIDs[snapshot.Link.TableId] = make(map[string]bool)
			}
			recordIDs[snapshot.Link.TableId][snapshot.Link.RecordId] = true
		}
		available := make(map[string]map[string]bool, len(recordIDs))
		for tableID, recordSet := range recordIDs {
			ids := make([]string, 0, len(recordSet))
			for id := range recordSet {
				ids = append(ids, id)
			}
			found, err := service.linkRecordAvailability(ctx, tx, tableID, ids)
			if err != nil {
				return err
			}
			available[tableID] = found
		}
		for i := range result.Items {
			link := result.Items[i].Link
			result.Items[i].RecordAvailable = available[link.TableId][link.RecordId]
		}
		return ctx.Err()
	})
	if err != nil {
		var domain *ContentError
		if errors.As(err, &domain) || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return workbench.RecordDocumentLinkByDocumentResult{}, err
		}
		return workbench.RecordDocumentLinkByDocumentResult{}, linkReadError(ctx)
	}
	return result, nil
}

func linkReadError(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return contentError("record_document_link.read_failed", "Document links could not be read.")
}

func (service *ContentService) linkRecordAvailability(ctx context.Context, tx core.App, tableID string, ids []string) (map[string]bool, error) {
	found, err := query.NewPort(tx, service.source).ExistingRowIDs(ctx, tableID, ids)
	if err == nil {
		return found, nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return nil, err
	}
	var lookup *query.ProductError
	if errors.As(err, &lookup) && lookup.Code == "query.table.not_found" {
		return nil, nil
	}
	return nil, contentError("record_document_link.record_lookup_failed", "Record could not be validated.")
}

func (service *ContentService) validateLinkTarget(ctx context.Context, tx core.App, link workbench.RecordDocumentLink, previous *workbench.RecordDocumentLink) error {
	found, err := service.linkRecordAvailability(ctx, tx, link.TableId, []string{link.RecordId})
	if err != nil {
		return err
	}
	if !found[link.RecordId] {
		return contentError("record_document_link.record_missing", "Record does not exist.", "recordId")
	}
	// Commit and repair must agree: a new document cannot inherit a pin or
	// silently turn it into a following link when a legacy client omits it.
	if previous != nil && previous.RevisionId != nil && previous.DocumentId != link.DocumentId && link.RevisionId == nil {
		return contentError("record_document_link.document_lookup_failed", "Select a revision of the replacement document.", "revisionId")
	}
	if link.RevisionId != nil && !contentDocumentID.MatchString(*link.RevisionId) {
		return contentError("record_document_link.document_lookup_failed", "Invalid document revision.", "revisionId")
	}
	if service.validateDocument == nil {
		return contentError("record_document_link.document_lookup_failed", "Document could not be validated.", "documentId")
	}
	// Only the persisted link checked under CAS can establish an unchanged pin.
	unchangedPin := previous != nil && previous.DocumentId == link.DocumentId &&
		previous.RevisionId != nil && link.RevisionId != nil && *previous.RevisionId == *link.RevisionId
	err = service.validateDocument(ctx, link.DocumentId, link.RevisionId, unchangedPin)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	if errors.Is(err, filehistory.ErrDocumentNotFound) || errors.Is(err, filehistory.ErrDocumentDeleted) {
		return contentError("record_document_link.document_missing", "Document is not available in this workspace.", "documentId")
	}
	if err != nil {
		return contentError("record_document_link.document_lookup_failed", "Document revision is missing or unreadable.", "revisionId")
	}
	// Legacy duplicates may be edited in place, but not moved onto another link.
	if previous == nil || linkTuple(*previous) != linkTuple(link) {
		return requireUniqueLinkTuple(ctx, tx, link)
	}
	return nil
}

func linkTuple(link workbench.RecordDocumentLink) [5]string {
	return [5]string{link.TableId, link.RecordId, link.DocumentId, optionalRevision(link.RevisionId), link.Role}
}

func requireUniqueLinkTuple(ctx context.Context, tx core.App, link workbench.RecordDocumentLink) error {
	var duplicate bool
	err := tx.DB().NewQuery(`SELECT EXISTS(SELECT 1` + documentLinksWhere + `
		AND COALESCE(json_extract(payload_json, '$.tableId'), json_extract(payload_json, '$.table_id')) = {:tableId}
		AND COALESCE(json_extract(payload_json, '$.recordId'), json_extract(payload_json, '$.record_id')) = {:recordId}
		AND COALESCE(json_extract(payload_json, '$.revisionId'), json_extract(payload_json, '$.revision_id'), '') = {:revisionId}
		AND json_extract(payload_json, '$.role') = {:role} AND logical_id <> {:linkId})`).WithContext(ctx).
		Bind(dbx.Params{"documentId": link.DocumentId, "tableId": link.TableId, "recordId": link.RecordId,
			"revisionId": optionalRevision(link.RevisionId), "role": link.Role, "linkId": link.LinkId}).Row(&duplicate)
	if err != nil {
		return err
	}
	if duplicate {
		return contentError("record_document_link.duplicate", "This record already links to the document in this role.")
	}
	return nil
}
