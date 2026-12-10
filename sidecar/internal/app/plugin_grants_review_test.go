package app

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/pluginstore"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

// Historical package metadata retained in compatibility fixtures.
type pluginReadGrant struct {
	Collection string   `json:"collection"`
	Operations []string `json:"operations"`
	Fields     []string `json:"fields"`
}

func changeDataGrants(t *testing.T, store *pluginstore.Service, input pluginSurfaceAPIRequest, grants []pluginReadGrant) pluginSurfaceAPIRequest {
	t.Helper()
	raw, err := store.GetInstallation(t.Context(), input.ProjectKey, input.PluginID)
	if err != nil {
		t.Fatal(err)
	}
	var installation map[string]any
	if err = json.Unmarshal(raw, &installation); err != nil {
		t.Fatal(err)
	}
	installation["manifest"].(map[string]any)["permissions"].(map[string]any)["data"] = grants
	previous := input.InstallationRevision
	input.InstallationRevision++
	installation["revision"] = input.InstallationRevision
	raw, _ = json.Marshal(installation)
	if _, err = store.SaveInstallation(t.Context(), raw, &previous); err != nil {
		t.Fatal(err)
	}
	return input
}

func TestPluginMappedReadGrantAndExplicitWritesShareTableWithoutElevation(t *testing.T) {
	pb, workspace, input, domain, preview, mapped := existingModelMapping(t)
	ctx := context.Background()
	editable := createSchemaProductField(t, pb, mapped.TableID, v2.LogicalText, "显式可写字段", "grant-editable")
	store := pluginstore.New(pb, workspace)
	input = changeDataGrants(t, store, input, []pluginReadGrant{
		{Collection: "$active", Operations: []string{"read", "query", "create", "update"}, Fields: []string{"id"}},
		{Collection: mapped.TableID, Operations: []string{"read", "query", "create", "update"}, Fields: []string{editable.FieldID}},
	})
	input.ActiveCollection = mapped.TableID
	result, err := modelCall(t, pb, workspace, input, domain, "model.preview", modelPreviewRequest{Mode: "map", Mappings: preview.Bindings})
	if err != nil || len(result.(modelPreview).Diagnostics) != 0 {
		t.Fatalf("mapping: %+v %v", result, err)
	}
	if _, err := modelCall(t, pb, workspace, input, domain, "model.commit", map[string]any{"requestId": result.(modelPreview).RequestID}); err != nil {
		t.Fatal(err)
	}
	source, err := queryschema.New(pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	describe, _ := json.Marshal(map[string]any{"accepts": []string{pluginDataContract}, "collection": mapped.TableID})
	metadata, err := executePluginData(ctx, pb, source, workspace, pluginDataRequest{InstallationID: input.InstallationID, PackageHash: input.PackageHash, InstallationRevision: input.InstallationRevision, ProjectKey: input.ProjectKey, PluginID: input.PluginID, ActiveCollection: input.ActiveCollection, Operation: "describe", Request: describe})
	if err != nil {
		t.Fatal(err)
	}
	fields := map[string]bool{}
	for _, field := range metadata["fields"].([]any) {
		fields[field.(map[string]any)["fieldId"].(string)] = true
	}
	if !fields["id"] || !fields[mapped.FieldID] || !fields[editable.FieldID] {
		t.Fatalf("mapped fields shadowed: %+v", fields)
	}
	input.Request, _ = json.Marshal(map[string]any{"contract": "vibetable.surface-mutation-plan.v1", "collection": mapped.TableID, "schemaRevision": editable.SchemaRevision, "operations": []any{map[string]any{"kind": "create", "values": map[string]any{editable.FieldID: "allowed"}}}})
	authorized, err := surfaceMutationRequest(ctx, pb, workspace, input)
	if err != nil {
		t.Fatalf("explicit same-operation union denied: %v", err)
	}
	input.Request, _ = json.Marshal(map[string]any{"contract": "vibetable.surface-mutation-plan.v1", "collection": mapped.TableID, "schemaRevision": editable.SchemaRevision, "operations": []any{map[string]any{"kind": "create", "values": map[string]any{mapped.FieldID: "read-only"}}}})
	if _, err := surfaceMutationRequest(ctx, pb, workspace, input); err != nil {
		t.Fatalf("ordinary field hidden by legacy model declaration: %v", err)
	}
	if _, err := store.SetEnabled(ctx, input.ProjectKey, input.PluginID, false); err != nil {
		t.Fatal(err)
	}
	if err := authorized.Authorize(ctx, pb); err == nil {
		t.Fatal("revoked installation retained transaction authorization")
	}
}
