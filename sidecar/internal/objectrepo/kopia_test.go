package objectrepo

import (
	"context"
	"errors"
	"io"
	"path/filepath"
	"strings"
	"testing"
	"time"

	kopiarepo "github.com/kopia/kopia/repo"
	kopiamanifest "github.com/kopia/kopia/repo/manifest"
)

func kopiaStateManifestEntries(
	t *testing.T,
	ctx context.Context,
	repository WorkspaceRepository,
) []*kopiamanifest.EntryMetadata {
	t.Helper()
	adapter, ok := repository.(*KopiaRepository)
	if !ok {
		t.Fatalf("workspaceRepository built %T, want *KopiaRepository", repository)
	}
	entries, err := adapter.repository.FindManifests(ctx, map[string]string{
		"type": kopiaStateManifestType,
	})
	if err != nil {
		t.Fatal(err)
	}
	return entries
}

// TestKopiaAcceptAuthoritySameLeaseLeavesDurableStateUnchanged proves the
// same-lease AcceptAuthority performed by every Runtime.Open is a durable
// no-op: the internal state manifest keeps its ID instead of being replaced
// by a byte-identical rewrite. The previous implementation always went
// through publishState (writer manifest scan plus flush) even when current
// and next authorities matched, so this exact assertion failed on it.
func TestKopiaAcceptAuthoritySameLeaseLeavesDurableStateUnchanged(t *testing.T) {
	ctx := context.Background()
	repository, authority := workspaceRepository(t)
	before := kopiaStateManifestEntries(t, ctx, repository)
	if len(before) != 1 {
		t.Fatalf("state manifests = %d, want exactly 1", len(before))
	}
	if err := repository.AcceptAuthority(ctx, &authority, authority); err != nil {
		t.Fatal(err)
	}
	after := kopiaStateManifestEntries(t, ctx, repository)
	if len(after) != 1 {
		t.Fatalf(
			"same-lease accept changed the state manifest count: before=%d after=%d",
			len(before), len(after),
		)
	}
	if after[0].ID != before[0].ID {
		t.Fatalf(
			"same-lease accept rewrote durable state: manifest %v -> %v",
			before[0].ID, after[0].ID,
		)
	}
}

// TestKopiaCommitOwnsManifestPayloadBytes proves the dropped defensive
// payload copy in Commit is safe: kopia's manifest manager synchronously
// encodes the payload into its own pendingEntry bytes, so mutating the
// caller's slice after Commit cannot change the durable manifest, and the
// stored record still attests under VerifyManifestRecord.
func TestKopiaCommitOwnsManifestPayloadBytes(t *testing.T) {
	ctx := context.Background()
	repository, authority := workspaceRepository(t)
	payload := []byte(`{"seed":"original"}`)
	receipt, err := repository.Commit(ctx, CommitRequest{
		Authority: authority,
		Manifests: []ManifestInput{{
			Name: "payload-ownership",
			Labels: map[string]string{
				"type": "payload-ownership", "workspaceId": authority.WorkspaceID,
			},
			Payload: payload,
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	copy(payload, []byte(`{"seed":"mutated`))
	id := receipt.Manifests["payload-ownership"]
	record, err := repository.GetManifest(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if string(record.Payload) != `{"seed":"original"}` {
		t.Fatalf("durable payload changed after caller mutation: %s", record.Payload)
	}
	if err := VerifyManifestRecord(record); err != nil {
		t.Fatalf("mutated-caller record no longer attests: %v", err)
	}
}

// TestKopiaAcceptAuthorityStillRejectsAfterAnotherHandleAdvanced keeps the
// lease contract intact now that the same-lease path returns early: a second
// repository handle may escalate the fence, and the first handle's stale
// re-acceptance with its old expected authority must still fail closed.
func TestKopiaAcceptAuthorityStillRejectsAfterAnotherHandleAdvanced(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	spec := WorkspaceRepositorySpec{
		Format:           workspaceRepositoryFormat,
		CoordinationRoot: filepath.Join(root, "coordination"),
		ObjectsRoot:      filepath.Join(root, "objects"),
		Password:         []byte("same-lease-contract-password"),
	}
	first, created, err := OpenOrCreateWorkspaceRepository(ctx, spec)
	if err != nil || !created {
		t.Fatalf("create = %v created=%v", err, created)
	}
	t.Cleanup(func() { _ = first.Close(ctx) })
	original := Authority{
		WorkspaceID: "same-lease-contract-workspace",
		FenceEpoch:  1,
		ClaimID:     "claim-one",
	}
	if err := first.AcceptAuthority(ctx, nil, original); err != nil {
		t.Fatal(err)
	}
	second, reopened, err := OpenOrCreateWorkspaceRepository(ctx, spec)
	if err != nil || reopened {
		t.Fatalf("reopen = %v reopened=%v", err, reopened)
	}
	t.Cleanup(func() { _ = second.Close(ctx) })
	advanced := Authority{
		WorkspaceID: original.WorkspaceID,
		FenceEpoch:  original.FenceEpoch + 1,
		ClaimID:     "claim-two",
	}
	if err := second.AcceptAuthority(ctx, &original, advanced); err != nil {
		t.Fatal(err)
	}
	if err := first.AcceptAuthority(ctx, &original, original); !errors.Is(
		err, ErrStaleAuthority,
	) {
		t.Fatalf("stale same-lease re-acceptance error = %v", err)
	}
}

// Switch handles between a pin, a failed commit, and a successful commit.
// Each writer must read the published state before staging its replacement.
func TestKopiaCommitRefreshesStateAndKeepsPriorSnapshotOnError(t *testing.T) {
	ctx := t.Context()
	repo, authority := workspaceRepository(t)
	first := repo.(*KopiaRepository)
	config := strings.TrimSuffix(first.lockPath, ".vibetable.lock")
	open := func() *KopiaRepository {
		t.Helper()
		handle, err := OpenKopia(ctx, config, "warm-cache-password")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := handle.Close(context.Background()); err != nil {
				t.Error(err)
			}
		})
		return handle
	}
	other := open()
	firstReceipt, err := first.Commit(ctx, CommitRequest{
		Authority: authority,
		Objects:   []ObjectInput{{Name: "content", Content: []byte("signed")}},
		Manifests: []ManifestInput{{Name: "old", Payload: []byte(`{"revision":1}`)}},
	})
	if err != nil {
		t.Fatal(err)
	}
	id := firstReceipt.Objects["content"]
	pin, err := other.Pin(ctx, authority, []ObjectID{id}, "historical evidence", nil)
	if err != nil {
		t.Fatal(err)
	}
	// Fail after the object writer ran but before a new state can be flushed.
	request := CommitRequest{
		Authority: authority,
		Objects:   []ObjectInput{{Name: "content", Content: []byte("revised")}},
		Manifests: []ManifestInput{{Name: "current", Payload: []byte("{")}},
	}
	if receipt, err := first.Commit(ctx, request); err == nil || receipt.Durable {
		t.Fatalf("invalid commit = %+v %v", receipt, err)
	}
	recovered := open()
	if entries := kopiaStateManifestEntries(t, ctx, recovered); len(entries) != 1 || recovered.state.Revision != firstReceipt.Revision || len(recovered.state.Objects) != 1 {
		t.Fatalf("after failure: states=%d, revision=%d, objects=%d", len(entries), recovered.state.Revision, len(recovered.state.Objects))
	}
	request.Manifests[0].Payload = []byte(`{"revision":2}`)
	second, err := first.Commit(ctx, request)
	if err != nil || !second.Durable || second.Revision != recovered.state.Revision+1 {
		t.Fatalf("second commit = %+v %v", second, err)
	}
	if err := first.Close(ctx); err != nil {
		t.Fatal(err)
	}
	reopened := open()
	if id == second.Objects["content"] || firstReceipt.Manifests["old"] == second.Manifests["current"] {
		t.Fatal("new content or manifest reused the old ID")
	}
	for key, expected := range map[ObjectID]string{id: "signed", second.Objects["content"]: "revised"} {
		reader, err := reopened.Open(ctx, key)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(reader)
		if err = errors.Join(err, reader.Close()); err != nil || string(raw) != expected {
			t.Fatalf("content=%q %v", raw, err)
		}
	}
	for key, expected := range map[ManifestID]string{firstReceipt.Manifests["old"]: `{"revision":1}`, second.Manifests["current"]: `{"revision":2}`} {
		record, err := reopened.GetManifest(ctx, key)
		if err != nil || string(record.Payload) != expected {
			t.Fatalf("history=%s %v", record.Payload, err)
		}
	}
	pins, err := reopened.ListPins(ctx)
	if err != nil || len(pins) != 1 || pins[0].PinID != pin.PinID {
		t.Fatalf("pins=%+v %v", pins, err)
	}
	if err := other.ReleasePin(ctx, authority, pin.PinID); err != nil {
		t.Fatal(err)
	}
	advanced := authority
	advanced.FenceEpoch++
	advanced.ClaimID = "new-owner"
	if err := other.AcceptAuthority(ctx, &authority, advanced); err != nil {
		t.Fatal(err)
	}
	if receipt, err := reopened.Commit(ctx, request); !errors.Is(err, ErrStaleAuthority) || receipt.Durable {
		t.Fatalf("stale commit=%+v %v", receipt, err)
	}
	if pins, err := reopened.ListPins(ctx); err != nil || len(pins) != 0 {
		t.Fatalf("stale pins=%+v %v", pins, err)
	}
}

func TestKopiaStageRemovalKeepsStateOnCancellationOrClockRollback(t *testing.T) {
	ctx := t.Context()
	repo, _ := workspaceRepository(t)
	adapter := repo.(*KopiaRepository)
	session, writer, err := adapter.repository.NewWriter(ctx, kopiarepo.WriteSessionOptions{Purpose: "interrupted staging"})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := writer.Close(context.Background()); err != nil {
			t.Error(err)
		}
	}()
	direct := writer.(kopiarepo.DirectRepositoryWriter)
	state, err := adapter.loadStateFrom(session, writer)
	if err != nil || state == nil {
		t.Fatalf("load state = %v %v", state, err)
	}

	previous := *state
	previous.ModTime = writer.Time()
	canceled, cancel := context.WithCancel(session)
	cancel()
	if err := stageStateRemoval(canceled, direct, &previous); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled state removal = %v", err)
	}
	// Simulate an existing state written before the system clock went back.
	previous.ModTime = writer.Time().Add(time.Hour)
	if err := stageStateRemoval(session, direct, &previous); err == nil || err.Error() != "repository.kopia_clock_not_advanced" {
		t.Fatalf("state removal with an older clock = %v", err)
	}
	// Inspect the same writer so an unflushed deletion cannot go unnoticed.
	current, err := adapter.loadStateFrom(session, writer)
	if err != nil || current == nil || current.ID != state.ID {
		t.Fatalf("after interrupted staging = %v %v", current, err)
	}
}

func TestKopiaCommitRejectsDamagedStateBeforeWriting(t *testing.T) {
	for _, damage := range []string{"missing", "duplicate", "unreadable"} {
		t.Run(damage, func(t *testing.T) {
			ctx := t.Context()
			repo, authority := workspaceRepository(t)
			adapter := repo.(*KopiaRepository)
			before := kopiaStateManifestEntries(t, ctx, repo)
			if len(before) != 1 {
				t.Fatalf("original states=%d", len(before))
			}
			session, writer, err := adapter.repository.NewWriter(ctx, kopiarepo.WriteSessionOptions{Purpose: "damaged state fixture"})
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := writer.Close(context.Background()); err != nil {
					t.Error(err)
				}
			}()
			labels := map[string]string{"type": kopiaStateManifestType}
			switch damage {
			case "missing":
				// Kopia distinguishes entries and tombstones by time, even on Windows.
				if delay := 100*time.Millisecond - writer.Time().Sub(before[0].ModTime); delay > 0 {
					time.Sleep(delay)
				}
				err = writer.DeleteManifest(session, before[0].ID)
			case "duplicate":
				_, err = writer.PutManifest(session, labels, adapter.state)
			case "unreadable":
				_, err = writer.ReplaceManifests(session, labels, "not a state")
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := writer.Flush(session); err != nil {
				t.Fatal(err)
			}
			receipt, err := repo.Commit(ctx, CommitRequest{Authority: authority, Objects: []ObjectInput{{Name: "unexpected", Content: []byte("blocked")}}})
			if !errors.Is(err, ErrCorrupt) || receipt.Durable {
				t.Fatalf("commit with %s state: %+v %v", damage, receipt, err)
			}
		})
	}
}
