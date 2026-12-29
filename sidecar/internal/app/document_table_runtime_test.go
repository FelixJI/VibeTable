package app

import (
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/pocketbase/dbx"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/productrpc"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

func TestDocumentTableCreatesRowsAndPinnedSourcesTogether(t *testing.T) {
	f := newContentRuntimeFixture(t)
	items := []map[string]string{}
	for index, name := range []string{"华东/HT-001.json", "华南/HT-001.json", "签收/0007.签收.txt"} {
		document := f.importDocument(index+1, name)
		items = append(items, map[string]string{"documentId": document.DocumentID, "expectedPath": name, "expectedRevisionId": *document.EffectiveRevisionID, "versionLabel": "V1"})
	}
	unselected := f.importDocument(4, "模板.txt")
	request := map[string]any{"operationId": "table-create-ledger", "displayName": "项目台账", "actor": map[string]string{"kind": "host", "id": "desktop-host"}, "documentSource": map[string]any{"language": "zh-CN", "items": items}}
	create := func() productrpc.ResponseEnvelope {
		t.Helper()
		return f.call("schema.table.create", request, schemaListWire)
	}
	before := f.state(t)
	response := create()
	var receipt v2.TableCreateReceipt
	if response.Error != nil || json.Unmarshal(response.Result, &receipt) != nil || receipt.TableID == "" || receipt.DisplayName != "项目台账" {
		t.Fatalf("create: %s %+v", response.Result, response.Error)
	}
	if after := f.state(t); after.proofs != before.proofs+1 || after.revision != before.revision+1 {
		t.Fatal("one table, rows and links must commit exactly one workspace receipt")
	}
	table, err := schemaexecution.Describe(t.Context(), f.pb, receipt.TableID)
	if err != nil {
		t.Fatal(err)
	}
	fields := map[string]string{}
	for _, field := range table.Snapshot.Fields {
		fields[field.DisplayName] = field.Identity.PhysicalName
		if field.LogicalType != v2.LogicalText {
			t.Fatal(field.LogicalType)
		}
	}
	if len(fields) != 4 || table.Snapshot.DataRevision != 1 || table.Snapshot.SchemaRevision != receipt.SchemaRevision || fields["备注"] == "" {
		t.Fatalf("bad table: %v %+v", fields, receipt)
	}
	rows, err := f.pb.FindRecordsByFilter(table.PhysicalName, "", "id", 0, 0)
	if err != nil || len(rows) != 3 {
		t.Fatalf("rows: %v %d", err, len(rows))
	}
	for i, row := range rows {
		key := row.GetString(fields["登记路径"])
		expected := items[i]
		if key != expected["expectedPath"] || row.GetString(fields["文件名"]) != path.Base(key) || row.GetString(fields["登记版本"]) != expected["versionLabel"] {
			t.Errorf("initial row %d should follow the preview: got %q, wanted %q", i, key, expected["expectedPath"])
			continue
		}
		links := f.call("recordDocumentLink.list", map[string]any{"tableId": receipt.TableID, "recordId": row.Id}, schemaListWire)
		var list workbench.RecordDocumentLinkListResult
		if links.Error != nil || json.Unmarshal(links.Result, &list) != nil || len(list.Items) != 1 {
			t.Fatalf("links: %s %+v", links.Result, links.Error)
		}
		link := list.Items[0].Link
		if link.DocumentId != expected["documentId"] || link.RevisionId == nil || *link.RevisionId != expected["expectedRevisionId"] || link.Role != "source" {
			t.Fatalf("wrong pin %q: %+v", key, link)
		}
	}
	audit, err := f.pb.CountRecords("vibetable_audit_events", dbx.HashExp{"table_id": receipt.TableID})
	if err != nil || audit != 3 {
		t.Fatalf("row history: %v %d", err, audit)
	}
	for _, pair := range []struct {
		id    string
		total int
	}{{items[0]["documentId"], 1}, {unselected.DocumentID, 0}} {
		refs := f.call("recordDocumentLink.listByDocument", map[string]any{"documentId": pair.id, "offset": 0, "limit": 100}, schemaListWire)
		var page workbench.RecordDocumentLinkByDocumentResult
		if refs.Error != nil || json.Unmarshal(refs.Result, &page) != nil || len(page.Items) != pair.total {
			t.Fatalf("references: %s %+v", refs.Result, refs.Error)
		}
		if pair.total > 0 && (page.Items[0].RecordTitle == nil || *page.Items[0].RecordTitle != items[0]["expectedPath"]) {
			t.Errorf("same-name references require the recorded path: %s", refs.Result)
		}
	}
	// Replaying an already committed operation never re-resolves the new leaf.
	newFile := filepath.Join(t.TempDir(), "updated.json")
	if err := os.WriteFile(newFile, []byte(`{"amount":2800}`), 0600); err != nil {
		t.Fatal(err)
	}
	f.fileCall(5, "fileHistory.upgrade", map[string]any{"documentId": items[0]["documentId"], "revisionId": items[0]["expectedRevisionId"], "pathGrant": "host-path-grant://cccccccc-cccc-4ccc-8ccc-cccccccccccc"}, newFile)
	committed := f.state(t)
	replay := create()
	var repeated v2.TableCreateReceipt
	if replay.Error != nil || json.Unmarshal(replay.Result, &repeated) != nil || repeated != receipt || !reflect.DeepEqual(f.state(t), committed) {
		t.Fatalf("replay: %s %+v", replay.Result, replay.Error)
	}
	request["operationId"] = "ledger-outdated"
	request["displayName"] = "其他台账"
	if result := create(); result.Error == nil || result.Error.Data["code"] != "schema.table.document_source_changed" {
		t.Fatalf("unexpected stale update: %+v", result.Error)
	}
	request["operationId"] = receipt.OperationID
	request["displayName"] = receipt.DisplayName
	items[0]["expectedPath"] = "另一目录/HT-001.json"
	if result := create(); result.Error == nil || result.Error.Data["code"] != "schema.table.operation_conflict" {
		t.Fatalf("expected selection conflict: %+v", result.Error)
	}
	delete(request, "documentSource")
	if result := create(); result.Error == nil || result.Error.Data["code"] != "schema.table.operation_conflict" || !reflect.DeepEqual(f.state(t), committed) {
		t.Fatalf("reused ledger as a plain create: %+v", result.Error)
	}
}

func TestDocumentTableRejectsChangedOrUnpinnableSelectionAtomically(t *testing.T) {
	f := newContentRuntimeFixture(t)
	first := f.importDocument(1, "资料/001.txt")
	last := f.importDocument(2, "资料/印章.zip")
	item := func(id, path, rev string) map[string]string {
		return map[string]string{"documentId": id, "expectedPath": path, "expectedRevisionId": rev, "versionLabel": "V1"}
	}
	a, b := item(first.DocumentID, first.RelativePath, *first.EffectiveRevisionID), item(last.DocumentID, last.RelativePath, *last.EffectiveRevisionID)
	source := map[string]any{"language": "en-US", "items": []map[string]string{a, b}}
	request := map[string]any{"operationId": "ledger-failure", "displayName": "Registry", "actor": map[string]string{"kind": "host", "id": "desktop-host"}, "documentSource": source}
	state := func() workspaceMutationReplayState {
		observed := f.state(t)
		for _, name := range []string{"vibetable_record_document_links", "vibetable_schema_audit"} {
			records, err := f.pb.FindRecordsByFilter(name, "", "+id", 0, 0)
			if err != nil {
				t.Fatal(err)
			}
			observed.business[name] = string(previewJSON(t, records))
		}
		return observed
	}
	rejects := func(code string) {
		t.Helper()
		before := state()
		resp := f.call("schema.table.create", request, schemaListWire)
		if resp.Error == nil || (code == "invalid" && resp.Error.Code != -32602) || (code != "invalid" && resp.Error.Data["code"] != code) {
			t.Fatalf("expected %s: %s %+v", code, resp.Result, resp.Error)
		}
		if !reflect.DeepEqual(state(), before) {
			t.Fatalf("%s left a partial table, field, pin, event or receipt", code)
		}
	}
	// The last file fails pin validation after the first row and link were saved.
	rejects("schema.table.document_pin_unavailable")
	request["copyRecords"] = false
	rejects("invalid")
	delete(request, "copyRecords")
	source["items"] = []map[string]string{a, a}
	rejects("invalid")
	source["items"] = []map[string]string{a}
	a["recordId"] = "renderer"
	rejects("invalid")
	delete(a, "recordId")
	a["versionLabel"] = "V2"
	rejects("schema.table.document_source_changed")
	a["versionLabel"] = "V1"
	f.fileCall(3, "fileHistory.rename", map[string]any{"renameTo": "002.txt", "entry": filehistory.MoveEntry{DocumentID: first.DocumentID, ExpectedRevisionID: *first.EffectiveRevisionID, ExpectedPath: first.RelativePath}}, "")
	rejects("schema.table.document_source_changed")
	a["expectedPath"] = "资料/002.txt"
	// The same operation can succeed once the user actually reviews a valid source.
	response := f.call("schema.table.create", request, schemaListWire)
	var receipt v2.TableCreateReceipt
	if response.Error != nil || json.Unmarshal(response.Result, &receipt) != nil {
		t.Fatalf("retry %s %+v", response.Result, response.Error)
	}
	table, err := schemaexecution.Describe(t.Context(), f.pb, receipt.TableID)
	if err != nil {
		t.Fatal(err)
	}
	names := map[string]bool{}
	for _, field := range table.Snapshot.Fields {
		names[field.DisplayName] = true
	}
	if !names["File name"] || !names["Recorded path"] || !names["Recorded version"] || !names["Notes"] {
		t.Fatal(names)
	}
	request["operationId"] = "ledger-second"
	rejects("schema.table.display_name_duplicate")
	request["displayName"] = "Registry 2"
	f.fileCall(4, "fileHistory.unlink", map[string]any{"documentId": first.DocumentID, "expectedEffectiveRevisionId": first.EffectiveRevisionID}, "")
	rejects("schema.table.document_source_changed")
}
