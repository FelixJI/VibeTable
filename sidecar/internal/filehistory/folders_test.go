package filehistory

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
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
	preview, err := f.service.PreviewSnapshotRestore(ctx, root)
	if err != nil || !reflect.DeepEqual(preview.FoldersToRemove, []string{"later"}) || len(preview.FoldersToCreate) != 0 {
		t.Fatalf("folder-only restore preview = %#v, %v", preview, err)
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

func TestPreviewMovesDistinguishesConflictsAndCannotAuthorizeOverwrite(t *testing.T) {
	f := newTopologyFixture(t)
	ctx := t.Context()
	dir := f.materializer.filesRoot
	east := f.importFile(t, testDocumentOne, "east/notes.TXT")
	west := f.importFile(t, testDocumentTwo, "west/notes.txt")
	a := MoveEntry{DocumentID: testDocumentOne, ExpectedRevisionID: east.Revision.RevisionID, ExpectedPath: east.Document.RelativePath}
	b := MoveEntry{DocumentID: testDocumentTwo, ExpectedRevisionID: west.Revision.RevisionID, ExpectedPath: west.Document.RelativePath}
	if err := f.service.Organize(ctx, f.token, "archive/notes.txt/subfolder", nil); err != nil {
		t.Fatal(err)
	}
	before, revision := f.service.Head()
	check := func(folder string, want []MoveTarget) {
		t.Helper()
		got, err := f.service.PreviewMoves(folder, []MoveEntry{a, b})
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: got %+v (%v), want %+v", folder, got, err, want)
		}
	}
	check("archive", []MoveTarget{
		{DocumentID: testDocumentOne, Duplicate: true, Occupied: true},
		{DocumentID: testDocumentTwo, Duplicate: true, Occupied: true},
	})
	check("", []MoveTarget{
		{DocumentID: testDocumentOne, Duplicate: true},
		{DocumentID: testDocumentTwo, Duplicate: true},
	})
	check("east", []MoveTarget{
		{DocumentID: testDocumentOne, Duplicate: true},
		{DocumentID: testDocumentTwo, Duplicate: true, Occupied: true},
	})
	a.TargetName, b.TargetName = "east.TXT", "west.txt"
	check("archive", []MoveTarget{{DocumentID: testDocumentOne}, {DocumentID: testDocumentTwo}})
	if err := os.MkdirAll(filepath.Join(dir, "archive"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "archive", "West.txt"), []byte("external"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := f.service.Organize(ctx, f.token, "archive", []MoveEntry{a, b}); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("late file: %v", err)
	}
	check("archive", []MoveTarget{{DocumentID: testDocumentOne}, {DocumentID: testDocumentTwo, Occupied: true}})
	if after, current := f.service.Head(); after != before || revision != current {
		t.Fatal("a preview or a rejected batch changed the topology")
	}
	assertMaterializedContent(t, dir, "archive/West.txt", "external")
	assertMaterializedContent(t, dir, a.ExpectedPath, "first")
	assertMaterializedContent(t, dir, b.ExpectedPath, "first")
	if _, err := os.Stat(filepath.Join(dir, "archive", "east.TXT")); !os.IsNotExist(err) {
		t.Fatalf("moved a partial batch: %v", err)
	}
	b.TargetName = "western.txt"
	if err := f.service.Organize(ctx, f.token, "archive", []MoveEntry{a, b}); err != nil {
		t.Fatal(err)
	}
	assertMaterializedContent(t, dir, "archive/West.txt", "external")
	for _, entry := range []MoveEntry{a, b} {
		doc, err := f.service.Inspect(entry.DocumentID)
		if err != nil || doc.RelativePath != "archive/"+entry.TargetName || doc.EffectiveRevisionID != entry.ExpectedRevisionID {
			t.Fatalf("wrong same-content target: %+v %v", doc, err)
		}
	}
	if _, err := f.service.PreviewMoves("", []MoveEntry{a, b}); !errors.Is(err, ErrPathStale) {
		t.Fatalf("retired source: %v", err)
	}
}

func TestPreviewMovesMatchesPhysicalCaseAliases(t *testing.T) {
	f := newTopologyFixture(t)
	first := f.importFile(t, testDocumentOne, "east/report.txt")
	second := f.importFile(t, testDocumentTwo, "west/report.txt")
	a := MoveEntry{DocumentID: testDocumentOne, ExpectedRevisionID: first.Revision.RevisionID, ExpectedPath: first.Document.RelativePath, TargetName: "K.txt"}
	b := MoveEntry{DocumentID: testDocumentTwo, ExpectedRevisionID: second.Revision.RevisionID, ExpectedPath: second.Document.RelativePath, TargetName: "K.txt"}
	dir := f.materializer.filesRoot
	if err := os.MkdirAll(filepath.Join(dir, "archive"), 0700); err != nil {
		t.Fatal(err)
	}
	targets, err := f.service.PreviewMoves("archive", []MoveEntry{a, b})
	if err != nil || len(targets) != 2 || !targets[0].Duplicate || !targets[1].Duplicate {
		t.Errorf("batch aliases must be flagged together: %+v %v", targets, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "archive", "K.txt"), []byte("external"), 0600); err != nil {
		t.Fatal(err)
	}
	b.TargetName = "available.txt"
	if err := f.service.Organize(t.Context(), f.token, "archive", []MoveEntry{a, b}); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("expected the physical alias to block commit: %v", err)
	}
	targets, err = f.service.PreviewMoves("archive", []MoveEntry{a, b})
	if err != nil || len(targets) != 2 || !targets[0].Occupied || targets[1].Occupied || targets[0].Duplicate {
		t.Errorf("preview disagrees with the exclusive move: %+v %v", targets, err)
	}
	assertMaterializedContent(t, dir, "archive/K.txt", "external")
	assertMaterializedContent(t, dir, a.ExpectedPath, "first")
	assertMaterializedContent(t, dir, b.ExpectedPath, "first")
}

func TestMoveNameCountsSuffixAndSupplementaryCharacters(t *testing.T) {
	f := newTopologyFixture(t)
	saved := f.importFile(t, testDocumentOne, "intake/report.txt")
	entry := MoveEntry{DocumentID: testDocumentOne, ExpectedRevisionID: saved.Revision.RevisionID, ExpectedPath: saved.Document.RelativePath}
	for _, stem := range []string{strings.Repeat("x", 251), strings.Repeat("📁", 125) + "图"} {
		entry.TargetName = stem + ".txt"
		if _, err := f.service.PreviewMoves("out", []MoveEntry{entry}); err != nil {
			t.Errorf("rejected a valid 255-unit component: %v", err)
		}
		entry.TargetName = stem + "x.txt"
		if _, err := f.service.PreviewMoves("out", []MoveEntry{entry}); !errors.Is(err, ErrPathInvalid) {
			t.Errorf("preview accepted an overlong component: %v", err)
		}
		if err := f.service.Organize(t.Context(), f.token, "out", []MoveEntry{entry}); !errors.Is(err, ErrPathInvalid) {
			t.Errorf("overlong component reached commit: %v", err)
		}
	}
	assertMaterializedContent(t, f.materializer.filesRoot, entry.ExpectedPath, "first")
}

func TestPreviewMovesPreservesBatchSourceChecks(t *testing.T) {
	f := newTopologyFixture(t)
	saved := f.importFile(t, testDocumentOne, "intake/report.txt")
	source := MoveEntry{DocumentID: testDocumentOne, ExpectedRevisionID: saved.Revision.RevisionID, ExpectedPath: "intake/report.txt"}
	for _, tc := range []struct {
		folder  string
		entries []MoveEntry
		want    error
	}{
		{"out", nil, ErrPathInvalid},
		// A previously chosen destination may now contain a file in its path.
		{"intake/report.txt/sub", []MoveEntry{source}, ErrPathConflict},
		{"../out", []MoveEntry{source}, ErrPathInvalid},
		{"out", make([]MoveEntry, 501), ErrResourceLimit},
		{"out", []MoveEntry{source, source}, ErrRevisionConflict},
		{"out", []MoveEntry{{DocumentID: testDocumentOne, ExpectedRevisionID: testClaimID, ExpectedPath: source.ExpectedPath}}, ErrRevisionConflict},
		{"out", []MoveEntry{{DocumentID: testDocumentTwo, ExpectedRevisionID: testClaimID, ExpectedPath: source.ExpectedPath}}, ErrDocumentNotFound},
	} {
		if _, err := f.service.PreviewMoves(tc.folder, tc.entries); !errors.Is(err, tc.want) {
			t.Fatalf("folder %s, %d sources: got %v want %v", tc.folder, len(tc.entries), err, tc.want)
		}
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

func TestOrganizeRejectsUntrackedPhysicalTargetsAndEditedSources(t *testing.T) {
	for _, tc := range []struct {
		name, occupied, content string
		directory, edit         bool
	}{
		{"different bytes", "report.txt", "untracked", false, false},
		{"identical bytes", "report.txt", "first", false, false},
		{"case alias", "REPORT.TXT", "untracked", false, false},
		{"directory", "report.txt", "", true, false},
		{"edited source", "", "", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newHistoryFixture(t)
			root := t.TempDir()
			files := filepath.Join(root, "files")
			m, err := OpenMaterializer(files, filepath.Join(root, "journal"), f.repository)
			if err != nil {
				t.Fatal(err)
			}
			f.service.materializer = m
			ctx := context.Background()
			first, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "a/report.txt", Kind: RevisionFormal, Content: []byte("first")})
			if err != nil {
				t.Fatal(err)
			}
			head, _ := f.service.Head()
			if err := os.Mkdir(filepath.Join(files, "b"), 0700); err != nil {
				t.Fatal(err)
			}
			target := filepath.Join(files, "b", tc.occupied)
			original := "first"
			switch {
			case tc.edit:
				original = "unarchived source"
				err = os.WriteFile(filepath.Join(files, "a", "report.txt"), []byte(original), 0600)
			case tc.directory:
				err = os.Mkdir(target, 0700)
			default:
				err = os.WriteFile(target, []byte(tc.content), 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			err = f.service.Organize(ctx, f.token, "b", []MoveEntry{{DocumentID: testDocumentOne, ExpectedRevisionID: first.Revision.RevisionID, ExpectedPath: "a/report.txt"}})
			if err == nil {
				t.Fatal("expected conflict")
			}
			if got, _ := f.service.Head(); got != head {
				t.Fatal("head changed")
			}
			assertMaterializedContent(t, files, "a/report.txt", original)
			if !tc.edit && !tc.directory {
				assertMaterializedContent(t, files, "b/"+tc.occupied, tc.content)
			}
			if tc.directory {
				if info, err := os.Stat(target); err != nil || !info.IsDir() {
					t.Fatalf("directory lost: %v", err)
				}
			}
		})
	}
}

func TestOrganizeChecksSelectedStationaryFilesOnly(t *testing.T) {
	for _, scenario := range []string{"missing", "edited", "unrelated edit"} {
		t.Run(scenario, func(t *testing.T) {
			f := newTopologyFixture(t)
			dir := f.materializer.filesRoot
			fixed := f.importFile(t, testDocumentOne, "archive/report.txt")
			incoming := f.importFile(t, testDocumentTwo, "source/report.txt")
			batch := []MoveEntry{
				{DocumentID: testDocumentTwo, ExpectedRevisionID: incoming.Revision.RevisionID, ExpectedPath: incoming.Document.RelativePath, TargetName: "later.txt"},
				{DocumentID: testDocumentOne, ExpectedRevisionID: fixed.Revision.RevisionID, ExpectedPath: fixed.Document.RelativePath},
			}
			if scenario == "unrelated edit" {
				batch = batch[:1]
			}
			targets, err := f.service.PreviewMoves("archive", batch)
			if err != nil || len(targets) != len(batch) || targets[0].Duplicate || targets[0].Occupied {
				t.Fatalf("clean preview: %+v, %v", targets, err)
			}
			source := filepath.Join(dir, fixed.Document.RelativePath)
			if scenario == "missing" {
				err = os.Rename(source, source+".saved")
			} else {
				err = os.WriteFile(source, []byte("later"), 0600)
			}
			if err != nil {
				t.Fatal(err)
			}
			before, revision := f.service.Head()
			err = f.service.Organize(t.Context(), f.token, "archive", batch)
			if scenario == "unrelated edit" {
				if err != nil {
					t.Fatal(err)
				}
				assertMaterializedContent(t, dir, "archive/later.txt", "first")
				assertMaterializedContent(t, dir, fixed.Document.RelativePath, "later")
				return
			}
			if !errors.Is(err, ErrPathStale) {
				t.Fatalf("changed selection: %v", err)
			}
			if after, current := f.service.Head(); after != before || current != revision {
				t.Fatal("a rejected selection published a new head")
			}
			assertMaterializedContent(t, dir, incoming.Document.RelativePath, "first")
			if _, err := os.Stat(filepath.Join(dir, "archive", "later.txt")); !os.IsNotExist(err) {
				t.Fatalf("unexpected destination: %v", err)
			}
			if scenario == "missing" {
				assertMaterializedContent(t, dir, fixed.Document.RelativePath+".saved", "first")
				if _, err := os.Stat(source); !os.IsNotExist(err) {
					t.Fatalf("recreated a removed file: %v", err)
				}
			} else {
				assertMaterializedContent(t, dir, fixed.Document.RelativePath, "later")
			}
		})
	}
}

func TestMoveRollbackRetainsLateOccupantAndUnarchivedSource(t *testing.T) {
	for _, scenario := range []string{"late-target", "changed-source", "missing-source", "replaced-source", "replaced-published-target"} {
		t.Run(scenario, func(t *testing.T) {
			f := newHistoryFixture(t)
			root := t.TempDir()
			files := filepath.Join(root, "files")
			m, err := OpenMaterializer(files, filepath.Join(root, "journal"), f.repository)
			if err != nil {
				t.Fatal(err)
			}
			f.service.materializer = m
			first, err := f.save(context.Background(), SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "original.txt", Kind: RevisionFormal, Content: []byte("first")})
			if err != nil {
				t.Fatal(err)
			}
			op := materializerOperation{Path: "next.txt", MoveFrom: "original.txt", Size: first.Revision.Size, ContentHash: first.Revision.ContentHash}
			stage := filepath.Join(m.journalRoot, "txn-test")
			if err := os.Mkdir(stage, 0700); err != nil {
				t.Fatal(err)
			}
			if err := m.stageMove(stage, 0, op); err != nil {
				t.Fatal(err)
			}
			source := filepath.Join(files, op.MoveFrom)
			target := filepath.Join(files, op.Path)
			switch scenario {
			case "late-target":
				err = os.WriteFile(target, []byte("first"), 0600)
			case "missing-source":
				err = os.Rename(source, source+".saved")
			case "changed-source":
				err = os.WriteFile(source, []byte("new content"), 0600)
			case "replaced-source":
				if err = os.Rename(source, source+".old"); err == nil {
					err = os.WriteFile(source, []byte("new content"), 0600)
				}
			}
			if err != nil {
				t.Fatal(err)
			}
			err = m.applyMove(stage, 0, op)
			if scenario == "missing-source" && !errors.Is(err, ErrPathStale) {
				t.Fatalf("source moved after stage: %v", err)
			}
			if scenario == "replaced-published-target" {
				if err != nil {
					t.Fatal(err)
				}
				if err = os.Rename(target, target+".old"); err != nil {
					t.Fatal(err)
				}
				if err = os.WriteFile(target, []byte("replacement"), 0600); err != nil {
					t.Fatal(err)
				}
			} else if err == nil {
				t.Fatal("expected conflict")
			}
			if err = m.undoMove(stage, 0, op); err != nil {
				t.Fatal(err)
			}
			if scenario == "missing-source" {
				assertMaterializedContent(t, files, op.MoveFrom+".saved", "first")
				for _, name := range []string{source, target} {
					if _, err := os.Stat(name); !os.IsNotExist(err) {
						t.Fatalf("unexpected file after rollback %s: %v", name, err)
					}
				}
				return
			}
			if scenario == "late-target" {
				assertMaterializedContent(t, files, op.Path, "first")
			}
			if scenario == "replaced-published-target" {
				assertMaterializedContent(t, files, op.Path, "replacement")
			}
			original := "first"
			if scenario == "changed-source" || scenario == "replaced-source" {
				original = "new content"
			}
			assertMaterializedContent(t, files, op.MoveFrom, original)
		})
	}
}

func TestFolderRestoreRetainsFileWithSameNameAsTombstone(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	base, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "base.txt", Kind: RevisionFormal, Content: []byte("base")})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.service.Organize(ctx, f.token, "X", nil); err != nil {
		t.Fatal(err)
	}
	withFolder, _ := f.service.Head()
	f.service, err = Open(ctx, f.repository, f.coordinator, base.Root)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo, Path: "X", Kind: RevisionFormal, Content: []byte("keep history")})
	if err != nil {
		t.Fatal(err)
	}
	preview, err := f.service.PreviewSnapshotRestore(ctx, withFolder)
	if err != nil || !reflect.DeepEqual(preview.FoldersToCreate, []string{"X"}) {
		t.Fatalf("preview=%#v err=%v", preview, err)
	}
	_, count := f.coordinator.Current()
	staged, err := f.service.StageSnapshotRestore(ctx, writecoordinator.WriteIntent{Token: f.token, MutationRevision: count.MutationRevision + 1}, withFolder)
	if err != nil {
		t.Fatal(err)
	}
	docs, folders, err := loadDocumentsFromRoot(ctx, f.repository, f.token.WorkspaceID, staged.NextHead.Root)
	if err != nil || !reflect.DeepEqual(folders, []string{"X"}) || docs[testDocumentTwo].Status != DocumentDeleted || len(docs[testDocumentTwo].Revisions) != 1 {
		t.Fatalf("restore=%#v folders=%#v err=%v", docs[testDocumentTwo], folders, err)
	}
}

func TestCreatingFolderLeavesUnrelatedUnarchivedEditsUntouched(t *testing.T) {
	f := newHistoryFixture(t)
	root := t.TempDir()
	files := filepath.Join(root, "files")
	m, err := OpenMaterializer(files, filepath.Join(root, "journal"), f.repository)
	if err != nil {
		t.Fatal(err)
	}
	f.service.materializer = m
	_, err = f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "doc.txt", Kind: RevisionFormal, Content: []byte("archived")})
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(files, "doc.txt"), []byte("editing"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = f.service.Organize(t.Context(), f.token, "empty", nil); err != nil {
		t.Fatal(err)
	}
	assertMaterializedContent(t, files, "doc.txt", "editing")
}

func TestMoveExclusivePreservesTargetCreatedAfterPreflight(t *testing.T) {
	root := t.TempDir()
	stage := filepath.Join(root, "staged")
	target := filepath.Join(root, "new")
	if err := os.WriteFile(stage, []byte("ours"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("theirs"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := moveExclusive(stage, target); err == nil {
		t.Fatal("late target overwritten")
	}
	assertMaterializedContent(t, root, "new", "theirs")
	assertMaterializedContent(t, root, "staged", "ours")
}
