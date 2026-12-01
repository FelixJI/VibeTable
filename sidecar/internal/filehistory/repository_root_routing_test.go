package filehistory

import (
	"encoding/json"
	"errors"
	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
	"testing"
)

func TestRecoveryRequiresReachableFileHistoryManifestFromBoundWorkspace(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	saved, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "report.txt", Kind: RevisionFormal, Content: []byte("one")})
	if err != nil {
		t.Fatal(err)
	}
	rec, err := f.repository.GetManifest(ctx, saved.Root)
	if err != nil {
		t.Fatal(err)
	}
	duplicate, err := f.repository.Commit(ctx, objectrepo.CommitRequest{Authority: f.token.Authority(), Manifests: []objectrepo.ManifestInput{
		{Name: "snapshot", Labels: map[string]string{"type": "workspace-snapshot"}, Payload: rec.Payload},
		{Name: "unknown", Labels: rec.Labels, Payload: json.RawMessage(`{"formatVersion":5,"unrecognized":true}`)},
	}})
	if err != nil {
		t.Fatal(err)
	}
	unreachable := objectrepo.ManifestID("missing-history-root")
	for _, tc := range []struct {
		name      string
		candidate objectrepo.ManifestID
		want      error
	}{
		{"snapshot id in history root slot", duplicate.Manifests["snapshot"], ErrStateCorrupt},
		{"unrecognized payload", duplicate.Manifests["unknown"], ErrStateCorrupt},
		{"root unavailable", unreachable, objectrepo.ErrNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Open(ctx, f.repository, f.coordinator, tc.candidate); !errors.Is(err, tc.want) {
				t.Fatalf("open: %v", err)
			}
			if _, err := f.service.PreviewSnapshotRestore(ctx, tc.candidate); !errors.Is(err, tc.want) {
				t.Fatalf("preview: %v", err)
			}
			if _, err := f.service.StageSnapshotRestore(ctx, writecoordinator.WriteIntent{Token: f.token, MutationRevision: saved.MutationRevision + 1}, tc.candidate); !errors.Is(err, tc.want) {
				t.Fatalf("stage: %v", err)
			}
			if _, err := f.service.AcceptPublishedProvisional(ctx, f.token, tc.candidate); !errors.Is(err, tc.want) {
				t.Fatalf("accept: %v", err)
			}
			if f.service.Root() != saved.Root {
				t.Fatal("unavailable root changed the live pointer")
			}
		})
	}
}
func TestPublishedClaimCanReturnToCanonicalModeAfterAcceptance(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	if err := f.service.ConfigureClaimMode(f.token.ClaimID, true); err != nil {
		t.Fatal(err)
	}
	req := SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "report.txt", Kind: RevisionFormal, Content: []byte("offline")}
	local, err := f.save(ctx, req)
	if err != nil || local.Revision.VersionLabel() != "" {
		t.Fatalf("offline numbering: %#v %v", local, err)
	}
	if _, err := f.service.AcceptPublishedProvisional(ctx, f.token, local.Root); err != nil {
		t.Fatal(err)
	}
	if err := f.service.ConfigureClaimMode(f.token.ClaimID, false); err != nil {
		t.Fatal(err)
	}
	req.Content = []byte("online")
	live, err := f.save(ctx, req)
	if err != nil || live.Revision.VersionLabel() != "V2" || live.Revision.LocalSequence != nil {
		t.Fatalf("restored canonical mode: %#v %v", live.Revision, err)
	}
	retry, err := f.service.AcceptPublishedProvisional(ctx, f.token, live.Root)
	if err != nil || !retry.NoOp || retry.MutationRevision != live.MutationRevision {
		t.Fatalf("already published: %#v %v", retry, err)
	}
}
