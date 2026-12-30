package filehistory

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestCreateSiblingFoldersPublishesOneHeadAndKeepsOriginals(t *testing.T) {
	ctx := t.Context()
	f := newTopologyFixture(t)
	root := f.materializer.filesRoot
	doc := f.importFile(t, testDocumentOne, "旧资料/原件.txt")
	if err := f.service.Organize(ctx, f.token, "项目/合同", nil); err != nil {
		t.Fatal(err)
	}
	before, rev := f.service.Head()
	names := []string{"001", "002", "甲方"}
	p, err := f.service.PreviewFolders("项目/合同", names)
	if err != nil || !p.MissingParent || len(p.Targets) != len(names) {
		t.Fatalf("preview: %+v %v", p, err)
	}
	if _, err := os.Stat(filepath.Join(root, "项目")); !os.IsNotExist(err) {
		t.Fatalf("preview wrote to disk: %v", err)
	}
	if current, n := f.service.Head(); current != before || n != rev {
		t.Fatal("preview changed history")
	}
	apply := func() error { return f.service.CreateFolders(ctx, f.token, p.PreviewID, "项目/合同", names) }
	if err := apply(); err != nil {
		t.Fatal(err)
	}
	if err := apply(); !errors.Is(err, ErrPathStale) {
		t.Fatalf("consumed plan: %v", err)
	}
	current, n := f.service.Head()
	if n != rev+1 || current == before {
		t.Fatal("expected one new head")
	}
	reopened, err := Open(ctx, f.repository, f.coordinator, current)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		relative := "项目/合同/" + name
		info, err := os.Stat(filepath.Join(root, relative))
		if err != nil || !info.IsDir() || !slices.Contains(reopened.Folders(), relative) {
			t.Fatalf("missing %s: %v", relative, err)
		}
	}
	if docs := reopened.List(); len(docs) != 1 || docs[0].DocumentID != doc.Document.DocumentID || docs[0].EffectiveRevisionID != doc.Revision.RevisionID {
		t.Fatal("original document changed")
	}
	assertMaterializedContent(t, root, "旧资料/原件.txt", "first")
	again, err := f.service.PreviewFolders("项目/合同", names)
	if err != nil || again.MissingParent || again.Targets[0].State != "ready" {
		t.Fatalf("recheck: %+v %v", again, err)
	}
}

func TestCreateFoldersRejectsChangesBeforeWriting(t *testing.T) {
	ctx := t.Context()
	f := newTopologyFixture(t)
	root := f.materializer.filesRoot
	f.importFile(t, testDocumentOne, "项目/旧件.txt")
	if err := f.service.Organize(ctx, f.token, "项目/旧目录", nil); err != nil {
		t.Fatal(err)
	}
	parent := filepath.Join(root, "项目")
	if err := os.Mkdir(filepath.Join(parent, "外部文件夹"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(parent, "K"), []byte("external"), 0600); err != nil {
		t.Fatal(err)
	}
	p, err := f.service.PreviewFolders("项目", []string{"外部文件夹", "旧目录", "旧件.txt", "K", "001", "002"})
	if err != nil {
		t.Fatal(err)
	}
	for i, want := range []string{"disk", "listed", "occupied", "occupied", "available", "available"} {
		if p.Targets[i].State != want {
			t.Fatalf("preview row %d: %+v", i, p.Targets)
		}
	}
	before, _ := f.service.Head()
	names := []string{"001", "002"}
	for _, tc := range []struct {
		parent string
		names  []string
	}{{"", names}, {"项目", []string{"changed"}}} {
		if err := f.service.CreateFolders(ctx, f.token, p.PreviewID, tc.parent, tc.names); !errors.Is(err, ErrPathStale) {
			t.Fatalf("unapproved change: %v", err)
		}
	}
	if err := os.WriteFile(filepath.Join(parent, "002"), []byte("later"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := f.service.CreateFolders(ctx, f.token, p.PreviewID, "项目", names); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("late file: %v", err)
	}
	if _, err := os.Stat(filepath.Join(parent, "001")); !os.IsNotExist(err) {
		t.Fatal("late conflict created the first folder")
	}
	assertMaterializedContent(t, root, "项目/002", "later")
	assertMaterializedContent(t, root, "项目/K", "external")
	names = names[:1]
	p, err = f.service.PreviewFolders("项目", names)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.Rename(parent, filepath.Join(root, "移走")); err != nil {
		t.Fatal(err)
	}
	if err = os.Mkdir(parent, 0700); err != nil {
		t.Fatal(err)
	}
	if err = f.service.CreateFolders(ctx, f.token, p.PreviewID, "项目", names); !errors.Is(err, ErrPathStale) {
		t.Fatalf("replacement parent: %v", err)
	}
	if _, err := os.Stat(filepath.Join(parent, "001")); !os.IsNotExist(err) {
		t.Fatal("wrote into a replacement directory")
	}
	if current, _ := f.service.Head(); current != before {
		t.Fatal("updated head on conflict")
	}
}

func TestCreateFoldersRechecksTheApprovedParentAndRoot(t *testing.T) {
	f := newTopologyFixture(t)
	ctx := t.Context()
	const parent = "交付"
	if err := f.service.Organize(ctx, f.token, parent, nil); err != nil {
		t.Fatal(err)
	}
	names := []string{"001"}
	p, err := f.service.PreviewFolders(parent, names)
	if err != nil || !p.MissingParent {
		t.Fatalf("missing parent: %+v %v", p, err)
	}
	root := f.materializer.filesRoot
	before, rev := f.service.Head()
	if err := os.WriteFile(filepath.Join(root, parent), []byte("external"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := f.service.CreateFolders(ctx, f.token, p.PreviewID, parent, names); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("new file instead of parent: %v", err)
	}
	assertMaterializedContent(t, root, parent, "external")
	if _, err := f.service.PreviewFolders(parent, names); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("preview inside file: %v", err)
	}
	p, err = f.service.PreviewFolders("", names)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(root, root+".previous"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	if err := f.service.CreateFolders(ctx, f.token, p.PreviewID, "", names); !errors.Is(err, ErrPathStale) {
		t.Fatalf("different files root: %v", err)
	}
	if _, err := f.service.PreviewFolders("", names); !errors.Is(err, ErrPathStale) {
		t.Fatalf("preview after root replacement: %v", err)
	}
	if current, n := f.service.Head(); current != before || n != rev {
		t.Fatal("published folders despite changes to their destination")
	}
	if children, err := os.ReadDir(root); err != nil || len(children) != 0 {
		t.Fatalf("wrote into replacement root: %v %v", children, err)
	}
	assertMaterializedContent(t, root+".previous", parent, "external")
}

func TestCreateFoldersStopsAtCancellationOrLateParent(t *testing.T) {
	f := newTopologyFixture(t)
	root := f.materializer.filesRoot
	const parent = "归档/子目录"
	base, _, err := f.materializer.folderInventory(parent)
	if err != nil {
		t.Fatal(err)
	}
	plan := folderBatch{parent: parent, base: base, names: []string{"001", "002"}}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := plan.materialize(ctx, f.materializer); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation while preparing an absent parent: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "归档")); !os.IsNotExist(err) {
		t.Fatalf("created a parent after cancellation: %v", err)
	}
	// Simulate a new directory appearing after the last inventory, just
	// before the first exclusive mkdir. Never merge into this directory.
	if err := os.Mkdir(filepath.Join(root, "归档"), 0700); err != nil {
		t.Fatal(err)
	}
	if dir, err := base.open(t.Context(), f.materializer, parent); !errors.Is(err, ErrPathConflict) {
		if dir != nil {
			dir.Close()
		}
		t.Fatalf("late parent: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "归档", "子目录")); !os.IsNotExist(err) {
		t.Fatalf("merged into unexpected parent: %v", err)
	}
}

type rejectFolderHead struct {
	HeadStore
	atPublish func()
}

func (s rejectFolderHead) CompareAndSwap(context.Context, CurrentHead, CurrentHead) (CurrentHead, error) {
	s.atPublish()
	return CurrentHead{}, ErrHeadConflict
}

func TestCreateFoldersAfterFailedPublicationShowsDiskOnlyAndPreservesNewFiles(t *testing.T) {
	f := newTopologyFixture(t)
	root := f.materializer.filesRoot
	names := []string{"001"}
	p, err := f.service.PreviewFolders("", names)
	if err != nil {
		t.Fatal(err)
	}
	f.service.headStore = rejectFolderHead{f.service.headStore, func() {
		if err := os.WriteFile(filepath.Join(root, "001", "收件.txt"), []byte("arrived"), 0600); err != nil {
			t.Error(err)
		}
	}}
	if err := f.service.CreateFolders(t.Context(), f.token, p.PreviewID, "", names); !errors.Is(err, ErrHeadConflict) {
		t.Fatalf("publication failure: %v", err)
	}
	assertMaterializedContent(t, root, "001/收件.txt", "arrived")
	recheck, err := f.service.PreviewFolders("", names)
	if err != nil || recheck.Targets[0].State != "disk" || len(f.service.Folders()) != 0 {
		t.Fatalf("wrong reconciliation: %+v %v", recheck, err)
	}
}

func TestCreateFoldersRequiresValidLeafNamesAndCurrentPreview(t *testing.T) {
	f := newTopologyFixture(t)
	for _, bad := range [][]string{nil, {" "}, {".."}, {"a/b"}, {"a\\b"}, {"NUL.txt"}, {"x\t"}, {strings.Repeat("图", 256)}, {"A", "a"}, {"K", "K"}, make([]string, 501)} {
		if _, err := f.service.PreviewFolders("", bad); err == nil {
			t.Fatal("accepted malformed or duplicate names")
		}
	}
	for _, parent := range []string{"../sibling", "not-listed"} {
		if _, err := f.service.PreviewFolders(parent, []string{"new"}); err == nil {
			t.Fatalf("accepted parent %s", parent)
		}
	}
	names := []string{"new"}
	p, err := f.service.PreviewFolders("", names)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.service.Organize(t.Context(), f.token, "other", nil); err != nil {
		t.Fatal(err)
	}
	if err := f.service.CreateFolders(t.Context(), f.token, p.PreviewID, "", names); !errors.Is(err, ErrPathStale) {
		t.Fatalf("stale topology: %v", err)
	}
}
