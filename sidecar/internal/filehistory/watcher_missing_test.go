package filehistory

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// The scan snapshots the active document, then the materializer temporarily
// vacates its name while WalkDir visits the parent. No stableRead runs for it.
func TestWatcherRechecksMissingAfterMaterializerClaim(t *testing.T) {
	for _, scenario := range []string{"rollback before install", "rollback after install", "real removal"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := t.Context()
			f, files, journal := raceSetup(t)
			const relative = "zzz/a.txt"
			target := filepath.Join(files, filepath.FromSlash(relative))
			first, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne,
				Path: relative, Kind: RevisionFormal, Content: []byte("prior")})
			checkFileStep(t, err)
			last, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne,
				ExpectedEffectiveRevision: &first.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("latest")})
			checkFileStep(t, err)
			before := f.service.Root()
			m := f.service.materializer
			tx := filepath.Join(journal, "txn-rescan")
			seam := &raceSeam{}
			var pending materializerJournal
			seam.inject = func() {
				if scenario == "real removal" {
					checkFileStep(t, os.Remove(target))
					return
				}
				checkFileStep(t, os.Mkdir(tx, 0700))
				ops, err := m.plan(ctx, map[string]Document{testDocumentOne: last.Document},
					map[string]Document{testDocumentOne: first.Document}, reconcileFiles, tx)
				if err != nil || len(ops) != 1 {
					t.Fatalf("replacement plan: %v, %v", ops, err)
				}
				pending = materializerJournal{
					Version: materializerJournalVersion, State: "prepared", Transaction: filepath.Base(tx),
					WorkspaceID: f.token.WorkspaceID, SessionEpoch: f.token.SessionEpoch,
					FenceEpoch: f.token.FenceEpoch, ClaimID: f.token.ClaimID,
					MutationRevision: 3, Operations: ops,
				}
				checkFileStep(t, m.stage(ctx, tx, &pending))
				checkFileStep(t, m.writeJournal(pending))
				checkFileStep(t, m.claimOriginal(tx, 0, ops[0], target))
			}
			watcher := raceWatcher(t, f, files, seam)
			finished := false
			watcher.token = func() writecoordinator.Token {
				if _, err := os.Lstat(target); !seam.fired || !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("expected a vacant name during enumeration: %v", err)
				}
				if scenario == "rollback after install" {
					checkFileStep(t, m.installStage(tx, pending.Operations[0], target))
				}
				if scenario != "real removal" {
					checkFileStep(t, m.Rollback(pending.MutationRevision))
				}
				finished = true
				return f.token
			}
			checkFileStep(t, watcher.Rescan(ctx))
			if !finished || f.service.Root() != before {
				t.Fatal("unexpected scan or publication order")
			}
			if scenario == "real removal" {
				if len(seam.events) != 2 {
					t.Fatalf("real removal events: %#v", seam.events)
				}
				event := seam.events[1]
				if !event.Missing || event.Path != relative || event.Confirmation == nil ||
					len(event.Confirmation.CandidateDocumentIDs) != 1 ||
					event.Confirmation.CandidateDocumentIDs[0] != testDocumentOne {
					t.Fatalf("incorrect missing confirmation: %#v", event)
				}
				return
			}
			assertMaterializedContent(t, files, relative, "latest")
			if len(seam.events) != 1 {
				t.Fatalf("restored file must not produce a pending change: %#v", seam.events)
			}
		})
	}
}

// Delivering the first genuine absence may itself repair or reassign a later
// path. A missing callback must be reentrant and must not authorize that path.
func TestWatcherRechecksEachMissingAfterEarlierCallback(t *testing.T) {
	for _, scenario := range []string{"relink", "delete", "new identity"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := t.Context()
			f, files, _ := raceSetup(t)
			first := raceSaveFormal(t, f, testDocumentOne, "first")
			last, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo,
				Path: "z.txt", Kind: RevisionFormal, Content: []byte("last")})
			checkFileStep(t, err)
			target := filepath.Join(files, "z.txt")
			checkFileStep(t, os.Remove(filepath.Join(files, "a.txt")))
			checkFileStep(t, os.Remove(target))
			watcher := raceWatcher(t, f, files, &raceSeam{})
			const other = "55555555-5555-4555-8555-555555555555"
			var reported []WatchEvent
			watcher.onEvent = func(event WatchEvent) {
				if event.Err != nil && filepath.Base(event.Path) == "zz-oversize.bin" {
					return
				}
				reported = append(reported, event)
				if !event.Missing || event.Path != "a.txt" {
					return
				}
				switch scenario {
				case "relink":
					_, err = f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo,
						ExpectedEffectiveRevision: &last.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("new")})
				case "delete":
					_, err = f.service.Delete(ctx, f.token, testDocumentTwo, &last.Revision.RevisionID)
				case "new identity":
					_, err = f.service.Rename(ctx, f.token, testDocumentTwo, "b.txt", &last.Revision.RevisionID)
					checkFileStep(t, err)
					_, err = f.save(ctx, SaveRequest{Token: f.token, DocumentID: other,
						Path: "z.txt", Kind: RevisionFormal, Content: []byte("other")})
					checkFileStep(t, err)
					err = os.Remove(target)
				}
				checkFileStep(t, err)
			}
			checkFileStep(t, watcher.Rescan(ctx))
			if len(reported) != 1 || !reported[0].Missing || reported[0].Path != "a.txt" {
				t.Fatalf("stale or lost candidate: %#v", reported)
			}
			// The original report described a real absence. The callback's
			// repair makes confirmation stale, not an instruction to delete.
			if _, err := f.service.ConfirmMissing(ctx, f.token, testDocumentOne, &first.RevisionID, "a.txt"); !errors.Is(err, ErrPathStale) {
				t.Fatalf("confirmed repaired file: %v", err)
			}
			assertMaterializedContent(t, files, "a.txt", "first")
			if scenario == "new identity" {
				checkFileStep(t, watcher.Rescan(ctx))
				if len(reported) != 2 || !reported[1].Missing || reported[1].Path != "z.txt" ||
					reported[1].Confirmation == nil || len(reported[1].Confirmation.CandidateDocumentIDs) != 1 ||
					reported[1].Confirmation.CandidateDocumentIDs[0] != other {
					t.Fatalf("lost genuine removal under its new identity: %#v", reported)
				}
			}
		})
	}
}

func TestWatcherDistinguishesMissingFromFailedInspection(t *testing.T) {
	for _, scenario := range []string{"lost root", "blocked parent", "oversized", "cancelled"} {
		t.Run(scenario, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			f, files, _ := raceSetup(t)
			_, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne,
				Path: "pack/a.txt", Kind: RevisionFormal, Content: []byte("saved")})
			checkFileStep(t, err)
			target := filepath.Join(files, "pack", "a.txt")
			if scenario == "oversized" {
				checkFileStep(t, os.WriteFile(target, []byte(raceOversize), 0600))
			} else {
				checkFileStep(t, os.Remove(target))
			}
			seam := &raceSeam{}
			watcher := raceWatcher(t, f, files, seam)
			watcher.token = func() writecoordinator.Token {
				switch scenario {
				case "lost root":
					checkFileStep(t, os.Rename(files, files+".away"))
				case "blocked parent":
					checkFileStep(t, os.Rename(filepath.Dir(target), files+".pack"))
					checkFileStep(t, os.WriteFile(filepath.Dir(target), []byte("block"), 0600))
				case "cancelled":
					cancel()
				}
				return f.token
			}
			err = watcher.Rescan(ctx)
			switch scenario {
			case "lost root":
				if !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("lost root: %v", err)
				}
			case "cancelled":
				if !errors.Is(err, context.Canceled) {
					t.Fatalf("cancelled scan: %v", err)
				}
			default:
				checkFileStep(t, err)
				if len(seam.events) != 2 {
					t.Fatalf("missing diagnostic: %#v", seam.events)
				}
			}
			for _, event := range seam.events {
				if event.Missing || event.Mutated || event.Confirmation != nil || event.Err == nil {
					t.Fatalf("inspection failure changed pending state: %#v", event)
				}
			}
		})
	}
}
