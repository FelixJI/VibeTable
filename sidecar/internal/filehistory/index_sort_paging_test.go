package filehistory

import "testing"

func TestFileLibrarySortResumesFromEffectiveMetadata(t *testing.T) {
	f := newHistoryFixture(t)
	first, err := f.service.Save(t.Context(), SaveRequest{Token: f.token, CreatedBy: "writer", DeviceID: testDeviceID, DocumentID: testDocumentOne, Path: "report.txt", Kind: RevisionAutosave, Content: []byte("draft"), MimeType: "text/plain"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.service.Save(t.Context(), SaveRequest{Token: f.token, CreatedBy: "writer", DeviceID: testDeviceID, DocumentID: testDocumentTwo, Path: "report.csv", Kind: RevisionFormal, Content: []byte("final"), MimeType: "text/csv"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.service.Delete(t.Context(), f.token, testDocumentOne, &first.Revision.RevisionID)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ field, first, second string }{
		{"mimeType", testDocumentTwo, testDocumentOne}, {"extension", testDocumentTwo, testDocumentOne},
		{"formalVersion", testDocumentOne, testDocumentTwo}, {"effectiveRevisionCreatedAt", testDocumentOne, testDocumentTwo},
		{"status", testDocumentTwo, testDocumentOne},
	} {
		t.Run(tc.field, func(t *testing.T) {
			req := DocumentQueryRequest{Limit: 1, Logic: "and", Sort: []DocumentSort{{Field: tc.field, Direction: "asc"}}}
			first, err := f.service.QueryDocuments(req)
			if err != nil || len(first.Documents) != 1 || first.Documents[0].DocumentID != tc.first || first.NextCursor == nil {
				t.Fatalf("first page: %#v %v", first, err)
			}
			req.Cursor = first.NextCursor
			second, err := f.service.QueryDocuments(req)
			if err != nil || len(second.Documents) != 1 || second.Documents[0].DocumentID != tc.second || second.NextCursor != nil {
				t.Fatalf("second page: %#v %v", second, err)
			}
		})
	}
}
