package filehistory

import (
	"errors"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
)

func TestConflictChoiceCannotReuseAnIdentityOrUnavailableReplicaContent(t *testing.T) {
	service, repo, store, token := newPersistentConflictFixture(t)
	defer store.Close()
	ctx := t.Context()
	save := func(id, path string) SaveResult {
		t.Helper()
		r, err := service.Save(ctx, SaveRequest{Token: token, DocumentID: id, Path: path, Kind: RevisionFormal, Content: []byte(path), MimeType: "text/plain", CreatedBy: "author", DeviceID: testDeviceID})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	first := save(testDocumentOne, "a.txt")
	latest := save(testDocumentTwo, "b.txt")
	applier, err := NewConflictApplier(service, store)
	if err != nil {
		t.Fatal(err)
	}
	const op = "984b7596-4091-4273-b915-c6b81102cb74"
	const copyID = "80123658-d46a-4e47-a215-54fa72fd09f3"
	stage := ConflictStage{PlanID: "resolve", OperationID: op, OperationReceipt: conflictOperationReceipt(op, nil)}
	choose := ConflictSelection{DocumentID: testDocumentOne, ExpectedPath: "a.txt", ExpectedObjectID: first.Revision.ObjectID, ChosenPath: "a.txt", ChosenObjectID: first.Revision.ObjectID, ChosenDeleted: true}
	copyTo := ConflictCopy{SourceDocumentID: testDocumentOne, DocumentID: copyID, ChosenPath: "archive/copy.txt", ChosenObjectID: first.Revision.ObjectID}
	for _, tc := range []struct {
		name      string
		configure func(*ConflictStage)
		want      string
	}{
		{"same file selected twice", func(s *ConflictStage) { s.Selections = []ConflictSelection{choose, choose} }, "filehistory.conflict_selection_duplicate"},
		{"two copies claim one identity", func(s *ConflictStage) { s.Copies = []ConflictCopy{copyTo, copyTo} }, "filehistory.conflict_copy_duplicate"},
		{"copy overwrites existing document", func(s *ConflictStage) {
			copy := copyTo
			copy.DocumentID = testDocumentTwo
			s.Copies = []ConflictCopy{copy}
		}, ErrRevisionConflict.Error()},
		{"replica content unavailable", func(s *ConflictStage) {
			pick := choose
			pick.ChosenObjectID = contentObjectID([]byte("remote"))
			s.Selections = []ConflictSelection{pick}
		}, ErrStateCorrupt.Error()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			candidate := stage
			tc.configure(&candidate)
			if _, err := applier.Prepare(ctx, candidate); err == nil || err.Error() != tc.want {
				t.Fatalf("prepare: %v, want %s", err, tc.want)
			}
		})
	}
	// Independent transfer of the missing immutable blob makes the same
	// choice executable. A deletion wins while the original bytes remain in history.
	uploaded, err := repo.Commit(ctx, objectrepo.CommitRequest{Authority: token.Authority(), Objects: []objectrepo.ObjectInput{{Name: "remote", Content: []byte("remote")}}})
	if err != nil {
		t.Fatal(err)
	}
	choose.ChosenObjectID = uploaded.Objects["remote"]
	stage.Selections = []ConflictSelection{choose}
	prepared, err := applier.Prepare(ctx, stage)
	if err != nil {
		t.Fatal(err)
	}
	if service.Root() != latest.Root {
		t.Fatal("prepare published a head")
	}
	if _, err := applier.Commit(ctx, prepared.StageID); err != nil {
		t.Fatal(err)
	}
	doc, err := service.Inspect(testDocumentOne)
	if err != nil || doc.Status != DocumentDeleted || len(doc.Revisions) != 2 || doc.Revisions[0].ObjectID != first.Revision.ObjectID || doc.Revisions[1].ObjectID != choose.ChosenObjectID {
		t.Fatalf("lost deleted document history: %#v %v", doc, err)
	}
	_, err = applier.Commit(ctx, "missing-stage")
	if err == nil {
		t.Fatal("nonexistent conflict stage committed")
	}
	_, err = service.OpenDiffPair(ctx, testDocumentOne, first.Revision.RevisionID, doc.EffectiveRevisionID)
	if !errors.Is(err, ErrDocumentDeleted) {
		t.Fatalf("diff of deleted document: %v", err)
	}
	err = service.AssertDiffPair(testDocumentOne, first.Revision.RevisionID, first.Revision.ContentHash, doc.EffectiveRevisionID, doc.Revisions[1].ContentHash)
	if !errors.Is(err, ErrDocumentDeleted) {
		t.Fatalf("published diff for deleted document: %v", err)
	}
}
