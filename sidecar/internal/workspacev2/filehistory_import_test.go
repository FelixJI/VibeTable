package workspacev2

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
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

func TestOrganizeRejectsAmbiguousRenameBeforeChangingFiles(t *testing.T) {
	runtime, _ := newPendingChangeRuntime(t)
	for i, params := range []string{
		`{"folder":"reports","renameTo":"new.txt","entries":[{}]}`,
		`{"renameTo":"new.txt","entries":[]}`,
		`{"renameTo":"new.txt","entries":[{},{}]}`,
		`{"entries":[]}`,
	} {
		request := requestJSON(t, uint64(i+1), 7, "fileHistory.organize", params)
		reply := runtime.Dispatcher().DispatchEnvelope(t.Context(), request)
		if reply.Error == nil || reply.Error.Code != "file_history.request_invalid" {
			t.Errorf("accepted ambiguous organization %s: %+v", params, reply)
		}
	}
	if len(runtime.history.Folders()) != 0 || len(runtime.history.List()) != 0 {
		t.Fatal("a rejected request changed the workspace")
	}
}
