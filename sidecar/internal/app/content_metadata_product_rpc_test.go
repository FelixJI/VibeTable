package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/router"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/metadata"
	"github.com/vibetable/vibetable/sidecar/internal/productrpc"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaapi"
	"github.com/vibetable/vibetable/sidecar/internal/schemacore"
)

func TestContentProductHTTPUsesRealSchemaAndPreservesScopeErrorsAndReplay(t *testing.T) {
	pb := schemaProductStore(t)
	mux := schemaProductMux(t, pb)
	ctx := context.Background()
	lifecycle, err := schemacore.NewTableLifecycle(pb)
	if err != nil {
		t.Fatal(err)
	}
	table, err := lifecycle.Create(ctx, v2.TableCreateIntent{DisplayName: "内容", OperationID: "content-table", Actor: v2.Actor{ID: "local-user", Kind: "user"}})
	if err != nil {
		t.Fatal(err)
	}
	title := createSchemaProductField(t, pb, table.TableID, v2.LogicalText, "标题", "content-title")
	body := createSchemaProductField(t, pb, table.TableID, v2.LogicalEditor, "正文", "content-body")
	profile := map[string]any{"contractVersion": "1.0", "tableId": table.TableID, "titleFieldId": title.FieldID, "bodyFieldId": body.FieldID, "summaryFieldId": nil, "searchableFieldIds": []string{title.FieldID, body.FieldID}}
	call := func(method string, params any, wire string) productrpc.ResponseEnvelope {
		raw, _ := json.Marshal(params)
		return schemaProductRequestForMethod(t, mux, ctx, method, string(raw), wire)
	}
	profile["summaryFieldId"] = ""
	emptyPath := call("contentProfile.commit", map[string]any{"profile": profile, "expectedRevision": nil, "idempotencyKey": "invalid-summary"}, schemaListWire)
	if emptyPath.Error == nil || emptyPath.Error.Code != productrpc.CodeContentModel || emptyPath.Error.Data["code"] != "content_profile.field_missing" || emptyPath.Error.Data["path"] != "" || len(emptyPath.Error.Data) != 4 {
		t.Fatalf("empty field path=%+v", emptyPath.Error)
	}
	profile["summaryFieldId"] = nil
	commit := map[string]any{"profile": profile, "expectedRevision": nil, "idempotencyKey": "profile-create"}
	saved := call("contentProfile.commit", commit, schemaListWire)
	if saved.Error != nil {
		t.Fatalf("commit=%+v", saved.Error)
	}
	loaded := call("contentProfile.load", map[string]any{"tableId": table.TableID}, schemaListWire)
	if string(saved.Result) != string(loaded.Result) {
		t.Fatalf("load=%s saved=%s", loaded.Result, saved.Result)
	}
	replay := call("contentProfile.commit", commit, schemaListWire)
	if replay.Error != nil || string(saved.Result) != string(replay.Result) {
		t.Fatalf("replay=%s %+v", replay.Result, replay.Error)
	}
	missing := call("contentProfile.load", map[string]any{"tableId": "missing"}, schemaListWire)
	if missing.Error == nil || missing.Error.Code != productrpc.CodeContentModel || missing.Error.Data["code"] != "content_profile.not_found" || len(missing.Error.Data) != 3 {
		t.Fatalf("content error=%+v", missing.Error)
	}
	foreign := strings.Replace(schemaListWire, `"sessionEpoch":7`, `"sessionEpoch":6`, 1)
	stale := call("contentProfile.commit", commit, foreign)
	if stale.Error == nil || stale.Error.Code != productrpc.CodeInvalidRequest {
		t.Fatalf("stale=%+v", stale)
	}
	invalid := call("recordDocumentLink.list", map[string]any{"tableId": table.TableID, "recordId": "x", "extra": true}, schemaListWire)
	if invalid.Error == nil || invalid.Error.Code != productrpc.CodeInvalidParams {
		t.Fatalf("invalid DTO=%+v", invalid)
	}
	definition, err := schemaapi.New(pb).Describe(ctx, table.TableID)
	if err != nil {
		t.Fatal(err)
	}
	collection, err := pb.FindCollectionByNameOrId(definition.PhysicalName)
	if err != nil {
		t.Fatal(err)
	}
	record := core.NewRecord(collection)
	if err := pb.Save(record); err != nil {
		t.Fatal(err)
	}
	link := map[string]any{"contractVersion": "1.0", "linkId": "link-1", "tableId": table.TableID, "recordId": record.Id, "documentId": "22222222-2222-4222-8222-222222222222", "role": "reference", "order": 1}
	linked := call("recordDocumentLink.commit", map[string]any{"link": link, "expectedRevision": nil, "idempotencyKey": "link-create"}, schemaListWire)
	if linked.Error != nil {
		t.Fatalf("link=%+v", linked.Error)
	}
	var snapshot struct{ Revision string }
	if err := json.Unmarshal(linked.Result, &snapshot); err != nil {
		t.Fatal(err)
	}
	repair := map[string]any{"linkId": "link-1", "documentId": "33333333-3333-4333-8333-333333333333", "expectedRevision": snapshot.Revision, "idempotencyKey": "repair"}
	fixed := call("recordDocumentLink.repair", repair, schemaListWire)
	if fixed.Error != nil {
		t.Fatalf("repair=%+v", fixed.Error)
	}
	if err := json.Unmarshal(fixed.Result, &snapshot); err != nil {
		t.Fatal(err)
	}
	listed := call("recordDocumentLink.list", map[string]any{"tableId": table.TableID, "recordId": record.Id}, schemaListWire)
	if listed.Error != nil || !strings.Contains(string(listed.Result), "33333333-3333-4333-8333-333333333333") {
		t.Fatalf("list=%s %+v", listed.Result, listed.Error)
	}
	deletion := map[string]any{"linkId": "link-1", "expectedRevision": snapshot.Revision, "idempotencyKey": "delete-link"}
	for range 2 {
		deleted := call("recordDocumentLink.delete", deletion, schemaListWire)
		if deleted.Error != nil {
			t.Fatalf("delete/replay=%+v", deleted.Error)
		}
	}
	if err := json.Unmarshal(saved.Result, &snapshot); err != nil {
		t.Fatal(err)
	}
	deletedProfile := call("contentProfile.delete", map[string]any{"tableId": table.TableID, "expectedRevision": snapshot.Revision, "idempotencyKey": "delete-profile"}, schemaListWire)
	if deletedProfile.Error != nil {
		t.Fatalf("profile delete=%+v", deletedProfile.Error)
	}
}

func TestContentLinksByDocumentProductContract(t *testing.T) {
	pb := schemaProductStore(t)
	mux := schemaProductMux(t, pb)
	ctx := t.Context()
	call := func(params, wire string) productrpc.ResponseEnvelope {
		return schemaProductRequestForMethod(t, mux, ctx, "recordDocumentLink.listByDocument", params, wire)
	}
	for _, params := range []string{
		`{"offset":0,"limit":1}`, `{"documentId":"d","limit":1}`, `{"documentId":"d","offset":0}`,
		`{"documentId":"d","offset":null,"limit":1}`, `{"documentId":"d","offset":-1,"limit":1}`, `{"documentId":"d","offset":2147483648,"limit":1}`, `{"documentId":"d","offset":0,"limit":1.5}`,
		`{"documentId":"d","offset":0,"limit":0}`, `{"documentId":"d","offset":0,"limit":101}`, `{"documentId":"d","offset":0,"limit":true}`,
		`{"document_id":"d","offset":0,"limit":1}`, `{"documentId":"d","offset":"0","limit":1}`, `{"documentId":"d","offset":0,"limit":1,"extra":null}`,
	} {
		result := call(params, schemaListWire)
		if result.Error == nil || result.Error.Code != productrpc.CodeInvalidParams {
			t.Fatalf("params %s = %+v", params, result)
		}
	}
	const valid = `{"documentId":"22222222-2222-4222-8222-222222222222","offset":0,"limit":100}`
	foreign := strings.Replace(schemaListWire, "11111111-1111-4111-8111-111111111111", "55555555-5555-4555-8555-555555555555", 1)
	if result := call(valid, foreign); result.Error == nil || result.Error.Code != productrpc.CodeInvalidRequest {
		t.Fatalf("cross-workspace response = %+v", result)
	}
	for _, params := range []string{valid, `{"documentId":"d","offset":2147483647,"limit":1}`} {
		result := call(params, schemaListWire)
		if result.Error != nil || string(result.Result) != `{"items":[],"total":0}` {
			t.Fatalf("empty response = %s %+v", result.Result, result.Error)
		}
	}
	payload := json.RawMessage(`{"contractVersion":"1.0","linkId":"orphan","tableId":"deleted-table","recordId":"record","documentId":"22222222-2222-4222-8222-222222222222","role":"source","order":1}`)
	if _, err := metadata.New(pb).Upsert(ctx, metadata.UpsertRequest{Namespace: metadata.NamespaceRecordDocumentLinks, LogicalID: "orphan", Payload: payload, IdempotencyKey: "seed-orphan"}); err != nil {
		t.Fatal(err)
	}
	result := call(valid, schemaListWire)
	var page workbench.RecordDocumentLinkByDocumentResult
	if result.Error != nil || json.Unmarshal(result.Result, &page) != nil || page.Total != 1 || len(page.Items) != 1 || page.Items[0].RecordAvailable || page.Items[0].Revision == "" || !strings.Contains(string(result.Result), `"recordAvailable":false`) {
		t.Fatalf("missing record response = %s %+v", result.Result, result.Error)
	}
	invalidStored := json.RawMessage(strings.ReplaceAll(string(payload), `"role":"source"`, `"role":"not-a-role"`))
	if _, err := metadata.New(pb).Upsert(ctx, metadata.UpsertRequest{Namespace: metadata.NamespaceRecordDocumentLinks, LogicalID: "invalid", Payload: invalidStored, IdempotencyKey: "seed-invalid"}); err != nil {
		t.Fatal(err)
	}
	result = call(valid, schemaListWire)
	if result.Error == nil || result.Error.Code != productrpc.CodeContentModel || result.Error.Data["code"] != "content_model.storage_invalid" {
		t.Fatalf("stored-data error = %+v", result.Error)
	}
}

func TestContentProductWriteGateReceivesCallerKeyAndCancellation(t *testing.T) {
	called := false
	gate := func(ctx context.Context, kind, key string, apply func(context.Context) error) error {
		called = true
		if kind != "metadata.content_profiles.upsert" || key != "same-request" {
			t.Fatalf("gate %s %s", kind, key)
		}
		canceled, cancel := context.WithCancel(ctx)
		cancel()
		return apply(canceled)
	}
	// A nil store proves cancellation is checked before any transaction.
	registration := contentMetadataRegistration("contentProfile.commit", metadata.NewContentService(nil, nil, nil), gate)
	raw := json.RawMessage(`{"profile":{"contractVersion":"1.0","tableId":"t","titleFieldId":"a","bodyFieldId":"b","summaryFieldId":null,"searchableFieldIds":["a"]},"expectedRevision":null,"idempotencyKey":"same-request"}`)
	_, err := registration.Handler(context.Background(), raw)
	if !called || !errors.Is(err, context.Canceled) {
		t.Fatalf("gate called=%v err=%v", called, err)
	}
}

func TestGenericContentWritesAreRetiredWhileMetadataReadsRemain(t *testing.T) {
	pb := schemaProductStore(t)
	r := router.NewRouter(func(w http.ResponseWriter, req *http.Request) (*core.RequestEvent, router.EventCleanupFunc) {
		return &core.RequestEvent{Event: router.Event{Response: w, Request: req}}, nil
	})
	registerMetadataRoutes(r, metadata.New(pb))
	mux, err := r.BuildMux()
	if err != nil {
		t.Fatal(err)
	}
	for _, namespace := range []string{"content_profiles", "record_document_links", "material_groups"} {
		for _, operation := range []string{"upsert", "delete"} {
			path := "/api/vibetable/v1/metadata/" + namespace + "/" + operation
			if workspaceV2RequestAllowed(http.MethodPost, path) {
				t.Fatalf("content mutation %s allowed by workspace boundary", path)
			}
			response := httptest.NewRecorder()
			mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{}`)))
			if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "metadata.namespace.invalid") {
				t.Fatalf("generic %s/%s=%d %s", namespace, operation, response.Code, response.Body)
			}
		}
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/vibetable/v1/metadata/"+namespace, nil))
		if response.Code != http.StatusOK {
			t.Fatalf("read=%d", response.Code)
		}
	}
}

func withUnrelatedContent(t *testing.T, registrations ...productrpc.Registration) []productrpc.Registration {
	t.Helper()
	return append([]productrpc.Registration{
		unrelatedContentRegistration(t, "contentProfile.commit"),
		unrelatedContentRegistration(t, "contentProfile.delete"),
		unrelatedContentRegistration(t, "contentProfile.load"),
		unrelatedContentRegistration(t, "materialGroup.commit"),
		unrelatedContentRegistration(t, "materialGroup.delete"),
		unrelatedContentRegistration(t, "materialGroup.listByDocument"),
		unrelatedContentRegistration(t, "recordDocumentLink.commit"),
		unrelatedContentRegistration(t, "recordDocumentLink.delete"),
		unrelatedContentRegistration(t, "recordDocumentLink.list"),
		unrelatedContentRegistration(t, "recordDocumentLink.listByDocument"),
		unrelatedContentRegistration(t, "recordDocumentLink.repair"),
		unrelatedContentRegistration(t, "recordDocumentLink.previewMatches"),
		unrelatedContentRegistration(t, "recordDocumentLink.applyMatches"),
	}, registrations...)
}

func unrelatedContentRegistration(t *testing.T, method string) productrpc.Registration {
	t.Helper()
	registration := contentMetadataRegistration(method, nil)
	registration.ValidateParams = func(json.RawMessage) error {
		t.Fatal("unrelated content validation must not run: " + method)
		return nil
	}
	registration.Handler = func(context.Context, json.RawMessage) (any, error) {
		t.Fatal("unrelated content handler must not run: " + method)
		return nil, nil
	}
	return registration
}
