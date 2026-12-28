package app

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/metadata"
	"github.com/vibetable/vibetable/sidecar/internal/productrpc"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
)

const (
	matchPreviewMethod = "recordDocumentLink.previewMatches"
	matchApplyMethod   = "recordDocumentLink.applyMatches"
)

func (f contentRuntimeFixture) addMatchRow(t *testing.T, value string) *core.Record {
	t.Helper()
	row := core.NewRecord(f.record.Collection())
	title := f.definition.Snapshot.Fields[0]
	row.Set(f.field, value)
	if flag := title.Value.Presence.PhysicalName; flag != "" {
		row.Set(flag, true)
	}
	if err := f.pb.Save(row); err != nil {
		t.Fatal(err)
	}
	return row
}

func (f contentRuntimeFixture) matchParams(t *testing.T, input query.TableQuery) map[string]any {
	t.Helper()
	source, err := queryschema.New(f.pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	service := metadata.NewContentService(f.pb, source, f.runtime.ValidateDocumentLink)
	version, err := service.ReadRecordSelectionVersion(t.Context(), f.request.TableID, input)
	if err != nil {
		t.Fatal(err)
	}
	if input.Filters == nil {
		input.Filters = []query.FilterExpression{}
	}
	return map[string]any{
		"recordScope": map[string]any{"tableId": f.request.TableID, "keyword": input.Keyword, "filters": input.Filters},
		"fieldId":     f.definition.Snapshot.Fields[0].Identity.FieldID, "recordVersion": version,
	}
}

func (f contentRuntimeFixture) previewMatches(t *testing.T, params map[string]any) metadata.DocumentMatchPreview {
	t.Helper()
	res := f.call(matchPreviewMethod, params, schemaListWire)
	var preview metadata.DocumentMatchPreview
	if res.Error != nil || json.Unmarshal(res.Result, &preview) != nil || preview.FileVersion == "" || preview.RecordVersion != params["recordVersion"] || preview.TableID != f.request.TableID {
		t.Fatalf("preview %s, %+v", res.Result, res.Error)
	}
	return preview
}

func selectedMatches(t *testing.T, preview metadata.DocumentMatchPreview, params map[string]any, keys ...string) map[string]any {
	t.Helper()
	picks := make([]metadata.DocumentMatchPick, 0, len(keys))
	for _, key := range keys {
		for _, item := range preview.Items {
			if item.Key == key && item.State == "ready" && item.Document != nil {
				picks = append(picks, metadata.DocumentMatchPick{RecordID: item.RecordID, DocumentID: item.Document.DocumentID, RevisionID: item.Document.RevisionID})
			}
		}
	}
	if len(picks) != len(keys) {
		t.Fatalf("selection %v in %+v", keys, preview.Items)
	}
	return map[string]any{"preview": params, "fileVersion": preview.FileVersion, "items": picks, "role": "source", "versionMode": "pinned", "idempotencyKey": "match-selected"}
}

func (f contentRuntimeFixture) matchLinks(t *testing.T, id string) []workbench.RecordDocumentLinkSnapshot {
	t.Helper()
	res := f.call("recordDocumentLink.list", map[string]any{"tableId": f.request.TableID, "recordId": id}, schemaListWire)
	var links workbench.RecordDocumentLinkListResult
	if res.Error != nil || json.Unmarshal(res.Result, &links) != nil {
		t.Fatalf("links %s, %+v", res.Result, res.Error)
	}
	return links.Items
}

func assertMatchCode(t *testing.T, res productrpc.ResponseEnvelope, code string) {
	t.Helper()
	if res.Error == nil || res.Error.Code != productrpc.CodeContentModel || res.Error.Data["code"] != code {
		t.Fatalf("expected %s, got %s %+v", code, res.Result, res.Error)
	}
}

func TestDocumentMatchRuntimeAtomicSelectionAndReplay(t *testing.T) {
	f := newContentRuntimeFixture(t)
	first := f.addMatchRow(t, "HT-001")
	second := f.addMatchRow(t, "HT-004")
	left := f.addMatchRow(t, "HT-007")
	f.addMatchRow(t, "其他")
	a := f.importDocument(1, "HT-001.txt")
	b := f.importDocument(2, "HT-004.txt")
	f.importDocument(3, "HT-007.txt")
	params := f.matchParams(t, query.TableQuery{Keyword: "HT-"})
	before := f.state(t)
	preview := f.previewMatches(t, params)
	if len(preview.Items) != 3 || preview.ActiveDocuments != 3 || !reflect.DeepEqual(before, f.state(t)) {
		t.Fatalf("scope or read side effects: %+v", preview)
	}
	batch := selectedMatches(t, preview, params, "HT-001", "HT-004")
	picks := batch["items"].([]metadata.DocumentMatchPick)
	secondPick := picks[1]
	picks[1].RevisionID = *a.EffectiveRevisionID
	assertMatchCode(t, f.call(matchApplyMethod, batch, schemaListWire), "record_document_link.match_stale")
	if !reflect.DeepEqual(before, f.state(t)) || len(f.matchLinks(t, first.Id)) != 0 {
		t.Fatal("the first write escaped a failed second selection")
	}
	picks[1] = secondPick
	apply := func(status string) metadata.DocumentMatchReceipt {
		t.Helper()
		res := f.call(matchApplyMethod, batch, schemaListWire)
		var receipt metadata.DocumentMatchReceipt
		if res.Error != nil || json.Unmarshal(res.Result, &receipt) != nil || receipt.Applied != 2 || receipt.Status != status || receipt.ChangeSetID == "" {
			t.Fatalf("apply %s: %s %+v", status, res.Result, res.Error)
		}
		return receipt
	}
	receipt := apply("applied")
	after := f.state(t)
	if after.revision != before.revision+1 || after.proofs != before.proofs+1 {
		t.Fatalf("expected one business commit: %+v -> %+v", before, after)
	}
	if again := apply("replayed"); again.ChangeSetID != receipt.ChangeSetID || !reflect.DeepEqual(after, f.state(t)) {
		t.Fatal("replay created a second business write or returned a different change set")
	}
	batch["versionMode"] = "follow"
	assertMatchCode(t, f.call(matchApplyMethod, batch, schemaListWire), "content_model.idempotency_conflict")
	batch["idempotencyKey"] = "fresh-key"
	assertMatchCode(t, f.call(matchApplyMethod, batch, schemaListWire), "record_document_link.match_stale")
	for id, want := range map[string]string{first.Id: *a.EffectiveRevisionID, second.Id: *b.EffectiveRevisionID} {
		links := f.matchLinks(t, id)
		if len(links) != 1 || links[0].Link.Role != "source" || links[0].Link.RevisionId == nil || *links[0].Link.RevisionId != want {
			t.Fatalf("pinned %s: %+v", id, links)
		}
	}
	if len(f.matchLinks(t, left.Id)) != 0 || !reflect.DeepEqual(after, f.state(t)) {
		t.Fatal("unselected row or rejected retries caused a write")
	}
}

func TestDocumentMatchRuntimeChangedInputs(t *testing.T) {
	for _, reason := range []string{"moved", "renamed", "upgrade", "duplicate", "key", "session"} {
		t.Run(reason, func(t *testing.T) {
			f := newContentRuntimeFixture(t)
			row := f.addMatchRow(t, "001")
			doc := f.importDocument(1, "001.txt")
			params := f.matchParams(t, query.TableQuery{})
			preview := f.previewMatches(t, params)
			batch := selectedMatches(t, preview, params, "001")
			batch["versionMode"] = "follow"
			entry := filehistory.MoveEntry{DocumentID: doc.DocumentID, ExpectedRevisionID: *doc.EffectiveRevisionID, ExpectedPath: doc.RelativePath}
			switch reason {
			case "moved":
				f.fileCall(2, "fileHistory.organize", map[string]any{"folder": "archive", "entries": []filehistory.MoveEntry{entry}}, "")
			case "renamed":
				f.fileCall(2, "fileHistory.rename", map[string]any{"entry": entry, "renameTo": "002.txt"}, "")
			case "upgrade":
				source := filepath.Join(t.TempDir(), "replacement.txt")
				if err := os.WriteFile(source, []byte("changed"), 0o600); err != nil {
					t.Fatal(err)
				}
				f.fileCall(2, "fileHistory.upgrade", map[string]any{"documentId": doc.DocumentID, "revisionId": *doc.EffectiveRevisionID, "pathGrant": "host-path-grant://cccccccc-cccc-4ccc-8ccc-cccccccccccc"}, source)
			case "duplicate":
				f.importDocument(2, "001.md")
			case "key":
				// Even a fixture bypassing the normal table revision increment
				// must not leave a stale pair eligible.
				row.Set(f.field, "002")
				if err := f.pb.Save(row); err != nil {
					t.Fatal(err)
				}
			case "session":
				batch["fileVersion"] = "other-session"
			}
			before := f.state(t)
			assertMatchCode(t, f.call(matchApplyMethod, batch, schemaListWire), "record_document_link.match_stale")
			if len(f.matchLinks(t, row.Id)) != 0 || !reflect.DeepEqual(before, f.state(t)) {
				t.Fatal("stale preview changed the workspace")
			}
		})
	}
}

func TestDocumentMatchRuntimeScopeAndCapacity(t *testing.T) {
	f := newContentRuntimeFixture(t)
	for i := 0; i < 110; i++ {
		f.addMatchRow(t, fmt.Sprintf("合同%03d", i))
	}
	f.addMatchRow(t, "过滤项")
	doc := f.importDocument(1, "合同109.txt")
	params := f.matchParams(t, query.TableQuery{Filters: []query.FilterExpression{{Field: f.field, Operator: query.OperatorContains, Value: "合同", Logic: query.LogicAnd}}})
	preview := f.previewMatches(t, params)
	if len(preview.Items) != 110 {
		t.Fatalf("filtered selection returned %d records", len(preview.Items))
	}
	batch := selectedMatches(t, preview, params, "合同109")
	batch["versionMode"] = "follow"
	if res := f.call(matchApplyMethod, batch, schemaListWire); res.Error != nil {
		t.Fatal(res.Error)
	}
	links := f.matchLinks(t, batch["items"].([]metadata.DocumentMatchPick)[0].RecordID)
	if len(links) != 1 || links[0].Link.RevisionId != nil || links[0].Link.DocumentId != doc.DocumentID {
		t.Fatalf("expected following link: %+v", links)
	}
	assertMatchCode(t, f.call(matchPreviewMethod, params, schemaListWire), "record_document_link.match_stale")
	params = f.matchParams(t, query.TableQuery{})
	params["fieldId"] = f.field
	assertMatchCode(t, f.call(matchPreviewMethod, params, schemaListWire), "record_document_link.match_field")
	err := f.pb.RunInTransaction(func(tx core.App) error {
		for i := 0; i < 389; i++ {
			if err := tx.Save(core.NewRecord(f.record.Collection())); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	params = f.matchParams(t, query.TableQuery{})
	assertMatchCode(t, f.call(matchPreviewMethod, params, schemaListWire), "record_document_link.match_limit")
}
