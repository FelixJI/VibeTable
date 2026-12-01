package filehistory

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/vibetable/vibetable/sidecar/internal/auditledger"
	"github.com/vibetable/vibetable/sidecar/internal/protocolv2"
)

func TestConcurrentHeadPublicationNeverOverwritesTheWinningRevision(t *testing.T) {
	disk, err := OpenPersistentHeadStore(filepath.Join(t.TempDir(), "head.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = disk.Close() })
	for name, store := range map[string]HeadStore{"durable": disk, "memory": newMemoryHeadStore()} {
		t.Run(name, func(t *testing.T) {
			prior := CurrentHead{WorkspaceID: testWorkspaceID}
			winner := CurrentHead{WorkspaceID: testWorkspaceID, Root: "winning-root", Revision: 1, MutationRevision: 3, SessionEpoch: 1, FenceEpoch: 1, ClaimID: testClaimID}
			if _, err := store.CompareAndSwap(t.Context(), prior, winner); err != nil {
				t.Fatal(err)
			}
			loser := winner
			loser.Root = "competing-root"
			if _, err := store.CompareAndSwap(t.Context(), prior, loser); !errors.Is(err, ErrHeadConflict) {
				t.Fatalf("competing initial head: %v", err)
			}
			ahead := winner
			ahead.Revision += 2
			ahead.MutationRevision++
			if _, err := store.CompareAndSwap(t.Context(), winner, ahead); !errors.Is(err, ErrStateCorrupt) {
				t.Fatalf("skipped revision: %v", err)
			}
			head, found, err := store.Load(t.Context(), testWorkspaceID)
			if err != nil || !found || head != winner {
				t.Fatalf("published %#v, found %v: %v", head, found, err)
			}
		})
	}
}

func TestHeadAuditAndReceiptRollBackTogetherOnReceiptConflict(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "head.db")
	store, err := OpenPersistentHeadStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	previous := CurrentHead{WorkspaceID: testWorkspaceID}
	next := CurrentHead{WorkspaceID: testWorkspaceID, Root: "root-1", Revision: 1, MutationRevision: 1, SessionEpoch: 1, FenceEpoch: 1, ClaimID: testClaimID}
	event := func(id string, n uint64) auditledger.Envelope {
		t.Helper()
		e, err := auditledger.NewEnvelope(id, "filehistory:"+testWorkspaceID, n, id, []byte(`{"kind":"file.saved"}`), time.Now().UTC())
		if err != nil {
			t.Fatal(err)
		}
		return e
	}
	original := protocolv2.OperationReceipt{WorkspaceID: testWorkspaceID, OperationID: "op-1", Scope: protocolv2.WorkspaceScope, Method: "file.save", RequestHash: "request", Result: json.RawMessage(`{"revision":1}`)}
	if _, err := store.CompareAndSwapWithAuditAndReceipt(ctx, previous, next, event("first", 1), original); err != nil {
		t.Fatal(err)
	}
	candidate := next
	candidate.Root = "root-2"
	candidate.Revision++
	candidate.MutationRevision++
	secondEvent := event("second", 2)
	// The ledger and receipt must be committed by the same transaction as the
	// head. Otherwise a retry could observe its receipt under the wrong root.
	invalid := original
	invalid.OperationID = "op-2"
	invalid.Result = json.RawMessage("{")
	for _, receipt := range []protocolv2.OperationReceipt{invalid, original} {
		if _, err := store.CompareAndSwapWithAuditAndReceipt(ctx, next, candidate, secondEvent, receipt); err == nil {
			t.Fatal("invalid or duplicate receipt was published")
		}
		head, found, err := store.Load(ctx, testWorkspaceID)
		if err != nil || !found || head != next {
			t.Fatalf("changed head %#v: %v", head, err)
		}
		pending, err := store.Pending(ctx, 10)
		if err != nil || len(pending) != 1 || pending[0].EventID != "first" {
			t.Fatalf("audit escaped rollback %#v: %v", pending, err)
		}
	}
	revision, err := ReadPersistentMutationRevision(ctx, path, testWorkspaceID)
	if err != nil || revision != 1 {
		t.Fatalf("offline verifier read uncommitted revision %d: %v", revision, err)
	}
	invalid.Result = json.RawMessage(`{"revision":2}`)
	if _, err := store.CompareAndSwapWithAuditAndReceipt(ctx, next, candidate, secondEvent, invalid); err != nil {
		t.Fatal(err)
	}
	if err := store.Acknowledge(ctx, "second", secondEvent.SourceEpoch, 1); !errors.Is(err, auditledger.ErrSourceConflict) {
		t.Fatalf("wrong ack: %v", err)
	}
	pending, err := store.Pending(ctx, 10)
	if err != nil || len(pending) != 2 || pending[1].EventID != "second" {
		t.Fatalf("unacknowledged events %#v: %v", pending, err)
	}
}
