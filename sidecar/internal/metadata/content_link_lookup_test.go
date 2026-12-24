package metadata

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

func assertContentCode(t *testing.T, err error, code string) {
	t.Helper()
	var domain *ContentError
	if !errors.As(err, &domain) || domain.Code != code {
		t.Fatalf("want %s, got %#v (%v)", code, err, err)
	}
}

func seedLegacyLink(t *testing.T, app core.App, id, payload string) {
	t.Helper()
	collection, err := resolveCollection(app, NamespaceRecordDocumentLinks)
	if err != nil {
		t.Fatal(err)
	}
	row := core.NewRecord(collection)
	row.Set("logical_id", id)
	row.Set("payload_json", json.RawMessage(payload))
	if err := app.Save(row); err != nil {
		t.Fatal(err)
	}
}

func TestExistingRowIDsRejectsInvalidBatchesBeforeLookingUpRecords(t *testing.T) {
	pb, _ := contentFixture(t)
	port := query.NewPort(pb, contentFixtureSource{t: t})
	ctx := t.Context()
	empty, err := port.ExistingRowIDs(ctx, "articles", nil)
	if err != nil || len(empty) != 0 {
		t.Fatalf("empty batch: %v, %v", empty, err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := port.ExistingRowIDs(canceled, "articles", []string{"record-1"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled lookup: %v", err)
	}
	assertCode := func(p *query.Port, table string, ids []string, code string) {
		t.Helper()
		rows, err := p.ExistingRowIDs(ctx, table, ids)
		var domain *query.ProductError
		if rows != nil || !errors.As(err, &domain) || domain.Code != code {
			t.Fatalf("%s: want %s, got %v, %v", table, code, rows, err)
		}
	}
	assertCode(query.NewPort(pb, nil), "articles", []string{"record-1"}, "query.port.unconfigured")
	assertCode(port, "articles", make([]string, 201), "query.rows.limit")
	assertCode(port, "missing", []string{"record-1"}, "query.table.not_found")
	found, err := port.ExistingRowIDs(ctx, "articles", []string{"record-1", "missing", "record-1"})
	if err != nil || !reflect.DeepEqual(found, map[string]bool{"record-1": true}) {
		t.Fatalf("mixed live, missing and duplicate keys: %v, %v", found, err)
	}
}

func TestReadDocumentReferencesUsesStoredLinksAndAuditRevision(t *testing.T) {
	pb, service := contentFixture(t)
	ctx := t.Context()
	empty, initial, err := ReadDocumentReferences(ctx, pb)
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("empty collection: %#v, %v", empty, err)
	}
	const legacy = "77777777-7777-4777-8777-777777777777"
	for _, id := range []string{"one", "two"} {
		seedLegacyLink(t, pb, id, fmt.Sprintf(`{"contract_version":"1.0","link_id":%q,"table_id":"articles","record_id":"removed","document_id":%q,"role":"source","order":0}`, id, legacy))
	}
	created, err := service.CommitLink(ctx, contentLinkRequest())
	if err != nil {
		t.Fatal(err)
	}
	linked, current, err := ReadDocumentReferences(ctx, pb)
	if err != nil || current <= initial || !reflect.DeepEqual(linked, map[string]bool{legacy: true, created.Link.DocumentId: true}) {
		t.Fatalf("legacy + current: %v at %d, %v", linked, current, err)
	}
	_, err = service.DeleteLink(ctx, workbench.RecordDocumentLinkDeleteRequest{LinkId: created.Link.LinkId, ExpectedRevision: created.Revision, IdempotencyKey: "remove-one"})
	if err != nil {
		t.Fatal(err)
	}
	left, after, err := ReadDocumentReferences(ctx, pb)
	if err != nil || after <= current || len(left) != 1 || !left[legacy] {
		t.Fatalf("after removal: %v at %d, %v", left, after, err)
	}

	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, _, err := ReadDocumentReferences(canceled, pb); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled read: %v", err)
	}
	seedLegacyLink(t, pb, "broken", `{"documentId":12}`)
	if partial, _, err := ReadDocumentReferences(ctx, pb); err == nil || partial != nil {
		t.Fatalf("malformed storage silently yielded %v, %v", partial, err)
	}
}

func TestReadDocumentReferencesSkipsOtherTablesAuditHistory(t *testing.T) {
	pb, _ := contentFixture(t)
	var plan []struct{ Detail string }
	if err := pb.DB().NewQuery("EXPLAIN QUERY PLAN " + metadataRevisionSQL).
		Bind(dbx.Params{"table": metadataTableID(NamespaceRecordDocumentLinks)}).All(&plan); err != nil {
		t.Fatal(err)
	}
	for _, step := range plan {
		if strings.Contains(step.Detail, "SEARCH vibetable_audit_events") && strings.Contains(step.Detail, "idx_record_link_audit_revision") {
			return
		}
	}
	t.Fatalf("file reference lookup scans unrelated audit events: %+v", plan)
}

func TestReadDocumentReferencesRejectsAmbiguousOrInvalidDocumentIDs(t *testing.T) {
	const id = "77777777-7777-4777-8777-777777777777"
	for name, fields := range map[string]string{
		"extra whitespace": fmt.Sprintf(`"document_id":%q`, id+" "),
		"two identities":   fmt.Sprintf(`"document_id":%q,"documentId":"88888888-8888-4888-8888-888888888888"`, id),
	} {
		t.Run(name, func(t *testing.T) {
			pb, service := contentFixture(t)
			ctx := t.Context()
			if _, err := service.CommitLink(ctx, contentLinkRequest()); err != nil {
				t.Fatal(err)
			}
			payload := fmt.Sprintf(`{"contract_version":"1.0","link_id":"old","table_id":"articles","record_id":"removed",%s,"role":"source","order":0}`, fields)
			seedLegacyLink(t, pb, "old", payload)
			linked, _, err := ReadDocumentReferences(ctx, pb)
			assertContentCode(t, err, "record_document_link.read_failed")
			if linked != nil {
				t.Fatalf("partial reference results for an ambiguous document: %v", linked)
			}
		})
	}
}

func TestContentLinkTupleConflictsPreserveLegacyDuplicates(t *testing.T) {
	pb, service := contentFixture(t)
	ctx := t.Context()
	request := contentLinkRequest()
	document := request.Link.DocumentId
	first, err := service.CommitLink(ctx, request)
	if err != nil {
		t.Fatal(err)
	}
	// Seed a historical duplicate and a legacy snake-case payload without
	// using the current writer, just as previously stored data would arrive.
	seedLegacyLink(t, pb, "legacy", fmt.Sprintf(`{"contract_version":"1.0","link_id":"legacy","table_id":"articles","record_id":"record-1","document_id":%q,"role":"reference","order":0}`, document))

	duplicate := request
	duplicate.Link.LinkId, duplicate.Link.Order, duplicate.IdempotencyKey = "duplicate", 999, "duplicate"
	_, err = service.CommitLink(ctx, duplicate)
	assertContentCode(t, err, "record_document_link.duplicate")

	ordering := request
	ordering.Link.Order = 2
	ordering.ExpectedRevision, ordering.IdempotencyKey = &first.Revision, "order-only"
	ordered, err := service.CommitLink(ctx, ordering)
	if err != nil {
		t.Fatalf("existing legacy duplicate prevents editing order: %v", err)
	}
	stale := ordering
	stale.Link.Order, stale.IdempotencyKey = 3, "stale"
	_, err = service.CommitLink(ctx, stale)
	assertContentCode(t, err, "record_document_link.edit_conflict")

	other := request
	other.Link.LinkId, other.Link.Role, other.IdempotencyKey = "another-role", "source", "another-role"
	source, err := service.CommitLink(ctx, other)
	if err != nil {
		t.Fatal(err)
	}
	roleChange := other
	roleChange.Link.Role = request.Link.Role
	roleChange.ExpectedRevision, roleChange.IdempotencyKey = &source.Revision, "role-change"
	_, err = service.CommitLink(ctx, roleChange)
	assertContentCode(t, err, "record_document_link.duplicate")

	repairFrom := request
	repairFrom.Link.LinkId, repairFrom.Link.DocumentId, repairFrom.IdempotencyKey = "repair-from", "33333333-3333-4333-8333-333333333333", "repair-from"
	otherDoc, err := service.CommitLink(ctx, repairFrom)
	if err != nil {
		t.Fatal(err)
	}
	repair := workbench.RecordDocumentLinkRepairRequest{LinkId: otherDoc.Link.LinkId, DocumentId: document, ExpectedRevision: otherDoc.Revision, IdempotencyKey: "duplicate-repair"}
	_, err = service.RepairLink(ctx, repair)
	assertContentCode(t, err, "record_document_link.duplicate")
	repair.DocumentId = "44444444-4444-4444-8444-444444444444"
	if _, err := service.RepairLink(ctx, repair); err != nil {
		t.Fatalf("rejected repair must not reserve its key: %v", err)
	}

	pageRequest := workbench.RecordDocumentLinkByDocumentRequest{DocumentId: document, Limit: 100}
	page, err := service.ListLinksByDocument(ctx, pageRequest)
	if err != nil || page.Total != 3 || len(page.Items) != 3 || page.Items[1].Link.LinkId != "legacy" || !page.Items[1].RecordAvailable || page.Items[2].Revision != ordered.Revision {
		t.Fatalf("legacy references = %+v, %v", page, err)
	}
	if err := pb.ResetBootstrapState(); err != nil {
		t.Fatal(err)
	}
	if err := pb.Bootstrap(); err != nil {
		t.Fatal(err)
	}
	service = NewContentService(pb, contentFixtureSource{t, pb}, service.validateDocument)
	reopened, err := service.ListLinksByDocument(ctx, pageRequest)
	if err != nil || !reflect.DeepEqual(reopened, page) {
		t.Fatalf("reopened page = %+v, %v, want %+v", reopened, err, page)
	}
	deletion := workbench.RecordDocumentLinkDeleteRequest{LinkId: ordered.Link.LinkId, ExpectedRevision: first.Revision, IdempotencyKey: "unlink"}
	_, err = service.DeleteLink(ctx, deletion)
	assertContentCode(t, err, "content_model.edit_conflict")
	deletion.ExpectedRevision = ordered.Revision
	for range 2 {
		if _, err = service.DeleteLink(ctx, deletion); err != nil {
			t.Fatal(err)
		}
	}
	after, err := service.ListLinksByDocument(ctx, pageRequest)
	if err != nil || after.Total != 2 || !reflect.DeepEqual(after.Items, page.Items[:2]) {
		t.Fatalf("single unlink affected other links: %+v %v", after, err)
	}
}

func TestContentLinkConcurrentNewTupleHasOneWinner(t *testing.T) {
	pb, service := contentFixture(t)
	results := make(chan error, 2)
	var wait sync.WaitGroup
	for _, id := range []string{"writer-a", "writer-b"} {
		wait.Go(func() {
			request := contentLinkRequest()
			request.Link.LinkId, request.IdempotencyKey = id, id
			_, err := service.CommitLink(t.Context(), request)
			results <- err
		})
	}
	wait.Wait()
	close(results)
	var success int
	for err := range results {
		if err == nil {
			success++
		} else {
			assertContentCode(t, err, "record_document_link.duplicate")
		}
	}
	if success != 1 || countContentRows(t, pb, "vibetable_record_document_links") != 1 {
		t.Fatal("concurrent commits did not serialize tuple validation")
	}
}

type countedContentSource struct {
	contentFixtureSource
	reads map[string]int
}

func (s countedContentSource) DescribeQueryTable(ctx context.Context, app core.App, table string) (query.TableDescriptor, error) {
	s.reads[table]++
	return s.contentFixtureSource.DescribeQueryTable(ctx, app, table)
}

func TestContentLinksByDocumentBatchesStablePagesAndKeepsMissingRecords(t *testing.T) {
	pb, service := contentFixture(t)
	ctx := t.Context()
	base := contentLinkRequest().Link
	reads := map[string]int{}
	service.source = countedContentSource{contentFixtureSource{t, pb}, reads}
	const matching, unrelated = 239, 310
	want := make([]bool, matching)
	var order []string
	if err := pb.RunInTransaction(func(tx core.App) error {
		collection, err := tx.FindCollectionByNameOrId("content_notes")
		if err != nil {
			return err
		}
		for i := matching + unrelated - 1; i >= 0; i-- {
			link := base
			link.LinkId = fmt.Sprintf("page-%04d", i)
			link.Order = int64(matching + unrelated - i)
			switch i % 4 {
			case 0:
				// Two roles on the same stable record must use one existence check.
				if i%8 == 0 {
					link.Role = "source"
				}
			case 1:
				link.TableId, link.RecordId = "notes", fmt.Sprintf("note-%04d", i)
				if i < matching {
					record := core.NewRecord(collection)
					record.Set("business_key", link.RecordId)
					if err := tx.Save(record); err != nil {
						return err
					}
				}
			case 2:
				link.RecordId = "deleted-record"
			case 3:
				link.TableId = "deleted-table"
			}
			if i >= matching {
				link.DocumentId = "33333333-3333-4333-8333-333333333333"
			} else {
				want[i] = i%4 < 2
			}
			payload, err := json.Marshal(link)
			if err != nil {
				return err
			}
			seedLegacyLink(t, tx, link.LinkId, string(payload))
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	// Count actual SQL queries in addition to schema lookups. A page reads one
	// total, one link slice and one keys-only batch per surviving table.
	var linkQueries, rowQueries int
	db := pb.NonconcurrentDB().(*dbx.DB)
	previous := db.QueryLogFunc
	db.QueryLogFunc = func(_ context.Context, _ time.Duration, statement string, _ *sql.Rows, _ error) {
		switch {
		case strings.Contains(statement, "vibetable_record_document_links"):
			linkQueries++
		case strings.Contains(statement, "content_articles"), strings.Contains(statement, "content_notes"):
			rowQueries++
		}
	}
	defer func() { db.QueryLogFunc = previous }()
	for _, offset := range []int64{0, 100, 200, matching} {
		clear(reads)
		linkQueries, rowQueries = 0, 0
		page, err := service.ListLinksByDocument(ctx, workbench.RecordDocumentLinkByDocumentRequest{DocumentId: base.DocumentId, Offset: offset, Limit: 100})
		if err != nil || page.Total != matching || len(page.Items) != min(int(matching-offset), 100) || page.Items == nil {
			t.Fatalf("offset %d: total %d, size %d, error %v", offset, page.Total, len(page.Items), err)
		}
		for i, item := range page.Items {
			position := int(offset) + i
			if item.Link.LinkId != fmt.Sprintf("page-%04d", position) || item.Link.DocumentId != base.DocumentId || item.Revision == "" || item.RecordAvailable != want[position] {
				t.Fatalf("position %d: %+v", position, item)
			}
			order = append(order, item.Link.LinkId)
		}
		if offset < matching {
			if !reflect.DeepEqual(reads, map[string]int{"articles": 1, "notes": 1, "deleted-table": 1}) || linkQueries != 2 || rowQueries != 2 {
				t.Fatalf("offset %d: lookup=%v links=%d business=%d", offset, reads, linkQueries, rowQueries)
			}
		} else if len(reads) != 0 || linkQueries != 1 || rowQueries != 0 {
			t.Fatalf("empty page queried more than just total: lookup=%v links=%d business=%d", reads, linkQueries, rowQueries)
		}
	}
	if len(order) != matching {
		t.Fatal("pagination lost references")
	}
	var plan []struct{ Detail string }
	err := pb.DB().NewQuery(`EXPLAIN QUERY PLAN ` + documentLinksPage).
		Bind(dbx.Params{"documentId": base.DocumentId, "limit": 100, "offset": 0}).All(&plan)
	if err != nil || len(plan) != 1 || !strings.Contains(plan[0].Detail, "USING INDEX idx_record_document_links_document") {
		t.Fatalf("document lookup did not use its paging index: %+v, %v", plan, err)
	}
}
