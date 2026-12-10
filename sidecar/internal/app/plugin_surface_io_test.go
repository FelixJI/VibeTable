package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/attachments"
	"github.com/vibetable/vibetable/sidecar/internal/importvalue"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/pluginstore"
	"github.com/vibetable/vibetable/sidecar/internal/productrow"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

func surfaceIOInstallation(t *testing.T, app core.App, workspace, table string, fields []string, operations ...string) (pluginSurfaceAPIRequest, *pluginstore.Service) {
	t.Helper()
	ctx := context.Background()
	store := pluginstore.New(app, workspace)
	pluginID, hash := "com.example.files", strings.Repeat("a", 64)
	grants := operations
	if len(grants) == 0 {
		grants = []string{"read", "query", "create", "update"}
	}
	manifest := map[string]any{"$schema": "vibetable.plugin-manifest.v2", "pluginId": pluginID, "version": "1.0.0", "displayName": map[string]any{}, "description": map[string]any{}, "compatibility": map[string]any{"pluginApi": "3.x"}, "permissions": map[string]any{"files": []string{"pickRead", "pickWrite"}, "data": []any{map[string]any{"collection": table, "operations": grants, "fields": fields}}}, "actions": []any{map[string]any{"actionId": "save", "risk": "write", "mode": "local", "invocation": "manual"}}, "ui": map[string]any{"customViews": []any{map[string]any{"viewId": "save", "actionId": "save", "entry": "ui/index.html"}}}}
	if _, err := store.SaveInstallation(ctx, installationSnapshot(t, store.ProjectKey(), pluginID, hash, manifest, 1, "enabled"), nil); err != nil {
		t.Fatal(err)
	}
	return pluginSurfaceAPIRequest{ProjectKey: store.ProjectKey(), PluginID: pluginID, ActionID: "save", Entry: "ui/index.html", PackageHash: hash, SessionEpoch: 7, InstallationRevision: 1, InstallationID: installationRecordID(t, store, pluginID), ActiveCollection: table, SurfaceToken: "surface-a", RequestID: "files-request"}, store
}

func TestPluginSurfaceImportFreezesUpsertAndRechecksInstallationAndFields(t *testing.T) {
	ctx := context.Background()
	f := newWorkspaceMutationReplayFixture(t)
	workspace := "11111111-1111-4111-8111-111111111111"
	defaults, err := v2.RecommendedDefaults(v2.LogicalText)
	if err != nil {
		t.Fatal(err)
	}
	defaults.Constraints.Unique.Enabled = true
	key := applySchemaProductField(t, f.pb, v2.FieldChangeIntent{Action: v2.ActionCreate, TableID: f.request.TableID, Draft: &v2.FieldDraft{DisplayName: "Unique key", LogicalType: v2.LogicalText, Value: defaults.Value, Constraints: defaults.Constraints, Storage: defaults.Storage, Display: defaults.Display}}, "files-key").Definition
	secret := createSchemaProductField(t, f.pb, f.request.TableID, v2.LogicalText, "Hidden secret", "files-secret").Definition
	file := createSchemaProductField(t, f.pb, f.request.TableID, v2.LogicalFile, "Documents", "files-documents").Definition.Identity.FieldID
	table, err := schemaexecution.Describe(ctx, f.pb, f.request.TableID)
	if err != nil {
		t.Fatal(err)
	}
	name := f.definition.Snapshot.Fields[0].Identity.FieldID
	source, err := queryschema.New(f.pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	kernel := mutation.New(f.pb, mutation.MetadataSchemaSource{})
	existingID := "filesexisting01"
	user := mutation.Request{ContractVersion: "2.0", RequestID: "files-seed", IdempotencyKey: "files-seed", TableID: table.Snapshot.TableID, SchemaRevision: table.Snapshot.SchemaRevision, Actor: mutation.Actor{Type: "user", ID: "test"}, Operations: []mutation.Operation{{Kind: mutation.OperationInsert, RecordID: &existingID, Values: map[string]any{key.Identity.FieldID: "existing", name: "before"}}}}
	if _, err = kernel.Apply(ctx, user); err != nil {
		t.Fatal(err)
	}
	input, store := surfaceIOInstallation(t, f.pb, workspace, table.Snapshot.TableID, []string{"id", name, key.Identity.FieldID})
	ports := &pluginSurfaceIO{plans: newImportPlanOwner(workspace)}
	call := func(method string, request any) (any, error) {
		input.Method = method
		input.Request, _ = json.Marshal(request)
		return executePluginSurfaceAPI(ctx, f.pb, source, kernel, workspace, input, nil, ports)
	}
	if _, err = call("data.ioProfile", map[string]any{"collection": table.Snapshot.TableID, "operation": "read", "fields": []string{"unknown-field"}}); surfaceErrorCode(t, err) != "plugin_read_denied" {
		t.Fatalf("unknown field profile: %v", err)
	}
	profile, err := call("data.ioProfile", map[string]any{"collection": table.Snapshot.TableID, "operation": "read", "fields": []string{name, file}})
	if err != nil {
		t.Fatal(err)
	}
	columns := profile.(map[string]any)
	if !slices.Contains(columns["fields"].([]string), file) {
		t.Fatal("file field missing from export projection")
	}
	for _, list := range []string{"create_fields", "update_fields"} {
		ids := columns[list].([]string)
		if slices.Contains(ids, file) || !slices.Contains(ids, name) {
			t.Fatalf("import %s must include the text field and exclude the file field: %v", list, ids)
		}
	}
	raw, _ := json.Marshal(profile)
	if !strings.Contains(string(raw), secret.Identity.FieldID) {
		t.Fatal("profile omitted ordinary field metadata")
	}
	mint := func(values map[string]any) (any, error) {
		return call("import.mint", map[string]any{"contract": importPlanContract, "collection": table.Snapshot.TableID, "grantId": "host-source", "schemaRevision": table.Snapshot.SchemaRevision, "capabilityHash": table.Snapshot.SchemaRevision, "sourceHash": "existing-source-contract", "mode": "upsert", "upsertKey": key.Identity.FieldID, "rows": []any{map[string]any{"sourceRow": 2, "values": values, "diagnostics": []any{}, "relationResolutions": []any{}}}})
	}
	if _, err = mint(map[string]any{key.Identity.FieldID: "existing", "unknown-field": "bad"}); surfaceErrorCode(t, err) != "plugin_write_denied" {
		t.Fatalf("unknown import field: %v", err)
	}

	if _, err = mint(map[string]any{key.Identity.FieldID: "existing", file: "document.txt"}); surfaceErrorCode(t, err) != "plugin_write_denied" {
		t.Fatalf("import accepted an explicit file field: %v", err)
	}
	created, createErr := mint(map[string]any{key.Identity.FieldID: "new-key", name: "created"})
	if createErr != nil {
		t.Fatal(createErr)
	}
	createdToken := created.(importPlanTokenReply)
	createdFrozen, createErr := call("import.freeze", map[string]any{"token": createdToken.Token, "grantId": "host-source", "collection": table.Snapshot.TableID})
	if createErr != nil {
		t.Fatal(createErr)
	}
	input.Request = createdFrozen.(map[string]any)["plan"].(json.RawMessage)
	input.RequestID = "files-legal-import"
	createdRequest, createErr := surfaceMutationRequest(ctx, f.pb, workspace, input, ports)
	if createErr != nil {
		t.Fatal(createErr)
	}
	if _, createErr = kernel.Apply(ctx, createdRequest); createErr != nil {
		t.Fatal(createErr)
	}
	input.RequestID = "files-request"
	exported, exportErr := call("data.exportQuery", map[string]any{"contract": "vibetable.plugin-query.v2", "collection": table.Snapshot.TableID, "fields": []string{name}, "pageSize": 100})
	if exportErr != nil {
		t.Fatal(exportErr)
	}
	exportPage := exported.(map[string]any)
	if _, exists := exportPage["clockPeriod"]; !exists {
		t.Fatal("export dropped volatile snapshot identity")
	}
	for _, rawRow := range exportPage["items"].([]any) {
		row := rawRow.(map[string]any)
		if len(row) != 1 || row["id"] != nil || row[secret.Identity.FieldID] != nil {
			t.Fatal("export projected hidden fields")
		}
	}
	token, err := mint(map[string]any{key.Identity.FieldID: "existing", name: "after"})
	if err != nil {
		t.Fatal(err)
	}
	minted := token.(importPlanTokenReply)
	frozen, err := call("import.freeze", map[string]any{"token": minted.Token, "grantId": "host-source", "collection": table.Snapshot.TableID})
	if err != nil {
		t.Fatal(err)
	}
	plan := frozen.(map[string]any)["plan"].(json.RawMessage)
	var planned struct {
		Operations []struct{ Kind, PrimaryKey, ExpectedDigest string }
	}
	if json.Unmarshal(plan, &planned) != nil || planned.Operations[0].Kind != "update" || planned.Operations[0].PrimaryKey != existingID || planned.Operations[0].ExpectedDigest == "" {
		t.Fatalf("upsert was not frozen: %s", plan)
	}
	changed := user
	changed.RequestID = "files-concurrent"
	changed.IdempotencyKey = changed.RequestID
	changed.Operations = []mutation.Operation{{Kind: mutation.OperationUpdate, RecordID: &existingID, Values: map[string]any{name: "concurrent"}}}
	if _, err = kernel.Apply(ctx, changed); err != nil {
		t.Fatal(err)
	}
	input.Request = plan
	checked, err := surfaceMutationRequest(ctx, f.pb, workspace, input, ports)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = kernel.Apply(ctx, checked); surfaceErrorCode(t, err) != "mutation.digest_conflict" {
		t.Fatalf("frozen target rematched instead of conflicting: %v", err)
	}
	page, err := query.NewPort(f.pb, source).QueryPage(ctx, table.Snapshot.TableID, query.TableQuery{Limit: 100})
	if err != nil || len(page.Rows) != 2 {
		t.Fatalf("invalid import wrote rows: %+v %v", page, err)
	}
	input.SurfaceToken = "surface-b"
	if _, err = call("import.freeze", map[string]any{"token": minted.Token, "grantId": "host-source", "collection": table.Snapshot.TableID}); surfaceErrorCode(t, err) != "plugin_plan_stale" {
		t.Fatalf("token transferred between surfaces: %v", err)
	}
	input.SurfaceToken = "surface-a"
	input.InstallationID = "replacement-installation"
	if _, err = call("file.authorize", map[string]any{"operation": "pickRead"}); surfaceErrorCode(t, err) != "plugin_cursor_stale" {
		t.Fatal("installation ABA admitted")
	}
	input.InstallationID = installationRecordID(t, store, input.PluginID)
	saved, _ := store.GetInstallation(ctx, store.ProjectKey(), input.PluginID)
	var disabled map[string]any
	_ = json.Unmarshal(saved, &disabled)
	disabled["status"] = "disabled"
	disabled["revision"] = 2
	revision := int64(1)
	bytes, _ := json.Marshal(disabled)
	if _, err = store.SaveInstallation(ctx, bytes, &revision); err != nil {
		t.Fatal(err)
	}
	if _, err = kernel.Apply(ctx, checked); surfaceErrorCode(t, err) != "plugin_read_denied" {
		t.Fatalf("revoked installation reached canonical import commit: %v", err)
	}
	if _, err = call("data.ioProfile", map[string]any{"collection": table.Snapshot.TableID, "operation": "read", "fields": []string{name}}); surfaceErrorCode(t, err) != "plugin_read_denied" {
		t.Fatalf("revoked export allowed: %v", err)
	}
}

func TestPluginSurfaceUpsertPreviewFollowsActualMatchesWithInsertRequiredChecks(t *testing.T) {
	ctx := context.Background()
	f := newWorkspaceMutationReplayFixture(t)
	workspace := "11111111-1111-4111-8111-111111111111"
	keyDefaults, err := v2.RecommendedDefaults(v2.LogicalText)
	if err != nil {
		t.Fatal(err)
	}
	keyDefaults.Constraints.Unique.Enabled = true
	key := applySchemaProductField(t, f.pb, v2.FieldChangeIntent{Action: v2.ActionCreate, TableID: f.request.TableID, Draft: &v2.FieldDraft{DisplayName: "Upsert key", LogicalType: v2.LogicalText, Value: keyDefaults.Value, Constraints: keyDefaults.Constraints, Storage: keyDefaults.Storage, Display: keyDefaults.Display}}, "preview-upsert-key").Definition
	requiredDefaults, err := v2.RecommendedDefaults(v2.LogicalText)
	if err != nil {
		t.Fatal(err)
	}
	requiredDefaults.Value.Required = true
	mandatory := applySchemaProductField(t, f.pb, v2.FieldChangeIntent{Action: v2.ActionCreate, TableID: f.request.TableID, Draft: &v2.FieldDraft{DisplayName: "Mandatory", LogicalType: v2.LogicalText, Value: requiredDefaults.Value, Constraints: requiredDefaults.Constraints, Storage: requiredDefaults.Storage, Display: requiredDefaults.Display}}, "preview-upsert-mandatory").Definition
	table, err := schemaexecution.Describe(ctx, f.pb, f.request.TableID)
	if err != nil {
		t.Fatal(err)
	}
	name := f.definition.Snapshot.Fields[0].Identity.FieldID
	source, err := queryschema.New(f.pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	kernel := mutation.New(f.pb, mutation.MetadataSchemaSource{})
	existingID := "upsertmatch0001"
	seed := mutation.Request{ContractVersion: "2.0", RequestID: "preview-seed", IdempotencyKey: "preview-seed", TableID: table.Snapshot.TableID, SchemaRevision: table.Snapshot.SchemaRevision, Actor: mutation.Actor{Type: "user", ID: "test"}, Operations: []mutation.Operation{{Kind: mutation.OperationInsert, RecordID: &existingID, Values: map[string]any{key.Identity.FieldID: "existing", mandatory.Identity.FieldID: "seed", name: "before"}}}}
	if _, err = kernel.Apply(ctx, seed); err != nil {
		t.Fatal(err)
	}
	input, _ := surfaceIOInstallation(t, f.pb, workspace, table.Snapshot.TableID, []string{"id", name, key.Identity.FieldID, mandatory.Identity.FieldID})
	ports := &pluginSurfaceIO{plans: newImportPlanOwner(workspace)}
	call := func(method string, request any) (any, error) {
		input.Method = method
		input.Request, _ = json.Marshal(request)
		return executePluginSurfaceAPI(ctx, f.pb, source, kernel, workspace, input, nil, ports)
	}
	preview := func(rows ...map[string]any) (importvalue.Result, error) {
		out, err := call("import.preview", map[string]any{"collection": table.Snapshot.TableID, "schemaRevision": table.Snapshot.SchemaRevision, "mode": "upsert", "upsertKey": key.Identity.FieldID, "rows": rows})
		if err != nil {
			return importvalue.Result{}, err
		}
		return out.(importvalue.Result), nil
	}
	normalized, err := preview(
		map[string]any{key.Identity.FieldID: "existing", name: "partial-after"},
		map[string]any{key.Identity.FieldID: "fresh", name: "created"},
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(normalized.Rows) != 2 {
		t.Fatalf("unexpected preview rows: %+v", normalized.Rows)
	}
	// The matched row keeps partial update semantics: no required diagnostics.
	for _, diagnostic := range normalized.Rows[0].Diagnostics {
		if diagnostic.Field == mandatory.Identity.FieldID {
			t.Fatalf("matched update row was normalized as insert: %+v", normalized.Rows[0].Diagnostics)
		}
	}
	// The unmatched row is an insert, so its missing required field is a checkable diagnostic.
	found := false
	for _, diagnostic := range normalized.Rows[1].Diagnostics {
		if diagnostic.Field == mandatory.Identity.FieldID && diagnostic.Code == "field.value.required" {
			found = true
		}
	}
	if !found {
		t.Fatalf("new insert row missed its required-field diagnostic: %+v", normalized.Rows[1].Diagnostics)
	}
}

func TestPluginSurfaceUpsertPreviewUsesSchemaDespiteLegacyOperations(t *testing.T) {
	ctx := context.Background()
	f := newWorkspaceMutationReplayFixture(t)
	workspace := "11111111-1111-4111-8111-111111111111"
	keyDefaults, err := v2.RecommendedDefaults(v2.LogicalText)
	if err != nil {
		t.Fatal(err)
	}
	keyDefaults.Constraints.Unique.Enabled = true
	key := applySchemaProductField(t, f.pb, v2.FieldChangeIntent{Action: v2.ActionCreate, TableID: f.request.TableID, Draft: &v2.FieldDraft{DisplayName: "Upsert key", LogicalType: v2.LogicalText, Value: keyDefaults.Value, Constraints: keyDefaults.Constraints, Storage: keyDefaults.Storage, Display: keyDefaults.Display}}, "grant-upsert-key").Definition
	createOnly := createSchemaProductField(t, f.pb, f.request.TableID, v2.LogicalText, "Create only", "grant-create-only").Definition
	updateOnly := createSchemaProductField(t, f.pb, f.request.TableID, v2.LogicalText, "Update only", "grant-update-only").Definition
	table, err := schemaexecution.Describe(ctx, f.pb, f.request.TableID)
	if err != nil {
		t.Fatal(err)
	}
	name := f.definition.Snapshot.Fields[0].Identity.FieldID
	source, err := queryschema.New(f.pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	kernel := mutation.New(f.pb, mutation.MetadataSchemaSource{})
	existingID := "grantmatch00001"
	seed := mutation.Request{ContractVersion: "2.0", RequestID: "grant-seed", IdempotencyKey: "grant-seed", TableID: table.Snapshot.TableID, SchemaRevision: table.Snapshot.SchemaRevision, Actor: mutation.Actor{Type: "user", ID: "test"}, Operations: []mutation.Operation{{Kind: mutation.OperationInsert, RecordID: &existingID, Values: map[string]any{key.Identity.FieldID: "existing", name: "seed"}}}}
	if _, err = kernel.Apply(ctx, seed); err != nil {
		t.Fatal(err)
	}
	preview := func(call func(string, any) (any, error), rows ...map[string]any) (importvalue.Result, error) {
		out, err := call("import.preview", map[string]any{"collection": table.Snapshot.TableID, "schemaRevision": table.Snapshot.SchemaRevision, "mode": "upsert", "upsertKey": key.Identity.FieldID, "rows": rows})
		if err != nil {
			return importvalue.Result{}, err
		}
		return out.(importvalue.Result), nil
	}
	install := func(pluginID string, dataGrants []any) func(string, any) (any, error) {
		t.Helper()
		store := pluginstore.New(f.pb, workspace)
		hash := strings.Repeat("b", 64)
		manifest := map[string]any{"$schema": "vibetable.plugin-manifest.v2", "pluginId": pluginID, "version": "1.0.0", "displayName": map[string]any{}, "description": map[string]any{}, "compatibility": map[string]any{"pluginApi": "3.x"}, "permissions": map[string]any{"files": []string{"pickRead", "pickWrite"}, "data": dataGrants}, "actions": []any{map[string]any{"actionId": "save", "risk": "write", "mode": "local", "invocation": "manual"}}, "ui": map[string]any{"customViews": []any{map[string]any{"viewId": "save", "actionId": "save", "entry": "ui/index.html"}}}}
		if _, err := store.SaveInstallation(ctx, installationSnapshot(t, store.ProjectKey(), pluginID, hash, manifest, 1, "enabled"), nil); err != nil {
			t.Fatal(err)
		}
		input := pluginSurfaceAPIRequest{ProjectKey: store.ProjectKey(), PluginID: pluginID, ActionID: "save", Entry: "ui/index.html", PackageHash: hash, SessionEpoch: 7, InstallationRevision: 1, InstallationID: installationRecordID(t, store, pluginID), ActiveCollection: table.Snapshot.TableID, SurfaceToken: "surface-grants", RequestID: "grants-request"}
		ports := &pluginSurfaceIO{plans: newImportPlanOwner(workspace)}
		return func(method string, request any) (any, error) {
			input.Method = method
			input.Request, _ = json.Marshal(request)
			return executePluginSurfaceAPI(ctx, f.pb, source, kernel, workspace, input, nil, ports)
		}
	}
	collection := table.Snapshot.TableID

	t.Run("split grants authorize each row by its actual operation", func(t *testing.T) {
		call := install("com.example.grants.split", []any{
			map[string]any{"collection": collection, "operations": []string{"read", "query", "create"}, "fields": []string{"id", name, key.Identity.FieldID, createOnly.Identity.FieldID}},
			map[string]any{"collection": collection, "operations": []string{"update"}, "fields": []string{"id", name, key.Identity.FieldID, updateOnly.Identity.FieldID}},
		})
		// ioProfile advertises schema-writable fields on both lists.
		profile, err := call("data.ioProfile", map[string]any{"collection": collection, "operation": "create", "fields": []string{}, "mode": "upsert"})
		if err != nil {
			t.Fatal(err)
		}
		column := func(listKey string, field string) bool {
			for _, item := range profile.(map[string]any)[listKey].([]string) {
				if item == field {
					return true
				}
			}
			return false
		}
		if !column("create_fields", createOnly.Identity.FieldID) || !column("create_fields", updateOnly.Identity.FieldID) {
			t.Fatalf("create_fields is not the create grant: %v", profile.(map[string]any)["create_fields"])
		}
		if !column("update_fields", updateOnly.Identity.FieldID) || !column("update_fields", createOnly.Identity.FieldID) {
			t.Fatalf("update_fields is not the update grant: %v", profile.(map[string]any)["update_fields"])
		}
		if !column("fields", createOnly.Identity.FieldID) || !column("fields", updateOnly.Identity.FieldID) {
			t.Fatal("visibility dropped the union of both import grants")
		}
		normalized, err := preview(call,
			map[string]any{key.Identity.FieldID: "existing", updateOnly.Identity.FieldID: "after"},
			map[string]any{key.Identity.FieldID: "fresh", createOnly.Identity.FieldID: "created"},
			map[string]any{key.Identity.FieldID: "existing", createOnly.Identity.FieldID: "update-row"},
			map[string]any{key.Identity.FieldID: "fresh-2", updateOnly.Identity.FieldID: "insert-row"},
		)
		if err != nil {
			t.Fatal(err)
		}
		if len(normalized.Rows) != 4 {
			t.Fatalf("unexpected preview rows: %+v", normalized.Rows)
		}
		if len(normalized.Rows[0].Diagnostics) != 0 || len(normalized.Rows[1].Diagnostics) != 0 {
			t.Fatalf("authorized heterogeneous rows were denied: %+v %+v", normalized.Rows[0].Diagnostics, normalized.Rows[1].Diagnostics)
		}
		if len(normalized.Rows[2].Diagnostics) != 0 {
			t.Fatalf("matched update row kept a create-only field without a diagnostic: %+v", normalized.Rows[2].Diagnostics)
		}
		if len(normalized.Rows[3].Diagnostics) != 0 {
			t.Fatalf("new insert row kept an update-only field without a diagnostic: %+v", normalized.Rows[3].Diagnostics)
		}
	})

	t.Run("legacy create-only metadata allows an ordinary update plan", func(t *testing.T) {
		call := install("com.example.grants.create", []any{
			map[string]any{"collection": collection, "operations": []string{"read", "query", "create"}, "fields": []string{"id", name, key.Identity.FieldID}},
		})
		normalized, err := preview(call,
			map[string]any{key.Identity.FieldID: "existing", name: "after"},
			map[string]any{key.Identity.FieldID: "fresh", name: "created"},
		)
		if err != nil {
			t.Fatal(err)
		}
		if len(normalized.Rows[0].Diagnostics) != 0 {
			t.Fatalf("matched row without an update grant was not checkable: %+v", normalized.Rows[0].Diagnostics)
		}
		if len(normalized.Rows[1].Diagnostics) != 0 {
			t.Fatalf("insert row was denied: %+v", normalized.Rows[1].Diagnostics)
		}
		mint := func(values map[string]any) (any, error) {
			return call("import.mint", map[string]any{"contract": importPlanContract, "collection": collection, "grantId": "host-source", "schemaRevision": table.Snapshot.SchemaRevision, "capabilityHash": table.Snapshot.SchemaRevision, "sourceHash": "grant-source-contract", "mode": "upsert", "upsertKey": key.Identity.FieldID, "rows": []any{map[string]any{"sourceRow": 2, "values": values, "diagnostics": []any{}, "relationResolutions": []any{}}}})
		}
		if _, err = mint(map[string]any{key.Identity.FieldID: "existing", name: "after"}); err != nil {
			t.Fatalf("mint rejected a valid update: %v", err)
		}
		if _, err = mint(map[string]any{key.Identity.FieldID: "existing", "unknown-field": "after"}); surfaceErrorCode(t, err) != "plugin_write_denied" {
			t.Fatalf("mint accepted an unknown field: %v", err)
		}
	})

	t.Run("legacy update-only metadata allows ordinary inserts", func(t *testing.T) {
		call := install("com.example.grants.update", []any{
			map[string]any{"collection": collection, "operations": []string{"read", "query", "update"}, "fields": []string{"id", name, key.Identity.FieldID}},
		})
		normalized, err := preview(call,
			map[string]any{key.Identity.FieldID: "existing", name: "after"},
			map[string]any{key.Identity.FieldID: "fresh", name: "created"},
		)
		if err != nil {
			t.Fatal(err)
		}
		if len(normalized.Rows[0].Diagnostics) != 0 {
			t.Fatalf("matched update row was denied: %+v", normalized.Rows[0].Diagnostics)
		}
		if len(normalized.Rows[1].Diagnostics) != 0 {
			t.Fatalf("insert row without a create grant was not checkable: %+v", normalized.Rows[1].Diagnostics)
		}
	})

	t.Run("upsert requires a usable key before preview", func(t *testing.T) {
		call := install("com.example.grants.keys", []any{
			map[string]any{"collection": collection, "operations": []string{"read", "query", "create", "update"}, "fields": []string{"id", name, key.Identity.FieldID, createOnly.Identity.FieldID}},
		})
		rows := []map[string]any{{key.Identity.FieldID: "existing", name: "after"}}
		for _, upsertKey := range []any{nil, ""} {
			if _, err = call("import.preview", map[string]any{"collection": collection, "schemaRevision": table.Snapshot.SchemaRevision, "mode": "upsert", "upsertKey": upsertKey, "rows": rows}); surfaceErrorCode(t, err) != "plugin_capability_invalid" {
				t.Fatalf("missing upsert key preview returned %v", err)
			}
		}
		// A key outside the read grant or a readable non-unique field stays denied.
		if _, err = call("import.preview", map[string]any{"collection": collection, "schemaRevision": table.Snapshot.SchemaRevision, "mode": "upsert", "upsertKey": updateOnly.Identity.FieldID, "rows": rows}); surfaceErrorCode(t, err) != "plugin_write_denied" {
			t.Fatalf("unauthorized upsert key preview returned %v", err)
		}
		if _, err = call("import.preview", map[string]any{"collection": collection, "schemaRevision": table.Snapshot.SchemaRevision, "mode": "upsert", "upsertKey": name, "rows": rows}); surfaceErrorCode(t, err) != "plugin_write_denied" {
			t.Fatalf("non-unique upsert key preview returned %v", err)
		}
	})
}

func TestPluginSurfaceRecordNotFoundAfterConfirmationIsADefiniteRejection(t *testing.T) {
	// The P2 race is a delete plan whose target disappears after native
	// confirmation; the update variant keeps the original coverage.
	for _, kind := range []string{"update", "delete"} {
		t.Run(kind, func(t *testing.T) {
			ctx := context.Background()
			f := newWorkspaceMutationReplayFixture(t)
			workspace := "11111111-1111-4111-8111-111111111111"
			table, err := schemaexecution.Describe(ctx, f.pb, f.request.TableID)
			if err != nil {
				t.Fatal(err)
			}
			name := f.definition.Snapshot.Fields[0].Identity.FieldID
			source, err := queryschema.New(f.pb.DataDir())
			if err != nil {
				t.Fatal(err)
			}
			kernel := mutation.New(f.pb, mutation.MetadataSchemaSource{})
			tracedID := "traceddelete001"
			seed := mutation.Request{ContractVersion: "2.0", RequestID: "not-found-seed", IdempotencyKey: "not-found-seed", TableID: table.Snapshot.TableID, SchemaRevision: table.Snapshot.SchemaRevision, Actor: mutation.Actor{Type: "user", ID: "test"}, Operations: []mutation.Operation{{Kind: mutation.OperationInsert, RecordID: &tracedID, Values: map[string]any{name: "before"}}}}
			if _, err = kernel.Apply(ctx, seed); err != nil {
				t.Fatal(err)
			}
			page, err := query.NewPort(f.pb, source).QueryPage(ctx, table.Snapshot.TableID, query.TableQuery{Limit: 10})
			if err != nil {
				t.Fatal(err)
			}
			digest, _ := page.Rows[0][productrow.DigestField].(string)
			input, _ := surfaceIOInstallation(t, f.pb, workspace, table.Snapshot.TableID, []string{"id", name}, "read", "query", "create", "update", "delete")
			call := func(method string, request any) (any, error) {
				input.Method = method
				input.Request, _ = json.Marshal(request)
				return executePluginSurfaceAPI(ctx, f.pb, source, kernel, workspace, input, f.runtime.CoordinateBusinessWrite)
			}
			operation := map[string]any{"kind": kind, "primaryKey": tracedID, "expectedDigest": digest}
			if kind == "update" {
				operation["values"] = map[string]any{name: "after"}
			}
			mutationPlan := map[string]any{"contract": "vibetable.surface-mutation-plan.v1", "collection": table.Snapshot.TableID, "schemaRevision": table.Snapshot.SchemaRevision, "operations": []any{operation}}
			if _, err = call("mutation.preview", mutationPlan); err != nil {
				t.Fatal(err)
			}
			input.RequestID = "not-found-race"
			if _, err = call("audit.start", map[string]any{"taskId": "task-not-found-race", "plan": mutationPlan}); err != nil {
				t.Fatal(err)
			}
			// The row is deleted elsewhere between native confirmation and commit.
			record, err := f.pb.FindRecordById(f.definition.PhysicalName, tracedID)
			if err != nil {
				t.Fatal(err)
			}
			if err = f.pb.Delete(record); err != nil {
				t.Fatal(err)
			}
			result, err := call("mutation.commit", mutationPlan)
			if surfaceErrorCode(t, err) != "mutation.record.not_found" {
				t.Fatalf("raced %s returned %v", kind, err)
			}
			if outcome := surfaceCommitOutcome(ctx, f.pb, workspace, input, result, surfaceErrorCode(t, err)); outcome != "not-committed" {
				t.Fatalf("record-not-found must stay a definite not-committed rejection: %s", outcome)
			}
		})
	}
	// Codes outside the definite set keep the true unknown boundary.
	ctx := context.Background()
	f := newWorkspaceMutationReplayFixture(t)
	workspace := "11111111-1111-4111-8111-111111111111"
	input := pluginSurfaceAPIRequest{ProjectKey: workspace, PluginID: "plugin", InstallationID: "install", InstallationRevision: 1, SessionEpoch: 7, SurfaceToken: "surface"}
	if outcome := surfaceCommitOutcome(ctx, f.pb, workspace, input, nil, "mutation.storage.failed"); outcome != "unknown" {
		t.Fatalf("unknown boundary weakened: %s", outcome)
	}
}

func TestPluginSurfaceAttachmentsBindOwnerFieldAndUseCanonicalKernel(t *testing.T) {
	ctx := context.Background()
	f := newFileListFixture(t)
	workspace := "11111111-1111-4111-8111-111111111111"
	source, err := queryschema.New(f.pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	input, _ := surfaceIOInstallation(t, f.pb, workspace, f.tableID, []string{"id", f.fieldID})
	ports := &pluginSurfaceIO{attachments: f.manager}
	kernel := mutation.New(f.pb, mutation.MetadataSchemaSource{}, mutation.WithAttachmentManager(f.manager))
	call := func(method string, request any) (any, error) {
		input.Method = method
		input.Request, _ = json.Marshal(request)
		return executePluginSurfaceAPI(ctx, f.pb, source, kernel, workspace, input, nil, ports)
	}
	stage := map[string]any{"collection": f.tableID, "recordId": f.recordID, "fieldId": f.fieldID, "name": "synthetic.png", "base64": base64.StdEncoding.EncodeToString(f.content), "handle": "host-upload", "fileGrantId": "host-file", "runId": "host-run"}
	if _, err = call("attachment.stage", stage); err != nil {
		t.Fatal(err)
	}
	page, err := query.NewPort(f.pb, source).QueryPage(ctx, f.tableID, query.TableQuery{Limit: 100})
	if err != nil {
		t.Fatal(err)
	}
	digest := page.Rows[0][productrow.DigestField]
	table, err := schemaexecution.Describe(ctx, f.pb, f.tableID)
	if err != nil {
		t.Fatal(err)
	}
	plan, _ := json.Marshal(map[string]any{"contract": "vibetable.surface-mutation-plan.v1", "collection": f.tableID, "schemaRevision": table.Snapshot.SchemaRevision, "operations": []any{map[string]any{"kind": "setAttachments", "primaryKey": f.recordID, "expectedDigest": digest, "fieldId": f.fieldID, "uploadHandles": []string{"host-upload"}, "removeAttachmentIds": []string{}}}})
	input.Request = plan
	input.SurfaceToken = "surface-b"
	if _, err = surfaceMutationRequest(ctx, f.pb, workspace, input, ports); surfaceErrorCode(t, err) != "plugin_write_denied" {
		t.Fatalf("stage transferred surfaces: %v", err)
	}
	input.SurfaceToken = "surface-a"
	request, err := surfaceMutationRequest(ctx, f.pb, workspace, input, ports)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = kernel.Apply(ctx, request); err != nil {
		t.Fatal(err)
	}
	listed, err := call("attachment.list", map[string]any{"collection": f.tableID, "recordId": f.recordID, "fieldId": f.fieldID})
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(listed)
	if strings.Contains(string(raw), "downloadCapability") || strings.Contains(string(raw), "sha256") {
		t.Fatalf("internal ticket leaked: %s", raw)
	}
	refs, err := f.manager.RefsByID(ctx, f.pb, f.tableID, f.recordID, f.fieldID)
	if err != nil || len(refs) != 1 {
		t.Fatal(err)
	}
	block, err := call("attachment.read", map[string]any{"attachmentId": refs[0].AttachmentID, "offset": 0})
	if err != nil {
		t.Fatal(err)
	}
	if block.(map[string]any)["base64"] != base64.StdEncoding.EncodeToString(f.content) {
		t.Fatal("attachment read differs")
	}
	ref, err := attachments.ParseReference(refs[0].AttachmentID, workspace)
	if err != nil {
		t.Fatal(err)
	}
	ref.RecordID = "anotherrecord01"
	if _, err = call("attachment.read", map[string]any{"attachmentId": ref.Encode(), "offset": 0}); err == nil {
		t.Fatal("attachment crossed records")
	}
	if _, err = call("attachment.drop", map[string]any{"handles": []string{"host-upload"}}); err != nil {
		t.Fatal(err)
	}
	if _, err = surfaceMutationRequest(ctx, f.pb, workspace, func() pluginSurfaceAPIRequest { copy := input; copy.Request = plan; return copy }(), ports); surfaceErrorCode(t, err) != "plugin_write_denied" {
		t.Fatal("dropped stage reused")
	}
}

func TestPluginSurfaceImportCleanupKeepsUnknownAndReleasesOnlyOwnedUnsubmittedPlans(t *testing.T) {
	owner := newImportPlanOwner("workspace")
	ports := &pluginSurfaceIO{plans: owner}
	input := pluginSurfaceAPIRequest{PluginID: "plugin", InstallationID: "install", InstallationRevision: 1, SessionEpoch: 7, SurfaceToken: "surface", ProjectKey: "workspace"}
	mint := func() importPlanTokenReply {
		t.Helper()
		token, err := owner.mint(importPlanMintRequest{Contract: importPlanContract, Collection: "table", GrantID: "grant", SchemaRevision: "schema", CapabilityHash: "schema", SourceHash: "existing-source-contract", Mode: "create_only", Rows: []json.RawMessage{json.RawMessage(`{}`)}, pluginOwner: surfaceIOOwner(input)})
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	drop := func(surface string) {
		t.Helper()
		copy := input
		copy.Method = "import.drop"
		copy.SurfaceToken = surface
		copy.Request = json.RawMessage(`{"grantId":"grant"}`)
		if _, err := ports.cleanupImport(copy); err != nil {
			t.Fatal(err)
		}
	}
	token := mint()
	drop("foreign")
	if owner.plans[token.Token] == nil {
		t.Fatal("foreign surface dropped plan")
	}
	drop("surface")
	if owner.plans[token.Token] != nil {
		t.Fatal("unsubmitted plan leaked")
	}
	for i := 0; i < 20; i++ {
		mint()
		drop("surface")
	}
	token = mint()
	claim, err := owner.stage(importPlanStageRequest{Contract: importPlanContract, Token: token.Token, GrantID: "grant", Collection: "table", Mode: "create_only", CapabilityHash: "schema"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = owner.bind(importPlanBindRequest{Contract: importPlanContract, Token: token.Token, Attempt: claim.Attempt, IdempotencyPrefix: "native-run"}); err != nil {
		t.Fatal(err)
	}
	drop("surface")
	if owner.plans[token.Token] == nil {
		t.Fatal("bound plan lost unknown recovery state")
	}
	input.Method = "import.settle"
	input.Request, _ = json.Marshal(importPlanSettleRequest{Contract: importPlanContract, Token: token.Token, Attempt: claim.Attempt, Outcome: "unknown"})
	if _, err = ports.cleanupImport(input); err != nil {
		t.Fatal(err)
	}
	if !owner.plans[token.Token].inFlight {
		t.Fatal("unknown released its claim")
	}
	input.Request, _ = json.Marshal(importPlanSettleRequest{Contract: importPlanContract, Token: token.Token, Attempt: claim.Attempt, Outcome: "committed"})
	if _, err = ports.cleanupImport(input); err != nil {
		t.Fatal(err)
	}
	if owner.plans[token.Token] != nil {
		t.Fatal("settled plugin plan kept its capacity slot")
	}
}
