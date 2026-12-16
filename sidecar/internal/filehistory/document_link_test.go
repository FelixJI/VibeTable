package filehistory

import (
	"context"
	"errors"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
)

func TestDocumentLinkValidatesSelectedObjectAndWorkspace(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	formal, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "note.txt", Kind: RevisionFormal, Content: []byte("formal")})
	if err != nil {
		t.Fatal(err)
	}
	pin := &formal.Revision.RevisionID
	draft, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, ExpectedEffectiveRevision: pin, Kind: RevisionAutosave, Content: []byte("draft")})
	if err != nil || draft.Revision.FormalVersion != nil || draft.Document.EffectiveRevisionID != draft.Revision.RevisionID {
		t.Fatalf("expected an effective autosave: %+v, %v", draft, err)
	}
	repo := &restoreReadFailureRepository{Repository: f.repository}
	history, err := Open(ctx, repo, f.coordinator, draft.Root)
	if err != nil {
		t.Fatal(err)
	}
	check := func(ctx context.Context, workspace string, selection *string, want error) {
		t.Helper()
		err := history.ValidateDocumentLink(ctx, workspace, testDocumentOne, selection, false)
		if !errors.Is(err, want) {
			t.Fatalf("workspace=%s selection=%v: got %v, want %v", workspace, selection, err, want)
		}
	}
	check(ctx, testWorkspaceID, pin, nil)
	check(ctx, testWorkspaceID, nil, nil)
	check(ctx, testClaimID, pin, ErrDocumentNotFound)
	check(ctx, testWorkspaceID, stringRef(testClaimID), ErrRevisionNotFound)
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	check(canceled, testWorkspaceID, pin, context.Canceled)

	// The two selections must remain independent, including failures that
	// occur after a lazy repository stream has opened successfully.
	repo.target, repo.failure = formal.Revision.ObjectID, objectrepo.ErrNotFound
	check(ctx, testWorkspaceID, pin, objectrepo.ErrNotFound)
	check(ctx, testWorkspaceID, nil, nil)
	repo.failure, repo.readFailure = nil, errRestoreReadFailure
	check(ctx, testWorkspaceID, pin, errRestoreReadFailure)
	repo.readFailure, repo.closeFailure = nil, errRestoreCloseFailure
	check(ctx, testWorkspaceID, pin, errRestoreCloseFailure)
	repo.closeFailure, repo.content = nil, "broken"
	check(ctx, testWorkspaceID, pin, ErrStateCorrupt)
	repo.target = draft.Revision.ObjectID
	check(ctx, testWorkspaceID, nil, ErrStateCorrupt)
	check(ctx, testWorkspaceID, pin, nil)
	repo.content = ""
	repo.failure = objectrepo.ErrNotFound
	if _, err := history.OpenDiffPair(ctx, testDocumentOne, *pin, draft.Revision.RevisionID); !errors.Is(err, objectrepo.ErrNotFound) {
		t.Fatalf("comparison must require the effective object: %v", err)
	}
	pair, err := history.OpenLinkedRevision(ctx, testDocumentOne, *pin, draft.Revision.RevisionID)
	if err != nil {
		t.Fatal(err)
	}
	if pair.HistoricalContent == nil || pair.EffectiveContent != nil || pair.EffectiveRevision.RevisionID != draft.Revision.RevisionID {
		t.Fatalf("linked read must retain metadata only for the unrelated current object: %+v", pair)
	}
	if err := pair.Close(); err != nil {
		t.Fatal(err)
	}
	repo.failure = nil
	if _, err := history.Delete(ctx, f.token, testDocumentOne, &draft.Revision.RevisionID); err != nil {
		t.Fatal(err)
	}
	check(ctx, testWorkspaceID, pin, ErrDocumentDeleted)
	check(ctx, testWorkspaceID, nil, ErrDocumentDeleted)
}

func TestPinRequiresSelectedRevisionTypeToMatchDocument(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	first, err := f.service.Save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "proof.PDF", Kind: RevisionFormal, Content: []byte("original"), MimeType: "application/pdf", CreatedBy: "test-user", DeviceID: testDeviceID})
	if err != nil {
		t.Fatal(err)
	}
	next, err := f.save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, ExpectedEffectiveRevision: &first.Revision.RevisionID, Kind: RevisionFormal, Content: []byte("plain text")})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.service.ValidateDocumentLink(ctx, testWorkspaceID, testDocumentOne, &next.Revision.RevisionID, false); err == nil {
		t.Fatal("accepted a text revision as PDF")
	}
	for _, target := range []*string{nil, &first.Revision.RevisionID} {
		if err := f.service.ValidateDocumentLink(ctx, testWorkspaceID, testDocumentOne, target, false); err != nil {
			t.Fatal(err)
		}
	}

	if _, err := f.service.Rename(ctx, f.token, testDocumentOne, "proof.txt", &next.Revision.RevisionID); err != nil {
		t.Fatal(err)
	}
	if err := f.service.ValidateDocumentLink(ctx, testWorkspaceID, testDocumentOne, &first.Revision.RevisionID, true); err != nil {
		t.Fatalf("rename blocked a role edit on the same pin: %v", err)
	}
	if err := f.service.ValidateDocumentLink(ctx, testWorkspaceID, testDocumentOne, &first.Revision.RevisionID, false); err == nil {
		t.Fatal("new selection must still check the current path")
	}
}

func TestRenamedGenericObjectCannotBePinnedAsPDF(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	first, err := f.service.Save(ctx, SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "unknown.bin", Kind: RevisionFormal, Content: []byte("unknown"), MimeType: "application/octet-stream", CreatedBy: "test-user", DeviceID: testDeviceID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.service.Rename(ctx, f.token, testDocumentOne, "proof.pdf", &first.Revision.RevisionID); err != nil {
		t.Fatal(err)
	}
	if err := f.service.ValidateDocumentLink(ctx, testWorkspaceID, testDocumentOne, &first.Revision.RevisionID, false); err == nil {
		t.Fatal("filename alone must not authorize a pin")
	}
	if err := f.service.ValidateDocumentLink(ctx, testWorkspaceID, testDocumentOne, nil, false); err != nil {
		t.Fatal("lost legacy locator", err)
	}
}
