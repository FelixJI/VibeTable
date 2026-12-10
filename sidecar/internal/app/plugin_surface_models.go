package app

import (
	"context"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"fmt"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/security"
	"github.com/vibetable/vibetable/sidecar/internal/fieldchange"
	"github.com/vibetable/vibetable/sidecar/internal/pluginmodel"
	"github.com/vibetable/vibetable/sidecar/internal/pluginstore"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaapi"
	"github.com/vibetable/vibetable/sidecar/internal/schemacore"
	"github.com/vibetable/vibetable/sidecar/internal/writecoordinator"
)

type modelStep struct {
	Kind        string `json:"kind"`
	Entity      string `json:"entity"`
	Field       string `json:"field,omitempty"`
	OperationID string `json:"operationId"`
}
type modelPreview struct {
	pluginmodel.State
	PreviousRequestID string               `json:"previousRequestId,omitempty"`
	Changes           []modelBindingChange `json:"changes,omitempty"`
	Mode              string               `json:"mode"`
	ExpiresAt         time.Time            `json:"expiresAt"`
	Steps             []modelStep          `json:"steps"`
	Diagnostics       []v2.Diagnostic      `json:"diagnostics"`
}
type modelPreviewRequest struct {
	Mode     string                         `json:"mode"`
	Mappings map[string]pluginmodel.Binding `json:"mappings,omitempty"`
}

func (installed *pluginSurfaceInstallation) checkModel(ctx context.Context, app core.App, input pluginSurfaceAPIRequest) error {
	_, err := loadCompletedModel(ctx, app, input.ProjectKey, input.PluginID, &installed.pluginInstallation, nil)
	return err
}

func surfaceModelInstallation(ctx context.Context, app core.App, workspace string, input pluginSurfaceAPIRequest) (pluginSurfaceInstallation, error) {
	installed, err := surfaceInstallation(ctx, app, workspace, input)
	if err == nil {
		err = installed.checkModel(ctx, app, input)
	}
	return installed, err
}

func (installed *pluginSurfaceInstallation) archivePolicy(ctx context.Context, app core.App, input pluginSurfaceAPIRequest, table, field string) (*pluginmodel.FilePolicy, error) {
	model := installed.Manifest.Permissions.Model
	if model == nil {
		return nil, nil
	}
	hasArchive := false
	for _, entity := range model.Entities {
		for _, spec := range entity.Fields {
			if spec.File != nil {
				hasArchive = true
				break
			}
		}
		if hasArchive {
			break
		}
	}
	if !hasArchive {
		return nil, nil
	}
	progress, err := installedModelProgress(ctx, app, input.ProjectKey, input.PluginID, &installed.pluginInstallation)
	if err != nil || progress == nil {
		return nil, err
	}
	for _, entity := range model.Entities {
		binding := progress.State.Bindings[entity.Key]
		if binding.TableID != table {
			continue
		}
		for _, spec := range entity.Fields {
			if spec.File != nil && binding.Fields[spec.Key] == field {
				return spec.File, validateModelBindings(ctx, app, progress.State, nil)
			}
		}
	}
	return nil, nil
}

func loadCompletedModel(ctx context.Context, app core.App, project, plugin string, installed *pluginInstallation, revisions map[string]string) (*pluginmodel.Progress, error) {
	progress, err := installedModelProgress(ctx, app, project, plugin, installed)
	if err != nil || progress == nil {
		return nil, err
	}
	return progress, validateModelBindings(ctx, app, progress.State, revisions)
}

// installedModelProgress returns the latest completed binding for this exact installation and model.
func installedModelProgress(ctx context.Context, app core.App, project, plugin string, installed *pluginInstallation) (*pluginmodel.Progress, error) {
	if installed.Manifest.Permissions.Model == nil {
		return nil, nil
	}
	completed, err := completedModelHistory(ctx, app, project, plugin)
	if err != nil {
		return nil, err
	}
	for i := len(completed) - 1; i >= 0; i-- {
		s := completed[i]
		if s.State.InstallationID != installed.InstallationID || s.State.InstallationRevision != installed.Revision || !pluginmodel.Equal(s.State.Model, *installed.Manifest.Permissions.Model) {
			continue
		}
		return &s, nil
	}
	return nil, nil
}

func executeSurfaceModel(ctx context.Context, app core.App, workspace string, input pluginSurfaceAPIRequest, domain *schemaFieldChangeDomain, installed pluginSurfaceInstallation, err error) (any, error) {
	var stale *modelBindingStale
	if err != nil && !errors.As(err, &stale) {
		return nil, err
	}
	if stale != nil {
		// Authentication succeeded but the old binding cannot confer any data access.
		// Permit inspection and exact repair only. Every write rechecks the old and new identities.
		switch input.Method {
		case "model.read", "model.status", "model.catalog":
		case "model.preview":
			var req modelPreviewRequest
			if decodePluginParams(input.Request, &req) != nil || (req.Mode != "repair" && req.Mode != "map") {
				return nil, err
			}
		case "model.commit":
			var req struct {
				RequestID string `json:"requestId"`
			}
			if decodePluginParams(input.Request, &req) != nil {
				return nil, err
			}
			plan, e := loadModelPreview(ctx, app, workspace, input, req.RequestID)
			if e != nil || plan.Mode != "repair" || len(plan.Changes) == 0 || plan.InstallationID != input.InstallationID || plan.InstallationRevision != input.InstallationRevision {
				return nil, err
			}
		default:
			return nil, err
		}
	}
	model := installed.Manifest.Permissions.Model
	if model == nil || model.Validate() != nil {
		return nil, pluginDataError("plugin_model_denied")
	}
	states, err := pluginmodel.States(ctx, app, input.ProjectKey, input.PluginID)
	if err != nil {
		return nil, err
	}
	switch input.Method {
	case "model.read", "model.status":
		var request struct {
			RequestID string `json:"requestId,omitempty"`
		}
		if decodePluginParams(input.Request, &request) != nil || input.Method == "model.status" && request.RequestID == "" {
			return nil, pluginDataError("plugin_capability_invalid")
		}
		for i := len(states) - 1; i >= 0; i-- {
			s := states[i]
			if s.Model.ModelID == model.ModelID && (request.RequestID == "" || s.RequestID == request.RequestID) && s.InstallationID == input.InstallationID {
				if s.InstallationRevision != input.InstallationRevision || !pluginmodel.Equal(s.Model, *model) {
					if input.Method == "model.read" {
						break
					}
					return nil, pluginDataError("plugin_plan_stale")
				}
				public := modelPublicState(s)
				if public.Status == "completed" {
					diagnostics, err := modelDiagnostics(ctx, app, public, nil)
					if err != nil {
						return nil, err
					}
					if len(diagnostics) != 0 {
						public.Status = "stale"
						public.Diagnostics = diagnostics
					}
				}
				return public, nil
			}
		}
		return map[string]any{"contract": pluginmodel.Contract, "status": "unconfigured", "bindings": map[string]any{}}, nil
	case "model.catalog":
		return surfaceModelCatalog(ctx, app, workspace, input)
	case "model.preview":
		if installed.ActionRisk == "read" {
			return nil, pluginDataError("plugin_write_denied")
		}
		if domain == nil {
			return nil, pluginDataError("plugin_api_unsupported")
		}
		var request modelPreviewRequest
		if decodePluginParams(input.Request, &request) != nil || (request.Mode != "create" && request.Mode != "map" && request.Mode != "repair") {
			return nil, pluginDataError("plugin_capability_invalid")
		}
		return previewSurfaceModel(ctx, app, workspace, input, installed, request, states, domain)
	case "model.commit":
		if installed.ActionRisk == "read" {
			return nil, pluginDataError("plugin_write_denied")
		}
		if domain == nil {
			return nil, pluginDataError("plugin_api_unsupported")
		}
		var request struct {
			RequestID string `json:"requestId"`
		}
		if decodePluginParams(input.Request, &request) != nil || request.RequestID == "" {
			return nil, pluginDataError("plugin_capability_invalid")
		}
		return commitSurfaceModel(ctx, app, workspace, input, installed, request.RequestID, domain)
	}
	return nil, pluginDataError("plugin_capability_invalid")
}

const modelCatalogPageSize = 32

// Match PocketBase router.Event.JSON, including its legacy-data options.
func modelCatalogFits(page map[string]any) (bool, error) {
	wire, err := jsonv2.Marshal(page, jsontext.AllowDuplicateNames(true), jsontext.AllowInvalidUTF8(true))
	return len(wire) <= maxMutationRequestBytes, err
}

func appendModelCatalogItem(page map[string]any, key, nextKey string, item, next any) (bool, error) {
	items := page[key].([]any)
	previousNext := page[nextKey]
	page[key], page[nextKey] = append(items, item), next
	fits, err := modelCatalogFits(page)
	if err != nil || fits {
		return fits, err
	}
	page[key], page[nextKey] = items, previousNext
	if len(items) == 0 {
		return false, pluginDataError("plugin_message_too_large")
	}
	return false, nil
}

// Host-only summaries; field pages bind the selected table's current schema revision.
func surfaceModelCatalog(ctx context.Context, app core.App, workspace string, input pluginSurfaceAPIRequest) (map[string]any, error) {
	var request struct {
		AfterTableID   string `json:"afterTableId,omitempty"`
		TableID        string `json:"tableId,omitempty"`
		SchemaRevision string `json:"schemaRevision,omitempty"`
		Offset         int    `json:"offset,omitempty"`
	}
	if decodePluginParams(input.Request, &request) != nil || request.Offset < 0 {
		return nil, pluginDataError("plugin_capability_invalid")
	}
	var result map[string]any
	err := app.RunInTransaction(func(tx core.App) error {
		installed, err := surfaceModelInstallation(ctx, tx, workspace, input)
		var stale *modelBindingStale
		if err != nil && !(errors.As(err, &stale)) {
			return err
		}
		catalog := schemaapi.New(tx)
		if request.TableID != "" {
			if request.AfterTableID != "" || request.SchemaRevision == "" {
				return pluginDataError("plugin_capability_invalid")
			}
			table, collection, err := describeModelTable(ctx, tx, request.TableID)
			if err != nil {
				return err
			}
			if collection == nil || table.Snapshot.SchemaRevision != request.SchemaRevision || request.Offset > len(table.Snapshot.Fields) {
				return pluginDataError("plugin_plan_stale")
			}
			checkedPairs := map[[2]string]bool{}
			result = map[string]any{"tableId": request.TableID, "schemaRevision": request.SchemaRevision, "fields": []any{}, "nextOffset": nil}
			for index := request.Offset; index < len(table.Snapshot.Fields); index++ {
				if len(result["fields"].([]any)) == modelCatalogPageSize {
					result["nextOffset"] = index
					break
				}
				field := table.Snapshot.Fields[index]
				code, err := modelFieldCode(ctx, tx, request.TableID, collection, field, checkedPairs)
				if err != nil {
					return err
				}
				if field.Lifecycle.State == "active" && code == "" {
					var next any
					if index+1 < len(table.Snapshot.Fields) {
						next = index + 1
					}
					item := map[string]any{"fieldId": field.Identity.FieldID, "displayName": field.DisplayName, "logicalType": field.LogicalType}
					if field.File != nil {
						item["file"] = field.File
					}
					if field.LogicalType == v2.LogicalNumber {
						item["precision"] = "float64"
						if field.Storage.Options.OnlyInt {
							item["precision"] = "integer"
						}
					}
					if r := field.Relation; r != nil {
						item["targetTableId"], item["reciprocalFieldId"], item["cardinality"] = r.TargetTableID, r.ReciprocalFieldID, r.Cardinality
					}
					added, err := appendModelCatalogItem(result, "fields", "nextOffset", item, next)
					if err != nil {
						return err
					}
					if !added {
						result["nextOffset"] = index
						break
					}
				}
			}
			return nil
		}
		if request.Offset != 0 || request.SchemaRevision != "" {
			return pluginDataError("plugin_capability_invalid")
		}
		result = map[string]any{"model": installed.Manifest.Permissions.Model, "tables": []any{}, "nextAfterTableId": nil}
		if request.AfterTableID == "" {
			states, err := pluginmodel.States(ctx, tx, input.ProjectKey, input.PluginID)
			if err != nil {
				return err
			}
			prior := latestModelState(states, installed.Manifest.Permissions.Model.ModelID)
			if prior.RequestID != "" {
				result["bindings"] = modelPublicState(prior).Bindings
			}
			if prior.Status == "completed" {
				var diagnostics []v2.Diagnostic
				if stale != nil {
					diagnostics = stale.diagnostics
				} else if prior.InstallationID != input.InstallationID || prior.InstallationRevision != input.InstallationRevision {
					diagnostics, err = modelDiagnostics(ctx, tx, prior, nil)
					if err != nil {
						return err
					}
				}
				if len(diagnostics) != 0 {
					result["diagnostics"] = diagnostics
					for i, d := range diagnostics {
						if d.Code == "plugin_model_table_missing" {
							diagnostics[i] = modelDiagnostic("plugin_model_history_unknown", d.Path)
							result["model"], result["status"] = prior.Model, "blocked"
						}
					}
					if result["status"] == "blocked" {
						return nil
					}
				}
			}
		}
		tables, err := catalog.List(ctx)
		if err != nil {
			return err
		}
		sort.Slice(tables, func(i, j int) bool { return tables[i].Snapshot.TableID < tables[j].Snapshot.TableID })
		base := tables[:0]
		for _, table := range tables {
			if table.Snapshot.Kind == "base" {
				base = append(base, table)
			}
		}
		tables = base
		afterFound := request.AfterTableID == ""
		for index, table := range tables {
			s := table.Snapshot
			if !afterFound {
				afterFound = s.TableID == request.AfterTableID
				continue
			}
			if len(result["tables"].([]any)) == modelCatalogPageSize {
				break
			}
			var next any
			if index+1 < len(tables) {
				next = s.TableID
			}
			added, err := appendModelCatalogItem(result, "tables", "nextAfterTableId", map[string]any{"tableId": s.TableID, "displayName": s.DisplayName, "schemaRevision": s.SchemaRevision}, next)
			if err != nil {
				return err
			}
			if !added {
				break
			}
		}
		if !afterFound {
			return pluginDataError("plugin_plan_stale")
		}
		return nil
	})
	if err == nil {
		fits, encodingError := modelCatalogFits(result)
		if encodingError != nil {
			return nil, encodingError
		}
		if !fits {
			return nil, pluginDataError("plugin_message_too_large")
		}
	}
	return result, err
}

func previewSurfaceModel(ctx context.Context, app core.App, workspace string, input pluginSurfaceAPIRequest, installed pluginSurfaceInstallation, request modelPreviewRequest, states []pluginmodel.State, domain *schemaFieldChangeDomain) (modelPreview, error) {
	model := *installed.Manifest.Permissions.Model
	var err error
	plan := modelPreview{State: pluginmodel.State{Contract: pluginmodel.Contract, RequestID: security.RandomString(24), InstallationID: input.InstallationID, InstallationRevision: input.InstallationRevision, Model: model, Status: "pending", Bindings: map[string]pluginmodel.Binding{}, Revisions: map[string]string{}}, Mode: request.Mode, ExpiresAt: time.Now().UTC().Add(30 * time.Minute), Steps: []modelStep{}, Diagnostics: []v2.Diagnostic{}}
	diagnose := func(code, path string) {
		plan.Diagnostics = append(plan.Diagnostics, v2.Diagnostic{Code: code, Path: path, Message: code, Details: map[string]any{}})
	}
	for i := len(states) - 1; i >= 0; i-- {
		s := states[i]
		if s.Model.ModelID != model.ModelID {
			continue
		}
		plan.PreviousRequestID = s.RequestID
		if model.Version < s.Model.Version || model.Version == s.Model.Version && !pluginmodel.Equal(model, s.Model) {
			return plan, pluginDataError("plugin_model_version_conflict")
		}
		if s.InstallationID == input.InstallationID && s.InstallationRevision == input.InstallationRevision && pluginmodel.Equal(s.Model, model) {
			if s.Status == "completed" {
				if request.Mode == "create" {
					plan.State = s
					plan.Diagnostics, err = modelDiagnostics(ctx, app, s, nil)
					if err != nil {
						return plan, err
					}
					if len(plan.Diagnostics) > 0 {
						plan.Status = "blocked"
					}
					return plan, nil
				}
				plan.Bindings = modelPublicState(s).Bindings
				break
			}
			// Resuming uses the original accepted plan and canonical identities.
			prior, err := loadModelPreview(ctx, app, workspace, input, s.RequestID)
			if errors.Is(err, errImportedModelPreview) {
				// Plan afresh from the imported, already committed bindings.
				plan.Bindings = modelPublicState(s).Bindings
				break
			}
			if err != nil {
				return plan, err
			}
			prior.State = s
			if err := modelValidateRevisions(ctx, app, s); err != nil {
				prior.Status = "blocked"
				prior.Diagnostics = []v2.Diagnostic{{Code: "plugin_plan_stale", Path: "schemaRevision", Message: "schema changed after the accepted plan", Details: map[string]any{}}}
			}
			return prior, nil
		}
		// A previous revision may have stopped before all planned tables existed.
		// Only transactionally persisted tables can be carried into a new plan.
		// Missing previously persisted tables remain bound and fail diagnostics;
		// they must never be silently recreated after deletion or corruption.
		plan.Bindings = modelPublicState(s).Bindings
		break
	}
	tables, err := schemaapi.New(app).List(ctx)
	if err != nil {
		return plan, err
	}
	byID := map[string]v2.SchemaSnapshot{}
	names := map[string]bool{}
	for _, t := range tables {
		byID[t.Snapshot.TableID] = t.Snapshot
		names[t.Snapshot.DisplayName] = true
	}
	prior := latestModelState(states, model.ModelID)
	entityKeys := map[string]bool{}
	usedTables := map[string]bool{}
	for _, e := range model.Entities {
		entityKeys[e.Key] = true
		b, bound := plan.Bindings[e.Key]
		if mapped, ok := request.Mappings[e.Key]; ok {
			if bound && !reflect.DeepEqual(mapped, b) && (request.Mode == "create" || prior.Status != "completed") {
				diagnose("plugin_model_binding_conflict", e.Key)
			} else {
				b = mapped
			}
		}
		if b.TableID == "" {
			if request.Mode != "create" {
				diagnose("plugin_model_mapping_required", e.Key)
				continue
			}
			if names[e.Label] {
				diagnose("plugin_model_name_conflict", e.Key)
			}
			op := "model-" + plan.RequestID + "-" + e.Key
			b = pluginmodel.Binding{TableID: schemacore.PreviewTableID(op), Fields: map[string]string{}}
			plan.Steps = append(plan.Steps, modelStep{Kind: "table", Entity: e.Key, OperationID: op})
		} else {
			schema, ok := byID[b.TableID]
			if !ok || schema.Kind != "base" {
				diagnose("plugin_model_table_missing", e.Key)
			} else {
				plan.Revisions[b.TableID] = schema.SchemaRevision
			}
		}
		if usedTables[b.TableID] {
			diagnose("plugin_model_duplicate_mapping", e.Key)
		}
		usedTables[b.TableID] = true
		if b.Fields == nil {
			b.Fields = map[string]string{}
		}
		plan.Bindings[e.Key] = b
	}
	for key := range request.Mappings {
		if !entityKeys[key] {
			diagnose("plugin_model_mapping_unknown", key)
		}
	}
	for key := range plan.Bindings {
		if !entityKeys[key] {
			delete(plan.Bindings, key)
		}
	}
	tableIDs := modelTableIDs(plan.State)
	seenPairs := map[string]bool{}
	for _, e := range model.Entities {
		b := plan.Bindings[e.Key]
		used := map[string]bool{}
		keys := map[string]bool{}
		for _, f := range e.Fields {
			keys[f.Key] = true
			path := e.Key + "." + f.Key
			id := b.Fields[f.Key]
			if id != "" {
				if used[id] {
					diagnose("plugin_model_duplicate_mapping", path)
				}
				used[id] = true
				found := false
				for _, existing := range byID[b.TableID].Fields {
					if existing.Identity.FieldID == id {
						found = true
						if code := f.Compatibility(existing, tableIDs); code != "" {
							diagnose(code, path)
						}
						if f.Relation != nil && (existing.Relation == nil || existing.Relation.ReciprocalFieldID != plan.Bindings[f.Relation.Entity].Fields[f.Relation.Field]) {
							diagnose("plugin_model_relation_mismatch", path)
						}
					}
				}
				if !found {
					diagnose("plugin_model_field_missing", path)
				}
				continue
			}
			if request.Mode != "create" {
				diagnose("plugin_model_mapping_required", path)
				continue
			}
			for _, existing := range byID[b.TableID].Fields {
				if existing.DisplayName == f.Label {
					diagnose("plugin_model_name_conflict", path)
				}
			}
			if f.Relation != nil {
				other := f.Relation.Entity + "." + f.Relation.Field
				if seenPairs[path] {
					continue
				}
				seenPairs[path], seenPairs[other] = true, true
				if plan.Bindings[f.Relation.Entity].Fields[f.Relation.Field] != "" {
					diagnose("plugin_model_relation_mismatch", path)
				}
				continue
			}
			plan.Steps = append(plan.Steps, modelStep{Kind: "field", Entity: e.Key, Field: f.Key, OperationID: "model-" + plan.RequestID + "-" + path})
		}
		for key := range b.Fields {
			if !keys[key] {
				if _, specified := request.Mappings[e.Key].Fields[key]; specified {
					diagnose("plugin_model_mapping_unknown", e.Key+"."+key)
				}
				delete(b.Fields, key)
			}
		}
	}
	seenPairs = map[string]bool{}
	for _, e := range model.Entities {
		for _, f := range e.Fields {
			if f.Relation != nil && plan.Bindings[e.Key].Fields[f.Key] == "" && !seenPairs[e.Key+"."+f.Key] {
				seenPairs[e.Key+"."+f.Key], seenPairs[f.Relation.Entity+"."+f.Relation.Field] = true, true
				plan.Steps = append(plan.Steps, modelStep{Kind: "pair", Entity: e.Key, Field: f.Key, OperationID: "model-" + plan.RequestID + "-" + e.Key + "." + f.Key})
			}
		}
	}
	plan.Total = len(plan.Steps)
	if request.Mode == "repair" && prior.Status != "completed" {
		diagnose("plugin_model_mapping_required", "model")
	}
	if request.Mode != "create" && len(plan.Diagnostics) == 0 {
		live, err := modelDiagnostics(ctx, app, plan.State, nil)
		if err != nil {
			return plan, err
		}
		plan.Diagnostics = append(plan.Diagnostics, live...)
	}
	if request.Mode != "create" && prior.Status == "completed" {
		var risks []v2.Diagnostic
		plan.Changes, risks, err = checkModelRepair(ctx, app, prior, plan.State)
		plan.Diagnostics = append(plan.Diagnostics, risks...)
		if err != nil {
			return plan, err
		}
		if len(plan.Changes) != 0 {
			plan.Mode = "repair"
		} else {
			plan.Mode = "map"
		}
		if len(plan.Changes) == 0 && len(plan.Diagnostics) == 0 && prior.InstallationID == input.InstallationID && prior.InstallationRevision == input.InstallationRevision {
			plan.State = prior
			return plan, nil
		}
	}
	if len(plan.Diagnostics) > 0 {
		plan.Status = "blocked"
		return plan, nil
	}
	err = runBusinessWrite(ctx, domain.gates, "plugin.model.preview", plan.RequestID, func(ctx context.Context) error {
		_, authErr := surfaceModelInstallation(ctx, app, workspace, input)
		var stale *modelBindingStale
		if authErr != nil && !(plan.Mode == "repair" && len(plan.Changes) > 0 && errors.As(authErr, &stale)) {
			return authErr
		}
		raw := modelAudit(input, installed, plan.RequestID+":preview", "model.preview", plan)
		_, err := pluginstore.New(app, workspace).RecordAudit(ctx, raw)
		return err
	})
	return plan, err
}

func modelAudit(input pluginSurfaceAPIRequest, installed pluginSurfaceInstallation, id, kind string, detail any) json.RawMessage {
	raw, _ := json.Marshal(map[string]any{"eventId": id, "projectKey": input.ProjectKey, "pluginId": input.PluginID, "pluginVersion": installed.Version, "packageHash": installed.PackageHash, "eventType": kind, "outcome": "succeeded", "actor": "local-user", "startedAt": time.Now().UTC().Truncate(time.Second).Format(time.RFC3339), "details": detail})
	return raw
}

var errImportedModelPreview = pluginDataError("plugin_plan_stale")

func loadModelPreview(ctx context.Context, app core.App, workspace string, input pluginSurfaceAPIRequest, id string) (modelPreview, error) {
	raw, err := pluginstore.New(app, workspace).GetAudit(ctx, input.ProjectKey, input.PluginID, id+":preview")
	var event struct {
		EventType string       `json:"eventType"`
		Details   modelPreview `json:"details"`
	}
	if err != nil {
		return event.Details, err
	}
	if len(raw) == 0 || json.Unmarshal(raw, &event) != nil {
		return event.Details, pluginDataError("plugin_plan_stale")
	}
	if event.EventType == "snapshot.history.model.preview" {
		return modelPreview{}, errImportedModelPreview
	}
	if event.EventType != "model.preview" {
		return modelPreview{}, pluginDataError("plugin_plan_stale")
	}
	return event.Details, nil
}
func modelTableIDs(s pluginmodel.State) map[string]string {
	out := map[string]string{}
	for k, b := range s.Bindings {
		out[k] = b.TableID
	}
	return out
}
func modelField(d pluginmodel.Declaration, entity, field string) pluginmodel.Field {
	for _, e := range d.Entities {
		if e.Key == entity {
			for _, f := range e.Fields {
				if f.Key == field {
					return f
				}
			}
		}
	}
	return pluginmodel.Field{}
}
func modelLabel(d pluginmodel.Declaration, entity string) string {
	for _, e := range d.Entities {
		if e.Key == entity {
			return e.Label
		}
	}
	return ""
}
func modelDisplayField(s pluginmodel.State, entity string) string {
	for _, e := range s.Model.Entities {
		if e.Key == entity {
			for _, f := range e.Fields {
				if f.Type == v2.LogicalText {
					return s.Bindings[entity].Fields[f.Key]
				}
			}
			for _, f := range e.Fields {
				if f.Type != v2.LogicalRelation && f.Type != v2.LogicalFile {
					return s.Bindings[entity].Fields[f.Key]
				}
			}
		}
	}
	return ""
}

func modelValidateRevisions(ctx context.Context, app core.App, s pluginmodel.State) error {
	// One metadata row per bound table detects drift. Loading a full execution
	// projection of every bound table on every step dominated large installs.
	catalog := fieldchange.NewCatalog(app)
	tables := make([]string, 0, len(s.Revisions))
	for table := range s.Revisions {
		tables = append(tables, table)
	}
	// The lock query does not depend on the table: one read fences every bound table.
	if err := fieldchange.CheckTableWriteFences(ctx, app, tables); err != nil {
		return err
	}
	for _, table := range tables {
		current, err := catalog.Revisions(ctx, table)
		if err != nil || current.Schema != s.Revisions[table] {
			return pluginDataError("plugin_plan_stale")
		}
	}
	return nil
}
func modelValidateBindings(ctx context.Context, app core.App, s pluginmodel.State) error {
	return validateModelBindings(ctx, app, s, nil)
}

func validateModelBindings(ctx context.Context, app core.App, s pluginmodel.State, revisions map[string]string) error {
	diagnostics, err := modelDiagnostics(ctx, app, s, revisions)
	if err != nil {
		return err
	}
	if len(diagnostics) != 0 {
		return &modelBindingStale{diagnostics}
	}
	return nil
}

func commitSurfaceModel(ctx context.Context, app core.App, workspace string, input pluginSurfaceAPIRequest, installed pluginSurfaceInstallation, id string, domain *schemaFieldChangeDomain) (pluginmodel.State, error) {
	plan, err := loadModelPreview(ctx, app, workspace, input, id)
	if err != nil {
		return plan.State, err
	}
	if plan.InstallationID != input.InstallationID || plan.InstallationRevision != input.InstallationRevision || !pluginmodel.Equal(plan.Model, *installed.Manifest.Permissions.Model) {
		return plan.State, pluginDataError("plugin_plan_stale")
	}
	history, err := pluginmodel.History(ctx, app, input.ProjectKey, input.PluginID)
	if err != nil {
		return plan.State, err
	}
	states := make([]pluginmodel.State, 0, len(history))
	for _, progress := range history {
		states = append(states, progress.State)
	}
	// Each installed step re-authenticates against the installation and its
	// grants. Re-reading this validated history made every step pay for all
	// earlier steps; the cursor lets those reads cover only later progress.
	ctx = withModelHistory(ctx, input.ProjectKey, input.PluginID, history)
	started := false
	for _, s := range states {
		if s.RequestID == id {
			plan.State = s
			started = true
		}
	}
	if plan.Status == "completed" {
		if latestModelState(states, plan.Model.ModelID).RequestID != id {
			return plan.State, pluginDataError("plugin_plan_stale")
		}
		return plan.State, modelValidateBindings(ctx, app, plan.State)
	}
	if !started && !time.Now().Before(plan.ExpiresAt) {
		return plan.State, pluginDataError("plugin_plan_stale")
	}
	save := func(ctx context.Context, tx core.App, s pluginmodel.State, suffix string) error {
		principal, authErr := surfaceModelInstallation(ctx, tx, workspace, input)
		var stale *modelBindingStale
		if authErr != nil && !(plan.Mode == "repair" && suffix == "completed" && s.Status == "completed" && principal.ActionRisk != "read" && errors.As(authErr, &stale)) {
			return authErr
		}
		_, err := pluginstore.New(tx, workspace).RecordAuditInTransaction(ctx, modelAudit(input, installed, id+":"+suffix, "model.progress", s))
		return err
	}
	checkPredecessor := func(ctx context.Context, tx core.App) (pluginmodel.State, error) {
		current, err := pluginmodel.States(ctx, tx, input.ProjectKey, input.PluginID)
		if err != nil {
			return pluginmodel.State{}, err
		}
		latest := latestModelState(current, plan.Model.ModelID)
		if latest.RequestID != plan.PreviousRequestID && latest.RequestID != id {
			return latest, pluginDataError("plugin_plan_stale")
		}
		return latest, nil
	}
	hasCompletedBase := false
	for i := len(states) - 1; i >= 0; i-- {
		state := states[i]
		if state.RequestID != id && state.Status == "completed" && state.Model.ModelID == plan.Model.ModelID {
			hasCompletedBase = state.Model.Version < plan.Model.Version
			break
		}
	}
	if hasCompletedBase && (plan.Mode == "create" || plan.Mode == "map") {
		// A completed model already has live tables. Publish its entire extension and binding together.
		var committed pluginmodel.State
		err = runBusinessWrite(ctx, domain.gates, "plugin.model.upgrade", id, func(ctx context.Context) error {
			txErr := app.RunInTransaction(func(tx core.App) error {
				old, err := checkPredecessor(ctx, tx)
				if err != nil {
					return err
				}
				if _, err := surfaceModelInstallation(ctx, tx, workspace, input); err != nil {
					return err
				}
				if old.RequestID == id && old.Status == "completed" {
					if err := modelValidateBindings(ctx, tx, old); err != nil {
						return err
					}
					committed = old
					return writecoordinator.ReplayedBusinessWrite(ctx, "plugin.model.upgrade", id)
				}
				next := plan
				if old.RequestID == id {
					// An earlier host may already have accepted this request and committed some steps.
					validStatus := old.Status == "pending" || old.Status == "partial" || old.Status == "failed"
					if !validStatus || old.InstallationID != input.InstallationID || old.InstallationRevision != input.InstallationRevision || !pluginmodel.Equal(old.Model, *installed.Manifest.Permissions.Model) || old.Completed < 0 || old.Completed > len(plan.Steps) || old.Total != len(plan.Steps) {
						return pluginDataError("plugin_plan_stale")
					}
					next.State = old
				} else if !time.Now().Before(plan.ExpiresAt) {
					return pluginDataError("plugin_plan_stale")
				}
				if err := modelValidateRevisions(ctx, tx, next.State); err != nil {
					return err
				}
				scoped := newSchemaFieldDomain(tx, domain.migration, domain.logger, domain.executorOptions)
				next.State = cloneModelState(next.State)
				for _, step := range next.Steps[next.Completed:] {
					if err := ctx.Err(); err != nil {
						return err
					}
					before := next.Completed
					err := applyModelStep(ctx, tx, &scoped, &next, step, func(_ core.App, state pluginmodel.State) error {
						state.Completed++
						next.State = state
						return nil
					})
					if err != nil {
						return err
					}
					if next.Completed != before+1 {
						return pluginDataError("plugin_model_progress_missing")
					}
				}
				if err := modelValidateRevisions(ctx, tx, next.State); err != nil {
					return err
				}
				if err := modelValidateBindings(ctx, tx, next.State); err != nil {
					return err
				}
				next.Status, next.ErrorCode = "completed", ""
				if err := save(ctx, tx, next.State, "completed"); err != nil {
					return err
				}
				if err := writecoordinator.PersistPocketBaseReceipt(ctx, tx, time.Now().UTC()); err != nil {
					return err
				}
				committed = next.State
				return ctx.Err()
			})
			return writecoordinator.ClassifyPocketBaseTransactionError(ctx, app, txErr)
		})
		if err != nil {
			return plan.State, err
		}
		return committed, nil
	}
	if plan.Mode == "repair" {
		if len(plan.Changes) == 0 || len(plan.Steps) != 0 || plan.PreviousRequestID == "" {
			return plan.State, pluginDataError("plugin_plan_stale")
		}
		err = runBusinessWrite(ctx, domain.gates, "plugin.model.repair", id, func(ctx context.Context) error {
			txErr := app.RunInTransaction(func(tx core.App) error {
				old, err := checkPredecessor(ctx, tx)
				if err != nil {
					return err
				}
				if old.RequestID == id && old.Status == "completed" {
					if err := modelValidateBindings(ctx, tx, old); err != nil {
						return err
					}
					plan.State = old
					return writecoordinator.ReplayedBusinessWrite(ctx, "plugin.model.repair", id)
				}
				if old.Status != "completed" || time.Now().After(plan.ExpiresAt) {
					return pluginDataError("plugin_plan_stale")
				}
				if err := modelValidateRevisions(ctx, tx, plan.State); err != nil {
					return err
				}
				if err := modelValidateBindings(ctx, tx, plan.State); err != nil {
					return err
				}
				changes, diagnostics, err := checkModelRepair(ctx, tx, old, plan.State)
				if err != nil {
					return err
				}
				if len(diagnostics) != 0 || !reflect.DeepEqual(changes, plan.Changes) {
					return pluginDataError("plugin_plan_stale")
				}
				next := plan.State
				next.Status = "completed"
				if err := save(ctx, tx, next, "completed"); err != nil {
					return err
				}
				plan.State = next
				return writecoordinator.PersistPocketBaseReceipt(ctx, tx, time.Now().UTC())
			})
			return writecoordinator.ClassifyPocketBaseTransactionError(ctx, app, txErr)
		})
		return plan.State, err
	}
	if !started {
		err = runBusinessWrite(ctx, domain.gates, "plugin.model.accept", id, func(ctx context.Context) error {
			return app.RunInTransaction(func(tx core.App) error {
				if _, err := checkPredecessor(ctx, tx); err != nil {
					return err
				}
				if err := modelValidateRevisions(ctx, tx, plan.State); err != nil {
					return err
				}
				if err := save(ctx, tx, plan.State, "accepted"); err != nil {
					return err
				}
				return writecoordinator.PersistPocketBaseReceipt(ctx, tx, time.Now().UTC())
			})
		})
		if err != nil {
			return plan.State, err
		}
	}
	for plan.Completed < len(plan.Steps) {
		if err = ctx.Err(); err != nil {
			break
		}
		if err = modelValidateRevisions(ctx, app, plan.State); err != nil {
			break
		}
		step := plan.Steps[plan.Completed]
		previousCompleted := plan.Completed
		// A step receipt and its logical binding are committed in the same schema transaction.
		project := func(tx core.App, next pluginmodel.State) error {
			if err := modelValidateRevisions(ctx, tx, next); err != nil {
				return err
			}
			next.Completed++
			next.Status = "partial"
			next.ErrorCode = ""
			if err := save(ctx, tx, next, fmt.Sprintf("step:%d", next.Completed)); err != nil {
				return err
			}
			plan.State = next
			return nil
		}
		err = applyModelStep(ctx, app, domain, &plan, step, project)
		if err != nil {
			break
		}
		if plan.Completed == previousCompleted {
			current, readErr := pluginmodel.States(ctx, app, input.ProjectKey, input.PluginID)
			if readErr != nil {
				err = readErr
				break
			}
			for _, s := range current {
				if s.RequestID == id && s.Completed > plan.Completed {
					plan.State = s
				}
			}
			if plan.Completed == previousCompleted {
				err = pluginDataError("plugin_model_progress_missing")
				break
			}
		}
	}
	if err != nil {
		// Read durable progress even when the writer failed after the business commit.
		recoveryContext, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		failureCode := "plugin_model_step_failed"
		var product *query.ProductError
		if errors.As(err, &product) {
			failureCode = product.Code
		}
		if errors.Is(err, context.Canceled) {
			failureCode = "plugin_cancel_requested"
		}
		if errors.Is(err, context.DeadlineExceeded) {
			failureCode = "plugin_timeout"
		}
		_ = runBusinessWrite(recoveryContext, domain.gates, "plugin.model.failure", id, func(ctx context.Context) error {
			return app.RunInTransaction(func(tx core.App) error {
				// Read after admission and inside the transaction: another caller
				// may have committed more steps (or completed) while this one waited.
				current, readErr := pluginmodel.States(ctx, tx, input.ProjectKey, input.PluginID)
				if readErr != nil {
					return readErr
				}
				for _, s := range current {
					if s.RequestID == id {
						plan.State = s
					}
				}
				if plan.Status == "completed" {
					return nil
				}
				plan.ErrorCode = failureCode
				plan.Status = "partial"
				if plan.Completed == 0 {
					plan.Status = "failed"
				}
				if e := save(ctx, tx, plan.State, "failed:"+security.RandomString(12)); e != nil {
					return e
				}
				return writecoordinator.PersistPocketBaseReceipt(ctx, tx, time.Now().UTC())
			})
		})
		if plan.Status == "completed" {
			return plan.State, nil
		}
		return plan.State, err
	}
	err = runBusinessWrite(ctx, domain.gates, "plugin.model.complete", id, func(ctx context.Context) error {
		return app.RunInTransaction(func(tx core.App) error {
			if _, err := checkPredecessor(ctx, tx); err != nil {
				return err
			}
			if err := modelValidateRevisions(ctx, tx, plan.State); err != nil {
				return err
			}
			if err := modelValidateBindings(ctx, tx, plan.State); err != nil {
				return err
			}
			next := cloneModelState(plan.State)
			next.Status = "completed"
			next.ErrorCode = ""
			if err := save(ctx, tx, next, "completed"); err != nil {
				return err
			}
			if err := writecoordinator.PersistPocketBaseReceipt(ctx, tx, time.Now().UTC()); err != nil {
				return err
			}
			plan.State = next
			return nil
		})
	})
	return plan.State, err
}
func applyModelStep(ctx context.Context, app core.App, domain *schemaFieldChangeDomain, plan *modelPreview, step modelStep, project func(core.App, pluginmodel.State) error) error {
	actor := v2.Actor{ID: "local-user", Kind: "user"}
	var err error
	if step.Kind == "table" {
		_, err = domain.CreateTableWithCommit(ctx, v2.TableCreateIntent{DisplayName: modelLabel(plan.Model, step.Entity), OperationID: step.OperationID, Actor: actor}, func(tx core.App, r v2.TableCreateReceipt) error {
			next := cloneModelState(plan.State)
			next.Revisions[r.TableID] = r.SchemaRevision
			return project(tx, next)
		})
	} else {
		f := modelField(plan.Model, step.Entity, step.Field)
		draft, draftErr := f.Draft(modelTableIDs(plan.State))
		if draftErr != nil {
			return draftErr
		}
		b := plan.Bindings[step.Entity]
		intent := v2.FieldChangeIntent{Action: v2.ActionCreate, TableID: b.TableID, ExpectedSchemaRev: plan.Revisions[b.TableID], Draft: &draft, Actor: actor}
		if f.Relation != nil {
			reverse := modelField(plan.Model, f.Relation.Entity, f.Relation.Field)
			intent.Draft.Relation.DisplayField = modelDisplayField(plan.State, f.Relation.Entity)
			intent.RelationPair = &v2.RelationPairDraft{ReciprocalDisplayName: reverse.Label, ReciprocalCardinality: reverse.Relation.Cardinality, SourceDisplayFieldID: modelDisplayField(plan.State, step.Entity)}
		}
		var p v2.FieldChangePlan
		p, err = domain.Plan(ctx, intent)
		if err != nil {
			return err
		}
		if !p.CanApply || p.CreatesMigration || len(p.Confirmations) > 0 {
			return pluginDataError("plugin_model_schema_rejected")
		}
		var operationID string
		operationID, err = modelStepAttemptOperationID(ctx, app, plan, step, p)
		if err != nil {
			return err
		}
		_, err = domain.ApplyWithCommit(ctx, v2.ApplyRequest{PlanID: p.PlanID, PlanHash: p.PlanHash, OperationID: operationID, Actor: actor, Confirmations: []string{}}, func(tx core.App, r v2.ApplyReceipt) error {
			next := cloneModelState(plan.State)
			next.Bindings[step.Entity].Fields[step.Field] = r.FieldID
			next.Revisions[r.TableID] = r.SchemaRevision
			if f.Relation != nil {
				if len(r.Related) != 1 {
					return pluginDataError("plugin_model_schema_rejected")
				}
				next.Bindings[f.Relation.Entity].Fields[f.Relation.Field] = r.Related[0].FieldID
				next.Revisions[r.Related[0].TableID] = r.Related[0].SchemaRevision
			}
			return project(tx, next)
		})
	}
	return err
}

// modelStepRetrySeparator separates a repeated attempt of a model step from
// the step's own id: "<step id>#<attempt>", where the attempt is counted over
// the step's audit rows. modelStepRetryBound is the character after the
// separator, so every id from the step id up to it belongs to the step.
const (
	modelStepRetrySeparator = "#"
	modelStepRetryBound     = "$"
)

// modelStepAttemptOperationID returns the operation id for applying plan's
// current field step. The first attempt uses the step's own deterministic id.
// A repeated attempt gets the next id of the step only when every earlier
// attempt of exactly this step failed inside the executor and left nothing but
// its failure receipt: each audit row under the step id must be a failure
// receipt, without a migration job, for the same action on the same table.
// Failure receipts are append-only and keep their numbers. Any other row under
// the step id keeps deciding through the executor's unique operation_id, so an
// applied, queued or migrated step can never be applied twice.
func modelStepAttemptOperationID(ctx context.Context, app core.App, plan *modelPreview, step modelStep, p v2.FieldChangePlan) (string, error) {
	stepID := step.OperationID
	// Only the step at the request's current progress, planned by this request,
	// can be a repeated attempt.
	if step.Kind == "table" || plan.Completed >= len(plan.Steps) || plan.Steps[plan.Completed] != step ||
		!strings.HasPrefix(stepID, "model-"+plan.RequestID+"-") {
		return stepID, nil
	}
	rows, err := app.FindRecordsByFilter(
		"vibetable_schema_audit",
		"operation_id>={:step} && operation_id<{:bound}",
		"operation_id",
		0,
		0,
		dbx.Params{"step": stepID, "bound": stepID + modelStepRetryBound},
	)
	if err != nil {
		return "", fmt.Errorf("load earlier attempts of model step: %w", err)
	}
	for _, row := range rows {
		id := row.GetString("operation_id")
		if (id != stepID && !strings.HasPrefix(id, stepID+modelStepRetrySeparator)) ||
			row.GetString("outcome") != "failed" || row.GetString("migration_job_id") != "" ||
			row.GetString("action") != string(p.Intent.Action) || row.GetString("table_id") != p.Intent.TableID {
			return stepID, nil
		}
	}
	// The first attempt has no row under the step id.
	if len(rows) == 0 {
		return stepID, nil
	}
	return stepID + modelStepRetrySeparator + strconv.Itoa(len(rows)+1), nil
}

func cloneModelState(s pluginmodel.State) pluginmodel.State {
	raw, _ := json.Marshal(s)
	var clone pluginmodel.State
	_ = json.Unmarshal(raw, &clone)
	return clone
}

func modelPublicState(s pluginmodel.State) pluginmodel.State {
	result := cloneModelState(s)
	for key, binding := range result.Bindings {
		if result.Revisions[binding.TableID] == "" {
			delete(result.Bindings, key)
		}
	}
	return result
}
