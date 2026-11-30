package app

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/auditledger"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/pluginmodel"
	"github.com/vibetable/vibetable/sidecar/internal/pluginstore"
	"github.com/vibetable/vibetable/sidecar/internal/transactionrules"
	"github.com/vibetable/vibetable/sidecar/internal/workspacedb"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

func TestImportedPluginSnapshotColdStart(t *testing.T) {
	const source = "11111111-1111-4111-8111-111111111111"
	const target = "88888888-8888-4888-8888-888888888888"
	const sourcePath = "source-only/plugin.vtplugin"
	ctx := t.Context()
	pb := schemaProductStore(t)
	store := pluginstore.New(pb, source)
	if _, err := store.ImportLegacySQLite(ctx, filepath.Join(t.TempDir(), "absent.db")); err != nil {
		t.Fatal(err)
	}
	if err := writecoordinator.EnsurePocketBaseReceiptTable(ctx, pb); err != nil {
		t.Fatal(err)
	}
	// Normal product entry points create the physical tables, fields, bindings,
	// rules, preview, result and receipt before the source image is captured.
	f := newTransactionFixtureOn(t, pb)
	receipt := f.submit(t, threeTablePlan())
	install, err := store.GetInstallation(ctx, store.ProjectKey(), f.input.PluginID)
	if err != nil {
		t.Fatal(err)
	}
	var current map[string]json.RawMessage
	if err := json.Unmarshal(install, &current); err != nil {
		t.Fatal(err)
	}
	for _, state := range []string{"current", "rollback"} {
		var packageHash string
		if err := json.Unmarshal(current["packageHash"], &packageHash); err != nil {
			t.Fatal(err)
		}
		if state == "rollback" {
			packageHash = "hash-rollback"
		}
		raw, err := json.Marshal(map[string]any{
			"version": current["version"], "pluginId": f.input.PluginID, "projectKey": store.ProjectKey(),
			"packageHash": packageHash, "state": state, "localPath": sourcePath, "manifest": current["manifest"],
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = store.SavePackageRevision(ctx, raw); err != nil {
			t.Fatal(err)
		}
	}
	private := map[string]string{"workspaceId": source, "projectKey": store.ProjectKey()}
	setting, err := json.Marshal(map[string]any{
		"pluginId": f.input.PluginID, "projectKey": store.ProjectKey(), "revision": 1, "settingKey": "private", "value": private,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = store.SavePrivateSetting(ctx, setting, nil, f.input.InstallationID, f.input.InstallationRevision); err != nil {
		t.Fatal(err)
	}
	ledger, err := auditledger.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ledger.Close() })
	outbox, err := auditledger.NewPocketBaseOutbox(pb)
	if err != nil {
		t.Fatal(err)
	}
	drainer, err := auditledger.NewDrainer(ledger, 256)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := drainer.Drain(ctx, outbox); err != nil {
		t.Fatal(err)
	}
	prefixRaw, _, err := ledger.ExportPrefix(ledger.Anchor())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := auditledger.VerifyPrefix(prefixRaw); err != nil {
		t.Fatal(err)
	}
	var prefix auditledger.Prefix
	if err := json.Unmarshal(prefixRaw, &prefix); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "snapshot.db")
	if _, err := pb.DB().NewQuery("VACUUM INTO {:path}").Bind(dbx.Params{"path": path}).Execute(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	original := bytes.Clone(raw)
	prepared, err := workspacedb.PrepareImportedSnapshot(ctx, raw, source, target, prefix)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(raw, original) {
		t.Fatal("source image changed")
	}
	targetDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(targetDir, "data.db"), prepared, 0600); err != nil {
		t.Fatal(err)
	}
	targetApp := core.NewBaseApp(core.BaseAppConfig{DataDir: targetDir})
	if err := targetApp.Bootstrap(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = targetApp.ResetBootstrapState() })
	targetApp.Settings().Logs.MaxDays = 0
	if err := targetApp.RunAllMigrations(); err != nil {
		t.Fatal(err)
	}
	restored := pluginstore.New(targetApp, target)
	result, err := restored.ImportLegacySQLite(ctx, filepath.Join(targetDir, "absent.db"))
	if err != nil || result.Status != pluginstore.ImportStatusAlreadyComplete {
		t.Fatalf("cold start: %+v %v", result, err)
	}
	input := f.input
	input.ProjectKey = restored.ProjectKey()
	installed, err := surfaceInstallation(ctx, targetApp, target, input)
	if err != nil || installed.InstallationID != input.InstallationID || installed.Revision != input.InstallationRevision {
		t.Fatalf("restored installation: %+v %v", installed, err)
	}
	revisions, err := restored.ListPackageRevisions(ctx, input.ProjectKey, input.PluginID)
	if err != nil || len(revisions) != 2 {
		t.Fatalf("revisions: %s %v", revisions, err)
	}
	for i, raw := range revisions {
		var revision struct{ ProjectKey, State, LocalPath string }
		if err := json.Unmarshal(raw, &revision); err != nil || revision.ProjectKey != input.ProjectKey || revision.State != []string{"current", "rollback"}[i] || revision.LocalPath == sourcePath {
			t.Fatalf("revision: %+v %v", revision, err)
		}
	}
	settings, err := restored.GetPrivateSetting(ctx, input.ProjectKey, input.PluginID, "private")
	if err != nil {
		t.Fatal(err)
	}
	var values struct {
		Value    map[string]string
		Revision int
	}
	if err := json.Unmarshal(settings, &values); err != nil || values.Revision != 1 || !reflect.DeepEqual(values.Value, private) {
		t.Fatalf("setting content: %s %v", settings, err)
	}
	model, err := modelCall(t, targetApp, target, input, nil, "model.read", map[string]any{})
	if err != nil || !reflect.DeepEqual(model.(pluginmodel.State), f.model) {
		t.Fatalf("restored model: %+v %v", model, err)
	}
	rules, err := transactionrules.Load(ctx, targetApp)
	if err != nil || len(rules) != 1 || rules[0].WorkspaceID != target || !rules[0].MatchesBindings(f.model.Bindings) {
		t.Fatalf("restored rules: %+v %v", rules, err)
	}
	audit, err := restored.GetAudit(ctx, input.ProjectKey, input.PluginID, "transaction:result:"+receipt.RequestID)
	var history struct {
		EventType string
		Details   transactionResult
	}
	if err != nil || json.Unmarshal(audit, &history) != nil || history.EventType != "snapshot.history.transaction.result" || !reflect.DeepEqual(history.Details, receipt) {
		t.Fatalf("source transaction history lost: %s %v", audit, err)
	}
	for _, method := range []string{"transaction.status", "transaction.commit"} {
		input.Method = method
		input.Request, _ = json.Marshal(map[string]any{"requestId": receipt.RequestID, "previewRevision": 1})
		got, err := executeSurfaceTransaction(ctx, targetApp, mutation.New(targetApp, mutation.MetadataSchemaSource{}), target, input, nil, &pluginSurfaceIO{transactionEpoch: func() uint64 { return f.epoch }})
		if err != nil || !reflect.DeepEqual(got, transactionUnknown(receipt.RequestID)) {
			t.Fatalf("%s recovered source authority: %+v %v", method, got, err)
		}
	}
	if _, err := modelCall(t, targetApp, target, input, nil, "model.commit", map[string]any{"requestId": f.model.RequestID}); err == nil {
		t.Fatal("source model preview remained executable")
	}
	if ok, err := store.LegacyImportComplete(); !ok || err != nil {
		t.Fatalf("source marker: %v", err)
	}
	forwarded, err := workspacedb.PrepareImportedSnapshot(ctx, prepared, target, source, prefix)
	if err != nil {
		t.Fatal(err)
	}
	// Even importing back under the historical UUID cannot reactivate its receipt.
	reopenedPath := filepath.Join(t.TempDir(), "forwarded.db")
	if err := os.WriteFile(reopenedPath, forwarded, 0600); err != nil {
		t.Fatal(err)
	}
	reopened, err := sql.Open("sqlite", reopenedPath)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	var historyType string
	if err := reopened.QueryRowContext(ctx, `SELECT json_extract(payload_json,'$.eventType')
		FROM vibetable_plugin_records WHERE project_key=? AND item_key=?`, store.ProjectKey(), "transaction:result:"+receipt.RequestID).Scan(&historyType); err != nil || historyType != history.EventType {
		t.Fatalf("forwarded source receipt reactivated: %s %v", historyType, err)
	}
	for _, fault := range []struct{ name, statement string }{
		{"missing migrated catalog", `DROP TABLE vibetable_plugin_records;
			DROP TABLE vibetable_plugin_import_markers;
			DELETE FROM _collections WHERE name IN ('vibetable_plugin_records','vibetable_plugin_import_markers')`},
		{"missing marker", "DELETE FROM vibetable_plugin_import_markers"},
		{"foreign marker", "UPDATE vibetable_plugin_import_markers SET source_key='other'"},
		{"foreign setting", "UPDATE vibetable_plugin_records SET payload_json=json_set(payload_json,'$.projectKey','other') WHERE kind='setting'"},
		{"bad model", "UPDATE vibetable_plugin_records SET payload_json=json_remove(payload_json,'$.details.bindings') WHERE json_extract(payload_json,'$.eventType')='model.progress'"},
		{"missing bound field", "UPDATE vibetable_plugin_records SET payload_json=json_set(payload_json,'$.details.bindings.headers.fields.code','missing') WHERE json_extract(payload_json,'$.eventType')='model.progress' AND json_extract(payload_json,'$.details.status')='completed'"},
		{"foreign receipt", "UPDATE vibetable_plugin_records SET payload_json=json_set(payload_json,'$.details.workspaceId','other') WHERE json_extract(payload_json,'$.eventType')='transaction.result'"},
		{"unexpected trigger", "CREATE TRIGGER custom_plugin_update AFTER UPDATE ON vibetable_plugin_records BEGIN SELECT 1; END"},
	} {
		t.Run(fault.name, func(t *testing.T) {
			copyPath := filepath.Join(t.TempDir(), "source.db")
			if err := os.WriteFile(copyPath, raw, 0600); err != nil {
				t.Fatal(err)
			}
			db, err := sql.Open("sqlite", copyPath)
			if err != nil {
				t.Fatal(err)
			}
			_, execErr := db.Exec(fault.statement)
			if err := errors.Join(execErr, db.Close()); err != nil {
				t.Fatal(err)
			}
			broken, err := os.ReadFile(copyPath)
			if err != nil {
				t.Fatal(err)
			}
			before := bytes.Clone(broken)
			image, err := workspacedb.PrepareImportedSnapshot(ctx, broken, source, target, prefix)
			if !errors.Is(err, workspacedb.ErrSnapshotDatabaseInvalid) || len(image) != 0 || !bytes.Equal(before, broken) {
				t.Fatalf("inconsistent catalog published or source changed: %v", err)
			}
		})
	}
}
