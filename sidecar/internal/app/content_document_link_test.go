package app

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/contracts/workbench"
	"github.com/vibetable/vibetable/sidecar/internal/productrpc"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemacore"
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

func TestDocumentReferenceDetailDistinguishesEqualLabelsByExplicitTextField(t *testing.T) {
	f := newContentRuntimeFixture(t)
	table := f.request.TableID
	doc := f.importDocument(1, "protocol.txt")
	task := createSchemaProductField(t, f.pb, table, v2.LogicalText, "事项", "reference-task")
	body := createSchemaProductField(t, f.pb, table, v2.LogicalEditor, "正文", "reference-body")
	collection, err := f.pb.FindCollectionByNameOrId(f.definition.PhysicalName)
	if err != nil {
		t.Fatal(err)
	}
	expected := map[string]string{}
	for _, name := range []string{"北馆签约", "北馆复核"} {
		record := core.NewRecord(collection)
		for _, field := range []v2.FieldDefinition{f.definition.Snapshot.Fields[0], *task.Definition, *body.Definition} {
			if flag := field.Value.Presence.PhysicalName; flag != "" {
				record.Set(flag, true)
			}
		}
		record.Set(f.field, "陈工")
		record.Set(task.Definition.Identity.PhysicalName, name)
		record.Set(body.Definition.Identity.PhysicalName, "未选正文")
		if err := f.pb.Save(record); err != nil {
			t.Fatal(err)
		}
		link := map[string]any{"contractVersion": "1.0", "linkId": "usage-" + record.Id, "tableId": table,
			"recordId": record.Id, "documentId": doc.DocumentID, "role": "supporting", "order": 0}
		if result := f.call("recordDocumentLink.commit", map[string]any{"link": link, "expectedRevision": nil, "idempotencyKey": record.Id}, schemaListWire); result.Error != nil {
			t.Fatal(result.Error)
		}
		expected[record.Id] = name
	}
	db := f.pb.NonconcurrentDB().(*dbx.DB)
	previous := db.QueryLogFunc
	defer func() { db.QueryLogFunc = previous }()
	var reads []string
	db.QueryLogFunc = func(_ context.Context, _ time.Duration, statement string, _ *sql.Rows, _ error) {
		if strings.Contains(statement, collection.Name) {
			reads = append(reads, statement)
		}
	}
	for _, tc := range []struct {
		tableID, fieldID string
		show             bool
	}{
		{"", "", false},
		{table, task.FieldID, true},
		{"another", task.FieldID, false},
		{table, body.FieldID, false},
		{table, "removed", false},
		{table, task.Definition.Identity.PhysicalName, false},
	} {
		request := map[string]any{"documentId": doc.DocumentID, "offset": 0, "limit": 20, "versionScope": "follow"}
		if tc.tableID != "" {
			request["detailTableId"], request["detailFieldId"] = tc.tableID, tc.fieldID
		}
		reads = nil
		reply := f.call("recordDocumentLink.listByDocument", request, schemaListWire)
		var page workbench.RecordDocumentLinkByDocumentResult
		if reply.Error != nil || json.Unmarshal(reply.Result, &page) != nil || len(page.Items) != 2 ||
			strings.Contains(string(reply.Result), "未选正文") {
			t.Fatalf("read %+v: %s %+v", tc, reply.Result, reply.Error)
		}
		if len(reads) != 1 || strings.Contains(reads[0], body.Definition.Identity.PhysicalName) ||
			strings.Contains(reads[0], task.Definition.Identity.PhysicalName) != tc.show {
			t.Fatalf("expected a single bounded projection for %+v: %v", tc, reads)
		}
		if tc.show {
			got := map[string]string{}
			for _, item := range page.Items {
				if item.RecordDetail != nil {
					got[item.Link.RecordId] = *item.RecordDetail
				}
			}
			if page.DetailFieldName == nil || *page.DetailFieldName != "事项" || !reflect.DeepEqual(got, expected) {
				t.Fatalf("wrong field or values: %+v", page)
			}
		} else if strings.Contains(string(reply.Result), "北馆") || strings.Contains(string(reply.Result), `"recordDetail"`) ||
			strings.Contains(string(reply.Result), `"detailFieldName"`) {
			t.Fatalf("read unrelated field: %s", reply.Result)
		}
		for _, item := range page.Items {
			if item.RecordTitle == nil || *item.RecordTitle != "陈工" || item.Link.Role != "supporting" || item.Link.RevisionId != nil {
				t.Fatalf("unexpected change in title or use: %+v", item)
			}
		}
	}
}

func TestDocumentReferenceLabelsFollowTheLiveProfileAndArchive(t *testing.T) {
	f := newContentRuntimeFixture(t)
	table := f.request.TableID
	doc := f.importDocument(1, "protocol.txt")
	title := createSchemaProductField(t, f.pb, table, v2.LogicalText, "Project", "label-title")
	body := createSchemaProductField(t, f.pb, table, v2.LogicalEditor, "Body", "label-body")
	summary := createSchemaProductField(t, f.pb, table, v2.LogicalText, "Area", "label-summary")
	deleted := createSchemaProductField(t, f.pb, table, v2.LogicalDateTime, "Archived", "label-archive")
	record, err := f.pb.FindRecordById(f.definition.PhysicalName, f.record.Id)
	if err != nil {
		t.Fatal(err)
	}
	for _, field := range []v2.FieldDefinition{f.definition.Snapshot.Fields[0], *title.Definition, *body.Definition, *summary.Definition} {
		if flag := field.Value.Presence.PhysicalName; flag != "" {
			record.Set(flag, true)
		}
	}
	save := func(name, area string) {
		t.Helper()
		record.Set(f.field, "工单 101")
		record.Set(title.Definition.Identity.PhysicalName, name)
		record.Set(summary.Definition.Identity.PhysicalName, area)
		record.Set(body.Definition.Identity.PhysicalName, "不应带出的未选正文")
		if err := f.pb.Save(record); err != nil {
			t.Fatal(err)
		}
	}
	save("清河项目", "西区")
	link := map[string]any{"contractVersion": "1.0", "linkId": "handover", "tableId": table,
		"recordId": record.Id, "documentId": doc.DocumentID, "revisionId": doc.EffectiveRevisionID, "role": "source", "order": 0}
	created := f.call("recordDocumentLink.commit", map[string]any{"link": link, "expectedRevision": nil, "idempotencyKey": "link-project"}, schemaListWire)
	var saved workbench.RecordDocumentLinkSnapshot
	if created.Error != nil || json.Unmarshal(created.Result, &saved) != nil {
		t.Fatalf("create link: %+v", created)
	}
	lookup := func(expectedArea string) workbench.RecordDocumentReference {
		t.Helper()
		res := f.call("recordDocumentLink.listByDocument", map[string]any{"documentId": doc.DocumentID, "offset": 0, "limit": 20}, schemaListWire)
		var page workbench.RecordDocumentLinkByDocumentResult
		if res.Error != nil || json.Unmarshal(res.Result, &page) != nil || len(page.Items) != 1 ||
			strings.Contains(string(res.Result), "不应带出") {
			t.Fatalf("reference: %s, %+v", res.Result, res.Error)
		}
		ref := page.Items[0]
		if !reflect.DeepEqual(ref.Link, saved.Link) || ref.Revision != saved.Revision {
			t.Fatalf("label lookup changed the link: %+v", ref)
		}
		// The extra projection must not suppress the existing profile or reveal archived data.
		res = f.call("recordDocumentLink.listByDocument", map[string]any{
			"documentId": doc.DocumentID, "offset": 0, "limit": 20,
			"detailTableId": table, "detailFieldId": summary.FieldID,
		}, schemaListWire)
		var detailed workbench.RecordDocumentLinkByDocumentResult
		if res.Error != nil || json.Unmarshal(res.Result, &detailed) != nil || len(detailed.Items) != 1 ||
			strings.Contains(string(res.Result), "不应带出") {
			t.Fatalf("extra projection: %s, %+v", res.Result, res.Error)
		}
		want := ref
		if expectedArea != "" {
			want.RecordDetail = &expectedArea
		}
		if !reflect.DeepEqual(detailed.Items[0], want) {
			t.Fatalf("unexpected extra projection: %s, want %s", res.Result, previewJSON(t, want))
		}
		return ref
	}
	ref := lookup("西区")
	if !ref.RecordAvailable || ref.TableDisplayName == nil || *ref.TableDisplayName != "Mutation HTTP" ||
		ref.RecordTitle == nil || *ref.RecordTitle != "工单 101" || ref.RecordSummary != nil {
		t.Fatalf("missing primary display before profile: %s", previewJSON(t, ref))
	}

	profile := map[string]any{"contractVersion": "1.0", "tableId": table, "titleFieldId": title.FieldID,
		"bodyFieldId": body.FieldID, "summaryFieldId": summary.FieldID, "searchableFieldIds": []string{title.FieldID}}
	if res := f.call("contentProfile.commit", map[string]any{"profile": profile, "expectedRevision": nil, "idempotencyKey": "profile-project"}, schemaListWire); res.Error != nil {
		t.Fatal(res.Error)
	}
	ref = lookup("西区")
	if ref.RecordTitle == nil || *ref.RecordTitle != "清河项目" || ref.RecordSummary == nil || *ref.RecordSummary != "西区" {
		t.Fatalf("wrong configured labels: %s", previewJSON(t, ref))
	}
	save("  清河\n 项目二期  ", strings.Repeat("验", 170))
	tableRecord, err := f.pb.FindFirstRecordByData("vibetable_tables", "table_id", table)
	if err != nil {
		t.Fatal(err)
	}
	tableRecord.Set("display_name", "施工合同")
	if err := f.pb.Save(tableRecord); err != nil {
		t.Fatal(err)
	}
	ref = lookup(strings.Repeat("验", 159) + "…")
	if ref.TableDisplayName == nil || *ref.TableDisplayName != "施工合同" || ref.RecordTitle == nil || *ref.RecordTitle != "清河 项目二期" ||
		ref.RecordSummary == nil || *ref.RecordSummary != strings.Repeat("验", 159)+"…" {
		t.Fatalf("stale or unbounded labels: %s", previewJSON(t, ref))
	}

	lifecycle, err := schemacore.NewTableLifecycle(f.pb)
	if err != nil {
		t.Fatal(err)
	}
	_, err = lifecycle.Configure(t.Context(), v2.TableSettingsIntent{
		TableID: table, ExpectedSchemaRev: deleted.SchemaRevision, OperationID: "archive-project", Actor: v2.Actor{ID: "local-user", Kind: "user"},
		ArchivePolicy: v2.ArchivePolicy{Mode: "deletedAt", FieldID: &deleted.FieldID},
	})
	if err != nil {
		t.Fatal(err)
	}
	if flag := deleted.Definition.Value.Presence.PhysicalName; flag != "" {
		record.Set(flag, true)
	}
	record.Set(deleted.Definition.Identity.PhysicalName, "2026-01-01 00:00:00.000Z")
	save("归档后不可见", "西区")
	ref = lookup("")
	if ref.RecordAvailable || ref.RecordTitle != nil || ref.RecordSummary != nil {
		t.Fatalf("archived record exposed: %s", previewJSON(t, ref))
	}
}

func TestDocumentReferenceSelectAndStaleLabelFields(t *testing.T) {
	f := newContentRuntimeFixture(t)
	table := f.request.TableID
	defaults, err := v2.RecommendedDefaults(v2.LogicalSelect)
	if err != nil {
		t.Fatal(err)
	}
	area := applySchemaProductField(t, f.pb, v2.FieldChangeIntent{
		Action: v2.ActionCreate, TableID: table, Draft: &v2.FieldDraft{
			DisplayName: "地区", LogicalType: v2.LogicalSelect,
			Value: defaults.Value, Constraints: defaults.Constraints, Storage: defaults.Storage, Display: defaults.Display,
			Select: &v2.SelectSpec{Options: []v2.SelectOption{
				{Label: "西区", Color: "#16a34a", Order: 10, State: v2.OptionActive},
			}},
		},
	}, "label-select")
	record, err := f.pb.FindRecordById(f.definition.PhysicalName, f.record.Id)
	if err != nil {
		t.Fatal(err)
	}
	field := area.Definition
	record.Set(field.Identity.PhysicalName, field.Select.Options[0].OptionID)
	if flag := field.Value.Presence.PhysicalName; flag != "" {
		record.Set(flag, true)
	}
	if err := f.pb.Save(record); err != nil {
		t.Fatal(err)
	}
	source, err := queryschema.New(f.pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	port := query.NewPort(f.pb, source)
	read := func(title, summary string) query.RowLabel {
		t.Helper()
		result, err := port.ReadRowLabels(t.Context(), table, []string{record.Id, "missing"}, &query.RowLabelFields{
			TitleID: title, SummaryID: summary,
		})
		if err != nil {
			t.Fatal(err)
		}
		row, ok := result.ByID[record.Id]
		if !ok || len(result.ByID) != 1 {
			t.Fatalf("availability changed: %+v", result)
		}
		return row
	}
	if row := read(area.FieldID, area.FieldID); row.Title != "西区" || row.Summary != "西区" {
		t.Fatalf("select label should not be a storage ID: %+v", row)
	}
	if row := read("fld_missing", field.Identity.PhysicalName); row.Title != "" || row.Summary != "" {
		t.Fatalf("unresolved ID or physical name widened the projection: %+v", row)
	}
}

// Exercise the production schema adapter, including the configured title projection.
// The large paging fixture deliberately uses a keys-only schema source.
func TestDocumentReferencesReadConfiguredTitlesInOneBusinessQuery(t *testing.T) {
	f := newContentRuntimeFixture(t)
	table := f.request.TableID
	doc := f.importDocument(1, "shared.txt")
	title := f.definition.Snapshot.Fields[0]
	body := createSchemaProductField(t, f.pb, table, v2.LogicalEditor, "Body", "batch-body")
	profile := map[string]any{
		"contractVersion": "1.0", "tableId": table, "titleFieldId": title.Identity.FieldID,
		"bodyFieldId": body.FieldID, "summaryFieldId": nil, "searchableFieldIds": []string{title.Identity.FieldID},
	}
	if res := f.call("contentProfile.commit", map[string]any{"profile": profile, "expectedRevision": nil, "idempotencyKey": "batch-profile"}, schemaListWire); res.Error != nil {
		t.Fatal(res.Error)
	}
	collection, err := f.pb.FindCollectionByNameOrId(f.definition.PhysicalName)
	if err != nil {
		t.Fatal(err)
	}
	expected := map[string]string{}
	for _, name := range []string{"合同", "验收"} {
		row := core.NewRecord(collection)
		row.Set(title.Identity.PhysicalName, name)
		if flag := title.Value.Presence.PhysicalName; flag != "" {
			row.Set(flag, true)
		}
		if err := f.pb.Save(row); err != nil {
			t.Fatal(err)
		}
		expected[row.Id] = name
		link := map[string]any{"contractVersion": "1.0", "linkId": "usage-" + row.Id, "tableId": table, "recordId": row.Id, "documentId": doc.DocumentID, "role": "reference", "order": 0}
		if res := f.call("recordDocumentLink.commit", map[string]any{"link": link, "expectedRevision": nil, "idempotencyKey": "link-" + row.Id}, schemaListWire); res.Error != nil {
			t.Fatal(res.Error)
		}
	}
	db := f.pb.NonconcurrentDB().(*dbx.DB)
	previous := db.QueryLogFunc
	defer func() { db.QueryLogFunc = previous }()
	var reads int
	db.QueryLogFunc = func(_ context.Context, _ time.Duration, statement string, _ *sql.Rows, _ error) {
		if strings.Contains(statement, collection.Name) {
			reads++
			if strings.Contains(statement, body.Definition.Identity.PhysicalName) {
				t.Errorf("business query included the unselected body: %s", statement)
			}
		}
	}
	res := f.call("recordDocumentLink.listByDocument", map[string]any{"documentId": doc.DocumentID, "offset": 0, "limit": 20}, schemaListWire)
	var page workbench.RecordDocumentLinkByDocumentResult
	if res.Error != nil || json.Unmarshal(res.Result, &page) != nil || len(page.Items) != len(expected) || reads != 1 {
		t.Fatalf("expected one business query for both titles, got %d: %s, %+v", reads, res.Result, res.Error)
	}
	for _, item := range page.Items {
		if item.RecordTitle == nil || *item.RecordTitle != expected[item.Link.RecordId] {
			t.Fatalf("wrong label: %+v", item)
		}
		delete(expected, item.Link.RecordId)
	}
}
