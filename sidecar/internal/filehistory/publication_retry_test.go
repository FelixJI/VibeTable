package filehistory

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/objectrepo"
	"github.com/vibetable/vibetable/sidecar/internal/protocolv2"
)

type incompleteCommitRepository struct {
	objectrepo.Repository
	fault func(*objectrepo.DurableCommitReceipt)
}

func (r *incompleteCommitRepository) Commit(ctx context.Context, req objectrepo.CommitRequest) (objectrepo.DurableCommitReceipt, error) {
	receipt, err := r.Repository.Commit(ctx, req)
	if err == nil && r.fault != nil {
		r.fault(&receipt)
	}
	return receipt, err
}

func TestHistorySaveNeedsMatchingDurableReceiptBeforePublishingFiles(t *testing.T) {
	f := newHistoryFixture(t)
	ctx := t.Context()
	repo := &incompleteCommitRepository{Repository: f.repository}
	root := t.TempDir()
	files := filepath.Join(root, "files")
	m, err := OpenMaterializer(files, filepath.Join(root, "materializer"), repo)
	if err != nil {
		t.Fatal(err)
	}
	store, err := OpenPersistentHeadStore(filepath.Join(root, "heads.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	f.service, err = New(repo, f.coordinator, WithHeadStore(store), WithMaterializer(m))
	if err != nil {
		t.Fatal(err)
	}
	req := SaveRequest{Token: f.token, DocumentID: testDocumentOne, Path: "draft.txt", Kind: RevisionFormal, Content: []byte("draft")}
	for _, tc := range []struct {
		name, code string
		fault      func(*objectrepo.DurableCommitReceipt)
	}{
		{"provider not durable", "filehistory.repository_receipt_invalid", func(r *objectrepo.DurableCommitReceipt) { r.Durable = false }},
		{"different writer", "filehistory.repository_receipt_invalid", func(r *objectrepo.DurableCommitReceipt) { r.ClaimID = testDocumentTwo }},
		{"missing manifest", "filehistory.root_missing", func(r *objectrepo.DurableCommitReceipt) { r.Manifests = nil }},
		{"missing object", "filehistory.content_receipt_invalid", func(r *objectrepo.DurableCommitReceipt) { r.Objects = nil }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo.fault = tc.fault
			if _, err := f.save(ctx, req); err == nil || err.Error() != tc.code {
				t.Fatalf("save: %v", err)
			}
			if len(f.service.List()) != 0 {
				t.Fatal("uncommitted document was published")
			}
			if _, err := os.Stat(filepath.Join(files, "draft.txt")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("uncommitted file visible: %v", err)
			}
		})
	}
	repo.fault = nil
	saved, err := f.save(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	assertMaterializedContent(t, files, "draft.txt", "draft")
	// The object now exists durably, but its later rename must roll back both
	// file paths when the RPC caller cannot persist its reply.
	failed := errors.New("caller cannot encode its result")
	withReceipt, err := WithOperationReceiptBuilder(ctx, func(publication Publication) (protocolv2.OperationReceipt, error) {
		return protocolv2.OperationReceipt{}, failed
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.service.Rename(withReceipt, f.token, testDocumentOne, "final.txt", &saved.Revision.RevisionID)
	if !errors.Is(err, failed) {
		t.Fatalf("failed rename: %v", err)
	}
	if f.service.Root() != saved.Root {
		t.Fatal("failed rename changed the head")
	}
	assertMaterializedContent(t, files, "draft.txt", "draft")
	if _, err := os.Stat(filepath.Join(files, "final.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("new name remained after rollback: %v", err)
	}
	pending, err := store.Pending(ctx, 10)
	if err != nil || len(pending) != 1 {
		t.Fatalf("unexpected events %#v: %v", pending, err)
	}
}
