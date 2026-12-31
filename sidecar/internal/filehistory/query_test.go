package filehistory

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"
)

func TestQueryDocumentsProjectsEffectiveRevisionAndBooleanMetadata(t *testing.T) {
	fixture := newHistoryFixture(t)
	ctx := context.Background()
	first, err := fixture.save(ctx, SaveRequest{
		Token: fixture.token, DocumentID: testDocumentOne, Path: "reports/Quarter Plan.md",
		Kind: RevisionFormal, Content: []byte("alpha"),
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = fixture.save(ctx, SaveRequest{
		Token: fixture.token, DocumentID: testDocumentTwo, Path: "exports/summary.json",
		Kind: RevisionFormal, Content: []byte("{\"ok\":true}"),
	})
	if err != nil {
		t.Fatal(err)
	}

	result, err := fixture.service.QueryDocuments(DocumentQueryRequest{
		Logic: "and",
		Filters: []DocumentFilter{
			{Field: "displayName", Operator: "contains", Value: "quarter"},
			{Field: "sizeBytes", Operator: "gte", Value: float64(5)},
		},
		Sort:  []DocumentSort{{Field: "effectiveRevisionCreatedAt", Direction: "desc"}},
		Limit: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Documents) != 1 {
		t.Fatalf("documents = %#v", result.Documents)
	}
	document := result.Documents[0]
	if document.DocumentID != testDocumentOne ||
		document.RelativePath != "reports/Quarter Plan.md" ||
		document.DisplayName != "Quarter Plan.md" ||
		document.Extension != "md" ||
		document.MimeType != "text/plain" ||
		document.SizeBytes != 5 ||
		document.EffectiveRevisionID != first.Revision.RevisionID ||
		document.EffectiveRevisionCreatedAt.IsZero() ||
		document.FormalVersion == nil || *document.FormalVersion != 1 ||
		document.Status != "active" || result.TopologyRevision == 0 {
		t.Fatalf("summary = %#v, topology = %d", document, result.TopologyRevision)
	}
	*document.FormalVersion = 99
	reloaded, err := fixture.service.QueryDocuments(DocumentQueryRequest{
		Logic: "and",
		Filters: []DocumentFilter{
			{Field: "documentId", Operator: "eq", Value: testDocumentOne},
		},
		Limit: 1,
	})
	if err != nil || len(reloaded.Documents) != 1 ||
		reloaded.Documents[0].FormalVersion == nil ||
		*reloaded.Documents[0].FormalVersion != 1 {
		t.Fatalf("caller mutated authoritative summary state: %#v, %v", reloaded, err)
	}

	orResult, err := fixture.service.QueryDocuments(DocumentQueryRequest{
		Logic: "or",
		Filters: []DocumentFilter{
			{Field: "extension", Operator: "eq", Value: "md"},
			{Field: "extension", Operator: "eq", Value: "json"},
		},
		Sort:  []DocumentSort{{Field: "displayName", Direction: "asc"}},
		Limit: 50,
	})
	if err != nil || len(orResult.Documents) != 2 {
		t.Fatalf("OR result = %#v, %v", orResult, err)
	}

	identityResult, err := fixture.service.QueryDocuments(DocumentQueryRequest{
		Logic: "and",
		Filters: []DocumentFilter{
			{Field: "documentId", Operator: "eq", Value: testDocumentTwo},
		},
		Sort:  []DocumentSort{{Field: "documentId", Direction: "asc"}},
		Limit: 1,
	})
	if err != nil || len(identityResult.Documents) != 1 ||
		identityResult.Documents[0].DocumentID != testDocumentTwo {
		t.Fatalf("identity result = %#v, %v", identityResult, err)
	}
}

func TestQueryDocumentsDoesNotExposeLocalSequenceForMutation(t *testing.T) {
	fixture := newHistoryFixture(t)
	_, err := fixture.save(context.Background(), SaveRequest{
		Token: fixture.token, DocumentID: testDocumentOne, Path: "draft.txt",
		Kind: RevisionFormal, Content: []byte("draft"), Provisional: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	request := DocumentQueryRequest{Logic: "and", Limit: 1}
	first, err := fixture.service.QueryDocuments(request)
	if err != nil || len(first.Documents) != 1 || first.Documents[0].LocalSequence == nil {
		t.Fatalf("provisional page = %#v, %v", first, err)
	}
	original := *first.Documents[0].LocalSequence
	*first.Documents[0].LocalSequence = original + 1
	second, err := fixture.service.QueryDocuments(request)
	if err != nil || len(second.Documents) != 1 || second.Documents[0].LocalSequence == nil ||
		*second.Documents[0].LocalSequence != original {
		t.Fatalf("changing the result mutated the authoritative local sequence: %#v, %v", second, err)
	}
}

func TestQueryDocumentsCursorIsStableAndRevisionBound(t *testing.T) {
	fixture := newHistoryFixture(t)
	ctx := context.Background()
	first, err := fixture.save(ctx, SaveRequest{
		Token: fixture.token, DocumentID: testDocumentOne, Path: "a.txt",
		Kind: RevisionFormal, Content: []byte("a"),
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = fixture.save(ctx, SaveRequest{
		Token: fixture.token, DocumentID: testDocumentTwo, Path: "b.txt",
		Kind: RevisionFormal, Content: []byte("b"),
	})
	if err != nil {
		t.Fatal(err)
	}
	request := DocumentQueryRequest{
		Logic: "and", Sort: []DocumentSort{{Field: "relativePath", Direction: "asc"}}, Limit: 1,
	}
	page, err := fixture.service.QueryDocuments(request)
	if err != nil || len(page.Documents) != 1 || page.NextCursor == nil {
		t.Fatalf("first page = %#v, %v", page, err)
	}
	mismatched := request
	mismatched.Sort = []DocumentSort{{Field: "relativePath", Direction: "desc"}}
	mismatched.Cursor = page.NextCursor
	if _, err := fixture.service.QueryDocuments(mismatched); !errors.Is(err, ErrDocumentQueryInvalid) {
		t.Fatalf("mismatched cursor error = %v", err)
	}
	tamperedValue := *page.NextCursor + "A"
	tampered := request
	tampered.Cursor = &tamperedValue
	if _, err := fixture.service.QueryDocuments(tampered); !errors.Is(err, ErrDocumentQueryInvalid) {
		t.Fatalf("tampered cursor error = %v", err)
	}
	request.Cursor = page.NextCursor
	second, err := fixture.service.QueryDocuments(request)
	if err != nil || len(second.Documents) != 1 || second.Documents[0].DocumentID == page.Documents[0].DocumentID {
		t.Fatalf("second page = %#v, %v", second, err)
	}

	_, err = fixture.save(ctx, SaveRequest{
		Token: fixture.token, DocumentID: testDocumentOne,
		ExpectedEffectiveRevision: stringRef(first.Revision.RevisionID),
		Kind:                      RevisionFormal, Content: []byte("changed"),
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = fixture.service.QueryDocuments(request)
	if !errors.Is(err, ErrDocumentCursorStale) {
		t.Fatalf("stale cursor error = %v", err)
	}
}

func TestReferenceScopePrecedesPaginationAndTracksLinkChanges(t *testing.T) {
	fixture := newHistoryFixture(t)
	fixture.service.documents = revisionTrees(205, 1)
	linked := make(map[string]bool)
	for i := 101; i < 205; i++ {
		linked[fmt.Sprintf("document-%05d", i)] = true
	}
	revision := int64(7)
	reads := 0
	read := func() (DocumentReferences, error) {
		reads++
		return DocumentReferences{Linked: linked, Revision: revision}, nil
	}
	request := DocumentQueryRequest{
		Folder: stringRef("documents"), Logic: "or", Limit: 100,
		Filters: []DocumentFilter{{Field: "sizeBytes", Operator: "lte", Value: 199}, {Field: "sizeBytes", Operator: "gt", Value: 200}},
		Sort:    []DocumentSort{{Field: "documentId", Direction: "asc"}},
	}
	query := func() DocumentQueryResult {
		t.Helper()
		result, err := fixture.service.QueryDocumentsWithReferences(request, read)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	all := query()
	if reads != 0 || all.RecordSummary != nil || len(all.Documents) != 100 || all.NextCursor == nil {
		t.Fatal("ordinary paging consulted references or returned an incomplete page")
	}
	request.ReferenceState = stringRef("linked")
	first := query()
	if reads != 1 || len(first.Documents) != 100 || first.NextCursor == nil ||
		first.Documents[0].DocumentID != "document-00101" || first.Documents[99].DocumentID != "document-00201" {
		t.Fatalf("linked page 1: reads=%d count=%d", reads, len(first.Documents))
	}
	request.Cursor = first.NextCursor
	last := query()
	if reads != 2 || len(last.Documents) != 3 || last.Documents[2].DocumentID != "document-00204" || last.NextCursor != nil {
		t.Fatalf("linked page 2: reads=%d count=%d", reads, len(last.Documents))
	}

	delete(linked, "document-00101")
	revision++
	if _, err := fixture.service.QueryDocumentsWithReferences(request, read); !errors.Is(err, ErrDocumentCursorStale) {
		t.Fatalf("changed links must invalidate the old page: %v", err)
	}
	request.ReferenceState = stringRef("unlinked")
	if _, err := fixture.service.QueryDocumentsWithReferences(request, read); !errors.Is(err, ErrDocumentQueryInvalid) {
		t.Fatalf("linked cursor reused for unlinked: %v", err)
	}
	request.Cursor = nil
	first = query()
	request.Cursor = first.NextCursor
	last = query()
	if len(first.Documents) != 100 || len(last.Documents) != 2 || last.Documents[1].DocumentID != "document-00101" {
		t.Fatalf("unlinked counts after removal: %d and %d", len(first.Documents), len(last.Documents))
	}
	request.Cursor = nil
	request.Folder = stringRef("other")
	if len(query().Documents) != 0 {
		t.Fatal("OR leaked documents from another folder")
	}
}

func TestRecordScopePagesUseWholeQueryAndBindTheRecordSnapshot(t *testing.T) {
	service := newHistoryFixture(t).service
	service.documents = revisionTrees(207, 1)
	linked := make(map[string]bool)
	for i := 101; i < 207; i++ {
		linked[fmt.Sprintf("document-%05d", i)] = true
	}
	other := service.documents["document-00206"]
	other.RelativePath = "other/outside.txt"
	service.documents[other.DocumentID] = other

	summary := RecordDocumentSummary{MatchedRecords: 501, LinkedRecords: 2, DocumentCount: len(linked), Version: "set-1"}
	version := RecordQueryVersion{Schema: "s1", Data: 7, ClockPeriod: "period-1"}
	snapshot := DocumentReferences{Linked: linked, Revision: 4, RecordVersion: version, Summary: &summary}
	reads := 0
	read := func() (DocumentReferences, error) {
		reads++
		return snapshot, nil
	}
	request := DocumentQueryRequest{
		RecordScope: []byte(`{"tableId":"orders","keyword":"north","filters":[]}`),
		Folder:      stringRef("documents"), Logic: "or", Limit: 100,
		Filters: []DocumentFilter{{Field: "sizeBytes", Operator: "lte", Value: 199}, {Field: "sizeBytes", Operator: "gt", Value: 200}},
		Sort:    []DocumentSort{{Field: "documentId", Direction: "asc"}},
	}
	for _, invalid := range []string{"", "  "} {
		unversioned := summary
		unversioned.Version = invalid
		snapshot.Summary = &unversioned
		if _, err := service.QueryDocumentsWithReferences(request, read); !errors.Is(err, ErrDocumentReferencesUnavailable) {
			t.Fatalf("accepted a record scope without a version: %v", err)
		}
	}
	snapshot.Summary = &summary
	reads = 0
	var got []string
	for pageIndex, count := range []int{100, 4} {
		page, err := service.QueryDocumentsWithReferences(request, read)
		if err != nil || page.RecordSummary == nil || *page.RecordSummary != summary ||
			len(page.Documents) != count || reads != pageIndex+1 || (page.NextCursor == nil) != (pageIndex == 1) {
			t.Fatalf("page %d: %d documents, summary %+v, reads %d, %v", pageIndex, len(page.Documents), page.RecordSummary, reads, err)
		}
		for _, d := range page.Documents {
			got = append(got, d.DocumentID)
		}
		if pageIndex == 0 {
			request.Cursor = page.NextCursor
		}
	}
	for i, id := range got {
		want := i + 101
		if want >= 200 {
			want++
		}
		if id != fmt.Sprintf("document-%05d", want) {
			t.Fatalf("unexpected scoped original %d: %s", i, id)
		}
	}
	changed := request
	changed.RecordScope = []byte(`{"tableId":"orders","keyword":"south","filters":[]}`)
	if _, err := service.QueryDocumentsWithReferences(changed, read); !errors.Is(err, ErrDocumentQueryInvalid) {
		t.Fatalf("cursor crossed business predicates: %v", err)
	}
	for _, next := range []RecordQueryVersion{
		{Schema: "s2", Data: 7, ClockPeriod: "period-1"},
		{Schema: "s1", Data: 8, ClockPeriod: "period-1"},
		{Schema: "s1", Data: 7, ClockPeriod: "period-2"},
	} {
		snapshot.RecordVersion = next
		if _, err := service.QueryDocumentsWithReferences(request, read); !errors.Is(err, ErrDocumentCursorStale) {
			t.Fatalf("changed table snapshot %+v: %v", next, err)
		}
	}
	snapshot.RecordVersion = version
	snapshot.Revision++
	if _, err := service.QueryDocumentsWithReferences(request, read); !errors.Is(err, ErrDocumentCursorStale) {
		t.Fatalf("changed links: %v", err)
	}
}

func TestQueryDocumentsInFilterReturnsFiftySelectedOriginalsUnderOneScope(t *testing.T) {
	service := newHistoryFixture(t).service
	service.documents = revisionTrees(51, 1)
	// Every original is authorized, so only the selection excludes the first one.
	const unselected = "document-00000"
	linked := make(map[string]bool, 51)
	for i := range 51 {
		linked[fmt.Sprintf("document-%05d", i)] = true
	}
	want := make([]string, 0, 50)
	selected := make([]any, 0, 50)
	for i := 1; i <= 50; i++ {
		id := fmt.Sprintf("document-%05d", i)
		want = append(want, id)
		// JSON decoding delivers the wire array as []any.
		selected = append(selected, id)
	}
	summary := RecordDocumentSummary{LinkedRecords: 51, DocumentCount: 51, Version: "pins-1"}
	version := RecordQueryVersion{Schema: "s1", Data: 9}
	snapshot := DocumentReferences{Linked: linked, Revision: 3, RecordVersion: version, Summary: &summary}
	reads := 0
	read := func() (DocumentReferences, error) {
		reads++
		return snapshot, nil
	}
	request := DocumentQueryRequest{
		RecordScope: []byte(`{"tableId":"orders","keyword":"pins","filters":[]}`),
		Logic:       "and", Limit: 50,
		Filters: []DocumentFilter{{Field: "documentId", Operator: "in", Value: selected}},
		Sort:    []DocumentSort{{Field: "documentId", Direction: "asc"}},
	}
	pageIDs := func(page DocumentQueryResult) string {
		t.Helper()
		ids := make([]string, 0, len(page.Documents))
		for _, document := range page.Documents {
			ids = append(ids, document.DocumentID)
		}
		return fmt.Sprint(ids)
	}
	all, err := service.QueryDocumentsWithReferences(request, read)
	if err != nil || reads != 1 || all.NextCursor != nil || pageIDs(all) != fmt.Sprint(want) {
		t.Fatalf("selected originals = %s, cursor = %v, reads = %d, %v", pageIDs(all), all.NextCursor, reads, err)
	}

	// A smaller page keeps the selection in one expression: the cursor stays
	// inside the same scope snapshot and is bound to exactly these IDs.
	request.Limit = 40
	first, err := service.QueryDocumentsWithReferences(request, read)
	if err != nil || reads != 2 || first.NextCursor == nil || pageIDs(first) != fmt.Sprint(want[:40]) {
		t.Fatalf("first page = %s, reads = %d, %v", pageIDs(first), reads, err)
	}
	request.Cursor = first.NextCursor
	last, err := service.QueryDocumentsWithReferences(request, read)
	if err != nil || reads != 3 || last.NextCursor != nil || pageIDs(last) != fmt.Sprint(want[40:]) {
		t.Fatalf("last page = %s, reads = %d, %v", pageIDs(last), reads, err)
	}
	changed := request
	changed.Filters = []DocumentFilter{{Field: "documentId", Operator: "in", Value: append([]any{unselected}, selected[:49]...)}}
	if _, err := service.QueryDocumentsWithReferences(changed, read); !errors.Is(err, ErrDocumentQueryInvalid) {
		t.Fatalf("cursor survived a changed selection: %v", err)
	}
}

func TestReferenceScopeRejectsHistoryChangedDuringLinkRead(t *testing.T) {
	fixture := newHistoryFixture(t)
	request := DocumentQueryRequest{Logic: "and", Limit: 10, ReferenceState: stringRef("unlinked")}
	// The captured link set predates this new document. Neither that snapshot
	// nor the next one should report the new, now-linked document as unlinked.
	_, err := fixture.service.QueryDocumentsWithReferences(request, func() (DocumentReferences, error) {
		_, saveErr := fixture.save(context.Background(), SaveRequest{
			Token: fixture.token, DocumentID: testDocumentOne, Path: "incoming/one.txt",
			Kind: RevisionFormal, Content: []byte("new"),
		})
		return DocumentReferences{Linked: map[string]bool{}}, saveErr
	})
	if !errors.Is(err, ErrDocumentCursorStale) {
		t.Fatalf("mixed link and history snapshots: %v", err)
	}
	result, err := fixture.service.QueryDocumentsWithReferences(request, func() (DocumentReferences, error) {
		return DocumentReferences{Linked: map[string]bool{testDocumentOne: true}, Revision: 1}, nil
	})
	if err != nil || len(result.Documents) != 0 {
		t.Fatalf("fresh unlinked page: %#v, %v", result, err)
	}
}

func TestReferenceScopeNeverTreatsUnavailableLinksAsEmpty(t *testing.T) {
	service := newHistoryFixture(t).service
	service.documents = revisionTrees(1, 1)
	request := DocumentQueryRequest{Logic: "and", Limit: 1, ReferenceState: stringRef("unlinked")}
	if _, err := service.QueryDocuments(request); !errors.Is(err, ErrDocumentReferencesUnavailable) {
		t.Fatalf("missing reference source: %v", err)
	}
	for _, read := range []func() (DocumentReferences, error){
		func() (DocumentReferences, error) { return DocumentReferences{}, nil },
		func() (DocumentReferences, error) { return DocumentReferences{}, context.Canceled },
	} {
		if page, err := service.QueryDocumentsWithReferences(request, read); err == nil || len(page.Documents) != 0 {
			t.Fatalf("unavailable references: %#v, %v", page, err)
		}
	}
	request.ReferenceState = stringRef("unknown")
	if _, err := service.QueryDocuments(request); !errors.Is(err, ErrDocumentQueryInvalid) {
		t.Fatalf("unknown reference state: %v", err)
	}
}

func TestQueryDocumentsKeysetDoesNotSkipOrRepeatDescendingTies(t *testing.T) {
	fixture := newHistoryFixture(t)
	base := time.Date(2026, time.August, 12, 0, 0, 0, 0, time.UTC)
	for _, item := range []struct {
		id   string
		path string
		size int64
	}{
		{id: "a", path: "z.txt", size: 10},
		{id: "b", path: "a.txt", size: 10},
		{id: "c", path: "c.txt", size: 9},
		{id: "d", path: "b.txt", size: 9},
		{id: "e", path: "e.txt", size: 8},
	} {
		formalVersion := uint64(1)
		revision := Revision{
			RevisionID: item.id + "-revision", DocumentID: item.id,
			FormalVersion: &formalVersion, MimeType: "text/plain",
			Size: item.size, CreatedAt: base,
		}
		fixture.service.documents[item.id] = Document{
			DocumentID: item.id, RelativePath: item.path, Status: DocumentActive,
			EffectiveRevisionID: revision.RevisionID, Revisions: []Revision{revision},
		}
	}
	fixture.service.headMutationRevision = 7
	request := DocumentQueryRequest{
		Logic: "and",
		Sort: []DocumentSort{
			{Field: "sizeBytes", Direction: "desc"},
			{Field: "relativePath", Direction: "asc"},
		},
		Limit: 2,
	}

	var ids []string
	for {
		page, err := fixture.service.QueryDocuments(request)
		if err != nil {
			t.Fatal(err)
		}
		for _, document := range page.Documents {
			ids = append(ids, document.DocumentID)
		}
		if page.NextCursor == nil {
			break
		}
		request.Cursor = page.NextCursor
	}
	if got, want := fmt.Sprint(ids), "[b a d c e]"; got != want {
		t.Fatalf("keyset order = %s, want %s", got, want)
	}
}

func TestQueryDocumentsRejectsUnknownFieldsOperatorsAndOversizedPages(t *testing.T) {
	fixture := newHistoryFixture(t)
	tests := []DocumentQueryRequest{
		{Logic: "and", Filters: []DocumentFilter{{Field: "windowsMtime", Operator: "eq", Value: "x"}}, Limit: 10},
		{Logic: "and", Filters: []DocumentFilter{{Field: "sizeBytes", Operator: "contains", Value: float64(1)}}, Limit: 10},
		{Logic: "and", Limit: 501},
	}
	for _, request := range tests {
		if _, err := fixture.service.QueryDocuments(request); !errors.Is(err, ErrDocumentQueryInvalid) {
			t.Fatalf("request %#v error = %v", request, err)
		}
	}
}

func TestQueryDocumentsKeepsPageAllocationsBoundedAcrossTenThousandRevisionTrees(t *testing.T) {
	fixture := newHistoryFixture(t)
	const (
		documentCount        = 10_000
		revisionsPerDocument = 8
		maximumAllocations   = 2_000
	)
	fixture.service.documents = revisionTrees(documentCount, revisionsPerDocument)
	fixture.service.headMutationRevision = 42
	request := DocumentQueryRequest{
		Logic: "and",
		Sort:  []DocumentSort{{Field: "documentId", Direction: "asc"}},
		Limit: 50,
	}

	var queryErr error
	allocations := testing.AllocsPerRun(3, func() {
		var result DocumentQueryResult
		result, queryErr = fixture.service.QueryDocuments(request)
		if queryErr == nil && (len(result.Documents) != request.Limit || result.NextCursor == nil) {
			queryErr = errors.New("bounded page contract was not returned")
		}
	})
	if queryErr != nil {
		t.Fatal(queryErr)
	}
	if allocations > maximumAllocations {
		t.Fatalf(
			"QueryDocuments allocations = %.0f, want <= %d for %d documents with %d revisions each",
			allocations, maximumAllocations, documentCount, revisionsPerDocument,
		)
	}
	t.Logf("QueryDocuments allocations for 10k x 8 revisions: %.0f", allocations)
}

func revisionTrees(documentCount, revisionsPerDocument int) map[string]Document {
	documents := make(map[string]Document, documentCount)
	for documentIndex := range documentCount {
		documentID := fmt.Sprintf("document-%05d", documentIndex)
		revisions := make([]Revision, revisionsPerDocument)
		for revisionIndex := range revisionsPerDocument {
			formalVersion := uint64(revisionIndex + 1)
			revisions[revisionIndex] = Revision{
				RevisionID:    fmt.Sprintf("%s-revision-%d", documentID, revisionIndex),
				DocumentID:    documentID,
				FormalVersion: &formalVersion,
				MimeType:      "text/plain",
				Size:          int64(documentIndex + revisionIndex),
				CreatedAt: time.Date(
					2026, time.August, 12, 0, 0, revisionIndex, 0, time.UTC,
				),
			}
		}
		documents[documentID] = Document{
			DocumentID:          documentID,
			RelativePath:        fmt.Sprintf("documents/%s.txt", documentID),
			Status:              DocumentActive,
			EffectiveRevisionID: revisions[len(revisions)-1].RevisionID,
			Revisions:           revisions,
		}
	}
	return documents
}

func pagedSummaries(tb testing.TB, service *Service) []FileDocumentSummary {
	tb.Helper()
	var result []FileDocumentSummary
	request := DocumentQueryRequest{Logic: "and", Limit: 500}
	for {
		page, err := service.QueryDocuments(request)
		if err != nil {
			tb.Fatal(err)
		}
		result = append(result, page.Documents...)
		if page.NextCursor == nil {
			return result
		}
		request.Cursor = page.NextCursor
	}
}

func TestSnapshotSummariesMatchesAllPagesWithDetachedMetadata(t *testing.T) {
	const count = 501
	service := &Service{documents: revisionTrees(count, 2)}
	first := service.documents["document-00000"]
	first.Status = DocumentDeleted
	service.documents[first.DocumentID] = first
	snapshot, err := service.SnapshotSummaries(t.Context(), count)
	if err != nil || !reflect.DeepEqual(snapshot, pagedSummaries(t, service)) {
		t.Fatalf("snapshot and paginated projection differ: %d summaries, %v", len(snapshot), err)
	}
	*snapshot[0].FormalVersion = 99
	if version := *service.documents[first.DocumentID].Revisions[1].FormalVersion; version != 2 {
		t.Fatalf("snapshot mutated the authoritative version to %d", version)
	}
	if _, err := service.SnapshotSummaries(t.Context(), count-1); !errors.Is(err, ErrResourceLimit) {
		t.Fatalf("oversized snapshot: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := service.SnapshotSummaries(ctx, count); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled snapshot: %v", err)
	}
	if _, err := (&Service{}).SnapshotSummaries(ctx, count); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled empty snapshot: %v", err)
	}
	service.documents[first.DocumentID] = Document{DocumentID: first.DocumentID}
	if _, err := service.SnapshotSummaries(t.Context(), count); !errors.Is(err, ErrStateCorrupt) {
		t.Fatalf("corrupt effective revision: %v", err)
	}
}

func BenchmarkDocumentSummaries(b *testing.B) {
	const count = 10_000
	service := &Service{documents: revisionTrees(count, 8)}
	b.Run("paged", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			pagedSummaries(b, service)
		}
	})
	b.Run("snapshot", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			if _, err := service.SnapshotSummaries(b.Context(), count); err != nil {
				b.Fatal(err)
			}
		}
	})
}
