package workspacev2

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/protocolv2"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

type pendingObservation struct {
	runtime *Runtime
	token   writecoordinator.Token
	source  filehistory.Document
	change  pendingFileChange
	files   string
}

func newPendingObservation(t *testing.T, moved bool) pendingObservation {
	t.Helper()
	ctx := t.Context()
	runtime, root := newPendingChangeRuntime(t)
	token, _ := runtime.coordinator.Current()
	saved, err := runtime.history.Save(ctx, filehistory.SaveRequest{
		Token: token, DocumentID: "22222222-2222-4222-8222-222222222222",
		Path: "original.txt", Kind: filehistory.RevisionFormal, Content: []byte("same"),
		MimeType: "text/plain", CreatedBy: "test", DeviceID: testClaimID,
	})
	if err != nil {
		t.Fatal(err)
	}
	files := filepath.Join(root, "files")
	target := filepath.Join(files, "copy.txt")
	if moved {
		err = os.Rename(filepath.Join(files, saved.Document.RelativePath), target)
	} else {
		err = os.WriteFile(target, []byte("same"), 0600)
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := runtime.watcher.Rescan(ctx); err != nil {
		t.Fatal(err)
	}
	changes, err := runtime.state.listPendingFileChanges(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range changes {
		if p.RelativePath == "copy.txt" && !p.Missing && len(p.CandidateDocumentIDs) == 1 &&
			p.CandidateDocumentIDs[0] == saved.Document.DocumentID {
			return pendingObservation{runtime, token, saved.Document, p, files}
		}
	}
	t.Fatalf("missing copy reminder: %#v", changes)
	return pendingObservation{}
}

func (f pendingObservation) params(t *testing.T, action string) string {
	t.Helper()
	params := applyPendingFileChangeParams{ChangeID: f.change.ChangeID, Action: action}
	if action != "new" {
		params.DocumentID = &f.source.DocumentID
		params.ExpectedEffectiveRevision = &f.source.EffectiveRevisionID
	}
	raw, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func (f pendingObservation) assertRejected(t *testing.T) func() {
	t.Helper()
	ctx := t.Context()
	r := f.runtime
	documents, root, coordinator := r.history.List(), r.history.Root(), r.coordinator.RecoveryState()
	before, found, err := r.headStore.Load(ctx, testWorkspaceID)
	if err != nil || !found {
		t.Fatalf("before head: %v, %v", found, err)
	}
	pending, err := r.state.listPendingFileChanges(ctx)
	if err != nil {
		t.Fatal(err)
	}
	return func() {
		t.Helper()
		after, found, err := r.headStore.Load(ctx, testWorkspaceID)
		if err != nil || !found || after != before || root != r.history.Root() ||
			!reflect.DeepEqual(documents, r.history.List()) || coordinator != r.coordinator.RecoveryState() {
			t.Errorf("rejection changed history or writer state: %v", err)
		}
		remaining, err := r.state.listPendingFileChanges(ctx)
		if err != nil || !reflect.DeepEqual(pending, remaining) {
			t.Errorf("rejection changed pending observations: %#v, %v", remaining, err)
		}
		const operationID = "bbbbbbbb-bbbb-4bbb-8bbb-000000000001"
		if _, found, err := r.headStore.LoadOperationReceipt(ctx, testWorkspaceID, operationID); err != nil || found {
			t.Errorf("unexpected authority receipt: found=%v err=%v", found, err)
		}
		if _, found, err := r.state.loadOperationReceipt(ctx, testWorkspaceID, operationID); err != nil || found {
			t.Errorf("unexpected replay receipt: found=%v err=%v", found, err)
		}
	}
}

func checkObservedPath(t *testing.T, path, want string) {
	t.Helper()
	got, err := os.ReadFile(path)
	if want == "" && errors.Is(err, os.ErrNotExist) {
		return
	}
	if want == "" || err != nil || string(got) != want {
		t.Errorf("%s got %q (%v), want %q", filepath.Base(path), got, err, want)
	}
}

func TestPendingCopyRejectsEditBeforeWriteGate(t *testing.T) {
	f := newPendingObservation(t, false)
	ctx := t.Context()
	r := f.runtime
	content, err := r.watcher.ReadStable(ctx, f.change.RelativePath)
	if err != nil || string(content) != "same" {
		t.Fatalf("read: %q %v", content, err)
	}
	check := f.assertRejected(t)
	target := filepath.Join(f.files, f.change.RelativePath)
	gate := &pendingDeleteInterleaveContext{Context: ctx, change: func() {
		if err := os.WriteFile(target, []byte("edit"), 0600); err != nil {
			t.Fatal(err)
		}
	}}
	result, err := r.ingestor.Ingest(gate, filehistory.ExternalChange{
		Token: f.token, Kind: filehistory.ExternalCopy, SourceDocumentID: f.source.DocumentID,
		SourcePath: f.source.RelativePath, TargetPath: f.change.RelativePath, Content: content,
		ContentProvided: true, MimeType: "text/plain", CreatedBy: "pending-change:" + f.change.ChangeID, DeviceID: testClaimID,
	})
	if !errors.Is(err, filehistory.ErrPathStale) || result.Save != nil {
		t.Errorf("copy accepted stale observation: saved=%v, err=%v", result.Save != nil, err)
	}
	checkObservedPath(t, target, "edit")
	check()
}

// WithClock runs as the durable write gate opens, after the RPC has read and
// validated the pending bytes but before history picks any working files.
func TestPendingConfirmationProtectsObservedPaths(t *testing.T) {
	for _, tc := range []struct {
		action string
		change string
	}{
		{"copy", "edit"}, {"copy", "remove"}, {"copy", "replace target"},
		{"new", "edit"}, {"new", "remove"},
		{"move", "edit"}, {"move", "remove"}, {"move", "return"}, {"move", "return same"},
		{"move", "replace source"}, {"move", "edit source"},
	} {
		t.Run(tc.action+"/"+tc.change, func(t *testing.T) {
			moved := tc.action == "move" && tc.change != "replace source" && tc.change != "edit source"
			f := newPendingObservation(t, moved)
			r := f.runtime
			target := filepath.Join(f.files, f.change.RelativePath)
			source := filepath.Join(f.files, f.source.RelativePath)
			aside := filepath.Join(filepath.Dir(f.files), "aside.txt")
			wantTarget, wantSource := "same", "same"
			if moved {
				wantSource = ""
			}
			if tc.action == "new" {
				// No current document matches the observation any more. Even the
				// conservative resolver reaches the new-file write in this case.
				_, err := r.history.Save(t.Context(), filehistory.SaveRequest{
					Token: f.token, DocumentID: f.source.DocumentID, ExpectedEffectiveRevision: &f.source.EffectiveRevisionID,
					Kind: filehistory.RevisionFormal, Content: []byte("next"), MimeType: "text/plain", CreatedBy: "test", DeviceID: testClaimID,
				})
				if err != nil {
					t.Fatal(err)
				}
				wantSource = "next"
			}
			check := f.assertRejected(t)
			targetInfo, err := os.Stat(target)
			if err != nil {
				t.Fatal(err)
			}
			changed := false
			r.coordinator.WithClock(func() time.Time {
				if changed {
					return time.Now()
				}
				changed = true
				var err error
				switch tc.change {
				case "edit":
					wantTarget = "edit"
					err = os.WriteFile(target, []byte(wantTarget), 0600)
				case "remove":
					wantTarget = ""
					err = os.Rename(target, aside)
				case "return", "return same", "edit source":
					wantSource = "edit"
					if tc.change == "return same" {
						wantSource = "same"
					}
					err = os.WriteFile(source, []byte(wantSource), 0600)
				case "replace source", "replace target":
					path := source
					if tc.change == "replace target" {
						path = target
					}
					if err = os.Rename(path, aside); err == nil {
						err = os.WriteFile(path, []byte("same"), 0600)
					}
				}
				// Keep timestamps and length equal to the preflight target.
				if err == nil && (tc.change == "edit" || tc.change == "replace target") {
					err = os.Chtimes(target, targetInfo.ModTime(), targetInfo.ModTime())
				}
				if err != nil {
					t.Fatal(err)
				}
				return time.Now()
			})
			result := dispatch(t, r, 1, "fileHistory.applyPendingChange", f.params(t, tc.action))
			if !changed {
				t.Fatal("write gate was not reached")
			}
			if result.Error == nil || result.Error.Code != "file_history.pending_change_stale" {
				t.Errorf("stale observation produced result=%v, err=%+v", result.Result != nil, result.Error)
			}
			checkObservedPath(t, target, wantTarget)
			checkObservedPath(t, source, wantSource)
			if tc.change == "remove" || tc.change == "replace source" || tc.change == "replace target" {
				checkObservedPath(t, aside, "same")
			}
			check()
		})
	}
}

func TestPendingConfirmationAcceptsUntouchedObservation(t *testing.T) {
	for _, tc := range []struct {
		action string
		moved  bool
	}{
		{"copy", false}, {"new", false}, {"move", true}, {"move", false},
	} {
		name := tc.action
		if tc.moved {
			name += "/vacant source"
		}
		t.Run(name, func(t *testing.T) {
			f := newPendingObservation(t, tc.moved)
			r := f.runtime
			ctx := t.Context()
			_, err := r.history.Save(ctx, filehistory.SaveRequest{
				Token: f.token, DocumentID: "33333333-3333-4333-8333-333333333333", Path: "missing.txt",
				Kind: filehistory.RevisionFormal, Content: []byte("repair"), MimeType: "text/plain", CreatedBy: "test", DeviceID: testClaimID,
			})
			if err != nil {
				t.Fatal(err)
			}
			missing := filepath.Join(f.files, "missing.txt")
			if err := os.Remove(missing); err != nil {
				t.Fatal(err)
			}
			source := filepath.Join(f.files, f.source.RelativePath)
			if tc.moved {
				// Saving the unrelated leaf repaired the missing original.
				if err := os.Remove(source); err != nil {
					t.Fatal(err)
				}
			}
			params := f.params(t, tc.action)
			result := dispatch(t, r, 1, "fileHistory.applyPendingChange", params)
			if result.Error != nil {
				t.Fatalf("confirmation: %+v", result.Error)
			}
			checkObservedPath(t, missing, "repair")
			checkObservedPath(t, filepath.Join(f.files, f.change.RelativePath), "same")
			doc, err := r.history.Inspect(f.source.DocumentID)
			if err != nil || !reflect.DeepEqual(doc.Revisions, f.source.Revisions) || doc.EffectiveRevisionID != f.source.EffectiveRevisionID {
				t.Fatalf("source revision changed: %v", err)
			}
			if tc.action == "move" {
				checkObservedPath(t, source, "")
				if doc.RelativePath != f.change.RelativePath || len(r.history.List()) != 2 {
					t.Fatal("move changed identity")
				}
			} else {
				checkObservedPath(t, source, "same")
				if !reflect.DeepEqual(doc, f.source) || len(r.history.List()) != 3 {
					t.Fatal("expected separate document")
				}
			}
			pending, err := r.state.listPendingFileChanges(ctx)
			if err != nil {
				t.Fatal(err)
			}
			for _, p := range pending {
				if p.ChangeID == f.change.ChangeID {
					t.Fatal("applied reminder still present")
				}
			}
			const operationID = "bbbbbbbb-bbbb-4bbb-8bbb-000000000001"
			if _, found, err := r.headStore.LoadOperationReceipt(ctx, testWorkspaceID, operationID); err != nil || !found {
				t.Fatalf("missing applied receipt: %v %v", found, err)
			}
			head := r.history.Root()
			replay := dispatch(t, r, 1, "fileHistory.applyPendingChange", params)
			if replay.Error != nil || head != r.history.Root() {
				t.Fatalf("confirmation replay: %+v", replay.Error)
			}
		})
	}
}

// The receipt builder runs after materialization and before the head CAS.
// A late edit must veto both the operation and its success receipt.
func TestPendingMoveRechecksAfterReceiptProjection(t *testing.T) {
	for _, where := range []string{"target", "withdrawn source"} {
		t.Run(where, func(t *testing.T) {
			f := newPendingObservation(t, false)
			ctx := t.Context()
			r := f.runtime
			o, err := r.watcher.ReadForConfirmation(ctx, f.change.RelativePath, &f.source, true)
			if err != nil {
				t.Fatal(err)
			}
			check := f.assertRejected(t)
			source := filepath.Join(f.files, f.source.RelativePath)
			target := filepath.Join(f.files, f.change.RelativePath)
			projected := false
			receiptCtx, err := filehistory.WithOperationReceiptBuilder(ctx, func(filehistory.Publication) (protocolv2.OperationReceipt, error) {
				projected = true
				checkObservedPath(t, source, "")
				path := target
				if where == "withdrawn source" {
					path = source
				}
				if err := os.WriteFile(path, []byte("edit"), 0600); err != nil {
					t.Fatal(err)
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
			_, err = r.history.ConfirmMove(receiptCtx, f.token, o)
			if !projected || !errors.Is(err, filehistory.ErrPathStale) {
				t.Fatalf("late change: projected=%v, err=%v", projected, err)
			}
			check()
			reopen := func() (*filehistory.Service, error) {
				return filehistory.OpenCurrent(ctx, r.repository, r.coordinator, r.headStore, filehistory.WithMaterializer(r.materializer))
			}
			wantTarget := "edit"
			if where == "withdrawn source" {
				wantTarget = "same"
				if !errors.Is(err, writecoordinator.ErrRecoveryRequired) {
					t.Fatalf("would discard original: %v", err)
				}
				if _, err := reopen(); !errors.Is(err, writecoordinator.ErrRecoveryRequired) {
					t.Fatalf("occupied slot recovery: %v", err)
				}
				checkObservedPath(t, source, "edit")
				if err := os.Rename(source, source+".aside"); err != nil {
					t.Fatal(err)
				}
			}
			recovered, err := reopen()
			if err != nil || recovered.Root() != r.history.Root() || !reflect.DeepEqual(recovered.List(), r.history.List()) {
				t.Fatalf("changed authority after reopening: %v", err)
			}
			checkObservedPath(t, target, wantTarget)
			checkObservedPath(t, source, "same")
			if where == "withdrawn source" {
				checkObservedPath(t, source+".aside", "edit")
			}
			check()
		})
	}
}

func TestPendingConfirmationBindsRescannedObservation(t *testing.T) {
	f := newPendingObservation(t, false)
	ctx := t.Context()
	r := f.runtime
	other, err := r.history.Save(ctx, filehistory.SaveRequest{
		Token: f.token, DocumentID: "33333333-3333-4333-8333-333333333333",
		Path: "next.txt", Kind: filehistory.RevisionFormal, Content: []byte("next"),
		MimeType: "text/plain", CreatedBy: "test", DeviceID: testClaimID,
	})
	if err != nil {
		t.Fatal(err)
	}
	rescan := func() pendingFileChange {
		t.Helper()
		if err := r.watcher.Rescan(ctx); err != nil {
			t.Fatal(err)
		}
		changes, err := r.state.listPendingFileChanges(ctx)
		if err != nil || len(changes) != 1 || changes[0].RelativePath != f.change.RelativePath {
			t.Fatalf("pending: %#v, %v", changes, err)
		}
		return changes[0]
	}
	first := rescan()
	if first.ChangeID != f.change.ChangeID || first.CreatedAt != f.change.CreatedAt {
		t.Fatal("an unchanged observation replaced the user's pending decision")
	}
	stale := f.params(t, "new")
	path := filepath.Join(f.files, f.change.RelativePath)
	if err := os.WriteFile(path, []byte("next"), 0600); err != nil {
		t.Fatal(err)
	}
	next := rescan()
	if next.ObservedSize != first.ObservedSize || next.ObservedHash == first.ObservedHash ||
		!reflect.DeepEqual(next.CandidateDocumentIDs, []string{other.Document.DocumentID}) {
		t.Fatalf("expected a different observation with the same size: %#v", next)
	}
	check := f.assertRejected(t)
	result := dispatch(t, r, 1, "fileHistory.applyPendingChange", stale)
	if result.Error == nil || next.ChangeID == first.ChangeID {
		t.Errorf("old decision authorized a new observation: shared ID=%v, error=%v", next.ChangeID == first.ChangeID, result.Error)
	}
	check()
	checkObservedPath(t, path, "next")
	f.change = next
	params := f.params(t, "new")
	applied := dispatch(t, r, 2, "fileHistory.applyPendingChange", params)
	if applied.Error != nil || len(r.history.List()) != 3 {
		t.Fatalf("current observation: %v", applied.Error)
	}
	head := r.history.Root()
	replay := dispatch(t, r, 2, "fileHistory.applyPendingChange", params)
	remaining, err := r.state.listPendingFileChanges(ctx)
	if replay.Error != nil || r.history.Root() != head || err != nil || len(remaining) != 0 {
		t.Fatalf("replay: %v, pending: %#v, %v", replay.Error, remaining, err)
	}
}

func TestPendingDecisionRejectsNewCandidateSet(t *testing.T) {
	f := newPendingObservation(t, false)
	ctx := t.Context()
	r := f.runtime
	_, err := r.history.Save(ctx, filehistory.SaveRequest{
		Token: f.token, DocumentID: "33333333-3333-4333-8333-333333333333",
		Path: "another.txt", Kind: filehistory.RevisionFormal, Content: []byte("same"),
		MimeType: "text/plain", CreatedBy: "test", DeviceID: testClaimID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := r.watcher.Rescan(ctx); err != nil {
		t.Fatal(err)
	}
	changes, err := r.state.listPendingFileChanges(ctx)
	if err != nil || len(changes) != 1 || len(changes[0].CandidateDocumentIDs) != 2 {
		t.Fatalf("pending: %#v, %v", changes, err)
	}
	check := f.assertRejected(t)
	result := dispatch(t, r, 1, "fileHistory.applyPendingChange", f.params(t, "copy"))
	if result.Error == nil {
		t.Error("old decision accepted after another original became eligible")
	}
	check()
}

func TestPendingDeleteRequiresConfirmedAbsence(t *testing.T) {
	for _, when := range []string{"return during receipt", "root unavailable", "root replaced", "root lost during receipt", "root replaced during receipt", "unchanged"} {
		t.Run(when, func(t *testing.T) {
			ctx := t.Context()
			r, root := newPendingChangeRuntime(t)
			token, _ := r.coordinator.Current()
			files := filepath.Join(root, "files")
			save := func(id, path string) filehistory.Document {
				t.Helper()
				saved, err := r.history.Save(ctx, filehistory.SaveRequest{
					Token: token, DocumentID: id, Path: path, Kind: filehistory.RevisionFormal,
					Content: []byte(path), MimeType: "text/plain", CreatedBy: "test", DeviceID: testClaimID,
				})
				if err != nil {
					t.Fatal(err)
				}
				return saved.Document
			}
			doc := save("22222222-2222-4222-8222-222222222222", "original.txt")
			repair := when == "return during receipt"
			if repair {
				save("33333333-3333-4333-8333-333333333333", "repair.txt")
			}
			path := filepath.Join(files, doc.RelativePath)
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
			if err := r.watcher.Rescan(ctx); err != nil {
				t.Fatal(err)
			}
			changes, err := r.state.listPendingFileChanges(ctx)
			if err != nil || len(changes) != 1 || !changes[0].Missing {
				t.Fatalf("pending: %#v, %v", changes, err)
			}
			f := pendingObservation{r, token, doc, changes[0], files}
			if when == "unchanged" {
				result := dispatch(t, r, 1, "fileHistory.applyPendingChange", f.params(t, "delete"))
				current, err := r.history.Inspect(doc.DocumentID)
				remaining, listErr := r.state.listPendingFileChanges(ctx)
				if result.Error != nil || err != nil || current.Status != filehistory.DocumentDeleted || listErr != nil || len(remaining) != 0 {
					t.Fatalf("legitimate absence: %v, %v, %v, %v", result.Error, err, current.Status, listErr)
				}
				return
			}
			check := f.assertRejected(t)
			returnFile := func() {
				if err := os.WriteFile(path, []byte("returned"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			displaceRoot := func() {
				if err := os.Rename(files, files+".offline"); err != nil {
					t.Fatal(err)
				}
				if when == "root replaced" || when == "root replaced during receipt" {
					if err := os.Mkdir(files, 0700); err != nil {
						t.Fatal(err)
					}
				}
			}
			if when == "root unavailable" || when == "root replaced" {
				returnFile()
				displaceRoot()
				result := dispatch(t, r, 1, "fileHistory.applyPendingChange", f.params(t, "delete"))
				if result.Error == nil {
					t.Error("published deletion while files root unavailable")
				}
				checkObservedPath(t, filepath.Join(files+".offline", doc.RelativePath), "returned")
				check()
				return
			}
			neighbor := filepath.Join(files, "repair.txt")
			if repair {
				if err := os.Remove(neighbor); err != nil {
					t.Fatal(err)
				}
			}
			called := false
			withReceipt, err := filehistory.WithOperationReceiptBuilder(ctx, func(filehistory.Publication) (protocolv2.OperationReceipt, error) {
				called = true
				if repair {
					checkObservedPath(t, neighbor, "repair.txt")
					returnFile()
				} else {
					displaceRoot()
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
			_, err = r.history.ConfirmMissing(withReceipt, token, doc.DocumentID, &doc.EffectiveRevisionID, doc.RelativePath)
			if !called || !errors.Is(err, filehistory.ErrPathStale) {
				t.Errorf("projection=%v, error=%v", called, err)
			}
			if repair {
				checkObservedPath(t, path, "returned")
				checkObservedPath(t, neighbor, "")
			}
			check()
		})
	}
}
