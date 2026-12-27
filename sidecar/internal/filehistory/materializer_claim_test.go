package filehistory

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/vibetable/vibetable/sidecar/internal/protocolv2"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func checkFileStep(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestMaterializerRejectsChangedOriginalWithoutAnotherConflict(t *testing.T) {
	for _, scenario := range []string{"same bytes different file", "same bytes after unlink", "same size edit", "removed"} {
		t.Run(scenario, func(t *testing.T) {
			f, files, journal := raceSetup(t)
			first := raceSaveFormal(t, f, testDocumentOne, "stored")
			before := f.service.Root()
			target := filepath.Join(files, "a.txt")
			draft := strings.Repeat("a", 65536) + "b"
			raceWriteDisk(t, files, draft)
			f.service.materializer.repository = &restoreReadFailureRepository{
				Repository: f.repository, target: first.ObjectID,
				beforeOpen: func() {
					if scenario == "same size edit" {
						raceWriteDisk(t, files, draft[:len(draft)-1]+"c")
						return
					}
					if scenario == "same bytes after unlink" {
						checkFileStep(t, os.Remove(target))
						raceWriteDisk(t, files, draft)
						return
					}
					checkFileStep(t, os.Rename(target, target+".original"))
					if scenario == "same bytes different file" {
						raceWriteDisk(t, files, draft)
					}
				},
			}
			_, err := f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: first.DocumentID,
				ExpectedEffectiveRevision: &first.RevisionID, Kind: RevisionFormal, Content: []byte("stored")})
			if !errors.Is(err, ErrPathConflict) || f.service.Root() != before {
				t.Fatalf("relink after %s: %v", scenario, err)
			}
			switch scenario {
			case "removed":
				if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("target recreated: %v", err)
				}
				assertMaterializedContent(t, files, "a.txt.original", draft)
			case "same bytes after unlink":
				assertMaterializedContent(t, files, "a.txt", draft)
			case "same bytes different file":
				assertMaterializedContent(t, files, "a.txt", draft)
				assertMaterializedContent(t, files, "a.txt.original", draft)
			case "same size edit":
				assertMaterializedContent(t, files, "a.txt", draft[:len(draft)-1]+"c")
			}
			if entries, err := os.ReadDir(journal); err != nil || len(entries) != 0 {
				t.Fatalf("journal after rejection: %v, %v", entries, err)
			}
		})
	}
}

// The receipt runs after the file changes and before the head CAS. A failed
// receipt must preserve an intervening edit and the original unsaved draft.
func TestMaterializerRollbackPreservesDraftAndLaterOccupant(t *testing.T) {
	for _, scenario := range []string{"edited publication", "identical replacement", "reoccupied deletion", "unchanged publication"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := t.Context()
			f, files, journal := raceSetup(t)
			store, err := OpenPersistentHeadStore(filepath.Join(filepath.Dir(files), "head.db"))
			checkFileStep(t, err)
			t.Cleanup(func() { _ = store.Close() })
			f.service.headStore = store
			first := raceSaveFormal(t, f, testDocumentOne, "stored")
			before := f.service.Root()
			target := filepath.Join(files, "a.txt")
			raceWriteDisk(t, files, "unsaved draft")
			failure := errors.New("rejected receipt")
			outside := "external"
			deleteFile := scenario == "reoccupied deletion"
			occupied := scenario != "unchanged publication"
			rejected, err := WithOperationReceiptBuilder(ctx, func(Publication) (protocolv2.OperationReceipt, error) {
				if deleteFile {
					if _, err := os.Lstat(target); !errors.Is(err, os.ErrNotExist) {
						t.Fatalf("target was not deleted: %v", err)
					}
				} else {
					assertMaterializedContent(t, files, "a.txt", "published")
				}
				if scenario == "identical replacement" {
					checkFileStep(t, os.Rename(target, target+".moved"))
					outside = "published"
				}
				if occupied {
					raceWriteDisk(t, files, outside)
				}
				return protocolv2.OperationReceipt{}, failure
			})
			checkFileStep(t, err)
			if deleteFile {
				_, err = f.service.Delete(rejected, f.token, first.DocumentID, &first.RevisionID)
			} else {
				_, err = f.save(rejected, SaveRequest{Token: f.token, DocumentID: first.DocumentID,
					ExpectedEffectiveRevision: &first.RevisionID, Kind: RevisionFormal, Content: []byte("published")})
			}
			if !errors.Is(err, failure) || f.service.Root() != before {
				t.Fatalf("unexpected publication result: %v", err)
			}
			if errors.Is(err, writecoordinator.ErrRecoveryRequired) != occupied {
				t.Errorf("recovery required = %v, got %v", occupied, err)
			}
			reopen := func() (*Service, error) {
				m, err := OpenMaterializer(files, journal, f.repository)
				checkFileStep(t, err)
				return OpenCurrent(ctx, f.repository, f.coordinator, store, WithMaterializer(m))
			}
			if occupied {
				assertMaterializedContent(t, files, "a.txt", outside)
				if _, err := reopen(); !errors.Is(err, writecoordinator.ErrRecoveryRequired) {
					t.Fatalf("reopening occupied target: %v", err)
				}
				assertMaterializedContent(t, files, "a.txt", outside)
				checkFileStep(t, os.Rename(target, target+".outside"))
			}
			reopened, err := reopen()
			checkFileStep(t, err)
			doc, err := reopened.Inspect(first.DocumentID)
			if err != nil || reopened.Root() != before || doc.Status != DocumentActive ||
				doc.EffectiveRevisionID != first.RevisionID || len(doc.Revisions) != 1 {
				t.Fatalf("failed publication changed history: %#v, %v", doc, err)
			}
			assertMaterializedContent(t, files, "a.txt", "unsaved draft")
			if occupied {
				assertMaterializedContent(t, files, "a.txt.outside", outside)
			}
			if entries, err := os.ReadDir(journal); err != nil || len(entries) != 0 {
				t.Fatalf("journal after recovery: %v, %v", entries, err)
			}
		})
	}
}

func TestMaterializerLegacyRecoveryKeepsEvidenceAcrossPartialRollback(t *testing.T) {
	f := newTopologyFixture(t)
	saved := f.importFile(t, testDocumentOne, "a.txt")
	m := f.materializer
	// v1 overwrote a and deleted b. There is no pin for a, so recovery
	// cannot distinguish an uncommitted publication from a new occupant.
	journal := materializerJournal{
		Version: 1, Transaction: "txn-legacy", State: "applied", WorkspaceID: f.token.WorkspaceID,
		SessionEpoch: f.token.SessionEpoch, FenceEpoch: f.token.FenceEpoch, ClaimID: f.token.ClaimID,
		MutationRevision: 2, Operations: []materializerOperation{
			{Path: "a.txt", Desired: true, Stage: "stage-000000", Existed: true, Backup: "backup-000000",
				ObjectID: string(saved.Revision.ObjectID), Size: saved.Revision.Size, ContentHash: saved.Revision.ContentHash},
			{Path: "b.txt", Existed: true, Backup: "backup-000001"},
			{Path: "missing.txt", Desired: true, Stage: "stage-000002",
				ObjectID: string(saved.Revision.ObjectID), Size: saved.Revision.Size, ContentHash: saved.Revision.ContentHash},
		},
	}
	tx := filepath.Join(m.journalRoot, journal.Transaction)
	checkFileStep(t, os.Mkdir(tx, 0700))
	for _, op := range journal.Operations[:2] {
		checkFileStep(t, os.WriteFile(filepath.Join(tx, op.Backup), []byte("draft "+op.Path), 0600))
	}
	checkFileStep(t, m.writeJournal(journal))
	if err := m.Recover(CurrentHead{}, false); !errors.Is(err, writecoordinator.ErrRecoveryRequired) {
		t.Fatalf("legacy publication without ownership evidence: %v", err)
	}
	assertMaterializedContent(t, m.filesRoot, "a.txt", "first")
	assertMaterializedContent(t, m.filesRoot, "b.txt", "draft b.txt")
	target := filepath.Join(m.filesRoot, "a.txt")
	checkFileStep(t, os.Rename(target, target+".outside"))
	checkFileStep(t, m.Recover(CurrentHead{}, false))
	assertMaterializedContent(t, m.filesRoot, "a.txt", "draft a.txt")
	assertMaterializedContent(t, m.filesRoot, "a.txt.outside", "first")
	assertMaterializedContent(t, m.filesRoot, "b.txt", "draft b.txt")
}

func TestMaterializerRecoveryRequiresTheClaimedOriginal(t *testing.T) {
	f := newTopologyFixture(t)
	saved := f.importFile(t, testDocumentOne, "a.txt")
	m := f.materializer
	raceWriteDisk(t, m.filesRoot, "unsaved draft")
	next := map[string]Document{testDocumentOne: saved.Document}
	intent := writecoordinator.WriteIntent{Token: f.token, MutationRevision: 2}
	checkFileStep(t, m.PrepareAndApply(t.Context(), intent, nil, next))
	journal, found, err := m.loadJournal()
	if err != nil || !found {
		t.Fatal("missing journal", err)
	}
	claim := moveSlot(filepath.Join(m.journalRoot, journal.Transaction), 0, "claim")
	raceWriteDisk(t, m.filesRoot, "outside")
	if err := m.Recover(CurrentHead{}, false); !errors.Is(err, writecoordinator.ErrRecoveryRequired) {
		t.Fatalf("recovery with a later occupant: %v", err)
	}
	checkFileStep(t, os.Rename(claim, claim+".offline"))
	if err := m.Recover(CurrentHead{}, false); !errors.Is(err, writecoordinator.ErrRecoveryRequired) {
		t.Fatalf("recovery without claimed draft: %v", err)
	}
	assertMaterializedContent(t, m.filesRoot, "a.txt", "outside")
	target := filepath.Join(m.filesRoot, "a.txt")
	checkFileStep(t, os.Rename(target, target+".outside"))
	checkFileStep(t, os.Rename(claim+".offline", claim))
	checkFileStep(t, m.Recover(CurrentHead{}, false))
	assertMaterializedContent(t, m.filesRoot, "a.txt", "unsaved draft")
}

func TestMaterializerRejectsObstructedPathsWithoutLosingOriginal(t *testing.T) {
	for _, tc := range []struct {
		phase  string
		parent bool
		create bool
	}{
		{"stage directory", false, false},
		{"stage parent", true, false},
		{"claim directory", false, false},
		{"claim parent", true, false},
		{"install parent", true, true},
		{"restore parent", true, false},
	} {
		t.Run(tc.phase, func(t *testing.T) {
			f := newTopologyFixture(t)
			saved := f.importFile(t, testDocumentOne, "pack/a.txt")
			m := f.materializer
			current := map[string]Document{testDocumentOne: saved.Document}
			var next map[string]Document
			target := filepath.Join(m.filesRoot, "pack", "a.txt")
			if tc.create {
				checkFileStep(t, os.Remove(target))
				next = current
			}
			tx := filepath.Join(m.journalRoot, "txn-path")
			checkFileStep(t, os.Mkdir(tx, 0700))
			journal := materializerJournal{State: "prepared", Version: materializerJournalVersion}
			planAndStage := func() error {
				ops, err := m.plan(t.Context(), current, next, reconcileFiles, tx)
				if err != nil {
					return err
				}
				if len(ops) != 1 {
					t.Fatalf("plan: %#v", ops)
				}
				journal.Operations = ops
				return m.stage(t.Context(), tx, &journal)
			}
			staging := strings.HasPrefix(tc.phase, "stage")
			restoring := tc.phase == "restore parent"
			if !staging {
				checkFileStep(t, planAndStage())
			}
			if restoring {
				checkFileStep(t, m.apply(tx, journal))
			}
			var err error
			obstruction := target
			if tc.parent {
				obstruction = filepath.Dir(target)
			}
			checkFileStep(t, os.Rename(obstruction, obstruction+".saved"))
			if tc.parent {
				err = os.WriteFile(obstruction, []byte("blocking file"), 0600)
			} else {
				err = os.Mkdir(obstruction, 0700)
			}
			checkFileStep(t, err)
			switch {
			case staging:
				err = planAndStage()
			case restoring:
				err = m.rollback(tx, journal)
			default:
				err = m.apply(tx, journal)
			}
			if !errors.Is(err, ErrUnsafeFilePath) {
				t.Fatalf("%s: %v", tc.phase, err)
			}
			if tc.parent {
				assertMaterializedContent(t, m.filesRoot, "pack", "blocking file")
			}
			checkFileStep(t, os.Rename(obstruction, obstruction+".outside"))
			checkFileStep(t, os.Rename(obstruction+".saved", obstruction))
			if !staging {
				checkFileStep(t, m.rollback(tx, journal))
			}
			if !tc.create {
				assertMaterializedContent(t, m.filesRoot, "pack/a.txt", "first")
			}
		})
	}
}

func TestMaterializerRollbackWithoutAReceiptStorePreservesDraft(t *testing.T) {
	f, files, _ := raceSetup(t)
	first := raceSaveFormal(t, f, testDocumentOne, "stored")
	raceWriteDisk(t, files, "draft")
	ctx, err := WithOperationReceiptBuilder(t.Context(), func(Publication) (protocolv2.OperationReceipt, error) {
		t.Fatal("receipt cannot be published to a memory head store")
		return protocolv2.OperationReceipt{}, nil
	})
	checkFileStep(t, err)
	if _, err := f.service.Delete(ctx, f.token, first.DocumentID, &first.RevisionID); err == nil ||
		err.Error() != "filehistory.operation_receipt_store_required" {
		t.Fatalf("missing receipt store: %v", err)
	}
	assertMaterializedContent(t, files, "a.txt", "draft")
}

func TestMaterializerInterruptedReplacementKeepsBothFiles(t *testing.T) {
	for _, scenario := range []string{"occupied claim", "backup unavailable", "arrival after claim", "blocked restore"} {
		t.Run(scenario, func(t *testing.T) {
			f := newTopologyFixture(t)
			saved := f.importFile(t, testDocumentOne, "a.txt")
			m := f.materializer
			target := filepath.Join(m.filesRoot, "a.txt")
			raceWriteDisk(t, m.filesRoot, "draft")
			tx := filepath.Join(m.journalRoot, "txn-interrupted")
			checkFileStep(t, os.Mkdir(tx, 0700))
			ops, err := m.plan(t.Context(), nil, map[string]Document{testDocumentOne: saved.Document}, reconcileFiles, tx)
			if err != nil || len(ops) != 1 {
				t.Fatalf("replacement plan: %v, %v", ops, err)
			}
			pending := materializerJournal{
				Version: materializerJournalVersion, State: "prepared", Transaction: filepath.Base(tx),
				WorkspaceID: f.token.WorkspaceID, SessionEpoch: f.token.SessionEpoch, FenceEpoch: f.token.FenceEpoch,
				ClaimID: f.token.ClaimID, MutationRevision: 2, Operations: ops,
			}
			checkFileStep(t, m.stage(t.Context(), tx, &pending))
			checkFileStep(t, m.writeJournal(pending))
			claim, backup := moveSlot(tx, 0, "claim"), filepath.Join(tx, ops[0].Backup)
			marker := moveSlot(tx, 0, "restoring")
			aside := filepath.Join(filepath.Dir(m.filesRoot), "aside")
			switch scenario {
			case "occupied claim":
				checkFileStep(t, os.Mkdir(claim, 0700))
				if err := m.apply(tx, pending); err == nil {
					t.Fatal("occupied claim replaced")
				}
				assertMaterializedContent(t, m.filesRoot, "a.txt", "draft")
			case "backup unavailable":
				checkFileStep(t, os.Rename(backup, aside))
				if err := m.apply(tx, pending); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("claim without backup: %v", err)
				}
			case "arrival after claim":
				checkFileStep(t, m.claimOriginal(tx, 0, ops[0], target))
				raceWriteDisk(t, m.filesRoot, "outside")
				if err := m.installStage(tx, ops[0], target); !errors.Is(err, ErrPathConflict) {
					t.Fatalf("late installation: %v", err)
				}
			case "blocked restore":
				checkFileStep(t, m.apply(tx, pending))
				checkFileStep(t, os.WriteFile(marker, []byte("occupied"), 0600))
			}
			if err := m.Recover(CurrentHead{}, false); !errors.Is(err, writecoordinator.ErrRecoveryRequired) {
				t.Fatalf("missing recovery signal: %v", err)
			}
			switch scenario {
			case "occupied claim":
				err = os.Rename(claim, aside)
			case "backup unavailable":
				err = os.Rename(aside, backup)
			case "arrival after claim":
				assertMaterializedContent(t, m.filesRoot, "a.txt", "outside")
				err = os.Rename(target, aside)
			case "blocked restore":
				assertMaterializedContent(t, tx, filepath.Base(marker), "occupied")
				checkFileStep(t, os.Rename(marker, aside))
				// Resume after recording the handoff but before returning the claim.
				err = os.WriteFile(marker, nil, 0600)
			}
			checkFileStep(t, err)
			checkFileStep(t, m.Recover(CurrentHead{}, false))
			assertMaterializedContent(t, m.filesRoot, "a.txt", "draft")
			if scenario == "arrival after claim" {
				assertMaterializedContent(t, filepath.Dir(m.filesRoot), "aside", "outside")
			}
		})
	}
}

func TestMaterializerBackupReadFailureIsNotAnEmptyFile(t *testing.T) {
	failure := errors.New("backup offline")
	if err := compareBackup(strings.NewReader(""), iotest.ErrReader(failure)); !errors.Is(err, failure) {
		t.Fatalf("unreadable backup accepted as empty: %v", err)
	}
}

func TestMaterializerRejectsOccupiedOwnershipSlots(t *testing.T) {
	for _, slot := range []string{"original", "pin"} {
		t.Run(slot, func(t *testing.T) {
			f := newTopologyFixture(t)
			saved := f.importFile(t, testDocumentOne, "a.txt")
			m := f.materializer
			raceWriteDisk(t, m.filesRoot, "draft")
			tx := filepath.Join(m.journalRoot, "txn-occupied")
			checkFileStep(t, os.Mkdir(tx, 0700))
			occupied := moveSlot(tx, 0, slot)
			checkFileStep(t, os.WriteFile(occupied, []byte("other"), 0600))
			ops, err := m.plan(t.Context(), nil, map[string]Document{testDocumentOne: saved.Document}, reconcileFiles, tx)
			if err == nil {
				err = m.stage(t.Context(), tx, &materializerJournal{Operations: ops})
			}
			if err == nil {
				t.Fatalf("used unrelated %s as ownership evidence", slot)
			}
			assertMaterializedContent(t, tx, filepath.Base(occupied), "other")
			assertMaterializedContent(t, m.filesRoot, "a.txt", "draft")
		})
	}
}
