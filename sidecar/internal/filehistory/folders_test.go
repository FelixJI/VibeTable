package filehistory

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func TestOrganizeEmptyFolderSurvivesReopenAndSnapshot(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := context.Background()
	if err := f.service.Organize(ctx, f.token, "folder/empty", []MoveEntry{}); err != nil {
		t.Fatal(err)
	}
	root, _ := f.service.Head()
	reopened, err := Open(ctx, f.repository, f.coordinator, root)
	if err != nil || !reflect.DeepEqual(reopened.Folders(), []string{"folder", "folder/empty"}) {
		t.Fatalf("reopen err=%v", err)
	}
	if err := f.service.Organize(ctx, f.token, "later", nil); err != nil {
		t.Fatal(err)
	}
	_, counters := f.coordinator.Current()
	staged, err := f.service.StageSnapshotRestore(ctx, writecoordinator.WriteIntent{Token: f.token, MutationRevision: counters.MutationRevision + 1}, root)
	if err != nil {
		t.Fatal(err)
	}
	_, folders, err := loadDocumentsFromRoot(ctx, f.repository, f.token.WorkspaceID, staged.NextHead.Root)
	if err != nil || !reflect.DeepEqual(folders, []string{"folder/empty"}) {
		t.Fatalf("restored folders=%v err=%v", folders, err)
	}
}

func TestOrganizeConflictPreservesMaterializedFilesAndRevisionTrees(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := context.Background()
	directory := t.TempDir()
	files := filepath.Join(directory, "files")
	materializer, err := OpenMaterializer(files, filepath.Join(directory, "journal"), f.repository)
	if err != nil {
		t.Fatal(err)
	}
	f.service.materializer = materializer
	first, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "a/report.txt", Kind: RevisionFormal, Content: []byte("first")})
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo, Path: "b/report.txt", Kind: RevisionFormal, Content: []byte("second")})
	if err != nil {
		t.Fatal(err)
	}
	root, _ := f.service.Head()
	entries := []MoveEntry{{DocumentID: testDocumentOne, ExpectedPath: "a/report.txt", ExpectedRevisionID: first.Revision.RevisionID}}
	if err := f.service.Organize(ctx, f.token, "b", entries); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("conflict=%v", err)
	}
	if actual, _ := f.service.Head(); actual != root {
		t.Fatal("failed move published a root")
	}
	assertMaterializedContent(t, files, "a/report.txt", "first")
	assertMaterializedContent(t, files, "b/report.txt", "second")
	if err := f.service.Organize(ctx, f.token, "c", entries); err != nil {
		t.Fatal(err)
	}
	moved, err := f.service.Inspect(testDocumentOne)
	if err != nil || moved.RelativePath != "c/report.txt" || !reflect.DeepEqual(first.Document.Revisions, moved.Revisions) || moved.EffectiveRevisionID != first.Revision.RevisionID {
		t.Fatalf("move=%#v err=%v", moved, err)
	}
	assertMaterializedContent(t, files, "c/report.txt", "first")
	for _, folder := range []string{"a", "b", "c", ""} {
		result, err := f.service.QueryDocuments(DocumentQueryRequest{Logic: "or", Limit: 1, Folder: &folder})
		want := 0
		if folder == "b" || folder == "c" {
			want = 1
		}
		if err != nil || len(result.Documents) != want {
			t.Fatalf("browse %q: %v err=%v", folder, result.Documents, err)
		}
	}
	if err := f.service.Organize(ctx, f.token, "d", entries); !errors.Is(err, ErrPathStale) {
		t.Fatalf("stale move=%v", err)
	}
}
