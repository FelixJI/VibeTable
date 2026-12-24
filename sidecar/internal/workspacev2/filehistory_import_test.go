package workspacev2

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
)

func TestExplicitImportRejectsUntrackedTargetAndReplaysReceipt(t *testing.T) {
	runtime, root := newPendingChangeRuntime(t)
	source := filepath.Join(t.TempDir(), "note.txt")
	content := []byte("same bytes")
	if err := os.WriteFile(source, content, 0600); err != nil {
		t.Fatal(err)
	}
	grantID := "host-path-grant://cccccccc-cccc-4ccc-8ccc-cccccccccccc"
	op := "bbbbbbbb-bbbb-4bbb-8bbb-000000000001"
	grant, err := json.Marshal(pathGrantEnvelope{GrantID: grantID, Method: "fileHistory.import", OperationID: op, Purpose: "file-import", Path: source})
	if err != nil {
		t.Fatal(err)
	}
	params, err := json.Marshal(importFileDocumentParams{PathGrant: grantID, RelativePath: "note.txt", MimeType: "text/plain"})
	if err != nil {
		t.Fatal(err)
	}
	request := requestJSON(t, 1, 7, "fileHistory.import", string(params))
	target := filepath.Join(root, "files", "note.txt")
	if err := os.WriteFile(target, content, 0600); err != nil {
		t.Fatal(err)
	}
	header := base64.RawURLEncoding.EncodeToString(grant)
	dispatch := func(raw []byte, authorization string) (string, []byte) {
		reply := runtime.Dispatcher().DispatchEnvelope(WithPathGrantHeader(t.Context(), authorization), raw)
		if reply.Error != nil {
			return reply.Error.Code, nil
		}
		body, err := json.Marshal(reply.Result)
		if err != nil {
			t.Fatal(err)
		}
		return "", body
	}
	if code, _ := dispatch(request, ""); code != "workspace.path_grant_required" {
		t.Fatalf("no receipt without authorization: %q", code)
	}
	if code, _ := dispatch(request, header); code != "filehistory.path_conflict" {
		t.Fatalf("existing target: %q", code)
	}
	if len(runtime.history.List()) != 0 {
		t.Fatal("untracked file adopted")
	}
	if actual, err := os.ReadFile(target); err != nil || !bytes.Equal(actual, content) {
		t.Fatal("existing file changed")
	}
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	second := bytes.Replace(request, []byte(`"sequence":1`), []byte(`"sequence":2`), 1)
	code, first := dispatch(second, header)
	if code != "" {
		t.Fatalf("import: %s", code)
	}
	if err := os.Remove(source); err != nil {
		t.Fatal(err)
	}
	repeat := bytes.Replace(request, []byte(`"sequence":1`), []byte(`"sequence":3`), 1)
	code, replayed := dispatch(repeat, "")
	var a, b map[string]any
	if code != "" || json.Unmarshal(first, &a) != nil || json.Unmarshal(replayed, &b) != nil || a["documentId"] == nil || a["documentId"] != b["documentId"] || len(runtime.history.List()) != 1 {
		t.Fatalf("replay %s: %s / %s", code, first, replayed)
	}
}

func TestOrganizeAndRenameRejectMixedTargetsBeforeChangingFiles(t *testing.T) {
	runtime, root := newPendingChangeRuntime(t)
	token, _ := runtime.coordinator.Current()
	saveEntry := func(id, name string) string {
		t.Helper()
		saved, err := runtime.history.Save(t.Context(), filehistory.SaveRequest{
			Token: token, DocumentID: id, Path: name, Kind: filehistory.RevisionFormal,
			Content: []byte("same bytes"), MimeType: "text/plain", CreatedBy: "test", DeviceID: testClaimID,
		})
		if err != nil {
			t.Fatal(err)
		}
		return `{"documentId":"` + id + `","expectedRevisionId":"` + saved.Revision.RevisionID + `","expectedPath":"` + name + `"}`
	}
	entry := saveEntry("22222222-2222-4222-8222-222222222222", "original.txt")
	other := saveEntry("33333333-3333-4333-8333-333333333333", "other.txt")
	before, topology := runtime.history.Head()
	for i, tc := range []struct{ method, params string }{
		{"organize", `{"folder":"reports","renameTo":"new.txt","entries":[{}]}`},
		{"organize", `{"folder":"reports","renameTo":null,"entries":[]}`},
		{"organize", `{"folder":null,"renameTo":"new.txt","entries":[` + entry + `]}`},
		{"organize", `{"renameTo":"new.txt","entries":[` + entry + `]}`},
		{"organize", `{"renameTo":"new.txt","entries":[]}`},
		{"organize", `{"renameTo":"new.txt","entries":[{},{}]}`},
		{"organize", `{"entries":[]}`},
		{"rename", `{"folder":null,"renameTo":"new.txt","entry":` + entry + `}`},
		{"rename", `{"folder":"reports","renameTo":"new.txt","entry":` + entry + `}`},
		{"rename", `{"renameTo":null,"entry":` + entry + `}`},
		{"rename", `{"renameTo":"new.txt","entries":[` + entry + `,` + entry + `]}`},
		{"rename", `{"renameTo":"new.txt","entry":null}`},
		{"rename", `{"renameTo":"redirect.txt","entry":` + entry + `,"Entry":` + other + `}`},
		{"rename", `{"renameTo":"first.txt","RenameTo":"second.txt","entry":` + entry + `}`},
		{"rename", `{"renameTo":"new.txt","entry":` + entry[:len(entry)-1] + `,"ExpectedPath":"original.txt"}}`},
		{"rename", `{"renameTo":"first.txt","renameTo":"second.txt","entry":` + entry + `}`},
	} {
		request := requestJSON(t, uint64(i+1), 7, "fileHistory."+tc.method, tc.params)
		reply := runtime.Dispatcher().DispatchEnvelope(t.Context(), request)
		if reply.Error == nil || reply.Error.Code != "file_history.request_invalid" {
			t.Errorf("expected invalid %s %s: %+v", tc.method, tc.params, reply)
		}
	}
	if after, current := runtime.history.Head(); after != before || current != topology || len(runtime.history.Folders()) != 0 {
		t.Error("a rejected request changed the workspace")
	}
	entries, err := os.ReadDir(filepath.Join(root, "files"))
	if err != nil || len(entries) != 2 || entries[0].Name() != "original.txt" || entries[1].Name() != "other.txt" {
		t.Fatalf("unexpected working files: %v, %v", entries, err)
	}
	// Rejected requests must leave the original revision and path usable.
	request := requestJSON(t, 100, 7, "fileHistory.rename", `{"renameTo":"accepted.txt","entry":`+entry+`}`)
	if reply := runtime.Dispatcher().DispatchEnvelope(t.Context(), request); reply.Error != nil {
		t.Fatalf("valid rename: %+v", reply.Error)
	}
	entries, err = os.ReadDir(filepath.Join(root, "files"))
	if err != nil || len(entries) != 2 || entries[0].Name() != "accepted.txt" || entries[1].Name() != "other.txt" {
		t.Fatalf("rename affected the wrong file: %v, %v", entries, err)
	}
}
