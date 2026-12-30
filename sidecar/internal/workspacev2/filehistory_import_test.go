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

func TestCreateFoldersUsesTheReviewedNamesAndReplaysOneReceipt(t *testing.T) {
	runtime, root := newPendingChangeRuntime(t)
	dispatch := func(seq uint64, method, params string) (string, []byte) {
		t.Helper()
		reply := runtime.Dispatcher().DispatchEnvelope(t.Context(), requestJSON(t, seq, 7, method, params))
		if reply.Error != nil {
			return reply.Error.Code, nil
		}
		data, err := json.Marshal(reply.Result)
		if err != nil {
			t.Fatal(err)
		}
		return "", data
	}
	preview := "fileHistory.previewFolders"
	create := "fileHistory.createFolders"
	body := `{"folder":"","names":["001","002","合同"]}`
	code, raw := dispatch(1, preview, body)
	var plan filehistory.FolderPreview
	if code != "" || json.Unmarshal(raw, &plan) != nil || len(plan.Targets) != 3 || plan.PreviewID == "" || plan.MissingParent {
		t.Fatalf("preview: %s %s", code, raw)
	}
	for i, params := range []string{`{"names":["x"]}`, `{"folder":"","Names":["x"]}`, `{"folder":"","names":null}`, `{"folder":"","names":["x"],"names":["y"]}`} {
		if code, _ := dispatch(uint64(i+2), preview, params); code != "file_history.request_invalid" {
			t.Errorf("invalid preview %s: %s", params, code)
		}
	}
	if code, _ := dispatch(6, create, body); code != "file_history.request_invalid" {
		t.Fatalf("unreviewed: %s", code)
	}
	if children, err := os.ReadDir(filepath.Join(root, "files")); err != nil || len(children) != 0 {
		t.Fatalf("preview wrote directories: %v %v", children, err)
	}
	before, version := runtime.history.Head()
	confirmed := body[:len(body)-1] + `,"previewId":"` + plan.PreviewID + `"}`
	request := requestJSON(t, 7, 7, create, confirmed)
	for i, wire := range [][]byte{request, bytes.Replace(request, []byte(`"sequence":7`), []byte(`"sequence":8`), 1)} {
		reply := runtime.Dispatcher().DispatchEnvelope(t.Context(), wire)
		data, err := json.Marshal(reply.Result)
		if reply.Error != nil || err != nil || string(data) != `{"count":3}` {
			t.Fatalf("receipt %d: %+v %s", i, reply.Error, data)
		}
	}
	if after, n := runtime.history.Head(); n != version+1 || before == after {
		t.Fatal("expected exactly one history entry")
	}
	if code, _ := dispatch(9, create, confirmed); code != "filehistory.path_stale" {
		t.Fatalf("fresh request reused prior approval: %s", code)
	}
	for _, name := range []string{"001", "002", "合同"} {
		if info, err := os.Stat(filepath.Join(root, "files", name)); err != nil || !info.IsDir() {
			t.Fatalf("missing %s: %v", name, err)
		}
	}
}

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

func TestOrganizeResolvesSameNamesInOnePublication(t *testing.T) {
	runtime, root := newPendingChangeRuntime(t)
	token, _ := runtime.coordinator.Current()
	save := func(id, source, content string) filehistory.MoveEntry {
		t.Helper()
		saved, err := runtime.history.Save(t.Context(), filehistory.SaveRequest{
			Token: token, DocumentID: id, Path: source, Kind: filehistory.RevisionFormal,
			Content: []byte(content), MimeType: "text/plain", CreatedBy: "test", DeviceID: testClaimID,
		})
		if err != nil {
			t.Fatal(err)
		}
		return filehistory.MoveEntry{DocumentID: id, ExpectedRevisionID: saved.Revision.RevisionID, ExpectedPath: source}
	}
	east := save("22222222-2222-4222-8222-222222222222", "east/notes.txt", "east")
	west := save("33333333-3333-4333-8333-333333333333", "west/notes.txt", "west")
	westJSON, err := json.Marshal(west)
	if err != nil {
		t.Fatal(err)
	}
	eastJSON, err := json.Marshal(east)
	if err != nil {
		t.Fatal(err)
	}
	request := func(seq uint64, name string) string {
		t.Helper()
		params := `{"folder":"archive","entries":[` + string(eastJSON) + "," + string(westJSON[:len(westJSON)-1]) + `,"targetName":` + name + `}]}`
		reply := runtime.Dispatcher().DispatchEnvelope(t.Context(), requestJSON(t, seq, 7, "fileHistory.organize", params))
		if reply.Error != nil {
			return reply.Error.Code
		}
		return ""
	}
	checkFile := func(source, expected string) {
		t.Helper()
		got, err := os.ReadFile(filepath.Join(root, "files", source))
		if err != nil || string(got) != expected {
			t.Fatalf("contents of %s: %q %v", source, got, err)
		}
	}
	before, topology := runtime.history.Head()
	preview := `{"folder":"archive","entries":[` + string(eastJSON) + "," + string(westJSON) + `]}`
	reply := runtime.Dispatcher().DispatchEnvelope(t.Context(), requestJSON(t, 1, 7, "fileHistory.previewMoves", preview))
	body, err := json.Marshal(reply.Result)
	var plan struct {
		Targets []struct {
			DocumentID string `json:"documentId"`
			Duplicate  bool   `json:"duplicate"`
			Occupied   bool   `json:"occupied"`
		} `json:"targets"`
	}
	if reply.Error != nil || err != nil || json.Unmarshal(body, &plan) != nil || len(plan.Targets) != 2 ||
		!plan.Targets[0].Duplicate || !plan.Targets[1].Duplicate || plan.Targets[0].Occupied || plan.Targets[1].Occupied ||
		plan.Targets[0].DocumentID != east.DocumentID || plan.Targets[1].DocumentID != west.DocumentID {
		t.Fatalf("missing same-name conflicts: %s, %+v", body, reply.Error)
	}
	if _, err := os.Stat(filepath.Join(root, "files", "archive")); !os.IsNotExist(err) {
		t.Fatalf("preview created destination: %v", err)
	}
	for i, value := range []string{`null`, `""`, `42`, `"ok.txt","targetName":"other.txt"`, `"ok.txt","TargetName":"other.txt"`} {
		if code := request(uint64(2+i), value); code != "file_history.request_invalid" {
			t.Errorf("malformed target %s: %s", value, code)
		}
	}
	for i, tc := range []struct{ name, code string }{
		{`"../escape.txt"`, "filehistory.path_invalid"},
		{`"notes.pdf"`, "filehistory.path_invalid"},
		{`"CON.txt"`, "filehistory.path_invalid"},
		{`"NOTES.txt"`, "filehistory.path_conflict"},
	} {
		if code := request(uint64(21+i), tc.name); code != tc.code {
			t.Errorf("target %s: got %s want %s", tc.name, code, tc.code)
		}
	}
	if head, revision := runtime.history.Head(); head != before || revision != topology {
		t.Fatal("rejected batch changed history")
	}
	checkFile(east.ExpectedPath, "east")
	checkFile(west.ExpectedPath, "west")
	if code := request(50, `"west.txt"`); code != "" {
		t.Fatalf("corrected move: %s", code)
	}
	if _, revision := runtime.history.Head(); revision != topology+1 {
		t.Fatalf("expected one publication, got %d -> %d", topology, revision)
	}
	for _, tc := range []struct {
		entry         filehistory.MoveEntry
		path, content string
	}{
		{east, "archive/notes.txt", "east"},
		{west, "archive/west.txt", "west"},
	} {
		checkFile(tc.path, tc.content)
		doc, err := runtime.history.Inspect(tc.entry.DocumentID)
		if err != nil || doc.RelativePath != tc.path || doc.EffectiveRevisionID != tc.entry.ExpectedRevisionID || len(doc.Revisions) != 1 {
			t.Fatalf("changed identity: %+v %v", doc, err)
		}
		if _, err := os.Stat(filepath.Join(root, "files", tc.entry.ExpectedPath)); !os.IsNotExist(err) {
			t.Fatalf("source remained: %v", err)
		}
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
		{"rename", `{"renameTo":"new.txt","entry":` + entry[:len(entry)-1] + `,"targetName":"other.txt"}}`},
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
