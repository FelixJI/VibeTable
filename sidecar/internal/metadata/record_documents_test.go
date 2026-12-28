package metadata

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/fieldchange"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemacore"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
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
		missing, pageErr := service.ReadUnlinkedRecords(ctx, "articles", input, RecordWindow{Limit: 1})
		if pageErr != nil || missing.Version == "" {
			t.Fatalf("missing record version: %+v %v", missing, pageErr)
		}
		expected := filehistory.RecordDocumentSummary{
			MatchedRecords: matched, LinkedRecords: linked, DocumentCount: len(ids), Version: missing.Version,
		}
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
	var version string
	for offset := 0; offset < 499; offset += 100 {
		page, err := service.ReadUnlinkedRecords(ctx, "articles", input, RecordWindow{Offset: offset, Limit: 100})
		if err != nil || page.TableID != "articles" || page.Offset != offset || page.MatchedRecords != 501 || page.LinkedRecords != 2 || page.Version == "" || len(page.Items) != min(100, 499-offset) {
			t.Fatalf("missing page %d: %+v, %v", offset, page, err)
		}
		if offset > 0 && version != page.Version {
			t.Fatal("scope changed without a write")
		}
		version = page.Version
		for i, item := range page.Items {
			if item.RecordID != fmt.Sprintf("case-%04d", offset+i+2) || item.Title != nil || item.Summary != nil {
				t.Fatalf("offset %d item %d: %+v", offset, i, item)
			}
		}
	}
	for _, invalid := range []RecordWindow{
		{Limit: 0}, {Limit: 101}, {Offset: -1, Limit: 1}, {Limit: 1, LabelFields: []string{"a", "b", "c"}},
		{Limit: 1, LabelFields: []string{"a", "a"}}, {Limit: 1, LabelFields: []string{""}},
	} {
		if _, err := service.ReadUnlinkedRecords(ctx, "articles", input, invalid); err == nil {
			t.Fatalf("invalid window accepted: %+v", invalid)
		}
	}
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
	if _, err := service.ReadUnlinkedRecords(ctx, "articles", query.TableQuery{}, RecordWindow{Limit: 50}); err == nil {
		t.Fatal("invalid links reported as missing documents")
	}
}

func TestRecordSelectionVersionChangesWhenLinkingAnUnlinkedRecord(t *testing.T) {
	_, service := contentFixture(t)
	ctx := t.Context()
	input := query.TableQuery{}
	page, err := service.ReadUnlinkedRecords(ctx, "articles", input, RecordWindow{Limit: 50})
	if err != nil || len(page.Items) != 2 || page.Items[0].RecordID != "record-1" {
		t.Fatalf("initial unlinked rows: %+v %v", page, err)
	}
	if version, err := service.ReadRecordSelectionVersion(ctx, "articles", input); err != nil || version != page.Version {
		t.Fatalf("unchanged selection: %q %v", version, err)
	}
	if _, err := service.CommitLink(ctx, contentLinkRequest()); err != nil {
		t.Fatal(err)
	}
	if version, err := service.ReadRecordSelectionVersion(ctx, "articles", input); err != nil || version == "" || version == page.Version {
		t.Fatalf("old unlinked page survived a new use: %q %v", version, err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if version, err := service.ReadRecordSelectionVersion(canceled, "articles", input); !errors.Is(err, context.Canceled) || version != "" {
		t.Fatalf("canceled check: %q %v", version, err)
	}
}

func TestRecordDocumentsInvalidateCursorWhenRelationTargetsSwap(t *testing.T) {
	pb, _ := contentFixture(t)
	ctx := t.Context()
	actor := v2.Actor{ID: "local-user", Kind: "user"}
	lifecycle, err := schemacore.NewTableLifecycle(pb)
	if err != nil {
		t.Fatal(err)
	}
	catalog := fieldchange.NewCatalog(pb)
	store := fieldchange.NewPocketBasePlanStore(pb)
	planner := fieldchange.NewPlanner(catalog, catalog, store, v2.NewIdentityAllocator(nil))
	executor := fieldchange.NewExecutor(pb, store)
	addField := func(table, label string, kind v2.LogicalType, relation *v2.RelationSpec, pair *v2.RelationPairDraft) v2.ApplyReceipt {
		t.Helper()
		rev, err := catalog.Revisions(ctx, table)
		if err != nil {
			t.Fatal(err)
		}
		defaults, err := v2.RecommendedDefaults(kind)
		if err != nil {
			t.Fatal(err)
		}
		plan, err := planner.Plan(ctx, v2.FieldChangeIntent{
			Action: v2.ActionCreate, TableID: table, ExpectedSchemaRev: rev.Schema, Actor: actor, RelationPair: pair,
			Draft: &v2.FieldDraft{DisplayName: label, LogicalType: kind, Relation: relation,
				Value: defaults.Value, Constraints: defaults.Constraints, Storage: defaults.Storage, Display: defaults.Display},
		})
		if err != nil || !plan.CanApply {
			t.Fatalf("plan %s: %v %v", label, err, plan.Errors)
		}
		receipt, err := executor.Apply(ctx, v2.ApplyRequest{
			PlanID: plan.PlanID, PlanHash: plan.PlanHash, OperationID: "add_" + label, Actor: actor,
		})
		if err != nil {
			t.Fatal(err)
		}
		return receipt
	}
	places, err := lifecycle.Create(ctx, v2.TableCreateIntent{DisplayName: "Places", OperationID: "create_places", Actor: actor})
	if err != nil {
		t.Fatal(err)
	}
	records, err := lifecycle.Create(ctx, v2.TableCreateIntent{DisplayName: "Records", OperationID: "create_records", Actor: actor})
	if err != nil {
		t.Fatal(err)
	}
	name := addField(places.TableID, "Name", v2.LogicalText, nil, nil)
	title := addField(records.TableID, "Title", v2.LogicalText, nil, nil)
	body := addField(records.TableID, "Body", v2.LogicalEditor, nil, nil)
	place := addField(records.TableID, "Place", v2.LogicalRelation,
		&v2.RelationSpec{TargetTableID: places.TableID, Cardinality: "one", DisplayField: name.FieldID, DeletePolicy: "setNull"},
		&v2.RelationPairDraft{SourceDisplayFieldID: title.FieldID, ReciprocalDisplayName: "Entries", ReciprocalCardinality: "many"})
	kernel := mutation.New(pb, mutation.MetadataSchemaSource{})
	write := func(table, key string, ops ...mutation.Operation) {
		t.Helper()
		rev, err := catalog.Revisions(ctx, table)
		if err != nil {
			t.Fatal(err)
		}
		_, err = kernel.Apply(ctx, mutation.Request{
			ContractVersion: mutation.ContractVersion, RequestID: "req-" + key, IdempotencyKey: key,
			TableID: table, SchemaRevision: rev.Schema, Actor: mutation.Actor{Type: "user", ID: "local"}, Operations: ops,
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	nameField := name.Definition.Identity.PhysicalName
	titleField := title.Definition.Identity.PhysicalName
	placeField := place.Definition.Identity.PhysicalName
	p1, p2 := "places000000001", "places000000002"
	r1, r2 := "record000000001", "record000000002"
	write(places.TableID, "insert-places",
		mutation.Operation{Kind: mutation.OperationInsert, RecordID: &p1, Values: map[string]any{nameField: "north"}},
		mutation.Operation{Kind: mutation.OperationInsert, RecordID: &p2, Values: map[string]any{nameField: "south"}})
	write(records.TableID, "insert-records",
		mutation.Operation{Kind: mutation.OperationInsert, RecordID: &r1, Values: map[string]any{titleField: "A", placeField: p1}},
		mutation.Operation{Kind: mutation.OperationInsert, RecordID: &r2, Values: map[string]any{titleField: "B", placeField: p2}})

	history := recordDocumentHistory(t, pb, records.TableID, r1, r1, r2, r2)
	source, err := queryschema.New(pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	service := NewContentService(pb, source, nil)
	port := query.NewPort(pb, source)
	related := func() query.TableQuery {
		return query.TableQuery{Filters: []query.FilterExpression{{Filters: []query.FilterExpression{{
			Field: placeField + "." + nameField, Operator: query.OperatorEqual, Value: "north",
		}}}}}
	}
	direct := func() query.TableQuery {
		return query.TableQuery{Filters: []query.FilterExpression{{Field: placeField, Operator: query.OperatorEqual, Value: p1}}}
	}
	grid := func(want string) int64 {
		t.Helper()
		page, err := port.QueryPage(ctx, records.TableID, related())
		if err != nil || len(page.Rows) != 1 || page.Rows[0]["id"] != want {
			t.Fatalf("grid rows=%v, want %s: %v", page.Rows, want, err)
		}
		return page.Snapshot.DataRevision
	}
	files := func(input query.TableQuery, cursor *string) (filehistory.DocumentQueryResult, error) {
		scope, err := json.Marshal(map[string]any{"tableId": records.TableID, "filters": input.Filters, "keyword": ""})
		if err != nil {
			t.Fatal(err)
		}
		return history.QueryDocumentsWithReferences(filehistory.DocumentQueryRequest{
			RecordScope: scope, Logic: "and", Limit: 1, Cursor: cursor,
		}, func() (filehistory.DocumentReferences, error) {
			return service.ReadRecordDocuments(ctx, records.TableID, input)
		})
	}
	missingVersion := func(input query.TableQuery) string {
		t.Helper()
		page, err := service.ReadUnlinkedRecords(ctx, records.TableID, input, RecordWindow{Limit: 10})
		if err != nil || page.Version == "" || page.Items == nil || len(page.Items) != 0 || page.MatchedRecords != 1 || page.LinkedRecords != 1 {
			t.Fatalf("all linked: %+v %v", page, err)
		}
		version, err := service.ReadRecordSelectionVersion(ctx, records.TableID, input)
		if err != nil || version != page.Version {
			t.Fatalf("selection version %q differs from page %q: %v", version, page.Version, err)
		}
		return page.Version
	}
	check := func(input query.TableQuery, cursor *string, want string) *string {
		t.Helper()
		page, err := files(input, cursor)
		expected := filehistory.RecordDocumentSummary{MatchedRecords: 1, LinkedRecords: 1, DocumentCount: 2, Version: missingVersion(input)}
		if err != nil || page.RecordSummary == nil || *page.RecordSummary != expected ||
			len(page.Documents) != 1 || page.Documents[0].RelativePath != want || (cursor == nil) != (page.NextCursor != nil) {
			t.Fatalf("want %s, got page %+v: %v", want, page, err)
		}
		return page.NextCursor
	}
	// Only the name predicate follows the relation. Both paths initially
	// select the same record and two documents, one document per page.
	previous := missingVersion(related())
	before := grid(r1)
	old := check(related(), nil, "0.txt")
	check(related(), old, "1.txt")
	unchanged := check(direct(), nil, "0.txt")
	write(places.TableID, "swap-names",
		mutation.Operation{Kind: mutation.OperationUpdate, RecordID: &p1, Values: map[string]any{nameField: "south"}},
		mutation.Operation{Kind: mutation.OperationUpdate, RecordID: &p2, Values: map[string]any{nameField: "north"}})
	if after := grid(r2); before != after {
		t.Fatalf("source data revision changed: %d -> %d", before, after)
	}
	// Counts and source revision still agree. A fresh name query now sees
	// the other pair, while the stored ID still points to the first pair.
	check(direct(), unchanged, "1.txt")
	fresh := check(related(), nil, "2.txt")
	check(related(), fresh, "3.txt")
	afterSwap := missingVersion(related())
	if previous == afterSwap {
		t.Fatal("unchanged counts masked a changed relation target")
	}
	r3 := "record000000003"
	write(records.TableID, "add-gap", mutation.Operation{Kind: mutation.OperationInsert, RecordID: &r3, Values: map[string]any{
		titleField: "  Exhibit  C ", placeField: p2, body.Definition.Identity.PhysicalName: "Full contract text",
	}})
	// The grid reports editor columns as text. Neither automatic label slot
	// may project an editor, even when its column is visible.
	page, err := service.ReadUnlinkedRecords(ctx, records.TableID, related(), RecordWindow{Limit: 20, LabelFields: []string{title.FieldID, body.FieldID}})
	if err != nil || page.MatchedRecords != 2 || page.LinkedRecords != 1 || len(page.Items) != 1 || page.Items[0].RecordID != r3 || page.Items[0].Title == nil || *page.Items[0].Title != "Exhibit C" || page.Items[0].Summary != nil {
		t.Fatalf("visible title on new unlinked record: %+v %v", page, err)
	}
	swapped, err := service.ReadUnlinkedRecords(ctx, records.TableID, related(), RecordWindow{Limit: 20, LabelFields: []string{body.FieldID, title.FieldID}})
	if err != nil || len(swapped.Items) != 1 || swapped.Items[0].Title != nil || swapped.Items[0].Summary == nil || *swapped.Items[0].Summary != "Exhibit C" {
		t.Fatalf("editor promoted to automatic title or plain label lost: %+v %v", swapped, err)
	}
	if current, err := service.ReadRecordSelectionVersion(ctx, records.TableID, related()); err != nil || current == afterSwap || current != page.Version {
		t.Fatalf("source write did not advance selection: %q %v", current, err)
	}
	if page, err := files(related(), old); !errors.Is(err, filehistory.ErrDocumentCursorStale) {
		t.Fatalf("continued through a different relation target at source revision %d: %+v, %v", before, page.Documents, err)
	}
}

func recordDocumentHistory(t *testing.T, pb core.App, table string, records ...string) *filehistory.Service {
	t.Helper()
	ctx := t.Context()
	coordinator, err := writecoordinator.New("11111111-1111-4111-8111-111111111111", 1, "22222222-2222-4222-8222-222222222222", 1)
	if err != nil {
		t.Fatal(err)
	}
	token, _ := coordinator.Current()
	repository := objectrepo.NewMemory()
	if err := repository.AcceptAuthority(ctx, nil, token.Authority()); err != nil {
		t.Fatal(err)
	}
	history, err := filehistory.New(repository, coordinator)
	if err != nil {
		t.Fatal(err)
	}
	for i, record := range records {
		doc := fmt.Sprintf("33333333-3333-4333-8333-%012d", i)
		_, err := history.Save(ctx, filehistory.SaveRequest{
			Token: token, DocumentID: doc, Path: fmt.Sprintf("%d.txt", i), Kind: filehistory.RevisionFormal,
			Content: []byte("original"), MimeType: "text/plain", CreatedBy: "user", DeviceID: token.ClaimID,
		})
		if err != nil {
			t.Fatal(err)
		}
		seedLegacyLink(t, pb, doc, fmt.Sprintf(`{"tableId":%q,"recordId":%q,"documentId":%q}`, table, record, doc))
	}
	return history
}
