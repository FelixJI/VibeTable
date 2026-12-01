package filehistory

import (
	"errors"
	"testing"
)

func TestEditorRetriesPreserveCurrentLeafAndRejectAmbiguousDestinations(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	first, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "Report.txt", Kind: RevisionFormal, Content: []byte("first")})
	if err != nil {
		t.Fatal(err)
	}
	blocked, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo, Path: "Other.txt", Kind: RevisionFormal, Content: []byte("other")})
	if err != nil {
		t.Fatal(err)
	}
	expected := &first.Revision.RevisionID
	same, err := f.service.Rename(ctx, f.token, testDocumentOne, "Report.txt", expected)
	if err != nil || !same.NoOp {
		t.Fatalf("repeating rename: %#v %v", same, err)
	}
	same, err = f.service.ActivateLeaf(ctx, f.token, testDocumentOne, *expected, expected)
	if err != nil || !same.NoOp {
		t.Fatalf("reactivating effective leaf: %#v %v", same, err)
	}
	if _, err := f.service.Rename(ctx, f.token, testDocumentOne, "OTHER.txt", expected); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("occupied name: %v", err)
	}
	if _, err := f.service.ActivateLeaf(ctx, f.token, testDocumentOne, blocked.Revision.RevisionID, expected); !errors.Is(err, ErrRevisionNotFound) {
		t.Fatalf("foreign revision: %v", err)
	}
	_, err = f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "Other.txt", Kind: RevisionFormal, Content: []byte("conflict")})
	if !errors.Is(err, ErrPathConflict) {
		t.Fatalf("saving over another document: %v", err)
	}
	_, err = f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, ParentRevisionID: blocked.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("foreign")})
	if !errors.Is(err, ErrRevisionNotFound) {
		t.Fatalf("save with a foreign parent: %v", err)
	}
	if current := f.service.Root(); current != blocked.Root {
		t.Fatalf("rejected edits advanced head to %s", current)
	}
	_, counters := f.coordinator.Current()
	if counters.MutationRevision != blocked.MutationRevision {
		t.Fatalf("rejected edits consumed a revision: %#v", counters)
	}
}

func TestRevisionAllocationFailureCanRetryBothSaveAndRestore(t *testing.T) {
	f := newHistoryFixture(t)
	allocated := testClaimID
	var err error
	f.service, err = New(f.repository, f.coordinator, WithIDGenerator(func() (string, error) { return allocated, nil }))
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	req := SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "notes.txt", Kind: RevisionFormal, Content: []byte("original")}
	first, err := f.save(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	allocated = testDocumentTwo
	req.Content = []byte("second")
	second, err := f.save(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	req.Content = []byte("third")
	restore := RestoreRequest{Token: f.token, DocumentID: testDocumentOne, TargetRevisionID: first.Revision.RevisionID}
	for _, invalid := range []string{"", first.Revision.RevisionID} {
		allocated = invalid
		if _, err := f.save(ctx, req); err == nil {
			t.Fatal("save reused an invalid revision id")
		}
		if _, err := f.restore(ctx, restore); err == nil {
			t.Fatal("restore reused an invalid revision id")
		}
		doc, err := f.service.Inspect(testDocumentOne)
		if err != nil || f.service.Root() != second.Root || len(doc.Revisions) != 2 || doc.NextRevisionOrdinal != 3 || doc.NextFormalVersion != 3 {
			t.Fatalf("allocation failure changed history: %#v %v", doc, err)
		}
	}
	allocated = testDeviceID
	recovered, err := f.restore(ctx, restore)
	if err != nil || recovered.Revision.RevisionOrdinal != 3 || recovered.Revision.ObjectID != first.Revision.ObjectID {
		t.Fatalf("restore retry: %#v %v", recovered, err)
	}
}
