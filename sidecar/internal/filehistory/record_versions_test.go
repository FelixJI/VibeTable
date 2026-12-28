package filehistory

import (
	"context"
	"errors"
	"testing"
)

func TestComparePinsRequiresTheSameHistoryThroughoutSelection(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	original, err := f.save(ctx, SaveRequest{
		Token: f.token, DocumentID: testDocumentOne, Path: "receipts/one.txt",
		Kind: RevisionFormal, Content: []byte("first"),
	})
	if err != nil {
		t.Fatal(err)
	}
	pins := []RevisionPin{{DocumentID: testDocumentOne, RevisionID: original.Revision.RevisionID}}
	var updated SaveResult
	got, _, err := f.service.ComparePins(ctx, func(active map[string]string) ([]RevisionPin, error) {
		if active[testDocumentOne] != original.Revision.RevisionID {
			t.Fatal("wrong starting revision")
		}
		updated, err = f.save(ctx, SaveRequest{
			Token: f.token, DocumentID: testDocumentOne, Kind: RevisionAutosave,
			ExpectedEffectiveRevision: &original.Revision.RevisionID, Content: []byte("updated"),
		})
		return pins, err
	})
	if !errors.Is(err, ErrDocumentCursorStale) || got != nil {
		t.Fatalf("mixed snapshots were accepted: %+v %v", got, err)
	}
	read := func(active map[string]string) ([]RevisionPin, error) {
		if active[testDocumentOne] != updated.Revision.RevisionID {
			t.Fatal("effective version did not advance")
		}
		return pins, nil
	}
	got, revision, err := f.service.ComparePins(ctx, read)
	if err != nil || revision != updated.MutationRevision || len(got) != 1 ||
		*got[0].RelativePath != "receipts/one.txt" || *got[0].Pinned.FormalVersion != 1 ||
		got[0].Effective.RevisionOrdinal != 2 || got[0].Effective.Kind != RevisionAutosave {
		t.Fatalf("incomplete comparison: %+v %v", got, err)
	}
	*got[0].Pinned.FormalVersion = 99
	again, _, err := f.service.ComparePins(ctx, read)
	if err != nil || *again[0].Pinned.FormalVersion != 1 {
		t.Fatal("pin labels shared mutable state with the authoritative version")
	}
	canceled, cancel := context.WithCancel(ctx)
	_, _, err = f.service.ComparePins(canceled, func(map[string]string) ([]RevisionPin, error) {
		cancel()
		return pins, nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled query returned %v", err)
	}
}
