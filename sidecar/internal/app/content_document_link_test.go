package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/productrpc"
)

func TestContentProductRuntimeDocumentLinksKeepPinAcrossSaveRestoreAndDelete(t *testing.T) {
	f := newContentRuntimeFixture(t)
	original := f.importDocument(1, "original.txt")
	replacement := f.importDocument(2, "replacement.txt")
	other := core.NewRecord(f.record.Collection())
	if err := f.pb.Save(other); err != nil {
		t.Fatal(err)
	}
	call := func(method string, params map[string]any, result any) {
		t.Helper()
		response := f.call("recordDocumentLink."+method, params, schemaListWire)
		if response.Error != nil || json.Unmarshal(response.Result, result) != nil {
			t.Fatalf("%s: %s %+v", method, response.Result, response.Error)
		}
	}
	reject := func(method string, params map[string]any, code, path string) {
		t.Helper()
		response := f.call("recordDocumentLink."+method, params, schemaListWire)
		if response.Error == nil || response.Error.Code != productrpc.CodeContentModel || response.Error.Data["code"] != code || response.Error.Data["path"] != path {
			t.Fatalf("%s expected %s at %s, got %s %+v", method, code, path, response.Result, response.Error)
		}
	}
	commit := func(id, record string, revision *string) map[string]any {
		link := map[string]any{"contractVersion": "1.0", "linkId": id, "tableId": f.request.TableID, "recordId": record, "documentId": original.DocumentID, "revisionId": revision, "role": "reference", "order": 1}
		return map[string]any{"link": link, "expectedRevision": nil, "idempotencyKey": id}
	}
	v1 := original.EffectiveRevisionID
	pin := commit("link-a", f.record.Id, v1)
	foreign := strings.Replace(schemaListWire, original.WorkspaceID, "55555555-5555-4555-8555-555555555555", 1)
	if response := f.call("recordDocumentLink.commit", pin, foreign); response.Error == nil || response.Error.Code != productrpc.CodeInvalidRequest {
		t.Fatalf("foreign workspace accepted: %+v", response)
	}
	const unavailable = "record_document_link.document_lookup_failed"
	reject("commit", commit("link-a", f.record.Id, replacement.EffectiveRevisionID), unavailable, "revisionId")
	var a, b workbench.RecordDocumentLinkSnapshot
	call("commit", pin, &a)
	follow := commit("link-b", other.Id, nil)
	call("commit", follow, &b)
	// An old caller omitting the property must replay the explicit null.
	delete(follow["link"].(map[string]any), "revisionId")
	var legacy workbench.RecordDocumentLinkSnapshot
	call("commit", follow, &legacy)
	if !reflect.DeepEqual(legacy, b) {
		t.Fatalf("null and omitted follow links diverged: %+v vs %+v", b, legacy)
	}
	if a.Revision == "" || a.Revision == *v1 || a.Link.RevisionId == nil || *a.Link.RevisionId != *v1 || b.Link.RevisionId != nil {
		t.Fatalf("CAS and file revision not separated: %+v %+v", a, b)
	}
	checkLinks := func() {
		t.Helper()
		var page workbench.RecordDocumentLinkByDocumentResult
		call("listByDocument", map[string]any{"documentId": original.DocumentID, "offset": 0, "limit": 100}, &page)
		if page.Total != 2 || len(page.Items) != 2 {
			t.Fatalf("lost references: %+v", page)
		}
		for i, want := range []workbench.RecordDocumentLinkSnapshot{a, b} {
			var result workbench.RecordDocumentLinkListResult
			call("list", map[string]any{"tableId": f.request.TableID, "recordId": want.Link.RecordId}, &result)
			ref := page.Items[i]
			if len(result.Items) != 1 || !reflect.DeepEqual(result.Items[0], want) || !ref.RecordAvailable || ref.Revision != want.Revision || !reflect.DeepEqual(ref.Link, want.Link) {
				t.Fatalf("link changed: %+v %+v, want %+v", result, ref, want)
			}
		}
	}
	fileRevision := func(result any, version int) string {
		t.Helper()
		var revision struct {
			RevisionID    string `json:"revisionId"`
			FormalVersion int    `json:"formalVersion"`
		}
		if err := json.Unmarshal(previewJSON(t, result), &revision); err != nil || revision.FormalVersion != version || revision.RevisionID == "" || revision.RevisionID == *v1 {
			t.Fatalf("expected V%d: %+v (%v)", version, result, err)
		}
		return revision.RevisionID
	}
	newFile := filepath.Join(t.TempDir(), "updated.txt")
	if err := os.WriteFile(newFile, []byte("second version"), 0o600); err != nil {
		t.Fatal(err)
	}
	v2 := fileRevision(f.fileCall(3, "fileHistory.upgrade", map[string]any{"documentId": original.DocumentID, "revisionId": v1, "pathGrant": "host-path-grant://cccccccc-cccc-4ccc-8ccc-cccccccccccc"}, newFile), 2)
	checkLinks()
	reject("commit", commit("link-a", f.record.Id, &v2), "content_model.idempotency_conflict", "idempotencyKey")
	v3 := fileRevision(f.fileCall(4, "fileHistory.restore", map[string]any{"documentId": original.DocumentID, "historicalRevisionId": v1, "expectedEffectiveRevisionId": v2}, ""), 3)
	checkLinks()
	// A fresh write may still select a historical revision, not just the leaf.
	var historical workbench.RecordDocumentLinkSnapshot
	call("commit", commit("other-pin", f.record.Id, &v2), &historical)
	var deleted workbench.RecordDocumentLinkDeleteResult
	call("delete", map[string]any{"linkId": historical.Link.LinkId, "expectedRevision": historical.Revision, "idempotencyKey": "remove-other-pin"}, &deleted)
	f.fileCall(5, "fileHistory.unlink", map[string]any{"documentId": original.DocumentID, "expectedEffectiveRevisionId": v3}, "")
	checkLinks()
	reject("commit", commit("deleted-target", other.Id, v1), "record_document_link.document_missing", "documentId")
	var replay workbench.RecordDocumentLinkSnapshot
	call("commit", pin, &replay)
	if !reflect.DeepEqual(replay, a) {
		t.Fatalf("retry lost original receipt: %+v", replay)
	}
	repair := map[string]any{"linkId": a.Link.LinkId, "documentId": replacement.DocumentID, "expectedRevision": a.Revision, "idempotencyKey": "repair-a"}
	reject("repair", repair, unavailable, "revisionId")
	repair["revisionId"] = nil
	reject("repair", repair, unavailable, "revisionId")
	repair["revisionId"] = v1
	reject("repair", repair, unavailable, "revisionId")
	checkLinks()
	repair["revisionId"] = replacement.EffectiveRevisionID
	var repaired workbench.RecordDocumentLinkSnapshot
	call("repair", repair, &repaired)
	if repaired.Link.DocumentId != replacement.DocumentID || !reflect.DeepEqual(repaired.Link.RevisionId, replacement.EffectiveRevisionID) || repaired.Revision == a.Revision {
		t.Fatalf("repair failed to bind replacement revision: %+v", repaired)
	}
}
