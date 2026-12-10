package app

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/pocketbase/pocketbase"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/pluginmodel"
	"github.com/vibetable/vibetable/sidecar/internal/pluginstore"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

// dataReadFixture provides one mapped and one unmapped business field on the same seeded row.
type dataReadFixture struct {
	pb          *pocketbase.PocketBase
	workspace   string
	input       pluginSurfaceAPIRequest
	domain      *schemaFieldChangeDomain
	mapped      v2.ApplyReceipt
	replacement v2.ApplyReceipt
	source      *queryschema.Source
}

const (
	dataReadSeedValue      = "甲"
	dataReadOtherSeedValue = "乙"
)

func newDataReadFixture(t *testing.T, seed bool) *dataReadFixture {
	t.Helper()
	pb, workspace, input, domain, _, mapped := existingModelMapping(t)
	replacement := createSchemaProductField(t, pb, mapped.TableID, v2.LogicalText, "替换字段", "history-cache-replace")
	input = changeDataGrants(t, pluginstore.New(pb, workspace), input, []pluginReadGrant{
		{Collection: "$active", Operations: []string{"read", "query"}, Fields: []string{"id"}},
		{Collection: mapped.TableID, Operations: []string{"read", "query"}, Fields: []string{"id"}},
	})
	input.ActiveCollection = mapped.TableID
	source, err := queryschema.New(pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	f := &dataReadFixture{pb: pb, workspace: workspace, input: input, domain: domain, mapped: mapped, replacement: replacement, source: source}
	f.remap(t, mapped.FieldID)
	if seed {
		f.seed(t)
	}
	return f
}

func (f *dataReadFixture) seed(t *testing.T) {
	t.Helper()
	schema, err := schemaexecution.Describe(context.Background(), f.pb, f.mapped.TableID)
	if err != nil {
		t.Fatal(err)
	}
	collection, err := f.pb.FindCollectionByNameOrId(schema.PhysicalName)
	if err != nil {
		t.Fatal(err)
	}
	row := core.NewRecord(collection)
	row.Set(f.mapped.Definition.Identity.PhysicalName, dataReadSeedValue)
	row.Set(f.replacement.Definition.Identity.PhysicalName, dataReadOtherSeedValue)
	row.Set(f.mapped.Definition.Value.Presence.PhysicalName, true)
	row.Set(f.replacement.Definition.Value.Presence.PhysicalName, true)
	if err = f.pb.Save(row); err != nil {
		t.Fatal(err)
	}
}

// remap 走产品自己的 model.preview(map)+model.commit，追加 completed 进度记录。
func (f *dataReadFixture) remap(t *testing.T, fieldID string) {
	t.Helper()
	result, err := modelCall(t, f.pb, f.workspace, f.input, f.domain, "model.preview", modelPreviewRequest{Mode: "map", Mappings: map[string]pluginmodel.Binding{"items": {TableID: f.mapped.TableID, Fields: map[string]string{"name": fieldID}}}})
	if err != nil || len(result.(modelPreview).Diagnostics) != 0 {
		t.Fatalf("mapping preview: %+v %v", result, err)
	}
	if _, err = modelCall(t, f.pb, f.workspace, f.input, f.domain, "model.commit", map[string]any{"requestId": result.(modelPreview).RequestID}); err != nil {
		t.Fatal(err)
	}
}

func (f *dataReadFixture) call(t *testing.T, operation string, request any) (map[string]any, error) {
	t.Helper()
	raw, _ := json.Marshal(request)
	return executePluginData(context.Background(), f.pb, f.source, f.workspace, pluginDataRequest{InstallationID: f.input.InstallationID, PackageHash: f.input.PackageHash, InstallationRevision: f.input.InstallationRevision, ProjectKey: f.input.ProjectKey, PluginID: f.input.PluginID, ActiveCollection: f.input.ActiveCollection, Operation: operation, Request: raw})
}

// query 执行一次真实的 data.query：投影 id 与 fieldID，返回整页结果。
func (f *dataReadFixture) query(t *testing.T, fieldID string) (map[string]any, error) {
	t.Helper()
	return f.call(t, "query", pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: f.mapped.TableID, Fields: []string{"id", fieldID}})
}

// open 执行一次真实的 dataset.open：来源投影 id 与 fieldID 并按该字段分组。
func (f *dataReadFixture) open(t *testing.T, fieldID string) error {
	t.Helper()
	result, err := f.call(t, "dataset.open", pluginDatasetRequest{Contract: pluginDatasetContract, Sources: []pluginDatasetSource{{Query: pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: f.mapped.TableID, Fields: []string{"id", fieldID}}, GroupBy: []string{fieldID}}}})
	if err != nil {
		return err
	}
	if sources, _ := result["sources"].([]any); len(sources) != 1 {
		return fmt.Errorf("dataset.open returned %d sources, want 1", len(sources))
	}
	return nil
}

func (f *dataReadFixture) latestCompleted(t *testing.T) pluginmodel.Progress {
	t.Helper()
	history, err := pluginmodel.History(context.Background(), f.pb, f.input.ProjectKey, f.input.PluginID)
	if err != nil {
		t.Fatal(err)
	}
	for i := len(history) - 1; i >= 0; i-- {
		if history[i].State.Status == "completed" {
			return history[i]
		}
	}
	t.Fatal("history has no completed progress")
	return pluginmodel.Progress{}
}

// appendProgress 在调用方事务内追加一条平台审计进度（与事务授权测试相同的写法）。
func (f *dataReadFixture) appendProgress(t *testing.T, tx core.App, installed pluginSurfaceInstallation, id string, detail any) {
	t.Helper()
	if _, err := pluginstore.New(tx, f.workspace).RecordAuditInTransaction(context.Background(), modelAudit(f.input, installed, id, "model.progress", detail)); err != nil {
		t.Fatal(err)
	}
}

func requireProjected(t *testing.T, result map[string]any, err error, fieldID, want string) {
	t.Helper()
	if err != nil {
		t.Fatalf("projecting %s was denied: %v", fieldID, err)
	}
	items, _ := result["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("query projected %d rows, want the single seeded row", len(items))
	}
	if value := items[0].(map[string]any)[fieldID]; fmt.Sprint(value) != want {
		t.Fatalf("projected %s = %v (%T), want %q", fieldID, value, value, want)
	}
}

func TestPluginOrdinaryReadsSkipModelProgress(t *testing.T) {
	f := newDataReadFixture(t, true)
	before := pluginmodel.ProgressCacheStatsFor(f.pb)
	for _, target := range []struct{ id, value string }{
		{f.mapped.FieldID, dataReadSeedValue},
		{f.replacement.FieldID, dataReadOtherSeedValue},
	} {
		result, err := f.query(t, target.id)
		requireProjected(t, result, err, target.id, target.value)
		if err := f.open(t, target.id); err != nil {
			t.Fatal(err)
		}
	}
	if after := pluginmodel.ProgressCacheStatsFor(f.pb); after != before {
		t.Fatalf("ordinary reads consulted model history: before=%+v after=%+v", before, after)
	}

	extension := createSchemaProductField(t, f.pb, f.mapped.TableID, v2.LogicalText, "Extension", "read-new-extension")
	result, err := f.query(t, f.mapped.FieldID)
	requireProjected(t, result, err, f.mapped.FieldID, dataReadSeedValue)
	if result["schemaRevision"] != extension.SchemaRevision {
		t.Fatalf("ordinary read used stale schema: %v want %v", result["schemaRevision"], extension.SchemaRevision)
	}
	if _, err := f.query(t, extension.FieldID); err != nil {
		t.Fatalf("field added after enable requires a new installation: %v", err)
	}
}

func TestPluginOrdinaryReadsStillRequireCurrentInstallation(t *testing.T) {
	f := newDataReadFixture(t, true)
	store := pluginstore.New(f.pb, f.workspace)
	for _, enabled := range []bool{false, true} {
		if _, err := store.SetEnabled(t.Context(), f.input.ProjectKey, f.input.PluginID, enabled); err != nil {
			t.Fatal(err)
		}
		want := "plugin_read_denied"
		if enabled {
			want = "plugin_cursor_stale"
		}
		if _, err := f.query(t, f.mapped.FieldID); surfaceErrorCode(t, err) != want {
			t.Fatalf("enabled=%t with original identity: %v", enabled, err)
		}
	}
	raw, err := store.GetInstallation(t.Context(), f.input.ProjectKey, f.input.PluginID)
	var snapshot pluginInstallation
	if err != nil || json.Unmarshal(raw, &snapshot) != nil || snapshot.Revision <= f.input.InstallationRevision {
		t.Fatalf("could not read the replacement revision: %+v %v", snapshot, err)
	}
	f.input.InstallationRevision = snapshot.Revision
	result, err := f.query(t, f.replacement.FieldID)
	requireProjected(t, result, err, f.replacement.FieldID, dataReadOtherSeedValue)
}

func TestPluginCorruptModelProgressDoesNotGrantOrBlockOrdinaryData(t *testing.T) {
	f := newDataReadFixture(t, true)
	err := f.pb.RunInTransaction(func(tx core.App) error {
		installed, err := surfaceInstallation(t.Context(), tx, f.workspace, f.input)
		if err != nil {
			return err
		}
		f.appendProgress(t, tx, installed, "corrupt-synthetic-progress", map[string]any{"contract": "invalid"})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if states, err := pluginmodel.States(t.Context(), f.pb, f.input.ProjectKey, f.input.PluginID); err == nil || states != nil {
		t.Fatalf("corrupt progress admitted to model state: %+v %v", states, err)
	}
	before := pluginmodel.ProgressCacheStatsFor(f.pb)
	result, err := f.query(t, f.mapped.FieldID)
	requireProjected(t, result, err, f.mapped.FieldID, dataReadSeedValue)
	if err := f.open(t, f.replacement.FieldID); err != nil {
		t.Fatal(err)
	}
	if after := pluginmodel.ProgressCacheStatsFor(f.pb); after != before {
		t.Fatalf("ordinary reads consulted corrupt history: before=%+v after=%+v", before, after)
	}
}
