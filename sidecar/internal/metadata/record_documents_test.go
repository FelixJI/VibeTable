package metadata

import (
	"context"
	"fmt"
	"reflect"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

type scopedLinkSource struct{ contentFixtureSource }

func (s scopedLinkSource) DescribeQueryTable(ctx context.Context, app core.App, table string) (query.TableDescriptor, error) {
	d, err := s.contentFixtureSource.DescribeQueryTable(ctx, app, table)
	if err != nil {
		return d, err
	}
	// The visible key, physical field and PocketBase ID all differ.
	d.PrimaryKey = "reference"
	d.Fields = map[string]query.FieldDescriptor{
		"reference": {PhysicalName: "business_key", Type: query.FieldTypeText, Searchable: true},
	}
	d.ArchiveMode, d.ArchiveField, d.ArchiveValue = query.ArchiveModeStatus, "reference", "case-0502"
	return d, nil
}

func TestRecordDocumentsMatchFullQueryNotLoadedRows(t *testing.T) {
	pb, service := contentFixture(t)
	ctx := t.Context()
	service.source = scopedLinkSource{contentFixtureSource{t, pb}}
	_, err := pb.DB().NewQuery(`WITH RECURSIVE seq(n) AS (
		VALUES (1) UNION ALL SELECT n+1 FROM seq WHERE n<502
	) INSERT INTO content_articles(id, business_key) SELECT printf('%015d', n),printf('case-%04d', n) FROM seq`).Execute()
	if err != nil {
		t.Fatal(err)
	}
	const shared = "22222222-2222-4222-8222-222222222222"
	const last = "33333333-3333-4333-8333-333333333333"
	const other = "44444444-4444-4444-8444-444444444444"
	for i, link := range []struct{ table, record, document string }{
		{"articles", "case-0001", shared}, {"articles", "case-0501", shared},
		{"articles", "case-0501", last}, {"articles", "case-0502", other},
		{"articles", "record-1", other}, {"notes", "case-0501", other},
	} {
		id := fmt.Sprintf("scope-%d", i)
		seedLegacyLink(t, pb, id, fmt.Sprintf(`{"contract_version":"1.0","link_id":%q,"table_id":%q,"record_id":%q,"document_id":%q,"role":"source","order":0}`, id, link.table, link.record, link.document))
	}
	check := func(input query.TableQuery, matched, linked int64, ids ...string) {
		t.Helper()
		got, err := service.ReadRecordDocuments(ctx, "articles", input)
		expected := filehistory.RecordDocumentSummary{MatchedRecords: matched, LinkedRecords: linked, DocumentCount: len(ids)}
		want := map[string]bool{}
		for _, id := range ids {
			want[id] = true
		}
		if err != nil || got.Summary == nil || *got.Summary != expected || !reflect.DeepEqual(got.Linked, want) {
			t.Fatalf("query=%v documents=%v summary=%+v error=%v", input, got.Linked, got.Summary, err)
		}
	}
	input := query.TableQuery{Keyword: "CASE-", Limit: 500}
	check(input, 501, 2, shared, last)
	input.Filters = []query.FilterExpression{{Field: "reference", Operator: query.OperatorEqual, Value: "case-0501"}}
	check(input, 1, 1, shared, last)
	input.Filters[0].Value = "case-0002"
	check(input, 1, 0)
	input.Filters[0].Value = "record-1"
	check(input, 0, 0)
	input.Filters[0].Field = "missing"
	if _, err := service.ReadRecordDocuments(ctx, "articles", input); err == nil {
		t.Fatal("invalid business field silently widened the result")
	}
	seedLegacyLink(t, pb, "ambiguous", fmt.Sprintf(`{"tableId":"notes","table_id":"articles","recordId":"case-0501","documentId":%q}`, other))
	if _, err := service.ReadRecordDocuments(ctx, "articles", query.TableQuery{}); err == nil {
		t.Fatal("ambiguous table must not appear as a complete query")
	}
}
