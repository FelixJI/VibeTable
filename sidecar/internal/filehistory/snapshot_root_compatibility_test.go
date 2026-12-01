package filehistory

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func TestHistoryConsumersRejectInconsistentSnapshotRoots(t *testing.T) {
	f := newHistoryFixture(t)
	first, err := f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "report.txt", Kind: RevisionFormal, Content: []byte("one")})
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.save(t.Context(), SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "report.txt", ParentRevisionID: first.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("two")})
	if err != nil {
		t.Fatal(err)
	}
	record, err := f.repository.GetManifest(t.Context(), second.Root)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		modify func(*rootPayload)
	}{
		{"foreign root", func(r *rootPayload) { r.WorkspaceID = testDocumentTwo }},
		{"foreign document", func(r *rootPayload) { r.Documents[0].WorkspaceID = testDocumentTwo }},
		{"duplicate document", func(r *rootPayload) { r.Documents = append(r.Documents, r.Documents[0]) }},
		{"duplicate ordinal", func(r *rootPayload) { r.Documents[0].Revisions[1].RevisionOrdinal = 1 }},
		{"duplicate published version", func(r *rootPayload) {
			r.Documents[0].Revisions[1].FormalVersion = r.Documents[0].Revisions[0].FormalVersion
		}},
		{"child predates parent", func(r *rootPayload) {
			doc := &r.Documents[0]
			doc.Revisions[1].CreatedAt = doc.Revisions[0].CreatedAt.Add(-time.Second)
		}},
		{"missing restore source", func(r *rootPayload) {
			doc := &r.Documents[0]
			doc.Revisions[1].Kind = RevisionRestore
			doc.Revisions[1].RestoredFromRevisionID = optionalString(testDocumentTwo)
		}},
		{"restore without provenance", func(r *rootPayload) { r.Documents[0].Revisions[1].Kind = RevisionRestore }},
		{"effective revision is not a leaf", func(r *rootPayload) { r.Documents[0].EffectiveRevisionID = first.Revision.RevisionID }},
		{"unavailable revision content", func(r *rootPayload) {
			rev := &r.Documents[0].Revisions[1]
			rev.ContentHash = contentHash([]byte("lost"))
			rev.ObjectID = contentObjectID([]byte("lost"))
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var root rootPayload
			if err := json.Unmarshal(record.Payload, &root); err != nil {
				t.Fatal(err)
			}
			tc.modify(&root)
			encoded, err := json.Marshal(root)
			if err != nil {
				t.Fatal(err)
			}
			receipt, err := f.repository.Commit(t.Context(), objectrepo.CommitRequest{Authority: f.token.Authority(), Manifests: []objectrepo.ManifestInput{{Name: "snapshot", Labels: record.Labels, Payload: encoded}}})
			if err != nil {
				t.Fatal(err)
			}
			candidate := receipt.Manifests["snapshot"]
			if _, err := Open(t.Context(), f.repository, f.coordinator, candidate); !errors.Is(err, ErrStateCorrupt) {
				t.Fatalf("opening root: %v", err)
			}
			if _, err := f.service.StageSnapshotRestore(t.Context(), writecoordinator.WriteIntent{Token: f.token, MutationRevision: second.MutationRevision + 1}, candidate); !errors.Is(err, ErrStateCorrupt) {
				t.Fatalf("restoring root: %v", err)
			}
			if got := f.service.Root(); got != second.Root {
				t.Fatalf("failed restore changed current head to %s", got)
			}
		})
	}
}
