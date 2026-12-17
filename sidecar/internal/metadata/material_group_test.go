package metadata

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
)

func materialGroupRequest() workbench.MaterialGroupCommitRequest {
	const document = "22222222-2222-4222-8222-222222222222"
	return workbench.MaterialGroupCommitRequest{IdempotencyKey: "create-group", Group: workbench.MaterialGroup{
		ContractVersion: "1.0", GroupId: "11111111-1111-4111-8111-111111111111", Title: "合同初版",
		Members: []workbench.MaterialMember{
			{DocumentId: document, RevisionId: "33333333-3333-4333-8333-333333333333", Purpose: "draft"},
			{DocumentId: document, RevisionId: "44444444-4444-4444-8444-444444444444", Purpose: "publication"},
			{DocumentId: "55555555-5555-4555-8555-555555555555", RevisionId: "66666666-6666-4666-8666-666666666666", Purpose: "signed"},
		},
	}}
}

func TestMaterialGroupClosedParamsAndPairConfirmation(t *testing.T) {
	request := materialGroupRequest()
	raw, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	if decoded, err := DecodeContentParams("materialGroup.commit", raw); err != nil || !reflect.DeepEqual(decoded, request) {
		t.Fatalf("valid group: %+v, %v", decoded, err)
	}
	for _, change := range [][2]string{
		{`"contractVersion":"1.0"`, `"contractVersion":"2.0"`},
		{`"groupId":`, `"group_id":`},
		{`"title":"合同初版"`, `"title":"  "`},
		{`"purpose":"draft"`, `"purpose":"reference"`},
		{`"revisionId":`, `"extra":true,"revisionId":`},
		{`"representative":false`, `"representative":null`},
		{`,"representative":false`, ``},
		{`"representative":false`, `"representative":true`},
		{`"pairConfirmed":false`, `"pairConfirmed":true`},
		{`"pairConfirmed":false`, `"pairConfirmed":null`},
		{`,"pairConfirmed":false`, ``},
		{`"expectedRevision":null,`, ``},
		{`"expectedRevision":null`, `"expectedRevision":null,"expectedRevision":"stale"`},
		{`"idempotencyKey":"create-group"`, `"idempotencyKey":""`},
	} {
		invalid := strings.Replace(string(raw), change[0], change[1], 1)
		if _, err := DecodeContentParams("materialGroup.commit", []byte(invalid)); err == nil {
			t.Errorf("accepted invalid change %q -> %q", change[0], change[1])
		}
	}
	for _, page := range []string{`"offset":null,"limit":1`, `"offset":-1,"limit":2`, `"offset":2147483648,"limit":1`, `"offset":0,"limit":101`, `"offset":0,"limit":0`, `"offset":0.5,"limit":2`} {
		raw := fmt.Sprintf(`{"documentId":%q,%s}`, request.Group.Members[0].DocumentId, page)
		if _, err := DecodeContentParams("materialGroup.listByDocument", []byte(raw)); err == nil {
			t.Errorf("accepted invalid page %s", raw)
		}
	}
	group := request.Group
	group.Members[2].Representative = true
	if !validMaterialGroup(group) {
		t.Fatal("signature representing itself should not need confirmation")
	}
	group.Members[1].Purpose = "signed"
	if validMaterialGroup(group) {
		t.Fatal("a different signed member requires confirmation")
	}
	group.PairConfirmed = true
	if !validMaterialGroup(group) {
		t.Fatal("confirmed pair rejected")
	}
	group.Members[0].Representative = true
	if validMaterialGroup(group) {
		t.Fatal("accepted two representatives")
	}
	group.Members[0].Representative = false
	group.Members[1].RevisionId = group.Members[0].RevisionId
	if validMaterialGroup(group) {
		t.Fatal("purpose must not distinguish duplicate pins")
	}
	group.PairConfirmed = false
	group.Members = nil
	if validMaterialGroup(group) {
		t.Fatal("empty group must use delete")
	}
	group.Title = strings.Repeat("文", 120)
	for i := range 33 {
		member := request.Group.Members[0]
		member.RevisionId = fmt.Sprintf("33333333-3333-4333-8333-%012d", i)
		group.Members = append(group.Members, member)
		if validMaterialGroup(group) != (i < 32) {
			t.Fatalf("unexpected member limit at %d", i+1)
		}
	}
	group.Members = group.Members[:1]
	group.Title += "字"
	if validMaterialGroup(group) {
		t.Fatal("accepted overlong title")
	}
}

func TestMaterialGroupConcurrentSelectionHasOneWinnerAfterReopen(t *testing.T) {
	pb, service := contentFixture(t)
	ctx := t.Context()
	request := materialGroupRequest()
	lookup := workbench.MaterialGroupByDocumentRequest{DocumentId: request.Group.Members[0].DocumentId, Limit: 100}
	if page, err := service.ListMaterialGroupsByDocument(ctx, lookup); err != nil || page.Items == nil || len(page.Items) != 0 || page.Total != 0 {
		t.Fatalf("empty workspace: %+v %v", page, err)
	}
	initial, err := service.CommitMaterialGroup(ctx, request)
	if err != nil {
		t.Fatal(err)
	}
	type outcome struct {
		request workbench.MaterialGroupCommitRequest
		item    workbench.MaterialGroupSnapshot
		err     error
	}
	results := make(chan outcome, 2)
	var writers sync.WaitGroup
	for i := range 2 {
		writers.Go(func() {
			edit := materialGroupRequest()
			edit.Group.PairConfirmed = true
			edit.Group.Members[i].Representative = true
			edit.ExpectedRevision = &initial.Revision
			edit.IdempotencyKey = fmt.Sprintf("select-%d", i)
			item, err := service.CommitMaterialGroup(ctx, edit)
			results <- outcome{edit, item, err}
		})
	}
	writers.Wait()
	close(results)
	var winner outcome
	for result := range results {
		if result.err != nil {
			assertContentCode(t, result.err, "content_model.edit_conflict")
			continue
		}
		if winner.item.Revision != "" || !reflect.DeepEqual(result.item.Group, result.request.Group) {
			t.Fatalf("conflicting selections both applied or merged: %+v", result)
		}
		winner = result
	}
	if winner.item.Revision == "" || winner.item.Revision == initial.Revision || countContentRows(t, pb, "vibetable_idempotency_keys") != 2 {
		t.Fatal("expected exactly one representative change and receipt")
	}
	if err := pb.ResetBootstrapState(); err != nil {
		t.Fatal(err)
	}
	if err := pb.Bootstrap(); err != nil {
		t.Fatal(err)
	}
	service = NewContentService(pb, nil, nil)
	page, err := service.ListMaterialGroupsByDocument(ctx, lookup)
	if err != nil || page.Total != 1 || len(page.Items) != 1 || !reflect.DeepEqual(page.Items[0], winner.item) {
		t.Fatalf("same-document pins must reopen as one group: %+v, %v", page, err)
	}
	if replay, err := service.CommitMaterialGroup(ctx, winner.request); err != nil || !reflect.DeepEqual(replay, winner.item) {
		t.Fatalf("reopened receipt: %+v %v", replay, err)
	}
	deletion := workbench.MaterialGroupDeleteRequest{GroupId: initial.Group.GroupId, ExpectedRevision: initial.Revision, IdempotencyKey: "remove-group"}
	_, err = service.DeleteMaterialGroup(ctx, deletion)
	assertContentCode(t, err, "content_model.edit_conflict")
	deletion.ExpectedRevision = winner.item.Revision
	for range 2 {
		if result, err := service.DeleteMaterialGroup(ctx, deletion); err != nil || result.GroupId != deletion.GroupId {
			t.Fatalf("delete: %+v, %v", result, err)
		}
	}
	deletion.IdempotencyKey = "delete-missing"
	_, err = service.DeleteMaterialGroup(ctx, deletion)
	assertContentCode(t, err, "content_model.not_found")
	// Exactly create, winning selection and delete belong to this namespace,
	// never to file history, named versions or record links.
	audit, err := pb.FindRecordsByFilter("vibetable_audit_events", "table_id='metadata:material_groups'", "+data_revision", 0, 0)
	if err != nil || len(audit) != 3 {
		t.Fatalf("unexpected material group audit: %v %v", audit, err)
	}
	for i, operation := range []string{"insert", "update", "delete"} {
		if audit[i].GetString("operation") != operation || audit[i].GetString("record_id") != initial.Group.GroupId {
			t.Fatalf("unexpected material group audit at %d: %v", i, audit[i])
		}
	}
}

func TestMaterialGroupChecksNewAndPromotedPinsBeforeWriting(t *testing.T) {
	pb, service := contentFixture(t)
	ctx := t.Context()
	req := materialGroupRequest()
	empty := ""
	req.ExpectedRevision = &empty
	_, err := service.CommitMaterialGroup(ctx, req)
	assertContentCode(t, err, "content_model.edit_conflict")
	req.ExpectedRevision = nil
	service.validateDocument = nil
	_, err = service.CommitMaterialGroup(ctx, req)
	assertContentCode(t, err, "content_model.persistence_failed")
	service.validateDocument = func(context.Context, string, *string, bool) error { return context.DeadlineExceeded }
	if _, err := service.CommitMaterialGroup(ctx, req); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("validation swallowed deadline: %v", err)
	}
	calls := 0
	service.validateDocument = func(_ context.Context, document string, revision *string, unchanged bool) error {
		want := req.Group.Members[calls]
		if unchanged || document != want.DocumentId || revision == nil || *revision != want.RevisionId {
			t.Fatal("new member did not validate the exact pin")
		}
		calls++
		if calls == 3 {
			return errors.New("unreadable object")
		}
		return nil
	}
	_, err = service.CommitMaterialGroup(ctx, req)
	assertContentCode(t, err, "content_model.not_found")
	for _, name := range []string{"vibetable_material_groups", "vibetable_audit_events", "vibetable_outbox", "vibetable_idempotency_keys"} {
		if countContentRows(t, pb, name) != 0 {
			t.Fatalf("invalid target left a row in %s", name)
		}
	}
	service.validateDocument = func(context.Context, string, *string, bool) error { return nil }
	initial, err := service.CommitMaterialGroup(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	req.IdempotencyKey, req.ExpectedRevision = "promote", &initial.Revision
	req.Group.Members[0].Representative, req.Group.PairConfirmed = true, true
	service.validateDocument = func(_ context.Context, _ string, revision *string, unchanged bool) error {
		if !unchanged || (*revision != initial.Group.Members[0].RevisionId && *revision != initial.Group.Members[2].RevisionId) {
			return errors.New("renamed file: incompatible new pin")
		}
		return nil
	}
	updated, err := service.CommitMaterialGroup(ctx, req)
	if err != nil {
		t.Fatalf("renamed but readable existing pin: %v", err)
	}
	req.ExpectedRevision, req.IdempotencyKey = &updated.Revision, "replace-pin"
	req.Group.Members[0].RevisionId = "88888888-8888-4888-8888-888888888888"
	_, err = service.CommitMaterialGroup(ctx, req)
	assertContentCode(t, err, "content_model.not_found")
}

func TestMaterialConfirmationRechecksBothSidesButAllowsRetention(t *testing.T) {
	_, service := contentFixture(t)
	ctx := t.Context()
	req := materialGroupRequest()
	req.Group.Members[0].Representative = true
	req.Group.PairConfirmed = true
	initial, err := service.CommitMaterialGroup(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	req.ExpectedRevision = &initial.Revision
	unavailable := req.Group.Members[2].RevisionId
	service.validateDocument = func(_ context.Context, _ string, id *string, _ bool) error {
		if *id == unavailable {
			return errors.New("object no longer accessible")
		}
		return nil
	}
	req.Group.Members[0].Representative = false
	req.Group.Members[1].Representative = true
	req.IdempotencyKey = "new-representative"
	_, err = service.CommitMaterialGroup(ctx, req)
	assertContentCode(t, err, "content_model.not_found")
	req.Group.Members[0].Representative = true
	req.Group.Members[1].Representative = false
	req.Group.Members[1].Purpose = "signed"
	unavailable = req.Group.Members[0].RevisionId
	req.IdempotencyKey = "new-signature"
	_, err = service.CommitMaterialGroup(ctx, req)
	assertContentCode(t, err, "content_model.not_found")
	req.Group.Members[1].Purpose = "publication"
	req.Group.Title = "Updated title"
	req.IdempotencyKey = "retain-pair"
	if _, err = service.CommitMaterialGroup(ctx, req); err != nil {
		t.Fatal(err)
	}
}

func TestMaterialGroupPageOrdersDistinctGroupsAndRejectsInvalidStoredGroup(t *testing.T) {
	pb, service := contentFixture(t)
	ctx := t.Context()
	request := materialGroupRequest()
	lookup := workbench.MaterialGroupByDocumentRequest{DocumentId: request.Group.Members[0].DocumentId, Limit: 1}
	for _, digit := range []int{3, 1, 2} {
		request.Group.GroupId = fmt.Sprintf("11111111-1111-4111-8111-%012d", digit)
		request.IdempotencyKey = request.Group.GroupId
		if _, err := service.CommitMaterialGroup(ctx, request); err != nil {
			t.Fatal(err)
		}
	}
	lookup.Offset = 1
	page, err := service.ListMaterialGroupsByDocument(ctx, lookup)
	if err != nil || page.Total != 3 || len(page.Items) != 1 || page.Items[0].Group.GroupId != request.Group.GroupId {
		t.Fatalf("middle page: %+v %v", page, err)
	}
	lookup.Offset = 3
	if page, err := service.ListMaterialGroupsByDocument(ctx, lookup); err != nil || page.Total != 3 || page.Items == nil || len(page.Items) != 0 {
		t.Fatalf("past end: %+v %v", page, err)
	}
	if _, err := pb.DB().NewQuery(`UPDATE vibetable_material_groups SET payload_json = json_remove(payload_json, '$.members[0].representative')`).Execute(); err != nil {
		t.Fatal(err)
	}
	lookup.Offset = 0
	_, err = service.ListMaterialGroupsByDocument(ctx, lookup)
	assertContentCode(t, err, "content_model.storage_invalid")
}
