package filehistory

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func TestUncommittedMaterializationRestoresWholeBatchOnReopen(t *testing.T) {
	ctx := t.Context()
	fixture := newHistoryFixture(t)
	first, err := fixture.save(ctx, SaveRequest{Token: fixture.token, DocumentID: testDocumentOne,
		Path: "notes.txt", Kind: RevisionFormal, Content: []byte("original")})
	if err != nil {
		t.Fatal(err)
	}
	changed, err := fixture.save(ctx, SaveRequest{Token: fixture.token, DocumentID: testDocumentOne,
		ExpectedEffectiveRevision: stringRef(first.Revision.RevisionID), Kind: RevisionFormal, Content: []byte("updated")})
	if err != nil {
		t.Fatal(err)
	}
	added, err := fixture.save(ctx, SaveRequest{Token: fixture.token, DocumentID: testDocumentTwo,
		Path: "new.txt", Kind: RevisionFormal, Content: []byte("new")})
	if err != nil {
		t.Fatal(err)
	}

	root := t.TempDir()
	files, journal := filepath.Join(root, "files"), filepath.Join(root, "journal")
	materializer, err := OpenMaterializer(files, journal, fixture.repository)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(files, "notes.txt"), []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	current := map[string]Document{testDocumentOne: first.Document}
	next := map[string]Document{testDocumentOne: changed.Document, testDocumentTwo: added.Document}
	intent := writecoordinator.WriteIntent{Token: fixture.token, MutationRevision: 4}
	if err := materializer.PrepareAndApply(ctx, intent, current, next); err != nil {
		t.Fatal(err)
	}
	assertMaterializedContent(t, files, "notes.txt", "updated")
	assertMaterializedContent(t, files, "new.txt", "new")

	reopened, err := OpenMaterializer(files, journal, fixture.repository)
	if err != nil {
		t.Fatal(err)
	}
	// A caller from an older write cannot finalize, undo, or overwrite the
	// pending write before recovery consults the published head.
	if err := reopened.Rollback(intent.MutationRevision - 1); !errors.Is(err, ErrMaterializerCorrupt) {
		t.Fatalf("rollback older revision: %v", err)
	}
	if err := reopened.Finalize(intent.MutationRevision - 1); !errors.Is(err, ErrMaterializerCorrupt) {
		t.Fatalf("finalize older revision: %v", err)
	}
	if err := reopened.PrepareAndApply(ctx, intent, current, next); !errors.Is(err, ErrMaterializerCorrupt) {
		t.Fatalf("second prepare while recovering: %v", err)
	}
	assertMaterializedContent(t, files, "notes.txt", "updated")
	if err := reopened.Recover(CurrentHead{}, false); err != nil {
		t.Fatal(err)
	}
	if err := reopened.Recover(CurrentHead{}, false); err != nil {
		t.Fatalf("repeated recovery: %v", err)
	}
	assertMaterializedContent(t, files, "notes.txt", "original")
	if _, err := os.Stat(filepath.Join(files, "new.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("new document after rollback: %v", err)
	}
	entries, err := os.ReadDir(journal)
	if err != nil || len(entries) != 0 {
		t.Fatalf("journal after rollback: %v, %v", entries, err)
	}
}
