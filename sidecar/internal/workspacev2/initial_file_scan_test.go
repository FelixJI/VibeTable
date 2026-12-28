package workspacev2

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func TestInitialFileScanPublishesDistinctOriginalsTogetherAndKeepsCopyPending(t *testing.T) {
	rt, root := newPendingChangeRuntime(t)
	ctx := t.Context()
	files := map[string]string{
		"01-first.txt": "first", "02-next.txt": "next",
		"03-copy.txt": "first", "04-last.txt": "last",
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(root, "files", name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	before := rt.ledger.Anchor()
	_, initial := rt.history.Head()
	_, counters := rt.coordinator.Current()
	if err := rt.watcher.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := rt.watcher.Close(); err != nil {
		t.Fatal(err)
	}
	documents := rt.history.List()
	if len(documents) != 3 {
		t.Fatalf("expected three original documents, got %d", len(documents))
	}
	var firstID string
	for _, doc := range documents {
		if len(doc.Revisions) != 1 || doc.Revisions[0].RevisionID != doc.EffectiveRevisionID ||
			doc.Revisions[0].Kind != filehistory.RevisionAutosave || doc.Revisions[0].RevisionOrdinal != 1 {
			t.Fatalf("unexpected initial revision for %s", doc.RelativePath)
		}
		if doc.RelativePath == "01-first.txt" {
			firstID = doc.DocumentID
		}
	}
	pending, err := rt.state.listPendingFileChanges(ctx)
	if err != nil || firstID == "" || len(pending) != 1 || pending[0].RelativePath != "03-copy.txt" ||
		!reflect.DeepEqual(pending[0].CandidateDocumentIDs, []string{firstID}) {
		t.Fatalf("ambiguous copy after first observation: %#v, %v", pending, err)
	}
	events := rt.WatchEvents()
	if len(events) != len(files) {
		t.Fatalf("expected a notification per path, got %d", len(events))
	}
	for i, name := range []string{"01-first.txt", "02-next.txt", "03-copy.txt", "04-last.txt"} {
		e := events[i]
		if e.Path != name || e.Err != nil || e.Mutated != (i != 2) || (e.Confirmation != nil) != (i == 2) {
			t.Fatalf("event %d = %#v", i, e)
		}
	}
	if err := rt.ledger.Verify(); err != nil {
		t.Fatal(err)
	}
	head, revision := rt.history.Head()
	anchor := rt.ledger.Anchor()
	_, after := rt.coordinator.Current()
	if revision != initial+1 || after.MutationRevision != counters.MutationRevision+1 ||
		anchor.LedgerSequence != before.LedgerSequence+1 || anchor.SourceSequence != revision {
		t.Fatalf("expected one audited publication, got heads=%d mutations=%d ledger=%d source=%d",
			revision-initial, after.MutationRevision-counters.MutationRevision, anchor.LedgerSequence-before.LedgerSequence, anchor.SourceSequence)
	}
	// On a later startup, only the uncertain copy remains untracked.
	if err := rt.watcher.Start(ctx); err != nil {
		t.Fatal(err)
	}
	if err := rt.watcher.Close(); err != nil {
		t.Fatal(err)
	}
	if current, n := rt.history.Head(); current != head || n != revision || anchor != rt.ledger.Anchor() ||
		!reflect.DeepEqual(documents, rt.history.List()) {
		t.Fatal("unchanged files gained revisions or different identities on rescan")
	}
	for name, content := range files {
		b, err := os.ReadFile(filepath.Join(root, "files", name))
		if err != nil || string(b) != content {
			t.Fatalf("working file %s changed: %v", name, err)
		}
	}
}

func TestInitialFileScanRecoversWholeHeadAfterInterruptedCoordinatorFinish(t *testing.T) {
	rt, root := newPendingChangeRuntime(t)
	ctx := t.Context()
	for _, name := range []string{"a.txt", "b.txt"} {
		if err := os.WriteFile(filepath.Join(root, "files", name), []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	before := rt.ledger.Anchor()
	interrupted := errors.New("interrupted after publishing the initial file head")
	rt.coordinator.WithPersistenceFaultInjector(func(point writecoordinator.PersistenceFaultPoint) error {
		if point == writecoordinator.FaultBeforeFinishCommittedMutation {
			return interrupted
		}
		return nil
	})
	if err := rt.watcher.Start(ctx); !errors.Is(err, interrupted) {
		t.Fatalf("initial scan = %v", err)
	}
	rt.coordinator.WithPersistenceFaultInjector(nil)
	if len(rt.history.List()) != 0 || len(rt.WatchEvents()) != 0 || rt.ledger.Anchor() != before {
		t.Fatal("incomplete coordinator mutation was announced")
	}
	reopened, err := filehistory.OpenCurrent(ctx, rt.repository, rt.coordinator, rt.headStore, filehistory.WithMaterializer(rt.materializer))
	if err != nil {
		t.Fatal(err)
	}
	if len(reopened.List()) != 2 || rt.coordinator.RecoveryState().PendingMutationRevision != 0 {
		t.Fatal("recovery lost part of the batch or left a pending intent")
	}
	if err := rt.drainFileHistoryAudit(ctx); err != nil {
		t.Fatal(err)
	}
	if rt.ledger.Anchor().LedgerSequence != before.LedgerSequence+1 {
		t.Fatal("the recovered group did not produce exactly one audit record")
	}
	if err := rt.ledger.Verify(); err != nil {
		t.Fatal(err)
	}
}
