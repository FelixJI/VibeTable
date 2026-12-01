package filehistory

import (
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"time"
)

func TestDocumentIndexFiltersPreserveRangeBoundariesAndMembership(t *testing.T) {
	f := newHistoryFixture(t)
	save := func(id, path, content string) SaveResult {
		t.Helper()
		r, err := f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: id, Path: path, Kind: RevisionFormal, Content: []byte(content)})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	a := save(testDocumentOne, "reports/A.txt", "a")
	b := save(testDocumentTwo, "archive/B.md", "three")
	atA := a.Revision.CreatedAt.Format(time.RFC3339Nano)
	atB := b.Revision.CreatedAt.Format(time.RFC3339Nano)
	both := []string{testDocumentOne, testDocumentTwo}
	first := []string{testDocumentOne}
	last := []string{testDocumentTwo}
	for _, tc := range []struct {
		name   string
		filter DocumentFilter
		want   []string
	}{
		{"relative path membership", DocumentFilter{"relativePath", "in", []any{"REPORTS/A.TXT", "no-file"}}, first},
		{"mime membership", DocumentFilter{"mimeType", "in", []string{"text/plain"}}, both},
		{"active documents", DocumentFilter{"status", "in", []string{"active", "deleted"}}, both},
		{"exact size", DocumentFilter{"sizeBytes", "eq", json.Number("1")}, first},
		{"larger than boundary", DocumentFilter{"sizeBytes", "gt", 1}, last},
		{"smaller than boundary", DocumentFilter{"sizeBytes", "lt", int64(5)}, first},
		{"size upper boundary", DocumentFilter{"sizeBytes", "lte", uint64(1)}, first},
		{"inclusive size range", DocumentFilter{"sizeBytes", "between", []any{float32(1), json.Number("5")}}, both},
		{"exact effective time", DocumentFilter{"effectiveRevisionCreatedAt", "eq", atA}, first},
		{"before effective time", DocumentFilter{"effectiveRevisionCreatedAt", "before", atB}, first},
		{"after effective time", DocumentFilter{"effectiveRevisionCreatedAt", "after", atA}, last},
		{"inclusive time range", DocumentFilter{"effectiveRevisionCreatedAt", "between", []string{atA, atB}}, both},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result, err := f.service.QueryDocuments(DocumentQueryRequest{Logic: "and", Limit: 20, Filters: []DocumentFilter{tc.filter}, Sort: []DocumentSort{{Field: "documentId", Direction: "asc"}}})
			if err != nil {
				t.Fatal(err)
			}
			var got []string
			for _, d := range result.Documents {
				got = append(got, d.DocumentID)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("matched %v, want %v", got, tc.want)
			}
		})
	}
	for _, filter := range []DocumentFilter{
		{"extension", "in", []any{"txt", 9}},
		{"status", "in", []string{"active", "missing"}},
		{"status", "contains", "active"},
		{"sizeBytes", "between", []any{1, "5"}},
		{"sizeBytes", "between", []any{1}},
		{"effectiveRevisionCreatedAt", "between", []string{atA, "tomorrow"}},
		{"effectiveRevisionCreatedAt", "before", nil},
	} {
		if _, err := f.service.QueryDocuments(DocumentQueryRequest{Logic: "and", Limit: 20, Filters: []DocumentFilter{filter}}); !errors.Is(err, ErrDocumentQueryInvalid) {
			t.Fatalf("invalid filter %#v returned %v", filter, err)
		}
	}
}
