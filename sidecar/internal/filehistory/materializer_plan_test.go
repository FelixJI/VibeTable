package filehistory

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// Capture the actual file ID before a path changes. On Windows path-based
// Stat can resolve the ID later, after rollback has already run.
func plannedFileInfo(t *testing.T, path string) os.FileInfo {
	t.Helper()
	file, err := os.Open(path)
	checkFileStep(t, err)
	info, err := file.Stat()
	checkFileStep(t, errors.Join(err, file.Close()))
	return info
}

// The missing first leaf is repaired in the same publication as a change to
// the last leaf. Opening the repair object must not authorize a later occupant.
func TestMaterializerProtectsExistingTargetWhileStagingRepair(t *testing.T) {
	for _, tc := range []struct {
		name     string
		move     bool
		incoming string
		remove   bool
		conflict bool
	}{
		{name: "different file", move: true, incoming: "outside z.txt", conflict: true},
		{name: "different file with identical bytes", move: true, incoming: "last", conflict: true},
		{name: "same file edited with unchanged size and time", incoming: "edit", conflict: true},
		{name: "moved away", move: true, conflict: true},
		{name: "relink"},
		{name: "delete", remove: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			f, files, journal := raceSetup(t)
			first := raceSaveFormal(t, f, testDocumentOne, "first")
			last, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo,
				Path: "z.txt", Kind: RevisionFormal, Content: []byte("last")})
			checkFileStep(t, err)
			before, history := f.service.Root(), f.service.List()
			repair := filepath.Join(files, "a.txt")
			checkFileStep(t, os.Remove(repair))
			target := filepath.Join(files, "z.txt")
			aside := filepath.Join(filepath.Dir(files), "moved.txt")
			original := plannedFileInfo(t, target)
			var incoming os.FileInfo
			opened := false
			f.service.materializer.repository = &restoreReadFailureRepository{
				Repository: f.repository, target: first.ObjectID, beforeOpen: func() {
					opened = true
					if tc.move {
						checkFileStep(t, os.Rename(target, aside))
					}
					if tc.incoming != "" {
						checkFileStep(t, os.WriteFile(target, []byte(tc.incoming), 0600))
						checkFileStep(t, os.Chtimes(target, original.ModTime(), original.ModTime()))
						incoming = plannedFileInfo(t, target)
					}
				},
			}
			if tc.remove {
				_, err = f.service.Delete(ctx, f.token, last.Document.DocumentID, &last.Revision.RevisionID)
			} else {
				_, err = f.save(ctx, SaveRequest{Token: f.token, DocumentID: last.Document.DocumentID,
					ExpectedEffectiveRevision: &last.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("new")})
			}
			if !opened {
				t.Fatal("repair object was never opened")
			}
			if !tc.conflict {
				checkFileStep(t, err)
				assertMaterializedContent(t, files, "a.txt", "first")
				if tc.remove {
					if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
						t.Fatalf("deletion not applied: %v", err)
					}
				} else {
					assertMaterializedContent(t, files, "z.txt", "new")
				}
				return
			}
			if !errors.Is(err, ErrPathConflict) {
				content, readErr := os.ReadFile(target)
				t.Errorf("expected conflict, got %v, z.txt = %q (%v)", err, content, readErr)
			}
			assertUnchanged := func(service *Service) {
				t.Helper()
				if service.Root() != before || !reflect.DeepEqual(history, service.List()) {
					t.Error("rejected publication advanced history")
				}
				if _, err := os.Lstat(repair); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("uncommitted repair survived: %v", err)
				}
				if tc.move {
					assertMaterializedContent(t, filepath.Dir(files), "moved.txt", "last")
					if !os.SameFile(original, plannedFileInfo(t, aside)) {
						t.Fatal("the moved original was replaced")
					}
				}
				if tc.incoming == "" {
					if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
						t.Fatalf("moved original reappeared: %v", err)
					}
				} else {
					assertMaterializedContent(t, files, "z.txt", tc.incoming)
					if !os.SameFile(incoming, plannedFileInfo(t, target)) {
						t.Fatal("rollback substituted a copy for the live file")
					}
				}
			}
			assertUnchanged(f.service)
			reopened, err := OpenMaterializer(files, journal, f.repository)
			checkFileStep(t, err)
			service, err := OpenCurrent(ctx, f.repository, f.coordinator, f.service.headStore, WithMaterializer(reopened))
			checkFileStep(t, err)
			assertUnchanged(service)
		})
	}
}

// Matching on-disk bytes still require repository verification. That read can
// race the plan just like a read to stage a missing leaf.
func TestMaterializerProtectsOriginalBeforeVerifyingMatchingLeaf(t *testing.T) {
	for _, scenario := range []string{"replace", "delete"} {
		t.Run(scenario, func(t *testing.T) {
			f, files, journal := raceSetup(t)
			ctx := t.Context()
			first := raceSaveFormal(t, f, testDocumentOne, "first")
			last, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo,
				Path: "z.txt", Kind: RevisionFormal, Content: []byte("last")})
			checkFileStep(t, err)
			a, err := f.service.Inspect(testDocumentOne)
			checkFileStep(t, err)
			current := map[string]Document{}
			next := map[string]Document{testDocumentOne: a}
			if scenario == "replace" {
				next[testDocumentTwo] = last.Document
			} else {
				current[testDocumentTwo] = last.Document
			}
			target := filepath.Join(files, "z.txt")
			checkFileStep(t, os.WriteFile(target, []byte("edit"), 0600))
			aside := filepath.Join(filepath.Dir(files), "moved.txt")
			opened := false
			m := f.service.materializer
			m.repository = &restoreReadFailureRepository{
				Repository: f.repository, target: first.ObjectID, beforeOpen: func() {
					opened = true
					checkFileStep(t, os.Rename(target, aside))
					checkFileStep(t, os.WriteFile(target, []byte("edit"), 0600))
				},
			}
			intent := writecoordinator.WriteIntent{Token: f.token, MutationRevision: 3}
			if err := m.PrepareAndApply(ctx, intent, current, next); !opened || !errors.Is(err, ErrPathConflict) {
				t.Fatalf("changed target during verification: opened=%v, err=%v", opened, err)
			}
			assertMaterializedContent(t, files, "a.txt", "first")
			assertMaterializedContent(t, files, "z.txt", "edit")
			assertMaterializedContent(t, filepath.Dir(files), "moved.txt", "edit")
			entries, err := os.ReadDir(journal)
			if err != nil || len(entries) != 0 {
				t.Fatalf("unexpected journal: %v, %v", entries, err)
			}
		})
	}
}

func TestMaterializerProtectsPlannedDraftBeforeStaging(t *testing.T) {
	for _, scenario := range []string{"replace", "delete"} {
		t.Run(scenario, func(t *testing.T) {
			f := newTopologyFixture(t)
			saved := f.importFile(t, testDocumentOne, "a.txt")
			m := f.materializer
			raceWriteDisk(t, m.filesRoot, "draft")
			current := map[string]Document{}
			next := map[string]Document{}
			if scenario == "replace" {
				next[testDocumentOne] = saved.Document
			} else {
				current[testDocumentOne] = saved.Document
			}
			tx := filepath.Join(m.journalRoot, "txn-plan")
			checkFileStep(t, os.Mkdir(tx, 0700))
			ops, err := m.plan(t.Context(), current, next, reconcileFiles, tx)
			if err != nil || len(ops) != 1 {
				t.Fatalf("draft plan: %#v, %v", ops, err)
			}
			pending := materializerJournal{Version: materializerJournalVersion, State: "prepared", Operations: ops}
			target := filepath.Join(m.filesRoot, "a.txt")
			info, err := os.Stat(target)
			checkFileStep(t, err)
			raceWriteDisk(t, m.filesRoot, "later")
			checkFileStep(t, os.Chtimes(target, info.ModTime(), info.ModTime()))
			if err = m.stage(t.Context(), tx, &pending); err == nil {
				err = m.apply(tx, pending)
			}
			if !errors.Is(err, ErrPathConflict) {
				t.Fatalf("edit between plan and stage: %v", err)
			}
			checkFileStep(t, m.rollback(tx, pending))
			assertMaterializedContent(t, m.filesRoot, "a.txt", "later")
		})
	}
}
