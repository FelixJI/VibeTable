package metadata

import (
	"context"
	"errors"
	"strings"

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
const documentLinksOrder = ` ORDER BY logical_id LIMIT {:limit} OFFSET {:offset}`
const documentLinksPage = `SELECT payload_json` + documentLinksWhere + documentLinksOrder
const linkRevisionSQL = `COALESCE(json_extract(payload_json, '$.revisionId'), json_extract(payload_json, '$.revision_id'))`

// A damaged row with two identities is only visible under the first in
// documentLinksWhere. Check the other via the partial index in 2026122601.
const ambiguousLegacyDocument = `EXISTS (
		SELECT 1 FROM vibetable_record_document_links
		WHERE CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.documentId') IS NOT NULL AND json_type(payload_json, '$.document_id') IS NOT NULL END
			AND json_extract(payload_json, '$.document_id') = {:documentId}
	)`

const linkKeysSQL = `SELECT COALESCE(json_extract(payload_json, '$.tableId'), json_extract(payload_json, '$.table_id')) AS t,
		COALESCE(json_extract(payload_json, '$.recordId'), json_extract(payload_json, '$.record_id')) AS r,
		` + linkRevisionSQL + ` AS pin,
		COALESCE(json_type(payload_json, '$.tableId'), json_type(payload_json, '$.table_id')) IS NOT 'text'
		OR COALESCE(json_type(payload_json, '$.recordId'), json_type(payload_json, '$.record_id')) IS NOT 'text'
		OR (json_type(payload_json, '$.documentId') IS NOT NULL AND json_type(payload_json, '$.document_id') IS NOT NULL)
		OR (json_type(payload_json, '$.tableId') IS NOT NULL AND json_type(payload_json, '$.table_id') IS NOT NULL)
		OR (json_type(payload_json, '$.recordId') IS NOT NULL AND json_type(payload_json, '$.record_id') IS NOT NULL)
		OR (json_type(payload_json, '$.revisionId') IS NOT NULL AND json_type(payload_json, '$.revision_id') IS NOT NULL) AS invalid_keys`

// Group on both stable keys before counting. A record with several roles can
// belong to both scopes, even if the record itself is no longer available.
// Check the keys and pinned revision before filtering out any damaged links.
const documentLinkImpact = `WITH links AS (
	` + linkKeysSQL + documentLinksWhere + `
), by_record AS (
	SELECT COUNT(*) - COUNT(pin) AS following, COUNT(pin) AS pinned,
		MAX(invalid_keys OR t = '' OR r = ''
			OR (pin IS NOT NULL AND pin NOT GLOB {:revisionPattern})) AS invalid
	FROM links GROUP BY t, r
)
SELECT COUNT(*), COALESCE(SUM(following), 0), COALESCE(SUM(pinned), 0),
	COUNT(*) FILTER (WHERE following > 0), COUNT(*) FILTER (WHERE pinned > 0),
	COUNT(*) FILTER (WHERE invalid) OR ` + ambiguousLegacyDocument + `
FROM by_record`

// The same lower-case revision grammar as contentDocumentID, for SQLite GLOB.
const (
	hex3            = "[0-9a-f][0-9a-f][0-9a-f]"
	hex4            = hex3 + "[0-9a-f]"
	revisionPattern = hex4 + hex4 + "-" + hex4 + "-[1-5]" + hex3 + "-[89ab]" + hex3 + "-" + hex4 + hex4 + hex4
)

func readLinkImpact(ctx context.Context, tx core.App, request workbench.RecordDocumentLinkByDocumentRequest, result *workbench.RecordDocumentLinkByDocumentResult) (string, error) {
	// Existing callers only ask for the original page and total. Keep their
	// wire shape and indexed count without scanning or grouping by record.
	if request.VersionScope == nil {
		params := dbx.Params{"documentId": request.DocumentId}
		if err := tx.DB().NewQuery(`SELECT COUNT(*)` + documentLinksWhere).WithContext(ctx).Bind(params).Row(&result.Total); err != nil {
			return "", linkReadError(ctx)
		}
		return documentLinksPage, nil
	}
	var records, follow, pinned, followRecords, pinnedRecords, invalid int64
	params := dbx.Params{"documentId": request.DocumentId, "revisionPattern": revisionPattern}
	err := tx.DB().NewQuery(documentLinkImpact).WithContext(ctx).Bind(params).
		Row(&records, &follow, &pinned, &followRecords, &pinnedRecords, &invalid)
	if err != nil || invalid != 0 {
		return "", linkReadError(ctx)
	}
	result.RecordCount, result.FollowCount, result.PinnedCount = &records, &follow, &pinned
	result.FollowRecordCount, result.PinnedRecordCount = &followRecords, &pinnedRecords
	if *request.VersionScope == "all" {
		result.Total = follow + pinned
		return documentLinksPage, nil
	}
	predicate := " IS NULL"
	result.Total = follow
	if *request.VersionScope == "pinned" {
		predicate = " IS NOT NULL"
		result.Total = pinned
	}
	return "SELECT payload_json" + documentLinksWhere + " AND " + linkRevisionSQL + predicate + documentLinksOrder, nil
}

// ReadDocumentReferences captures direct links and their existing audit revision
// together. Missing records do not cancel links; labels and material groups are
// deliberately outside this query.
func ReadDocumentReferences(ctx context.Context, app core.App) (map[string]bool, int64, error) {
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	var linked map[string]bool
	var revision int64
	err := app.RunInTransaction(func(tx core.App) error {
		var err error
		revision, err = currentMetadataRevision(ctx, tx, NamespaceRecordDocumentLinks)
		if err != nil {
			return err
		}
		var rows []struct {
			ID        string `db:"document_id"`
			Ambiguous bool   `db:"ambiguous"`
		}
		// The stored DTO accepts either spelling, never both. A damaged link must
		// not move a document into the unreferenced list.
		const statement = `SELECT DISTINCT ` + linkDocumentSQL + ` AS document_id,
			json_type(payload_json, '$.documentId') IS NOT NULL AND
			json_type(payload_json, '$.document_id') IS NOT NULL AS ambiguous
			FROM vibetable_record_document_links`
		if err := tx.DB().NewQuery(statement).WithContext(ctx).All(&rows); err != nil {
			return err
		}
		linked = make(map[string]bool, len(rows))
		for _, row := range rows {
			if row.Ambiguous || !contentDocumentID.MatchString(row.ID) {
				return linkReadError(ctx)
			}
			linked[row.ID] = true
		}
		return ctx.Err()
	})
	if err != nil {
		return nil, 0, linkReadError(ctx)
	}
	return linked, revision, nil
}

func (service *ContentService) ListLinksByDocument(ctx context.Context, request workbench.RecordDocumentLinkByDocumentRequest) (workbench.RecordDocumentLinkByDocumentResult, error) {
	result := workbench.RecordDocumentLinkByDocumentResult{Items: []workbench.RecordDocumentReference{}}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if !validDocumentLinkPage(request) {
		return result, contentError("record_document_link.invalid_page", "Invalid document link page.")
	}
	err := service.store.app.RunInTransaction(func(tx core.App) error {
		pageQuery, err := readLinkImpact(ctx, tx, request, &result)
		if err != nil {
			return err
		}
		if request.Offset >= result.Total {
			return ctx.Err()
		}
		params := dbx.Params{"documentId": request.DocumentId, "limit": request.Limit, "offset": request.Offset}
		var rows []struct {
			Payload string `db:"payload_json"`
		}
		if err := tx.DB().NewQuery(pageQuery).WithContext(ctx).Bind(params).All(&rows); err != nil {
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
		labels := make(map[string]query.RowLabels, len(recordIDs))
		for tableID, recordSet := range recordIDs {
			ids := make([]string, 0, len(recordSet))
			for id := range recordSet {
				ids = append(ids, id)
			}
			fields := query.RowLabelFields{}
			if request.DetailTableId != nil && *request.DetailTableId == tableID {
				fields.DetailID = *request.DetailFieldId
			}
			profile, err := service.current(tx, NamespaceContentProfiles, tableID)
			if err != nil {
				return linkReadError(ctx)
			}
			if profile != nil {
				snapshot, err := profileSnapshot(*profile)
				if err != nil || snapshot.Profile.TableId != tableID {
					return linkReadError(ctx)
				}
				fields.TitleID = snapshot.Profile.TitleFieldId
				if id := snapshot.Profile.SummaryFieldId; id != nil {
					fields.SummaryID = *id
				}
			}
			found, err := query.NewPort(tx, service.source).ReadRowLabels(ctx, tableID, ids, &fields)
			if err := linkRecordLookupError(ctx, err); err != nil {
				return err
			}
			if fields.DetailID != "" {
				result.DetailFieldName = referenceLabel(found.DetailFieldName, 256)
			}
			labels[tableID] = found
		}
		for i := range result.Items {
			item := &result.Items[i]
			table := labels[item.Link.TableId]
			item.TableDisplayName = referenceLabel(table.TableName, 256)
			row, ok := table.ByID[item.Link.RecordId]
			item.RecordAvailable = ok
			item.RecordTitle = referenceLabel(row.Title, query.RowLabelLimit)
			item.RecordSummary = referenceLabel(row.Summary, query.RowLabelLimit)
			item.RecordDetail = referenceLabel(row.Detail, query.RowLabelLimit)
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

func referenceLabel(value string, limit int) *string {
	// SQL includes one look-ahead character. Do not hide truncation when
	// folding whitespace shortens a prefix that was already clipped.
	runes := []rune(value)
	truncated := len(runes) > limit
	if truncated {
		runes = runes[:limit-1]
	}
	value = strings.Join(strings.Fields(string(runes)), " ")
	if value == "" {
		return nil
	}
	if truncated {
		value += "…"
	}
	return &value
}

func linkRecordLookupError(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	var lookup *query.ProductError
	if errors.As(err, &lookup) && lookup.Code == "query.table.not_found" {
		return nil
	}
	return contentError("record_document_link.record_lookup_failed", "Record could not be validated.")
}

func (service *ContentService) validateLinkTarget(ctx context.Context, tx core.App, link workbench.RecordDocumentLink, previous *workbench.RecordDocumentLink) error {
	found, err := query.NewPort(tx, service.source).ExistingRowIDs(ctx, link.TableId, []string{link.RecordId})
	if err := linkRecordLookupError(ctx, err); err != nil {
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
