package filehistory

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func TestMaterializerConflictPreservesPendingDestinations(t *testing.T) {
	for _, tc := range []struct {
		name          string
		existed       bool
		reopen        bool
		relinkFirst   bool
		legacyVersion int
		missingDelete bool
		deleteTarget  bool
		applyFirst    bool
	}{
		{name: "rollback"},
		{name: "startup", reopen: true},
		{name: "prepared missing deletion", reopen: true, missingDelete: true},
		{name: "previous journal", reopen: true, legacyVersion: 1},
		{name: "v2 applied replacement", reopen: true, legacyVersion: 2, existed: true, relinkFirst: true, applyFirst: true},
		{name: "previous unstarted replacement", reopen: true, legacyVersion: 1, existed: true},
		{name: "relink first", relinkFirst: true, reopen: true},
		{name: "edited after backup", existed: true, reopen: true},
		{name: "first target edited after backup", existed: true, relinkFirst: true},
		{name: "first target edited after backup on startup", existed: true, relinkFirst: true, reopen: true},
		{name: "delete edited target on startup", existed: true, relinkFirst: true, reopen: true, deleteTarget: true},
		{name: "replace before repair conflict", existed: true, relinkFirst: true, reopen: true, applyFirst: true},
		{name: "delete before repair conflict", existed: true, relinkFirst: true, reopen: true, applyFirst: true, deleteTarget: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			f := newHistoryFixture(t)
			repairPath, relinkPath := "pack/a.txt", "pack/z.txt"
			if tc.relinkFirst {
				repairPath, relinkPath = relinkPath, repairPath
			}
			first, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne,
				Path: repairPath, Kind: RevisionFormal, Content: []byte("first")})
			if err != nil {
				t.Fatal(err)
			}
			last, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo,
				Path: relinkPath, Kind: RevisionFormal, Content: []byte("last")})
			if err != nil {
				t.Fatal(err)
			}
			relinked, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo,
				ExpectedEffectiveRevision: stringRef(last.Revision.RevisionID), Kind: RevisionFormal, Content: []byte("last")})
			if err != nil {
				t.Fatal(err)
			}
			root := t.TempDir()
			files, journal := filepath.Join(root, "files"), filepath.Join(root, "journal")
			m, err := OpenMaterializer(files, journal, f.repository)
			if err != nil {
				t.Fatal(err)
			}
			pack := filepath.Join(files, "pack")
			if err := os.Mkdir(pack, 0700); err != nil {
				t.Fatal(err)
			}
			if tc.existed {
				if err := os.WriteFile(filepath.Join(files, relinkPath), []byte("draft"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			current := map[string]Document{testDocumentOne: first.Document, testDocumentTwo: last.Document}
			next := map[string]Document{testDocumentOne: first.Document, testDocumentTwo: relinked.Document}
			if tc.deleteTarget {
				delete(next, testDocumentTwo)
			}
			if tc.missingDelete {
				delete(next, testDocumentOne)
				next[testDocumentTwo] = last.Document
			}
			transaction := filepath.Join(journal, "txn-mixed")
			checkFileStep(t, os.Mkdir(transaction, 0700))
			ops, err := m.plan(ctx, current, next, reconcileFiles, transaction)
			if err != nil || len(ops) != 2 || ops[0].Path != "pack/a.txt" || ops[1].Path != "pack/z.txt" {
				t.Fatalf("mixed repair plan: %+v, %v", ops, err)
			}
			pending := materializerJournal{
				Version: materializerJournalVersion, State: "prepared", Transaction: filepath.Base(transaction),
				WorkspaceID: f.token.WorkspaceID, SessionEpoch: f.token.SessionEpoch, FenceEpoch: f.token.FenceEpoch,
				ClaimID: f.token.ClaimID, MutationRevision: 4, Operations: ops,
			}
			if err := m.stage(ctx, transaction, &pending); err != nil {
				t.Fatal(err)
			}
			if tc.legacyVersion != 0 {
				pending.FilesRootID = ""
				pending.Version = tc.legacyVersion
			}
			if tc.legacyVersion == 1 {
				// Older journals used a regular replacement even for a missing relink.
				pending.Operations[1].ExclusiveCreate = false
			}
			if err := m.writeJournal(pending); err != nil {
				t.Fatal(err)
			}
			// One or both files arrive after both paths were staged.
			// Neither ordering should overwrite an external file.
			for _, name := range []string{"a.txt", "z.txt"} {
				if tc.applyFirst && name == "a.txt" {
					continue
				}
				if err := os.WriteFile(filepath.Join(pack, name), []byte("outside "+name), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if !tc.missingDelete {
				if err := m.apply(transaction, pending); !errors.Is(err, ErrPathConflict) {
					t.Fatalf("late conflict: %v", err)
				}
			}
			wantA := "outside a.txt"
			if tc.applyFirst {
				wantA = "draft"
				if tc.deleteTarget {
					if _, err := os.Lstat(filepath.Join(pack, "a.txt")); !errors.Is(err, os.ErrNotExist) {
						t.Fatalf("first deletion not applied: %v", err)
					}
				} else {
					assertMaterializedContent(t, files, "pack/a.txt", "last")
				}
			}
			if !tc.reopen {
				if err := m.rollback(transaction, pending); err != nil {
					t.Fatal(err)
				}
			}
			reopened, err := OpenMaterializer(files, journal, f.repository)
			if err != nil {
				t.Fatal(err)
			}
			if err := reopened.Recover(CurrentHead{}, false); err != nil {
				t.Fatal(err)
			}
			assertMaterializedContent(t, files, "pack/a.txt", wantA)
			assertMaterializedContent(t, files, "pack/z.txt", "outside z.txt")
			if entries, err := os.ReadDir(journal); err != nil || len(entries) != 0 {
				t.Fatalf("journal after recovery: %v, %v", entries, err)
			}
		})
	}
}

func TestMaterializerRecoversOnlyDeletionsItApplied(t *testing.T) {
	ctx := t.Context()
	f := newHistoryFixture(t)
	before, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne,
		Path: "deleted.txt", Kind: RevisionFormal, Content: []byte("original")})
	if err != nil {
		t.Fatal(err)
	}
	for _, present := range []bool{true, false} {
		root := t.TempDir()
		files, journal := filepath.Join(root, "files"), filepath.Join(root, "journal")
		m, err := OpenMaterializer(files, journal, f.repository)
		if err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(files, before.Document.RelativePath)
		if present {
			if err := os.WriteFile(target, []byte("unsaved draft"), 0600); err != nil {
				t.Fatal(err)
			}
		}
		intent := writecoordinator.WriteIntent{Token: f.token, MutationRevision: 2}
		current := map[string]Document{testDocumentOne: before.Document}
		if err := m.PrepareAndApply(ctx, intent, current, nil); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("file after deletion: %v", err)
		}
		want := "unsaved draft"
		if !present {
			want = "external arrival"
			if err := os.WriteFile(target, []byte(want), 0600); err != nil {
				t.Fatal(err)
			}
		}
		reopened, err := OpenMaterializer(files, journal, f.repository)
		if err != nil {
			t.Fatal(err)
		}
		if err := reopened.Recover(CurrentHead{}, false); err != nil {
			t.Fatal(err)
		}
		assertMaterializedContent(t, files, before.Document.RelativePath, want)
	}
}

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
