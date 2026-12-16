package filehistory

import (
	"errors"
	"slices"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func TestReplicaCatchUpStagesFutureTombstoneAndKeepsBothHistories(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	original, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "draft.txt", Kind: RevisionFormal, Content: []byte("draft")})
	if err != nil {
		t.Fatal(err)
	}
	older, err := Open(ctx, f.repository, f.coordinator, original.Root)
	if err != nil {
		t.Fatal(err)
	}
	edited, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, ParentRevisionID: original.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("final")})
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.service.Rename(ctx, f.token, testDocumentOne, "published.txt", &edited.Revision.RevisionID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.service.Delete(ctx, f.token, testDocumentOne, &edited.Revision.RevisionID)
	if err != nil {
		t.Fatal(err)
	}
	added, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo, Path: "new.txt", Kind: RevisionFormal, Content: []byte("other")})
	if err != nil {
		t.Fatal(err)
	}
	preview, err := older.PreviewSnapshotRestore(ctx, added.Root)
	if err != nil || !slices.Equal(preview.EffectivePointerPaths, []string{"draft.txt", "new.txt"}) || len(preview.AddedAfterSnapshot) != 0 {
		t.Fatalf("preview %#v: %v", preview, err)
	}
	staged, err := older.StageSnapshotRestore(ctx, writecoordinator.WriteIntent{Token: f.token, MutationRevision: added.MutationRevision + 1}, added.Root)
	if err != nil {
		t.Fatal(err)
	}
	if older.Root() != original.Root || len(staged.Documents) != 2 {
		t.Fatalf("staging changed published head: %#v", staged)
	}
	byID := map[string]Document{}
	for _, doc := range staged.Documents {
		byID[doc.DocumentID] = doc
	}
	removed := byID[testDocumentOne]
	if removed.Status != DocumentDeleted || removed.RelativePath != "published.txt" || len(removed.Revisions) != 3 || removed.NextFormalVersion != 4 || removed.NextRevisionOrdinal != 4 {
		t.Fatalf("tombstone lost history: %#v", removed)
	}
	leaf := removed.Revisions[2]
	if leaf.RestoredFromRevisionID == nil || *leaf.RestoredFromRevisionID != edited.Revision.RevisionID || leaf.ParentRevisionID == nil || *leaf.ParentRevisionID != original.Revision.RevisionID {
		t.Fatalf("missing provenance: %#v", leaf)
	}
	if byID[testDocumentTwo].Status != DocumentActive || byID[testDocumentTwo].RelativePath != "new.txt" {
		t.Fatalf("new document: %#v", byID[testDocumentTwo])
	}
}

func TestExternalEditsRespectStaleRevisionAndDeletedIdentity(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	ingestor, err := NewIngestor(f.service, nil)
	if err != nil {
		t.Fatal(err)
	}
	first, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "notes.txt", Kind: RevisionFormal, Content: []byte("first")})
	if err != nil {
		t.Fatal(err)
	}
	latest, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, ParentRevisionID: first.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("latest")})
	if err != nil {
		t.Fatal(err)
	}
	for _, kind := range []ExternalChangeKind{ExternalStableSave, ExternalMove, ExternalDelete} {
		change := externalMetadata(ExternalChange{Token: f.token, Kind: kind, DocumentID: testDocumentOne, ExpectedEffectiveRevision: &first.Revision.RevisionID, TargetPath: "notes.txt", Content: []byte("stale"), ContentProvided: true})
		if _, err := ingestor.Ingest(ctx, change); !errors.Is(err, ErrRevisionConflict) {
			t.Fatalf("stale %s: %v", kind, err)
		}
	}
	if f.service.Root() != latest.Root {
		t.Fatal("stale external edits changed the published head")
	}
	deleted, err := f.service.Delete(ctx, f.token, testDocumentOne, &latest.Revision.RevisionID)
	if err != nil {
		t.Fatal(err)
	}
	for _, change := range []ExternalChange{
		{Kind: ExternalStableSave, DocumentID: testDocumentOne, TargetPath: "notes.txt"},
		{Kind: ExternalStableSave, TargetPath: "notes.txt"},
		{Kind: ExternalCopy, SourceDocumentID: testDocumentOne, TargetPath: "copy.txt"},
	} {
		change.Token = f.token
		result, err := ingestor.Ingest(ctx, change)
		if err != nil || result.Confirmation == nil || !slices.Equal(result.Confirmation.CandidateDocumentIDs, []string{testDocumentOne}) || result.Save != nil {
			t.Fatalf("deleted identity changed on %#v: %#v, %v", change, result, err)
		}
	}
	if f.service.Root() != deleted.Root {
		t.Fatal("confirmation changed the head")
	}
}

func TestRestoreKeepsReferencedRevisionWhenReplicaIsAhead(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	first, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "proof.txt", Kind: RevisionFormal, Content: []byte("v1")})
	if err != nil {
		t.Fatal(err)
	}
	local, err := Open(ctx, f.repository, f.coordinator, first.Root)
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, ParentRevisionID: first.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("v2")})
	if err != nil {
		t.Fatal(err)
	}
	staged, err := local.StageSnapshotRestore(ctx, writecoordinator.WriteIntent{Token: f.token, MutationRevision: second.MutationRevision + 1}, second.Root)
	if err != nil {
		t.Fatal(err)
	}
	doc := staged.Documents[0]
	effective := revisionByID(doc, doc.EffectiveRevisionID)
	pinned := revisionByID(doc, first.Revision.RevisionID)
	if effective == nil || effective.RevisionOrdinal != 3 || effective.FormalVersion == nil || *effective.FormalVersion != 3 || effective.RestoredFromRevisionID == nil || *effective.RestoredFromRevisionID != second.Revision.RevisionID || effective.ObjectID != second.Revision.ObjectID || pinned == nil || pinned.ObjectID != first.Revision.ObjectID {
		t.Fatalf("lost replica lineage: %#v", doc)
	}
}

func TestRestoreKeepsAcceptedVersionOfOfflineReference(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	offline, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "proof.txt", Kind: RevisionFormal, Provisional: true, Content: []byte("evidence")})
	if err != nil {
		t.Fatal(err)
	}
	accepted, err := f.service.AcceptProvisional(ctx, AcceptProvisionalRequest{Token: f.token, DocumentID: testDocumentOne, CandidateRevisionID: offline.Revision.RevisionID})
	if err != nil {
		t.Fatal(err)
	}
	_, counters := f.coordinator.Current()
	staged, err := f.service.StageSnapshotRestore(ctx, writecoordinator.WriteIntent{Token: f.token, MutationRevision: counters.MutationRevision + 1}, offline.Root)
	if err != nil {
		t.Fatal(err)
	}
	doc := staged.Documents[0]
	pinned := revisionByID(doc, offline.Revision.RevisionID)
	if pinned == nil || pinned.FormalVersion == nil || *pinned.FormalVersion != 1 || pinned.ObjectID != offline.Revision.ObjectID || doc.EffectiveRevisionID == accepted.Document.EffectiveRevisionID {
		t.Fatalf("lost accepted reference: %#v", doc)
	}

	// The inverse direction (an offline working copy receiving publication)
	// also keeps the same immutable identity, but adopts canonical numbering.
	merged, err := mergeSnapshotDocument(f.service, cloneDocument(offline.Document), accepted.Document, testDeviceID)
	if err != nil {
		t.Fatal(err)
	}
	published := revisionByID(merged, offline.Revision.RevisionID)
	if published == nil || published.RevisionOrdinal != 1 || published.ObjectID != pinned.ObjectID {
		t.Fatalf("published pin changed: %#v", published)
	}
	conflict := cloneDocument(offline.Document)
	conflict.Revisions[0].MimeType = "application/pdf"
	if _, err := mergeSnapshotDocument(f.service, accepted.Document, conflict, testDeviceID); !errors.Is(err, ErrStateCorrupt) {
		t.Fatalf("accepted changed metadata under the same revision ID: %v", err)
	}
}

func TestRestoreRejectsDeviceSequenceCollisionAcrossDocuments(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	common, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "a.txt", Kind: RevisionFormal, Content: []byte("common")})
	if err != nil {
		t.Fatal(err)
	}
	candidate, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, ParentRevisionID: common.Revision.RevisionID, Kind: RevisionFormal, Provisional: true, Content: []byte("published on the first branch")})
	if err != nil {
		t.Fatal(err)
	}
	accepted, err := f.service.AcceptProvisional(ctx, AcceptProvisionalRequest{Token: f.token, DocumentID: testDocumentOne, CandidateRevisionID: candidate.Revision.RevisionID})
	if err != nil {
		t.Fatal(err)
	}
	other, err := Open(ctx, f.repository, f.coordinator, common.Root)
	if err != nil {
		t.Fatal(err)
	}
	f.service = other
	local, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentTwo, Path: "b.txt", Kind: RevisionFormal, Provisional: true, Content: []byte("independent local file")})
	if err != nil {
		t.Fatal(err)
	}
	if local.Revision.LocalSequence == nil || candidate.Revision.LocalSequence == nil || *local.Revision.LocalSequence != *candidate.Revision.LocalSequence {
		t.Fatal("expected conflicting device sequences")
	}
	_, err = other.StageSnapshotRestore(ctx, writecoordinator.WriteIntent{Token: f.token, MutationRevision: local.MutationRevision + 1}, accepted.Root)
	if !errors.Is(err, ErrStateCorrupt) {
		t.Fatalf("conflicting restored history must be rejected before publishing: %v", err)
	}
	if _, err := Open(ctx, f.repository, f.coordinator, local.Root); err != nil {
		t.Fatalf("lost original local history: %v", err)
	}
}
