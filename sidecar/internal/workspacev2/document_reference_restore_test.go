package workspacev2

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/metadata"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
)

type savedReferencePair struct {
	table, record, document string
	pinned, current         filehistory.Revision
}

func seedReferencePair(t *testing.T, runtime *Runtime, table, record string) savedReferencePair {
	t.Helper()
	ctx := t.Context()
	token, _ := runtime.coordinator.Current()
	const document = "55555555-5555-4555-8555-555555555555"
	first, err := runtime.history.Save(ctx, filehistory.SaveRequest{Token: token, DocumentID: document, Path: "reference.txt", Kind: filehistory.RevisionFormal, Content: []byte("first evidence"), MimeType: "text/plain", CreatedBy: "restore-test", DeviceID: testClaimID})
	requireSnapshotRestore(t, err)
	source, err := queryschema.New(runtime.app.DataDir())
	requireSnapshotRestore(t, err)
	service := metadata.NewContentService(runtime.app, source, runtime.ValidateDocumentLink)
	for id, revision := range map[string]*string{"fixed": &first.Revision.RevisionID, "follow": nil} {
		link := workbench.RecordDocumentLink{ContractVersion: "1.0", LinkId: id, TableId: table, RecordId: record, DocumentId: document, RevisionId: revision, Role: "reference"}
		err := runtime.CoordinateBusinessWrite(ctx, "recordDocumentLink.commit", id, func(writeCtx context.Context) error {
			_, err := service.CommitLink(writeCtx, workbench.RecordDocumentLinkCommitRequest{Link: link, IdempotencyKey: id})
			return err
		})
		requireSnapshotRestore(t, err)
	}
	second, err := runtime.history.Save(ctx, filehistory.SaveRequest{Token: token, DocumentID: document, ParentRevisionID: first.Revision.RevisionID, Kind: filehistory.RevisionFormal, Content: []byte("second evidence"), MimeType: "text/plain", CreatedBy: "restore-test", DeviceID: testClaimID})
	requireSnapshotRestore(t, err)
	return savedReferencePair{table, record, document, first.Revision, second.Revision}
}

func (pair savedReferencePair) verify(t *testing.T, runtime *Runtime) {
	t.Helper()
	ctx := t.Context()
	doc, err := runtime.history.Inspect(pair.document)
	requireSnapshotRestore(t, err)
	source, err := queryschema.New(runtime.app.DataDir())
	requireSnapshotRestore(t, err)
	service := metadata.NewContentService(runtime.app, source, runtime.ValidateDocumentLink)
	result, err := service.ListLinks(ctx, pair.table, pair.record)
	requireSnapshotRestore(t, err)
	if len(result.Items) != 2 {
		t.Fatalf("restored references: %#v", result)
	}
	seen := map[string]bool{}
	for _, item := range result.Items {
		link := item.Link
		if link.DocumentId != pair.document || seen[link.LinkId] {
			t.Fatalf("wrong restored reference: %#v", item)
		}
		seen[link.LinkId] = true
		revisionID, want := doc.EffectiveRevisionID, pair.current.ContentHash
		switch link.LinkId {
		case "fixed":
			if link.RevisionId == nil || *link.RevisionId != pair.pinned.RevisionID {
				t.Fatalf("lost pinned revision: %#v", link)
			}
			revisionID, want = *link.RevisionId, pair.pinned.ContentHash
		case "follow":
			if link.RevisionId != nil || revisionID == pair.pinned.RevisionID {
				t.Fatalf("follow no longer tracks effective: %#v", link)
			}
		default:
			t.Fatalf("unrecognized reference: %#v", link)
		}
		revision, reader, err := runtime.history.OpenRevision(ctx, link.DocumentId, revisionID)
		requireSnapshotRestore(t, err)
		data, err := io.ReadAll(reader)
		requireSnapshotRestore(t, reader.Close())
		requireSnapshotRestore(t, err)
		digest := sha256.Sum256(data)
		if revision.RevisionID != revisionID || "sha256:"+hex.EncodeToString(digest[:]) != want {
			t.Fatalf("restored %s resolved to incorrect revision or bytes: %s", link.LinkId, revision.RevisionID)
		}
	}
}
