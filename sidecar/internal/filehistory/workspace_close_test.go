package filehistory

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestWorkspaceCloseKeepsUndeliveredHistoryForReopenedWriter(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "head.db")
	heads, err := OpenPersistentHeadStore(path)
	if err != nil {
		t.Fatal(err)
	}
	f.service, err = OpenCurrent(ctx, f.repository, f.coordinator, heads)
	if err != nil {
		t.Fatal(err)
	}
	saved, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "note.txt", Kind: RevisionFormal, Content: []byte("current")})
	if err != nil {
		t.Fatal(err)
	}
	pending, err := heads.Pending(ctx, 1)
	if err != nil || len(pending) != 1 {
		t.Fatalf("expected one undelivered event: %v", err)
	}
	event := pending[0]
	if err := heads.Close(); err != nil {
		t.Fatal(err)
	}
	assertClosed := func(err error) {
		t.Helper()
		if err == nil || err.Error() != "filehistory.head_store_closed" {
			t.Fatalf("closed workspace returned %v", err)
		}
	}
	_, err = OpenCurrent(ctx, f.repository, f.coordinator, heads)
	assertClosed(err)
	_, err = heads.Pending(ctx, 1)
	assertClosed(err)
	assertClosed(heads.Acknowledge(ctx, event.EventID, event.SourceEpoch, event.SourceSequence))
	_, _, err = heads.LoadOperationReceipt(ctx, testWorkspaceID, "old-operation")
	assertClosed(err)
	_, err = f.service.Rename(ctx, f.token, testDocumentOne, "new.txt", &saved.Revision.RevisionID)
	assertClosed(err)
	reopened, err := OpenPersistentHeadStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	service, err := OpenCurrent(ctx, f.repository, f.coordinator, reopened)
	if err != nil {
		t.Fatal(err)
	}
	doc, err := service.Inspect(testDocumentOne)
	if err != nil || doc.RelativePath != "note.txt" || service.Root() != saved.Root {
		t.Fatalf("closed writer changed visible document: %#v %v", doc, err)
	}
	pending, err = reopened.Pending(ctx, 1)
	if err != nil || len(pending) != 1 || pending[0].EventID != event.EventID {
		t.Fatalf("lost pending event: %#v %v", pending, err)
	}
	if err := reopened.Acknowledge(ctx, event.EventID, event.SourceEpoch, event.SourceSequence); err != nil {
		t.Fatal(err)
	}
	if _, err := reopened.Pending(ctx, 0); err == nil {
		t.Fatal("accepted zero delivery budget")
	}
	if _, err := ReadPersistentMutationRevision(ctx, filepath.Dir(path), testWorkspaceID); !errors.Is(err, ErrStateCorrupt) {
		t.Fatalf("offline verifier accepted a directory as a database: %v", err)
	}
}
