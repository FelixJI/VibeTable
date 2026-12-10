package app

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/pocketbase/pocketbase/apis"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/router"
	"github.com/vibetable/vibetable/sidecar/internal/attachments"
	"github.com/vibetable/vibetable/sidecar/internal/auth"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

func TestPluginSurfaceAttachmentStageHTTPWireBudgets(t *testing.T) {
	f := newFileListFixtureWithLimit(t, 1<<20)
	workspace := "11111111-1111-4111-8111-111111111111"
	source, err := queryschema.New(f.pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	input, _ := surfaceIOInstallation(t, f.pb, workspace, f.tableID, []string{"id", f.fieldID})
	ports := &pluginSurfaceIO{attachments: f.manager}
	kernel := mutation.New(f.pb, mutation.MetadataSchemaSource{}, mutation.WithAttachmentManager(f.manager))
	r := router.NewRouter(func(w http.ResponseWriter, req *http.Request) (*core.RequestEvent, router.EventCleanupFunc) {
		return &core.RequestEvent{Event: router.Event{Response: w, Request: req}}, nil
	})
	registerPluginSurfaceAPIRoutes(r, f.pb, source, kernel, workspace, 7, nil, ports)
	mux, err := r.BuildMux()
	if err != nil {
		t.Fatal(err)
	}
	send := func(method string, request any, padding int) *httptest.ResponseRecorder {
		t.Helper()
		input.Method = method
		input.Request, _ = json.Marshal(request)
		wire, marshalErr := json.Marshal(input)
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		if padding > 0 {
			if padding < len(wire) {
				t.Fatal("wire target below envelope size")
			}
			wire = append(wire, bytes.Repeat([]byte(" "), padding-len(wire))...)
		}
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest(http.MethodPost, pluginSurfaceAPIPath, bytes.NewReader(wire)))
		return response
	}
	for _, size := range []int{800 * 1024, 1 << 20, (1 << 20) + 1} {
		content := make([]byte, size)
		copy(content, f.content)
		handle := strings.Repeat("h", 8) + string(rune('a'+size%3))
		response := send("attachment.stage", map[string]any{"collection": f.tableID, "recordId": f.recordID, "fieldId": f.fieldID, "name": "synthetic.png", "base64": base64.StdEncoding.EncodeToString(content), "handle": handle, "fileGrantId": "host-file", "runId": "host-run"}, 0)
		if size <= 1<<20 {
			if response.Code != http.StatusOK {
				t.Errorf("legal decoded bytes=%d status=%d body=%s", size, response.Code, response.Body)
			}
		} else if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "plugin_file_limit") {
			t.Errorf("oversize decoded bytes admitted: status=%d body=%s", response.Code, response.Body)
		}
	}
	originalInstallation := input.InstallationID
	input.InstallationID = "foreign-installation"
	denied := send("attachment.stage", map[string]any{"collection": f.tableID, "recordId": f.recordID, "fieldId": f.fieldID, "name": "denied.png", "base64": base64.StdEncoding.EncodeToString(make([]byte, 1<<20)), "handle": "denied-stage", "fileGrantId": "host-file", "runId": "host-run"}, 0)
	if denied.Code != http.StatusConflict || !strings.Contains(denied.Body.String(), "plugin_cursor_stale") {
		t.Fatalf("large stage bypassed identity: %d %s", denied.Code, denied.Body)
	}
	input.InstallationID = originalInstallation
	for _, method := range []string{"file.authorize", "attachment.stage", "not-a-method"} {
		padding := (1 << 20) + 1
		if method == "attachment.stage" {
			padding = (2 << 20) + 1
		}
		response := send(method, map[string]any{"operation": "pickRead"}, padding)
		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "plugin_capability_invalid") {
			t.Errorf("wire limit bypassed by %s: status=%d body=%s", method, response.Code, response.Body)
		}
	}
	response := send("attachment.stage", map[string]any{"collection": f.tableID, "recordId": f.recordID, "fieldId": f.fieldID, "name": "boundary.png", "base64": base64.StdEncoding.EncodeToString(f.content), "handle": "wire-boundary", "fileGrantId": "host-file", "runId": "host-run"}, 2<<20)
	if response.Code != http.StatusOK {
		t.Fatalf("exact stage wire boundary: %d %s", response.Code, response.Body)
	}
	response = send("file.authorize", map[string]any{"operation": "pickRead"}, 1<<20)
	if response.Code != http.StatusOK {
		t.Fatalf("ordinary legal request failed: %d %s", response.Code, response.Body)
	}
}

func TestPluginSurfaceAttachmentWireBudgetMatchesContract(t *testing.T) {
	raw, err := os.ReadFile("../../../contracts/plugin-surface-api.v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var contract struct {
		Limits map[string]int `json:"limits"`
	}
	if err = json.Unmarshal(raw, &contract); err != nil {
		t.Fatal(err)
	}
	if contract.Limits["attachmentStageRequestBytes"] != pluginSurfaceAttachmentStageRequestBytes || contract.Limits["messageBytes"] != maxMutationRequestBytes || contract.Limits["fileBytes"] != 1<<20 {
		t.Fatalf("attachment encoded/decoded or ordinary budget drift: %+v", contract.Limits)
	}
}

func TestPluginSurfaceStableAttachmentBlocksAndSessionBoundary(t *testing.T) {
	const workspace = "11111111-1111-4111-8111-111111111111"
	const size = 1 << 20
	const blockSize = 256 << 10
	f := newFileListFixtureWithLimit(t, size)
	original := f.content
	f.content = bytes.Repeat([]byte{17}, size)
	copy(f.content, original)
	for i := 1; i < size/blockSize; i++ {
		f.content[i*blockSize] = byte(i)
	}
	f.upload(t)
	input, store := surfaceIOInstallation(t, f.pb, workspace, f.tableID, []string{"id"}, "read")
	source, err := queryschema.New(f.pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	ports := &pluginSurfaceIO{attachments: f.manager}
	kernel := mutation.New(f.pb, mutation.MetadataSchemaSource{}, mutation.WithAttachmentManager(f.manager))
	r, err := apis.NewRouter(f.pb)
	if err != nil {
		t.Fatal(err)
	}
	session, key, err := auth.Generate()
	if err != nil {
		t.Fatal(err)
	}
	bindVibetableSessionAuth(r, session)
	registerAttachmentRoutes(r, f.manager)
	registerPluginSurfaceAPIRoutes(r, f.pb, source, kernel, workspace, input.SessionEpoch, nil, ports)
	mux, err := r.BuildMux()
	if err != nil {
		t.Fatal(err)
	}
	post := func(input pluginSurfaceAPIRequest, credential, method string, request any) *httptest.ResponseRecorder {
		t.Helper()
		input.Method = method
		input.Request, _ = json.Marshal(request)
		body, _ := json.Marshal(input)
		req := httptest.NewRequest(http.MethodPost, pluginSurfaceAPIPath, bytes.NewReader(body))
		req.Header.Set(auth.HeaderName, credential)
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, req)
		return response
	}
	listParams := map[string]any{"collection": f.tableID, "recordId": f.recordID, "fieldId": f.fieldID}
	response := post(input, key, "attachment.list", listParams)
	var listed struct {
		Items []struct {
			ID string `json:"attachmentId"`
		} `json:"items"`
	}
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &listed) != nil || len(listed.Items) != 1 {
		t.Fatalf("list returned %d %s", response.Code, response.Body)
	}
	id := listed.Items[0].ID
	ref, err := attachments.ParseReference(id, workspace)
	if err != nil {
		t.Fatal(err)
	}
	schema, err := schemaexecution.Describe(t.Context(), f.pb, f.tableID)
	if err != nil {
		t.Fatal(err)
	}
	paths := []string{
		"/api/vibetable/v1/attachments/download?attachmentId=" + id,
		"/api/files/" + schema.CollectionID + "/" + f.recordID + "/" + ref.StoredName,
	}
	for _, credential := range []string{"", "wrong-session"} {
		for _, path := range paths {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			req.Header.Set(auth.HeaderName, credential)
			response := httptest.NewRecorder()
			mux.ServeHTTP(response, req)
			if response.Code != http.StatusUnauthorized {
				t.Fatalf("unauthenticated file route %s returned %d", path, response.Code)
			}
		}
	}
	for _, path := range paths {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set(auth.HeaderName, key)
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, req)
		if response.Code != http.StatusOK || !bytes.Equal(response.Body.Bytes(), f.content) {
			t.Fatalf("authenticated file route %s returned %d (%d bytes)", path, response.Code, response.Body.Len())
		}
	}
	read := func(input pluginSurfaceAPIRequest, reference string, offset int) *httptest.ResponseRecorder {
		return post(input, key, "attachment.read", map[string]any{"attachmentId": reference, "offset": offset})
	}
	for offset := 0; offset < size; offset += blockSize {
		response := read(input, id, offset)
		var block struct {
			Base64 string
			EOF    bool
		}
		if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &block) != nil {
			t.Fatalf("block %d returned %d %s", offset, response.Code, response.Body)
		}
		content, err := base64.StdEncoding.DecodeString(block.Base64)
		if err != nil || !bytes.Equal(content, f.content[offset:offset+blockSize]) || block.EOF != (offset+blockSize == size) {
			t.Fatalf("wrong block bytes or EOF at %d: len=%d eof=%v err=%v", offset, len(content), block.EOF, err)
		}
	}
	again := post(input, key, "attachment.list", listParams)
	listed.Items = nil
	if again.Code != http.StatusOK || json.Unmarshal(again.Body.Bytes(), &listed) != nil || len(listed.Items) != 1 || listed.Items[0].ID != id {
		t.Fatalf("repeated list changed the stable attachment reference: %d %s", again.Code, again.Body)
	}

	for _, change := range []func(*attachments.Reference){
		func(ref *attachments.Reference) { ref.Workspace = "22222222-2222-4222-8222-222222222222" },
		func(ref *attachments.Reference) { ref.TableID = "vibetable_tables" },
		func(ref *attachments.Reference) { ref.RecordID = "anotherrecord01" },
		func(ref *attachments.Reference) { ref.FieldID = "another-field" },
		func(ref *attachments.Reference) { ref.StoredName = "../outside.png" },
		func(ref *attachments.Reference) { ref.Version = "another-version" },
	} {
		tampered := ref
		change(&tampered)
		if response := read(input, tampered.Encode(), blockSize); response.Code != http.StatusConflict || bytes.Contains(response.Body.Bytes(), []byte(`"base64"`)) {
			t.Fatalf("invalid reference returned %d %s", response.Code, response.Body)
		}
	}
	if response := read(input, "33333333-3333-4333-8333-333333333333", blockSize); response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "plugin_file_denied") {
		t.Fatalf("retired alias returned %d %s", response.Code, response.Body)
	}

	// A valid reference to one slot cannot authorize removal from a different slot.
	for _, mutationSlot := range [][2]string{{"anotherrecord01", f.fieldID}, {f.recordID, "another-field"}} {
		response := post(input, key, "mutation.preview", map[string]any{
			"contract": "vibetable.surface-mutation-plan.v1", "collection": f.tableID, "schemaRevision": schema.Snapshot.SchemaRevision,
			"operations": []any{map[string]any{"kind": "setAttachments", "primaryKey": mutationSlot[0], "fieldId": mutationSlot[1], "expectedDigest": "guard", "removeAttachmentIds": []string{id}}},
		})
		if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "plugin_file_denied") {
			t.Fatalf("cross-slot removal returned %d %s", response.Code, response.Body)
		}
	}

	replacement := bytes.Clone(f.content)
	replacement[blockSize]++
	if err := f.manager.Stage("replacement-blocks", "replacement.png", replacement); err != nil {
		t.Fatal(err)
	}
	_, err = kernel.Apply(t.Context(), mutation.Request{
		ContractVersion: "2.0", RequestID: "replace-blocks", IdempotencyKey: "replace-blocks", TableID: f.tableID,
		SchemaRevision: schema.Snapshot.SchemaRevision, Actor: mutation.Actor{Type: "user", ID: "test"},
		Operations: []mutation.Operation{{Kind: mutation.OperationSetAttachments, RecordID: &f.recordID, FieldID: f.fieldID, RemoveStoredNames: []string{ref.StoredName}, UploadHandles: []string{"replacement-blocks"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if response := read(input, id, blockSize); response.Code != http.StatusConflict || bytes.Contains(response.Body.Bytes(), []byte(`"base64"`)) {
		t.Fatalf("old file version streamed replacement bytes: %d %s", response.Code, response.Body)
	}
	refs, err := f.manager.RefsByID(t.Context(), f.pb, f.tableID, f.recordID, f.fieldID)
	if err != nil || len(refs) != 1 || refs[0].AttachmentID == id {
		t.Fatalf("replacement did not get a new reference: %v %v", refs, err)
	}
	newID := refs[0].AttachmentID
	if response := read(input, newID, blockSize); response.Code != http.StatusOK {
		t.Fatalf("replacement reference returned %d %s", response.Code, response.Body)
	}
	stale := input
	stale.SessionEpoch--
	if response := read(stale, newID, blockSize); response.Code != http.StatusBadRequest {
		t.Fatalf("stale epoch read bytes: %d", response.Code)
	}
	stale = input
	stale.InstallationID = "stale-installation"
	if response := read(stale, newID, blockSize); response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "plugin_cursor_stale") {
		t.Fatalf("stale installation read bytes: %d %s", response.Code, response.Body)
	}
	if _, err := store.SetEnabled(t.Context(), input.ProjectKey, input.PluginID, false); err != nil {
		t.Fatal(err)
	}
	if response := read(input, newID, blockSize); response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "plugin_read_denied") {
		t.Fatalf("disabled installation read bytes: %d %s", response.Code, response.Body)
	}
}
