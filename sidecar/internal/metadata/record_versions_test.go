package metadata

import (
	"fmt"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/query"
)

func TestRecordPinsPageUsesFullPredicateAndCountsUses(t *testing.T) {
	pb, service := contentFixture(t)
	ctx := t.Context()
	service.source = scopedLinkSource{contentFixtureSource{t, pb}}
	_, err := pb.DB().NewQuery(`WITH RECURSIVE seq(n) AS (
		VALUES (1) UNION ALL SELECT n+1 FROM seq WHERE n<502
	) INSERT INTO content_articles(id, business_key) SELECT printf('%015d', n),printf('case-%04d', n) FROM seq`).Execute()
	if err != nil {
		t.Fatal(err)
	}
	history := recordDocumentHistory(t, pb, "articles", "case-0001")
	doc := history.List()[0]
	const unavailable = "44444444-4444-4444-8444-444444444444"
	const missingVersion = "55555555-5555-4555-8555-555555555555"
	add := func(id, table, record, role, document, revision string) {
		t.Helper()
		seedLegacyLink(t, pb, id, fmt.Sprintf(`{"contract_version":"1.0","link_id":%q,"table_id":%q,"record_id":%q,"document_id":%q,"revision_id":%q,"role":%q,"order":0}`, id, table, record, document, revision, role))
	}
	add("current", "articles", "case-0001", "source", doc.DocumentID, doc.EffectiveRevisionID)
	add("outside", "articles", "record-1", "source", doc.DocumentID, missingVersion)
	add("archived", "articles", "case-0502", "source", doc.DocumentID, missingVersion)
	add("another", "notes", "case-0501", "source", doc.DocumentID, missingVersion)
	add("first", "articles", "case-0002", "source", unavailable, missingVersion)
	add("late-a", "articles", "case-0501", "reference", doc.DocumentID, missingVersion)
	add("late-b", "articles", "case-0501", "supporting", doc.DocumentID, missingVersion)
	input := query.TableQuery{Keyword: "CASE-", Limit: 500}
	originals, err := service.ReadRecordDocuments(ctx, "articles", input)
	if err != nil || originals.Summary.MatchedRecords != 501 {
		t.Fatalf("originals %v %v", originals.Summary, err)
	}
	for i, want := range []string{"first", "late-a", "late-b"} {
		page, err := service.ReadRecordPins(ctx, "articles", input, RecordWindow{Offset: i, Limit: 1}, history)
		if err != nil || page.Version != originals.Summary.Version || page.Total != 3 || len(page.Items) != 1 ||
			page.Offset != i || page.Items[0].LinkID != want || page.Items[0].Title != nil || page.Items[0].Summary != nil {
			t.Fatalf("use %s: page=%+v, err=%v", want, page, err)
		}
		row := page.Items[0]
		if row.Versions.Pinned != nil || (i == 0 && (row.Versions.RelativePath != nil || row.Versions.Effective != nil)) ||
			(i > 0 && (row.RecordID != "case-0501" || row.Versions.Effective == nil || row.Versions.Effective.RevisionID != doc.EffectiveRevisionID)) {
			t.Fatalf("unavailable pin was hidden or substituted: %+v", row)
		}
	}
	empty, err := service.ReadRecordPins(ctx, "articles", query.TableQuery{Keyword: "case-0001"}, RecordWindow{Limit: 1}, history)
	if err != nil || empty.Total != 0 || empty.Items == nil || len(empty.Items) != 0 {
		t.Fatalf("follow or pin to current counted as different: %+v %v", empty, err)
	}
	// An invalid pin must not disappear from the totals even on an earlier page.
	add("bad", "articles", "case-0501", "reference", doc.DocumentID, "broken")
	if _, err := service.ReadRecordPins(ctx, "articles", input, RecordWindow{Limit: 1}, history); err == nil {
		t.Fatal("malformed revision was silently omitted")
	}
}
