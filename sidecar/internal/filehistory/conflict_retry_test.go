package filehistory

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func TestConflictStageBindsSelectionAndCopyToCurrentDocumentIdentities(t *testing.T) {
	ctx := t.Context()
	service, _, store, token := newPersistentConflictFixture(t)
	t.Cleanup(func() { _ = store.Close() })
	doc, err := service.Save(ctx, SaveRequest{Token: token, DocumentID: testDocumentOne, Path: "report.txt", Kind: RevisionFormal, Content: []byte("draft"), MimeType: "text/plain", CreatedBy: "tester", DeviceID: testDeviceID})
	if err != nil {
		t.Fatal(err)
	}
	applier, err := NewConflictApplier(service, store)
	if err != nil {
		t.Fatal(err)
	}
	const op = "b8442449-6031-47e2-93ad-1b3b06f66ec5"
	base := ConflictStage{PlanID: "review", OperationID: op, OperationReceipt: conflictOperationReceipt(op, nil)}
	selection := ConflictSelection{DocumentID: testDocumentOne, ExpectedPath: "report.txt", ExpectedObjectID: doc.Revision.ObjectID, ChosenPath: "approved.txt", ChosenObjectID: doc.Revision.ObjectID}
	copyTo := ConflictCopy{SourceDocumentID: testDocumentOne, DocumentID: testDocumentTwo, ChosenPath: "copy.txt", ChosenObjectID: doc.Revision.ObjectID}
	for _, tc := range []struct {
		name      string
		configure func(*ConflictStage)
		want      error
	}{
		{"deleted selection", func(s *ConflictStage) {
			x := selection
			x.ExpectedDeleted = true
			s.Selections = []ConflictSelection{x}
		}, ErrRevisionConflict},
		{"missing selection", func(s *ConflictStage) {
			x := selection
			x.DocumentID = testDocumentTwo
			s.Selections = []ConflictSelection{x}
		}, ErrDocumentNotFound},
		{"missing copy source", func(s *ConflictStage) {
			x := copyTo
			x.SourceDocumentID = testDocumentTwo
			x.DocumentID = "68a372f0-33aa-4979-a014-e9aecf55c63f"
			s.Copies = []ConflictCopy{x}
		}, ErrDocumentNotFound},
		{"copy path already used", func(s *ConflictStage) { x := copyTo; x.ChosenPath = "report.txt"; s.Copies = []ConflictCopy{x} }, ErrPathConflict},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := base
			tc.configure(&s)
			if _, err := applier.Prepare(ctx, s); !errors.Is(err, tc.want) {
				t.Fatalf("prepare: %v", err)
			}
			if _, found, err := applier.LoadOperationReceipt(ctx, testWorkspaceID, op); found || err != nil {
				t.Fatalf("unexpected receipt: found=%v, err=%v", found, err)
			}
		})
	}
	base.Selections = []ConflictSelection{selection}
	base.Copies = []ConflictCopy{copyTo}
	staged, err := applier.Prepare(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	// A different writer claims the destination after conflict preview.
	other, err := service.Save(ctx, SaveRequest{Token: token, DocumentID: testDocumentTwo, Path: "other.txt", Kind: RevisionFormal, Content: []byte("other"), MimeType: "text/plain", CreatedBy: "tester", DeviceID: testDeviceID})
	if err != nil {
		t.Fatal(err)
	}
	_, err = applier.CommitWith(ctx, staged.StageID, func(context.Context, writecoordinator.WriteIntent, ConflictStage) (ExternalApplyResult, error) {
		t.Fatal("external action ran despite changed copy identity")
		return ExternalApplyResult{}, nil
	})
	if !errors.Is(err, ErrRevisionConflict) {
		t.Fatalf("stale commit: %v", err)
	}
	current, err := service.Inspect(testDocumentOne)
	if err != nil || current.EffectiveRevisionID != doc.Revision.RevisionID || current.RelativePath != "report.txt" {
		t.Fatalf("first document changed: %#v, %v", current, err)
	}
	current, err = service.Inspect(testDocumentTwo)
	if err != nil || current.EffectiveRevisionID != other.Revision.RevisionID {
		t.Fatalf("second document changed: %#v, %v", current, err)
	}
	if _, found, err := applier.LoadOperationReceipt(ctx, testWorkspaceID, op); found || err != nil {
		t.Fatalf("stale commit published receipt: %v, %v", found, err)
	}
}

func TestExternalConflictRetriesReadDurableReceiptWithoutRepeatingExternalWrite(t *testing.T) {
	ctx := t.Context()
	service, _, store, _ := newPersistentConflictFixture(t)
	t.Cleanup(func() { _ = store.Close() })
	applier, err := NewConflictApplier(service, store)
	if err != nil {
		t.Fatal(err)
	}
	const op = "73d004dc-cd03-48bd-8cbe-5f3e953931cc"
	stage, err := applier.Prepare(ctx, ConflictStage{PlanID: "merge", OperationID: op, External: []byte(`{"formatVersion":1}`), OperationReceipt: conflictOperationReceipt(op, []string{"source", "copy"}), RecoverySnapshotIDs: []string{"source", "copy"}})
	if err != nil {
		t.Fatal(err)
	}
	if started, err := applier.ExternalStarted(ctx, stage.StageID); started || err != nil {
		t.Fatalf("new stage already started: %v %v", started, err)
	}
	// Reopening after the marker is written but before commit is a normal
	// crash boundary. Repeating the marker must preserve the original stage.
	if err := applier.MarkExternalStarted(ctx, stage.StageID); err != nil {
		t.Fatal(err)
	}
	reopened, err := NewConflictApplier(service, store)
	if err != nil {
		t.Fatal(err)
	}
	if err := reopened.MarkExternalStarted(ctx, stage.StageID); err != nil {
		t.Fatal(err)
	}
	if started, err := reopened.ExternalStarted(ctx, stage.StageID); !started || err != nil {
		t.Fatalf("started marker: %v, %v", started, err)
	}
	calls := 0
	apply := func(context.Context, writecoordinator.WriteIntent, ConflictStage) (ExternalApplyResult, error) {
		calls++
		return ExternalApplyResult{Irreversible: true}, nil
	}
	first, err := reopened.CommitWith(ctx, stage.StageID, apply)
	if err != nil {
		t.Fatal(err)
	}
	retry, err := reopened.CommitWith(ctx, stage.StageID, apply)
	if err != nil || calls != 1 || retry.OperationID != first.OperationID || !slices.Equal(retry.RecoverySnapshotIDs, []string{"source", "copy"}) {
		t.Fatalf("retry=%#v calls=%d err=%v", retry, calls, err)
	}
	if proved, err := store.HasExternalConflictProof(ctx, first.AuthorityRevision); !proved || err != nil {
		t.Fatalf("committed revision proof: %v, %v", proved, err)
	}
	if proved, err := store.HasExternalConflictProof(ctx, first.AuthorityRevision+1); proved || err != nil {
		t.Fatalf("future revision proof: %v, %v", proved, err)
	}
}
