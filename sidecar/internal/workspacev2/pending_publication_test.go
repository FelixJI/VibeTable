package workspacev2

import (
	"encoding/json"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	contractsv2 "github.com/vibetable/vibetable/sidecar/internal/contracts/v2"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/protocolv2"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

// The RPC has read the first observation when the coordinator asks for the
// prepare time. Neither the bytes nor the selected original need to change.
func TestPendingCopyRescanAtWriteGate(t *testing.T) {
	for _, add := range []bool{true, false} {
		name := "same observation"
		if add {
			name = "new candidate"
		}
		t.Run(name, func(t *testing.T) {
			f := newPendingObservation(t, false)
			ctx, r := t.Context(), f.runtime
			if add {
				f.addCopyCandidate(t)
			}
			var check func()
			var latest pendingFileChange
			r.coordinator.WithClock(func() time.Time {
				if check != nil {
					return time.Now()
				}
				if err := r.watcher.Rescan(ctx); err != nil {
					t.Fatal(err)
				}
				changes, err := r.state.listPendingFileChanges(ctx)
				if err != nil || len(changes) != 1 {
					t.Fatalf("rescan: %#v, %v", changes, err)
				}
				latest = changes[0]
				if add {
					if latest.ChangeID == f.change.ChangeID || len(latest.CandidateDocumentIDs) != 2 {
						t.Fatalf("expected a replacement: %#v", latest)
					}
				} else if !reflect.DeepEqual(latest, f.change) {
					t.Fatalf("identical observation replaced: %#v", latest)
				}
				check = f.assertRejected(t)
				return time.Now()
			})

			const method = "fileHistory.applyPendingChange"
			operation := uint64(1)
			wantCount := len(r.history.List()) + 1
			params := f.params(t, "copy")
			result := dispatch(t, r, operation, method, params)
			if check == nil {
				t.Fatal("write gate not reached")
			}
			if add {
				if result.Error == nil || (result.Error.Code != "file_history.pending_change_not_found" && result.Error.Code != "file_history.pending_change_stale") {
					t.Errorf("superseded copy decision: %+v", result.Error)
				}
				check()
				checkObservedPath(t, filepath.Join(f.files, "another.txt"), "same")
				f.change = latest
				operation++
				params = f.params(t, "copy")
				result = dispatch(t, r, operation, method, params)
			}
			if result.Error != nil {
				t.Fatalf("current observation rejected: %+v", result.Error)
			}
			root := r.history.Root()
			replay := dispatch(t, r, operation, method, params)
			// The first result carries Go projections. Replay returns decoded JSON.
			type applied struct {
				ChangeID string                   `json:"changeId"`
				State    string                   `json:"state"`
				Document contractsv2.FileDocument `json:"document"`
			}
			wire := func(response protocolv2.ResponseEnvelope) applied {
				t.Helper()
				if response.Error != nil {
					t.Fatalf("response: %+v", response.Error)
				}
				data, err := json.Marshal(response.Result)
				if err != nil {
					t.Fatal(err)
				}
				item, err := decodeStrict[applied](data)
				if err != nil || item.Document.Validate() != nil {
					t.Fatalf("invalid projection: %+v, %v", item, err)
				}
				return item
			}
			got := wire(result)
			if got.ChangeID != latest.ChangeID || got.State != "applied" || got.Document.DocumentID == f.source.DocumentID ||
				got.Document.RelativePath != latest.RelativePath || r.history.Root() != root || !reflect.DeepEqual(got, wire(replay)) {
				t.Fatalf("unexpected copy or replay: %+v", got)
			}
			remaining, err := r.state.listPendingFileChanges(ctx)
			if err != nil || len(remaining) != 0 || len(r.history.List()) != wantCount {
				t.Fatalf("pending=%#v documents=%d err=%v", remaining, len(r.history.List()), err)
			}
			checkObservedPath(t, filepath.Join(f.files, f.source.RelativePath), "same")
			checkObservedPath(t, filepath.Join(f.files, f.change.RelativePath), "same")
		})
	}
}

func TestPendingPublicationReleasesObservationOnReceiptFailure(t *testing.T) {
	f := newPendingObservation(t, false)
	r := f.runtime
	params := f.params(t, "move")
	check := f.assertRejected(t)
	// Without a dispatcher operation, building the final authority receipt
	// fails after the original was withdrawn and the observation reserved.
	_, err := r.applyPendingFileChange(t.Context(), nil, json.RawMessage(params))
	if err == nil || err.Error() != "workspace.operation_context_required" {
		t.Fatalf("receipt failure: %v", err)
	}
	check()
	checkObservedPath(t, filepath.Join(f.files, f.source.RelativePath), "same")
	checkObservedPath(t, filepath.Join(f.files, f.change.RelativePath), "same")
	result := dispatch(t, r, 1, "fileHistory.applyPendingChange", params)
	if result.Error != nil {
		t.Fatalf("retry failed: %+v", result.Error)
	}
	checkObservedPath(t, filepath.Join(f.files, f.source.RelativePath), "")
	checkObservedPath(t, filepath.Join(f.files, f.change.RelativePath), "same")
}

func (f pendingObservation) addCopyCandidate(t *testing.T) {
	t.Helper()
	_, err := f.runtime.history.Save(t.Context(), filehistory.SaveRequest{
		Token: f.token, DocumentID: "33333333-3333-4333-8333-333333333333",
		Path: "another.txt", Kind: filehistory.RevisionFormal, Content: []byte("same"),
		MimeType: "text/plain", CreatedBy: "test", DeviceID: testClaimID,
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Pause delivery of a real scan at its callback. A later decision or scan
// must win even if the path, file bytes and selected source are unchanged.
func (f pendingObservation) delayScan(t *testing.T, beforeDelivery func()) {
	t.Helper()
	r := f.runtime
	delivered := false
	watcher, err := filehistory.NewWatcher(f.files, r.ingestor, func() writecoordinator.Token {
		return f.token
	}, func(event filehistory.WatchEvent) {
		if event.Path == f.change.RelativePath && event.Confirmation != nil && !delivered {
			delivered = true
			beforeDelivery()
		}
		r.recordWatchEvent(event)
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	watcher.WithPendingChanges(r.state.pendingChangeIDs)
	if err := watcher.Rescan(t.Context()); err != nil || !delivered {
		t.Fatalf("copy scan not delivered: %v", err)
	}
}

func TestPendingDelayedScanAfterCopy(t *testing.T) {
	f := newPendingObservation(t, false)
	ctx, r := t.Context(), f.runtime
	f.delayScan(t, func() {
		result := dispatch(t, r, 1, "fileHistory.applyPendingChange", f.params(t, "copy"))
		if result.Error != nil {
			t.Fatalf("confirmation: %+v", result.Error)
		}
	})
	if err := r.watcher.Rescan(ctx); err != nil {
		t.Fatal(err)
	}
	changes, err := r.state.listPendingFileChanges(ctx)
	if err != nil || len(changes) != 0 || len(r.history.List()) != 2 {
		t.Fatalf("a delayed observation resurrected an applied reminder: %#v, %v", changes, err)
	}
}

func TestPendingDelayedScanDoesNotReplaceNewCandidates(t *testing.T) {
	f := newPendingObservation(t, false)
	ctx, r := t.Context(), f.runtime
	var latest pendingFileChange
	f.delayScan(t, func() {
		f.addCopyCandidate(t)
		if err := r.watcher.Rescan(ctx); err != nil {
			t.Fatal(err)
		}
		items, err := r.state.listPendingFileChanges(ctx)
		if err != nil || len(items) != 1 || len(items[0].CandidateDocumentIDs) != 2 ||
			items[0].ChangeID == f.change.ChangeID {
			t.Fatalf("expected updated candidate list: %#v, %v", items, err)
		}
		latest = items[0]
	})
	got, err := r.state.listPendingFileChanges(ctx)
	if err != nil || len(got) != 1 || !reflect.DeepEqual(got[0], latest) {
		t.Fatalf("older scan replaced newer choice: %#v, %v", got, err)
	}
}
