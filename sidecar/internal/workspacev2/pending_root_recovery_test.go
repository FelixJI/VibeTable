package workspacev2

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/protocolv2"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// The receipt is projected after all disk operations. A failed publication
// must undo them in the very directory that held those operations.
func TestPendingRecoveryRequiresOriginalFilesRoot(t *testing.T) {
	for _, tc := range []struct {
		name                                string
		move, repair, offline, linkedTarget bool
	}{
		{name: "repair", repair: true},
		{name: "move", move: true},
		{name: "move with same physical target", move: true, linkedTarget: true},
		{name: "repair offline", repair: true, offline: true},
		{name: "move offline", move: true, offline: true},
		{name: "missing only"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			f := newPendingObservation(t, false)
			r := f.runtime
			source := filepath.Join(f.files, f.source.RelativePath)
			repair := filepath.Join(f.files, "repair.txt")
			var observed *filehistory.FileObservation
			var err error
			if tc.move {
				observed, err = r.watcher.ReadForConfirmation(ctx, f.change.RelativePath, &f.source, true)
				if err != nil {
					t.Fatal(err)
				}
			} else {
				f.prepareMissingForRecovery(t, tc.repair)
			}
			check := f.assertRejected(t)
			offline := f.files + ".offline"
			projected := false
			withReceipt, err := filehistory.WithOperationReceiptBuilder(ctx, func(filehistory.Publication) (protocolv2.OperationReceipt, error) {
				projected = true
				checkObservedPath(t, source, "")
				if tc.repair {
					checkObservedPath(t, repair, "repair")
				}
				if err := os.Rename(f.files, offline); err != nil {
					t.Fatal(err)
				}
				if !tc.offline {
					if err := os.Mkdir(f.files, 0700); err != nil {
						t.Fatal(err)
					}
				}
				if tc.linkedTarget {
					// A hard link passes the leaf check even though the source
					// was withdrawn from a different directory.
					if err := os.Link(filepath.Join(offline, "copy.txt"), filepath.Join(f.files, "copy.txt")); err != nil {
						t.Fatal(err)
					}
				}
				return protocolv2.OperationReceipt{
					OperationID: "bbbbbbbb-bbbb-4bbb-8bbb-000000000001", WorkspaceID: testWorkspaceID,
					Method: "fileHistory.applyPendingChange", Scope: protocolv2.WorkspaceScope,
					RequestHash: "pending-observation-test", Result: json.RawMessage(`{"state":"applied"}`),
				}, nil
			})
			if err != nil {
				t.Fatal(err)
			}
			if tc.move {
				_, err = r.history.ConfirmMove(withReceipt, f.token, observed)
			} else {
				_, err = r.history.ConfirmMissing(withReceipt, f.token, f.source.DocumentID, &f.source.EffectiveRevisionID, f.source.RelativePath)
			}
			if !projected || !errors.Is(err, filehistory.ErrPathStale) {
				t.Fatalf("projection=%v, error=%v", projected, err)
			}
			check()
			needsRestore := tc.repair || tc.move
			if errors.Is(err, writecoordinator.ErrRecoveryRequired) != needsRestore {
				t.Errorf("unexpected recovery status: %v", err)
			}
			if tc.offline {
				if err := os.Mkdir(f.files, 0700); err != nil {
					t.Fatalf("should not recreate missing root: %v", err)
				}
			}
			journal := filepath.Join(r.paths.coordination, "file-materializer")
			reopen := func() (*filehistory.Service, error) {
				m, err := filehistory.OpenMaterializer(f.files, journal, r.repository)
				if err != nil {
					return nil, err
				}
				return filehistory.OpenCurrent(ctx, r.repository, r.coordinator, r.headStore, filehistory.WithMaterializer(m))
			}
			checkObservedPath(t, source, "")
			if needsRestore {
				if _, err := reopen(); !errors.Is(err, writecoordinator.ErrRecoveryRequired) {
					t.Errorf("reopened with substitute directory: %v", err)
				}
				if _, err := os.Stat(filepath.Join(journal, "journal.json")); err != nil {
					t.Errorf("lost recovery journal: %v", err)
				}
			} else if entries, err := os.ReadDir(journal); err != nil || len(entries) != 0 {
				t.Errorf("missing-only rejection left a transaction: %v, %v", entries, err)
			}
			wantEntries := 0
			if tc.linkedTarget {
				wantEntries = 1
				checkObservedPath(t, filepath.Join(f.files, "copy.txt"), "same")
			}
			if entries, err := os.ReadDir(f.files); err != nil || len(entries) != wantEntries {
				t.Errorf("substitute contents: %v, %v", entries, err)
			}
			if err := os.Rename(f.files, f.files+".substitute"); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(offline, f.files); err != nil {
				t.Fatal(err)
			}
			if tc.repair {
				checkObservedPath(t, repair, "repair")
			}
			recovered, err := reopen()
			if err != nil || recovered.Root() != r.history.Root() || !reflect.DeepEqual(recovered.List(), r.history.List()) {
				t.Fatalf("reopen original: %v", err)
			}
			want := ""
			if tc.move {
				want = "same"
			}
			checkObservedPath(t, source, want)
			checkObservedPath(t, repair, "")
			checkObservedPath(t, filepath.Join(f.files, "copy.txt"), "same")
			if entries, err := os.ReadDir(journal); err != nil || len(entries) != 0 {
				t.Errorf("recovery incomplete: %v, %v", entries, err)
			}
			check()
		})
	}
}

func (f pendingObservation) prepareMissingForRecovery(t *testing.T, withRepair bool) {
	t.Helper()
	ctx, r := t.Context(), f.runtime
	if withRepair {
		_, err := r.history.Save(ctx, filehistory.SaveRequest{
			Token: f.token, DocumentID: "33333333-3333-4333-8333-333333333333", Path: "repair.txt",
			Kind: filehistory.RevisionFormal, Content: []byte("repair"), MimeType: "text/plain", CreatedBy: "test", DeviceID: testClaimID,
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Remove(filepath.Join(f.files, f.source.RelativePath)); err != nil {
		t.Fatal(err)
	}
	if err := r.watcher.Rescan(ctx); err != nil {
		t.Fatal(err)
	}
	changes, err := r.state.listPendingFileChanges(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if withRepair {
		if err := os.Remove(filepath.Join(f.files, "repair.txt")); err != nil {
			t.Fatal(err)
		}
	}
	for _, p := range changes {
		if p.Missing && p.RelativePath == f.source.RelativePath {
			return
		}
	}
	t.Fatal("missing reminder not recorded")
}
