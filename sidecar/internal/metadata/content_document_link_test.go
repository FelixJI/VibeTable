package metadata

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
)

func TestContentDocumentLinkRevisionParams(t *testing.T) {
	revision := "11111111-1111-4111-8111-111111111111"
	for method, format := range map[string]string{
		"recordDocumentLink.commit": `{"link":{"contractVersion":"1.0","linkId":"l","tableId":"t","recordId":"r","documentId":"22222222-2222-4222-8222-222222222222","role":"reference","order":1%s},"expectedRevision":null,"idempotencyKey":"c"}`,
		"recordDocumentLink.repair": `{"linkId":"l","documentId":"22222222-2222-4222-8222-222222222222","expectedRevision":"cas","idempotencyKey":"r"%s}`,
	} {
		decode := func(extra string) (any, error) {
			return DecodeContentParams(method, json.RawMessage(fmt.Sprintf(format, extra)))
		}
		for extra, want := range map[string]*string{
			"": nil, `,"revisionId":null`: nil, `,"revision_id":null`: nil,
			`,"revisionId":"` + revision + `"`:  &revision,
			`,"revision_id":"` + revision + `"`: &revision,
		} {
			value, err := decode(extra)
			if err != nil {
				t.Fatalf("%s %s: %v", method, extra, err)
			}
			var got *string
			switch v := value.(type) {
			case workbench.RecordDocumentLinkCommitRequest:
				got = v.Link.RevisionId
			case workbench.RecordDocumentLinkRepairRequest:
				got = v.RevisionId
			}
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("%s decoded %s as %v, want %v", method, extra, got, want)
			}
		}
		for _, extra := range []string{`,"revisionId":""`, `,"revisionId":"cas"`, `,"revisionId":1`, `,"revisionId":false`, `,"revisionId":{}`, `,"revisionId":"11111111-1111-4111-7111-111111111111"`, `,"revisionId":null,"revision_id":null`, `,"revisionId":"` + revision + `","revisionId":null`, `,"revision":null`} {
			if _, err := decode(extra); err == nil {
				t.Fatalf("%s accepted %s", method, extra)
			}
		}
	}
}

func TestContentDocumentLinkValidationFailuresDoNotCommit(t *testing.T) {
	pb, service := contentFixture(t)
	ctx := t.Context()
	request := contentLinkRequest()
	service.validateDocument = nil
	_, err := service.CommitLink(ctx, request)
	assertContentCode(t, err, "record_document_link.document_lookup_failed")
	bad := ""
	request.Link.RevisionId = &bad
	service.validateDocument = func(context.Context, string, *string, bool) error {
		t.Fatal("malformed revision reached file history")
		return nil
	}
	_, err = service.CommitLink(ctx, request)
	assertContentCode(t, err, "record_document_link.document_lookup_failed")
	request.Link.RevisionId = nil
	service.validateDocument = func(context.Context, string, *string, bool) error { return context.DeadlineExceeded }
	if _, err := service.CommitLink(ctx, request); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("lost deadline: %v", err)
	}
	canceled, cancel := context.WithCancel(ctx)
	defer cancel()
	service.validateDocument = func(context.Context, string, *string, bool) error { cancel(); return nil }
	if _, err := service.CommitLink(canceled, request); !errors.Is(err, context.Canceled) {
		t.Fatalf("lost cancellation: %v", err)
	}
	if countContentRows(t, pb, "vibetable_record_document_links") != 0 || countContentRows(t, pb, "vibetable_idempotency_keys") != 0 {
		t.Fatal("failed link validation left a row or receipt")
	}
}

func TestContentDocumentLinkTuplesAndReplayAfterReopen(t *testing.T) {
	pb, service := contentFixture(t)
	ctx := t.Context()
	first, second := "11111111-1111-4111-8111-111111111111", "33333333-3333-4333-8333-333333333333"
	base := contentLinkRequest()
	document := base.Link.DocumentId
	seedLegacyLink(t, pb, "legacy", fmt.Sprintf(`{"contract_version":"1.0","link_id":"legacy","table_id":"articles","record_id":"record-1","document_id":%q,"role":"reference","order":0}`, document))
	seedLegacyLink(t, pb, "pinned", fmt.Sprintf(`{"contract_version":"1.0","link_id":"pinned","table_id":"articles","record_id":"record-1","document_id":%q,"revision_id":%q,"role":"reference","order":0}`, document, first))
	_, err := service.CommitLink(ctx, base)
	assertContentCode(t, err, "record_document_link.duplicate")
	base.Link.RevisionId = &first
	_, err = service.CommitLink(ctx, base)
	assertContentCode(t, err, "record_document_link.duplicate")
	base.Link.RevisionId = &second
	pinned, err := service.CommitLink(ctx, base)
	if err != nil || !reflect.DeepEqual(pinned.Link, base.Link) || pinned.Revision == second {
		t.Fatalf("new pin: %+v, %v", pinned, err)
	}
	changed := base
	changed.Link.RevisionId = &first
	_, err = service.CommitLink(ctx, changed)
	assertContentCode(t, err, "content_model.idempotency_conflict")
	changed.IdempotencyKey, changed.ExpectedRevision = "change", &pinned.Revision
	_, err = service.CommitLink(ctx, changed)
	assertContentCode(t, err, "record_document_link.duplicate")
	changed.Link.RevisionId = nil
	_, err = service.CommitLink(ctx, changed)
	assertContentCode(t, err, "record_document_link.duplicate")
	changed.Link.DocumentId = "44444444-4444-4444-8444-444444444444"
	_, err = service.CommitLink(ctx, changed)
	assertContentCode(t, err, "record_document_link.document_lookup_failed")

	page := workbench.RecordDocumentLinkByDocumentRequest{DocumentId: document, Limit: 100}
	before, err := service.ListLinksByDocument(ctx, page)
	if err != nil || before.Total != 3 || len(before.Items) != 3 || before.Items[0].Link.RevisionId != nil || !reflect.DeepEqual(before.Items[1].Link, pinned.Link) || before.Items[1].Revision != pinned.Revision {
		t.Fatalf("mixed references: %+v, %v", before, err)
	}
	if err := pb.ResetBootstrapState(); err != nil {
		t.Fatal(err)
	}
	if err := pb.Bootstrap(); err != nil {
		t.Fatal(err)
	}
	service = NewContentService(pb, contentFixtureSource{t, pb}, service.validateDocument)
	after, err := service.ListLinksByDocument(ctx, page)
	if err != nil || !reflect.DeepEqual(after, before) {
		t.Fatalf("reopened references: %+v, %v", after, err)
	}
	replayed, err := service.CommitLink(ctx, base)
	if err != nil || !reflect.DeepEqual(replayed, pinned) {
		t.Fatalf("replayed pin: %+v, %v", replayed, err)
	}
	legacy := after.Items[0]
	edit := workbench.RecordDocumentLinkCommitRequest{Link: legacy.Link, ExpectedRevision: &legacy.Revision, IdempotencyKey: "edit-legacy"}
	edit.Link.Order++
	edited, err := service.CommitLink(ctx, edit)
	if err != nil || edited.Link.RevisionId != nil || edited.Revision == legacy.Revision {
		t.Fatalf("editing legacy link: %+v, %v", edited, err)
	}
	repair := workbench.RecordDocumentLinkRepairRequest{LinkId: legacy.Link.LinkId, DocumentId: document, RevisionId: &second, ExpectedRevision: edited.Revision, IdempotencyKey: "pin-legacy"}
	_, err = service.RepairLink(ctx, repair)
	assertContentCode(t, err, "record_document_link.duplicate")
	third := "55555555-5555-4555-8555-555555555555"
	repair.RevisionId = &third
	fixed, err := service.RepairLink(ctx, repair)
	if err != nil || fixed.Link.RevisionId == nil || *fixed.Link.RevisionId != third || fixed.Revision == edited.Revision {
		t.Fatalf("pinning old follow link: %+v, %v", fixed, err)
	}
	repair.RevisionId = nil
	_, err = service.RepairLink(ctx, repair)
	assertContentCode(t, err, "content_model.idempotency_conflict")
	repair.IdempotencyKey = "unpin"
	_, err = service.RepairLink(ctx, repair)
	assertContentCode(t, err, "record_document_link.edit_conflict")
	repair.ExpectedRevision = fixed.Revision
	follow, err := service.RepairLink(ctx, repair)
	if err != nil || !reflect.DeepEqual(follow, edited) {
		t.Fatalf("return to follow: %+v, %v", follow, err)
	}
}

func TestRoleEditRetainsOnlyStoredDocumentAndPin(t *testing.T) {
	_, service := contentFixture(t)
	ctx := t.Context()
	req := contentLinkRequest()
	first := "11111111-1111-4111-8111-111111111111"
	req.Link.RevisionId = &first
	item, err := service.CommitLink(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	service.validateDocument = func(_ context.Context, _ string, _ *string, unchangedPin bool) error {
		if !unchangedPin {
			return errors.New("new target has incompatible file type")
		}
		return nil
	}
	req.ExpectedRevision = &item.Revision
	req.IdempotencyKey = "role"
	req.Link.Role = "source"
	updated, err := service.CommitLink(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	req.ExpectedRevision = &updated.Revision
	req.IdempotencyKey = "different-document"
	req.Link.DocumentId = "44444444-4444-4444-8444-444444444444"
	_, err = service.CommitLink(ctx, req)
	assertContentCode(t, err, "record_document_link.document_lookup_failed")
	req.IdempotencyKey = "different-revision"
	req.Link.DocumentId = updated.Link.DocumentId
	second := "55555555-5555-4555-8555-555555555555"
	req.Link.RevisionId = &second
	_, err = service.CommitLink(ctx, req)
	assertContentCode(t, err, "record_document_link.document_lookup_failed")
}
