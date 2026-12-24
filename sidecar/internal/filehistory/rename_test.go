package filehistory

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestRenameChangesOnlyTheNameOfTheWorkingFile(t *testing.T) {
	for _, tc := range []struct{ source, name, target string }{
		{"交接/扫描件 01.txt", "技术协议.盖章件.txt", "交接/技术协议.盖章件.txt"},
		{"README", "说明", "说明"},
		{".env", "开发.env", "开发.env"},
	} {
		t.Run(tc.source, func(t *testing.T) {
			f := newTopologyFixture(t)
			first := f.importFile(t, testDocumentOne, tc.source)
			saved, err := f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: testDocumentOne, ParentRevisionID: first.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("signed")})
			if err != nil {
				t.Fatal(err)
			}
			entry := MoveEntry{DocumentID: testDocumentOne, ExpectedRevisionID: saved.Revision.RevisionID, ExpectedPath: tc.source}
			beforeFolders := f.service.Folders()
			if err := f.service.RenameWorkingFile(t.Context(), f.token, entry, tc.name); err != nil {
				t.Fatal(err)
			}
			got, err := f.service.Inspect(testDocumentOne)
			want := saved.Document
			want.RelativePath = tc.target
			want.TopologyRevision++
			if err != nil || !reflect.DeepEqual(got, want) || !reflect.DeepEqual(f.service.Folders(), beforeFolders) {
				t.Fatalf("rename modified more than the topology: %+v (err %v)", got, err)
			}
			assertMaterializedContent(t, f.materializer.filesRoot, tc.target, "signed")
			if _, err := os.Stat(filepath.Join(f.materializer.filesRoot, tc.source)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("old working file still present: %v", err)
			}
			page, err := f.service.QueryDocuments(DocumentQueryRequest{Logic: "and", Limit: 2})
			if err != nil || len(page.Documents) != 1 || page.Documents[0].DocumentID != entry.DocumentID || page.Documents[0].DisplayName != tc.name {
				t.Fatalf("wrong file projection: %+v, %v", page, err)
			}
			if err := f.service.RenameWorkingFile(t.Context(), f.token, entry, "旧请求"+filepath.Ext(tc.name)); !errors.Is(err, ErrPathStale) {
				t.Fatalf("old path was not retired: %v", err)
			}
		})
	}
}

func TestRenamePreservesLeadingDotExtensions(t *testing.T) {
	for _, tc := range []struct{ source, name string }{
		{"README", ".pdf"},
		{".json", ".env"},
		{".json", "README"},
	} {
		t.Run(tc.source+" to "+tc.name, func(t *testing.T) {
			f := newTopologyFixture(t)
			first := f.importFile(t, testDocumentOne, tc.source)
			entry := MoveEntry{DocumentID: testDocumentOne, ExpectedRevisionID: first.Revision.RevisionID, ExpectedPath: tc.source}
			before, version := f.service.Head()
			if err := f.service.RenameWorkingFile(t.Context(), f.token, entry, tc.name); !errors.Is(err, ErrPathInvalid) {
				t.Fatalf("changed extension: %v", err)
			}
			if after, current := f.service.Head(); after != before || current != version {
				t.Fatal("rejected rename published a change")
			}
			if _, err := os.Stat(filepath.Join(f.materializer.filesRoot, tc.source)); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestRenameRejectsAliasesAndUncommittedEditsWithoutPublishing(t *testing.T) {
	f := newTopologyFixture(t)
	first := f.importFile(t, testDocumentOne, "docs/original.txt")
	second := f.importFile(t, testDocumentTwo, "docs/other.txt")
	if err := f.service.Organize(t.Context(), f.token, "docs/empty.txt", nil); err != nil {
		t.Fatal(err)
	}
	files := f.materializer.filesRoot
	occupied := filepath.Join(files, "docs", "untracked.txt")
	if err := os.WriteFile(occupied, []byte("local"), 0o600); err != nil {
		t.Fatal(err)
	}
	entry := MoveEntry{DocumentID: testDocumentOne, ExpectedPath: first.Document.RelativePath, ExpectedRevisionID: first.Revision.RevisionID}
	before, _ := f.service.Head()
	for _, name := range []string{"", "  .txt", "original.txt", "../report.txt", "sub/report.txt", "sub\\report.txt", "COM1.txt", "bad:name.txt", "report.pdf", "report.txt."} {
		if err := f.service.RenameWorkingFile(t.Context(), f.token, entry, name); !errors.Is(err, ErrPathInvalid) {
			t.Errorf("name %q: %v", name, err)
		}
	}
	for _, name := range []string{"ORIGINAL.txt", "OTHER.txt", "empty.txt", "untracked.txt"} {
		if err := f.service.RenameWorkingFile(t.Context(), f.token, entry, name); !errors.Is(err, ErrPathConflict) {
			t.Errorf("collision %q: %v", name, err)
		}
	}
	stale := entry
	stale.ExpectedRevisionID = second.Revision.RevisionID
	if err := f.service.RenameWorkingFile(t.Context(), f.token, stale, "revised.txt"); !errors.Is(err, ErrRevisionConflict) {
		t.Fatalf("revision: %v", err)
	}
	stale.ExpectedPath = "../original.txt"
	if err := f.service.RenameWorkingFile(t.Context(), f.token, stale, "outside.txt"); !errors.Is(err, ErrPathInvalid) {
		t.Fatalf("source: %v", err)
	}
	assertMaterializedContent(t, files, entry.ExpectedPath, "first")
	if err := os.WriteFile(filepath.Join(files, entry.ExpectedPath), []byte("external edit"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := f.service.RenameWorkingFile(t.Context(), f.token, entry, "revised.txt"); !errors.Is(err, ErrPathStale) {
		t.Fatalf("working copy: %v", err)
	}
	if after, _ := f.service.Head(); after != before {
		t.Fatal("a rejected rename published a new head")
	}
	assertMaterializedContent(t, files, entry.ExpectedPath, "external edit")
	assertMaterializedContent(t, files, second.Document.RelativePath, "first")
	assertMaterializedContent(t, files, "docs/untracked.txt", "local")
	if _, err := os.Stat(filepath.Join(files, "docs", "revised.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected new file: %v", err)
	}
}
