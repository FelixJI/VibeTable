package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/router"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/productcapabilities"
	contractsv2 "github.com/vibetable/vibetable/sidecar/internal/contracts/v2"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/metadata"
	"github.com/vibetable/vibetable/sidecar/internal/productrpc"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/workspacev2"
)

type contentRuntimeFixture struct {
	workspaceMutationReplayFixture
	record         *core.Record
	fileCall       func(int, string, any, string) any
	importDocument func(int, string) contractsv2.FileDocument
	call           func(string, map[string]any, string) productrpc.ResponseEnvelope
}

func newContentRuntimeFixture(t *testing.T) contentRuntimeFixture {
	t.Helper()
	f := newWorkspaceMutationReplayFixture(t)
	source, err := queryschema.New(f.pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	service := metadata.NewContentService(f.pb, source, f.runtime.ValidateDocumentLink)
	fileCall := func(sequence int, method string, params any, source string) any {
		t.Helper()
		op := fmt.Sprintf("bbbbbbbb-bbbb-4bbb-8bbb-%012d", sequence)
		raw, err := json.Marshal(params)
		if err != nil {
			t.Fatal(err)
		}
		ctx := t.Context()
		if source != "" {
			purpose := "file-import"
			if method == "fileHistory.upgrade" {
				purpose = "file-upgrade"
			}
			grant, err := json.Marshal(map[string]string{
				"grantId": "host-path-grant://cccccccc-cccc-4ccc-8ccc-cccccccccccc",
				"method":  method, "operationId": op, "purpose": purpose, "path": source,
			})
			if err != nil {
				t.Fatal(err)
			}
			ctx = workspacev2.WithPathGrantHeader(ctx, base64.RawURLEncoding.EncodeToString(grant))
		}
		request := fmt.Sprintf(`{"jsonrpc":"2.0","id":"file","method":%q,"wire":{"scope":"workspace","workspaceId":"11111111-1111-4111-8111-111111111111","sessionEpoch":7,"operationId":%q,"sequence":%d},"params":%s}`, method, op, sequence, raw)
		result := f.runtime.Dispatcher().DispatchEnvelope(ctx, []byte(request))
		if result.Error != nil {
			t.Fatalf("%s: %+v", method, result.Error)
		}
		return result.Result
	}
	fileSource := filepath.Join(t.TempDir(), "note.txt")
	if err := os.WriteFile(fileSource, []byte("linked content"), 0o600); err != nil {
		t.Fatal(err)
	}
	importDocument := func(sequence int, path string) contractsv2.FileDocument {
		t.Helper()
		result := fileCall(sequence, "fileHistory.import", map[string]any{"pathGrant": "host-path-grant://cccccccc-cccc-4ccc-8ccc-cccccccccccc", "relativePath": path, "mimeType": filehistory.SourceMediaType(path)}, fileSource)
		// The dispatcher can return either live DTOs or durable JSON receipts.
		raw, err := json.Marshal(result)
		if err != nil {
			t.Fatal(err)
		}
		var document contractsv2.FileDocument
		if err := json.Unmarshal(raw, &document); err != nil || document.EffectiveRevisionID == nil || document.DocumentID == "" {
			t.Fatalf("import %s: %s (%v)", path, raw, err)
		}
		return document
	}
	collection, err := f.pb.FindCollectionByNameOrId(f.definition.PhysicalName)
	if err != nil {
		t.Fatal(err)
	}
	record := core.NewRecord(collection)
	if err := f.pb.Save(record); err != nil {
		t.Fatal(err)
	}
	// Supply both real gates so selecting the background shortcut reproduces production's bug.
	registrations := []productrpc.Registration{}
	for _, descriptor := range productcapabilities.CurrentOwnerRPCDescriptors(productcapabilities.GoSidecar) {
		if strings.HasPrefix(descriptor.Method, "contentProfile.") || strings.HasPrefix(descriptor.Method, "recordDocumentLink.") || strings.HasPrefix(descriptor.Method, "materialGroup.") {
			registrations = append(registrations, contentMetadataRegistration(descriptor.Method, service, f.runtime.CoordinateBusinessWrite, f.runtime.CoordinateIdempotentBusinessWrite))
		} else {
			registrations = append(registrations, productrpc.Registration{Method: descriptor.Method, Scope: descriptor.Scope,
				ValidateParams: func(json.RawMessage) error { t.Fatal("unrelated validation"); return nil },
				Handler:        func(context.Context, json.RawMessage) (any, error) { t.Fatal("unrelated handler"); return nil, nil }})
		}
	}
	dispatcher, err := productrpc.New(productrpc.Identity{WorkspaceID: "11111111-1111-4111-8111-111111111111", SessionEpoch: 7, FenceEpoch: 3, ClaimID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}, registrations...)
	if err != nil {
		t.Fatal(err)
	}
	r := router.NewRouter(func(w http.ResponseWriter, req *http.Request) (*core.RequestEvent, router.EventCleanupFunc) {
		return &core.RequestEvent{Event: router.Event{Response: w, Request: req}}, nil
	})
	registerProductRoutes(r, dispatcher)
	mux, err := r.BuildMux()
	if err != nil {
		t.Fatal(err)
	}
	call := func(method string, params map[string]any, wire string) productrpc.ResponseEnvelope {
		raw, err := json.Marshal(params)
		if err != nil {
			t.Fatal(err)
		}
		return schemaProductRequestForMethod(t, mux, context.Background(), method, string(raw), wire)
	}
	return contentRuntimeFixture{f, record, fileCall, importDocument, call}
}

func TestContentProductRuntimeGateRestoresResultsAndRejectsChangedReplay(t *testing.T) {
	f := newContentRuntimeFixture(t)
	record, fileCall, importDocument, call := f.record, f.fileCall, f.importDocument, f.call
	original := importDocument(1, "original.txt")
	replacement := importDocument(2, "replacement.txt")
	body := createSchemaProductField(t, f.pb, f.request.TableID, v2.LogicalEditor, "Body", "content-runtime-body")
	title := f.definition.Snapshot.Fields[0].Identity.FieldID
	state := func() workspaceMutationReplayState {
		observed := f.state(t)
		for _, name := range []string{"vibetable_content_profiles", "vibetable_record_document_links", "vibetable_material_groups"} {
			records, err := f.pb.FindRecordsByFilter(name, "", "+id", 0, 0)
			if err != nil {
				t.Fatal(err)
			}
			observed.business[name] = string(previewJSON(t, records))
		}
		return observed
	}
	type savedCall struct {
		method string
		params map[string]any
		result json.RawMessage
	}
	saved := []savedCall{}
	check := func(method string, params map[string]any) string {
		original := call(method, params, schemaListWire)
		if original.Error != nil || string(original.Result) == "null" {
			t.Fatalf("%s first: %s %+v", method, original.Result, original.Error)
		}
		before := state()
		repeated := call(method, params, schemaListWire)
		if repeated.Error != nil || string(repeated.Result) != string(original.Result) {
			t.Errorf("%s replay: %s %+v; want %s", method, repeated.Result, repeated.Error, original.Result)
		}
		changed := map[string]any{}
		for key, value := range params {
			changed[key] = value
		}
		changed["expectedRevision"] = "changed-revision"
		conflict := call(method, changed, schemaListWire)
		if conflict.Error == nil || conflict.Error.Data["code"] != "content_model.idempotency_conflict" {
			t.Errorf("%s changed replay: %s %+v", method, conflict.Result, conflict.Error)
		}
		if !reflect.DeepEqual(before, state()) {
			t.Errorf("%s replay advanced revision, receipts or authority", method)
		}
		saved = append(saved, savedCall{method, params, original.Result})
		var snapshot struct{ Revision string }
		if err := json.Unmarshal(original.Result, &snapshot); err != nil {
			t.Fatal(err)
		}
		return snapshot.Revision
	}
	profile := map[string]any{"contractVersion": "1.0", "tableId": f.request.TableID, "titleFieldId": title, "bodyFieldId": body.FieldID, "summaryFieldId": nil, "searchableFieldIds": []string{title, body.FieldID}}
	profileRevision := check("contentProfile.commit", map[string]any{"profile": profile, "expectedRevision": nil, "idempotencyKey": "runtime-profile"})
	link := map[string]any{"contractVersion": "1.0", "linkId": "runtime-link", "tableId": f.request.TableID, "recordId": record.Id, "documentId": original.DocumentID, "role": "reference", "order": 1}
	revision := check("recordDocumentLink.commit", map[string]any{"link": link, "expectedRevision": nil, "idempotencyKey": "runtime-link"})
	const groupID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
	group := map[string]any{"contractVersion": "1.0", "groupId": groupID, "title": "Runtime", "pairConfirmed": false,
		"members": []map[string]any{{"documentId": original.DocumentID, "revisionId": original.EffectiveRevisionID, "purpose": "draft", "representative": false}}}
	groupRevision := check("materialGroup.commit", map[string]any{"group": group, "expectedRevision": nil, "idempotencyKey": "runtime-group"})
	lookup := map[string]any{"documentId": original.DocumentID, "offset": 0, "limit": 100}
	// Move the tracked file without changing the UUID; the link and revision
	// must remain the same, with no additional business receipts from lookup.
	initial := call("recordDocumentLink.listByDocument", lookup, schemaListWire)
	if initial.Error != nil || !strings.Contains(string(initial.Result), revision) {
		t.Fatalf("initial references = %s, %+v", initial.Result, initial.Error)
	}
	fileCall(3, "fileHistory.organize", map[string]any{"folder": "moved", "entries": []filehistory.MoveEntry{{DocumentID: original.DocumentID, ExpectedRevisionID: *original.EffectiveRevisionID, ExpectedPath: original.RelativePath}}}, "")
	beforeRead := state()
	moved := call("recordDocumentLink.listByDocument", lookup, schemaListWire)
	if moved.Error != nil || string(initial.Result) != string(moved.Result) || !reflect.DeepEqual(beforeRead, state()) {
		t.Fatalf("moved references = %s, %+v", moved.Result, moved.Error)
	}
	fileCall(4, "fileHistory.organize", map[string]any{
		"renameTo": "验收依据.一版.txt",
		"entries":  []filehistory.MoveEntry{{DocumentID: original.DocumentID, ExpectedRevisionID: *original.EffectiveRevisionID, ExpectedPath: "moved/" + original.RelativePath}},
	}, "")
	renamed := call("recordDocumentLink.listByDocument", lookup, schemaListWire)
	if renamed.Error != nil || string(renamed.Result) != string(initial.Result) {
		t.Fatalf("renaming changed business references: %+v", renamed)
	}
	sameName := importDocument(5, original.RelativePath)
	if sameName.DocumentID == original.DocumentID {
		t.Fatal("test requires a distinct UUID at the same path")
	}
	stillLinked := call("recordDocumentLink.listByDocument", lookup, schemaListWire)
	newIdentity := call("recordDocumentLink.listByDocument", map[string]any{"documentId": sameName.DocumentID, "offset": 0, "limit": 100}, schemaListWire)
	if stillLinked.Error != nil || string(stillLinked.Result) != string(initial.Result) || newIdentity.Error != nil || string(newIdentity.Result) != `{"items":[],"total":0}` {
		t.Fatalf("same-path import changed link identity: old=%+v new=%+v", stillLinked, newIdentity)
	}
	fileCall(6, "fileHistory.unlink", map[string]any{"documentId": original.DocumentID, "expectedEffectiveRevisionId": original.EffectiveRevisionID}, "")
	unavailable := call("recordDocumentLink.repair", map[string]any{"linkId": "runtime-link", "documentId": original.DocumentID, "expectedRevision": revision, "idempotencyKey": "runtime-unavailable"}, schemaListWire)
	if unavailable.Error == nil || unavailable.Error.Data["code"] != "record_document_link.document_missing" {
		t.Fatalf("tombstoned repair target: %+v", unavailable)
	}
	revision = check("recordDocumentLink.repair", map[string]any{"linkId": "runtime-link", "documentId": replacement.DocumentID, "expectedRevision": revision, "idempotencyKey": "runtime-repair"})
	if err := f.pb.Delete(record); err != nil {
		t.Fatal(err)
	}
	orphan := call("recordDocumentLink.listByDocument", map[string]any{"documentId": replacement.DocumentID, "offset": 0, "limit": 100}, schemaListWire)
	if orphan.Error != nil || !strings.Contains(string(orphan.Result), `"recordAvailable":false`) || !strings.Contains(string(orphan.Result), revision) {
		t.Fatalf("missing record lost link: %s %+v", orphan.Result, orphan.Error)
	}
	check("materialGroup.delete", map[string]any{"groupId": groupID, "expectedRevision": groupRevision, "idempotencyKey": "runtime-delete-group"})
	check("recordDocumentLink.delete", map[string]any{"linkId": "runtime-link", "expectedRevision": revision, "idempotencyKey": "runtime-delete-link"})
	check("contentProfile.delete", map[string]any{"tableId": f.request.TableID, "expectedRevision": profileRevision, "idempotencyKey": "runtime-delete-profile"})
	before := state()
	for _, item := range saved {
		result := call(item.method, item.params, schemaListWire)
		if result.Error != nil || string(result.Result) != string(item.result) {
			t.Errorf("after deletion %s replay: %s %+v", item.method, result.Result, result.Error)
		}
		stale := call(item.method, item.params, strings.Replace(schemaListWire, `"sessionEpoch":7`, `"sessionEpoch":6`, 1))
		if stale.Error == nil || stale.Error.Code != productrpc.CodeInvalidRequest {
			t.Errorf("%s stale scope accepted", item.method)
		}
	}
	if !reflect.DeepEqual(before, state()) {
		t.Error("post-delete replay changed authority")
	}
	if err := f.runtime.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	before = state()
	for _, item := range saved {
		result := call(item.method, item.params, schemaListWire)
		if result.Error == nil {
			t.Errorf("retired Runtime accepted %s replay: %s", item.method, result.Result)
		}
	}
	if !reflect.DeepEqual(before, state()) {
		t.Error("retired gate changed authority")
	}
}
