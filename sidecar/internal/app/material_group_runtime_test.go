package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/productrpc"
)

func TestMaterialGroupRuntimePinsMembersAndNeverRewritesLinksOrFiles(t *testing.T) {
	f := newContentRuntimeFixture(t)
	draft := f.importDocument(1, "project-a/archive.docx")
	publication := f.importDocument(2, "project-a/archive.pdf")
	signed := f.importDocument(3, "project-a/signed.pdf")
	other := f.importDocument(4, "project-b/archive.docx")
	call := func(method string, params map[string]any, result any) {
		t.Helper()
		response := f.call(method, params, schemaListWire)
		if response.Error != nil || json.Unmarshal(response.Result, result) != nil {
			t.Fatalf("%s: %s %+v", method, response.Result, response.Error)
		}
	}
	list := func(document string, expected ...workbench.MaterialGroupSnapshot) {
		t.Helper()
		var page workbench.MaterialGroupByDocumentResult
		call("materialGroup.listByDocument", map[string]any{"documentId": document, "offset": 0, "limit": 100}, &page)
		if page.Items == nil || int(page.Total) != len(expected) || len(page.Items) != len(expected) || (len(expected) > 0 && !reflect.DeepEqual(page.Items, expected)) {
			t.Fatalf("groups for %s: %+v, want %+v", document, page, expected)
		}
	}
	link := workbench.RecordDocumentLink{ContractVersion: "1.0", LinkId: "business-link", TableId: f.request.TableID, RecordId: f.record.Id,
		DocumentId: draft.DocumentID, RevisionId: draft.EffectiveRevisionID, Role: "source"}
	var saved workbench.RecordDocumentLinkSnapshot
	call("recordDocumentLink.commit", map[string]any{"link": link, "expectedRevision": nil, "idempotencyKey": "business-link"}, &saved)
	group := workbench.MaterialGroup{ContractVersion: "1.0", GroupId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", Title: "协议初版", PairConfirmed: true,
		Members: []workbench.MaterialMember{
			{DocumentId: draft.DocumentID, RevisionId: *draft.EffectiveRevisionID, Purpose: "draft", Representative: true},
			{DocumentId: publication.DocumentID, RevisionId: *publication.EffectiveRevisionID, Purpose: "publication"},
			{DocumentId: signed.DocumentID, RevisionId: *signed.EffectiveRevisionID, Purpose: "signed"},
		}}
	params := func(expected *string, key string) map[string]any {
		return map[string]any{"group": group, "expectedRevision": expected, "idempotencyKey": key}
	}
	reject := func(request map[string]any, code int, reason string) {
		t.Helper()
		before := f.state(t)
		response := f.call("materialGroup.commit", request, schemaListWire)
		if response.Error == nil || response.Error.Code != code || (reason != "" && response.Error.Data["code"] != reason) || !reflect.DeepEqual(before, f.state(t)) {
			t.Fatalf("expected %d %s without writes, got %+v", code, reason, response)
		}
	}
	foreign := strings.Replace(schemaListWire, draft.WorkspaceID, "55555555-5555-4555-8555-555555555555", 1)
	if response := f.call("materialGroup.commit", params(nil, "create-group"), foreign); response.Error == nil || response.Error.Code != productrpc.CodeInvalidRequest {
		t.Fatalf("accepted foreign workspace: %+v", response)
	}
	group.PairConfirmed = false
	reject(params(nil, "create-group"), productrpc.CodeInvalidParams, "")
	group.PairConfirmed = true
	group.Members[1].RevisionId = *draft.EffectiveRevisionID
	reject(params(nil, "create-group"), productrpc.CodeContentModel, "content_model.not_found")
	group.Members[1].RevisionId = *publication.EffectiveRevisionID
	list(draft.DocumentID)
	var initial workbench.MaterialGroupSnapshot
	call("materialGroup.commit", params(nil, "create-group"), &initial)
	if initial.Revision == "" || !reflect.DeepEqual(initial.Group, group) {
		t.Fatalf("unexpected group: %+v", initial)
	}
	list(other.DocumentID)
	list(signed.DocumentID, initial)
	updated := filepath.Join(t.TempDir(), "next.docx")
	if err := os.WriteFile(updated, []byte("new draft"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.fileCall(5, "fileHistory.upgrade", map[string]any{"documentId": draft.DocumentID, "revisionId": draft.EffectiveRevisionID, "pathGrant": "host-path-grant://cccccccc-cccc-4ccc-8ccc-cccccccccccc"}, updated)
	list(draft.DocumentID, initial)
	f.fileCall(6, "fileHistory.unlink", map[string]any{"documentId": publication.DocumentID, "expectedEffectiveRevisionId": publication.EffectiveRevisionID}, "")
	list(publication.DocumentID, initial)
	group.Members[1].Purpose = "signed"
	reject(params(&initial.Revision, "sign-missing"), productrpc.CodeContentModel, "content_model.not_found")
	group.Members[1].Purpose = "publication"
	group.Members[0].Representative, group.Members[1].Representative = false, true
	reject(params(&initial.Revision, "select"), productrpc.CodeContentModel, "content_model.not_found")
	// The missing member can remain when changing to an available representative.
	group.Members[1].Representative, group.Members[2].Representative = false, true
	group.PairConfirmed = false
	var selected workbench.MaterialGroupSnapshot
	call("materialGroup.commit", params(&initial.Revision, "select"), &selected)
	list(publication.DocumentID, selected)
	group.Members = group.Members[2:]
	reject(params(&initial.Revision, "remove-members"), productrpc.CodeContentModel, "content_model.edit_conflict")
	var remaining workbench.MaterialGroupSnapshot
	call("materialGroup.commit", params(&selected.Revision, "remove-members"), &remaining)
	list(publication.DocumentID)
	list(draft.DocumentID)
	list(signed.DocumentID, remaining)
	var deleted workbench.MaterialGroupDeleteResult
	call("materialGroup.delete", map[string]any{"groupId": group.GroupId, "expectedRevision": remaining.Revision, "idempotencyKey": "remove-last"}, &deleted)
	if deleted.GroupId != group.GroupId {
		t.Fatalf("deleted wrong group: %+v", deleted)
	}
	list(signed.DocumentID)
	var links workbench.RecordDocumentLinkListResult
	call("recordDocumentLink.list", map[string]any{"tableId": link.TableId, "recordId": link.RecordId}, &links)
	if len(links.Items) != 1 || !reflect.DeepEqual(links.Items[0], saved) {
		t.Fatalf("group edits altered the business link: %+v", links)
	}
	for _, member := range initial.Group.Members {
		if member.DocumentId == publication.DocumentID {
			continue // Intentionally unlinked above.
		}
		if err := f.runtime.ValidateDocumentLink(t.Context(), member.DocumentId, &member.RevisionId, false); err != nil {
			t.Fatalf("group removal lost the file or revision: %v", err)
		}
	}
}
