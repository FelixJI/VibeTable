package metadata

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

type DocumentMatchSource interface {
	DocumentMatchVersion() string
	DocumentMatchFiles(context.Context) ([]filehistory.FileDocumentSummary, error)
}

type DocumentMatchPreview struct {
	TableID         string              `json:"tableId"`
	FieldID         string              `json:"fieldId"`
	RecordVersion   string              `json:"recordVersion"`
	FileVersion     string              `json:"fileVersion"`
	ActiveDocuments int                 `json:"activeDocuments"`
	Items           []DocumentMatchItem `json:"items"`
}

func matchLimit() error {
	return contentError("record_document_link.match_limit", "Narrow the record selection before matching documents.")
}

func staleMatches() error {
	return contentConflict("record_document_link.match_stale")
}

// The full selection, including rows with links, determines key uniqueness.
// Never compare a truncated label, a formatted value or a grid page.
func (s *ContentService) readMatchRecords(ctx context.Context, tx core.App, request DocumentMatchRequest) ([]matchRecord, error) {
	scope := request.RecordScope
	input := query.TableQuery{Keyword: *scope.Keyword, Filters: *scope.Filters}
	set, err := s.selectRecords(ctx, tx, scope.TableID, input, &RecordWindow{Limit: maxMatchRecords})
	if err != nil {
		return nil, linkReadError(ctx)
	}
	if set.versionJSON != request.RecordVersion {
		return nil, staleMatches()
	}
	if set.matched > maxMatchRecords {
		return nil, matchLimit()
	}
	schema, err := s.describe(ctx, tx, scope.TableID)
	if err != nil || schema.SchemaRevision != set.version.Records.Schema || int64(len(set.ids)) != set.matched-set.linked {
		return nil, linkReadError(ctx)
	}
	var name string
	for _, field := range schema.Fields {
		if field.Identity.FieldID == request.FieldID && field.Lifecycle.State == v2.LifecycleActive && field.LogicalType == v2.LogicalText {
			name = field.Identity.PhysicalName
			break
		}
	}
	d := set.descriptor
	if name == "" || d.Fields[name].Type != query.FieldTypeText {
		return nil, contentError("record_document_link.match_field", "Choose an active text field.", "fieldId")
	}
	d.ProjectionFields = []string{d.PrimaryKey, name}
	budget := 256 << 10
	rows, count, _, err := query.ReadBounded(ctx, tx, d, input, maxMatchRecords, &budget)
	var failure *query.ProductError
	if errors.As(err, &failure) && failure.Code == "plugin_dataset_limit" {
		return nil, matchLimit()
	}
	if err != nil || count != set.matched || int64(len(rows)) != count {
		return nil, linkReadError(ctx)
	}
	unlinked := make(map[string]bool, len(set.ids))
	for _, id := range set.ids {
		unlinked[id] = true
	}
	records := make([]matchRecord, 0, len(rows))
	for _, row := range rows {
		id, _ := row[d.PrimaryKey].(string)
		key, ok := row[name].(string)
		if id == "" || (!ok && row[name] != nil) {
			return nil, linkReadError(ctx)
		}
		records = append(records, matchRecord{recordID: id, key: key, linked: !unlinked[id]})
		delete(unlinked, id)
	}
	if len(unlinked) != 0 {
		return nil, linkReadError(ctx)
	}
	return records, ctx.Err()
}

func (s *ContentService) PreviewDocumentMatches(ctx context.Context, request DocumentMatchRequest) (DocumentMatchPreview, error) {
	var out DocumentMatchPreview
	if s.matchSource == nil || !request.valid() {
		return out, linkReadError(ctx)
	}
	// Do not hold a file-history lock while acquiring a PB transaction.
	version := s.matchSource.DocumentMatchVersion()
	files, err := s.matchSource.DocumentMatchFiles(ctx)
	if err != nil {
		return out, linkReadError(ctx)
	}
	var records []matchRecord
	err = s.store.app.RunInTransaction(func(tx core.App) error {
		var readErr error
		records, readErr = s.readMatchRecords(ctx, tx, request)
		return readErr
	})
	if err != nil {
		var domain *ContentError
		if errors.As(err, &domain) {
			return out, err
		}
		return out, linkReadError(ctx)
	}
	if version == "" || version != s.matchSource.DocumentMatchVersion() {
		return out, staleMatches()
	}
	out.TableID, out.FieldID = request.RecordScope.TableID, request.FieldID
	out.RecordVersion, out.FileVersion = request.RecordVersion, version
	out.Items, out.ActiveDocuments = matchDocumentNames(records, files)
	encoded, err := json.Marshal(out)
	if err != nil || len(encoded) > 1<<20 {
		return DocumentMatchPreview{}, matchLimit()
	}
	return out, ctx.Err()
}
