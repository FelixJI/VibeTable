package workspacev2

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
)

func TestPathHistoryRealRenameAndReusedSource(t *testing.T) {
	runtime, root := newPendingChangeRuntime(t)
	token, _ := runtime.coordinator.Current()
	add := func(id string) filehistory.SaveResult {
		t.Helper()
		saved, err := runtime.history.Save(t.Context(), filehistory.SaveRequest{Token: token, DocumentID: id, Path: "站点.txt", Kind: filehistory.RevisionFormal, Content: []byte("same"), MimeType: "text/plain", CreatedBy: "test", DeviceID: testClaimID})
		if err != nil {
			t.Fatal(err)
		}
		return saved
	}
	const id = "22222222-2222-4222-8222-222222222222"
	a := add(id)
	wire := requestJSON(t, 1, 7, "fileHistory.rename", `{"entry":{"documentId":"`+id+`","expectedRevisionId":"`+a.Revision.RevisionID+`","expectedPath":"站点.txt"},"renameTo":"交接.txt"}`)
	if r := runtime.Dispatcher().DispatchEnvelope(t.Context(), wire); r.Error != nil {
		t.Fatal(r.Error)
	}
	add("33333333-3333-4333-8333-333333333333")
	if err := runtime.drainFileHistoryAudit(t.Context()); err != nil {
		t.Fatal(err)
	}
	published, n := runtime.history.Head()
	anchor := runtime.ledger.Anchor()
	for i, params := range []string{
		`{"documentId":"","keyword":"站点","cursor":""}`,
		`{"documentId":"` + id + `","keyword":"","cursor":""}`,
	} {
		resp := runtime.Dispatcher().DispatchEnvelope(t.Context(), requestJSON(t, uint64(2+i), 7, "fileHistory.pathChanges", params))
		if resp.Error != nil {
			t.Fatal(resp.Error)
		}
		raw, err := json.Marshal(resp.Result)
		if err != nil {
			t.Fatal(err)
		}
		var result filehistory.PathHistoryResult
		if err := json.Unmarshal(raw, &result); err != nil || result.Incomplete || len(result.Items) != 1 || result.Items[0].DocumentID != id ||
			result.Items[0].PreviousPath != "站点.txt" || result.Items[0].CurrentPath != "交接.txt" {
			t.Fatal(result, err)
		}
	}
	for i, p := range []string{
		`{"documentId":"","keyword":"站点","Cursor":""}`, `{"documentId":"","keyword":"站点","cursor":"","cursor":""}`,
		`{"documentId":"","keyword":"站点","cursor":null}`, `{"keyword":"站点"}`, `{"documentId":"` + id + `","keyword":"站点","cursor":""}`,
	} {
		resp := runtime.Dispatcher().DispatchEnvelope(t.Context(), requestJSON(t, uint64(10+i), 7, "fileHistory.pathChanges", p))
		if resp.Error == nil {
			t.Fatalf("accepted %s", p)
		}
	}
	if after, seq := runtime.history.Head(); after != published || seq != n || anchor != runtime.ledger.Anchor() {
		t.Fatal("history must be read only")
	}
	for _, name := range []string{"站点.txt", "交接.txt"} {
		if b, err := os.ReadFile(filepath.Join(root, "files", name)); err != nil || string(b) != "same" {
			t.Fatal(name, err)
		}
	}
}
