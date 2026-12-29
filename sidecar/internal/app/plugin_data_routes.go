package app

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"io"
	"net/http"
	"reflect"
	"slices"
	"strings"

	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/router"
	"github.com/vibetable/vibetable/sidecar/internal/fieldprotection"
	"github.com/vibetable/vibetable/sidecar/internal/pluginmodel"
	"github.com/vibetable/vibetable/sidecar/internal/pluginstore"
	"github.com/vibetable/vibetable/sidecar/internal/productrow"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaapi"
	"github.com/vibetable/vibetable/sidecar/internal/transactionrules"
)

const pluginDataPath = "/api/vibetable/v2/plugins/data"
const pluginDataContract = "vibetable.plugin-data.v2"

type pluginDataRequest struct {
	InstallationID       string                            `json:"installationId"`
	PackageHash          string                            `json:"packageHash"`
	Operation            string                            `json:"operation"`
	ProjectKey           string                            `json:"projectKey"`
	PluginID             string                            `json:"pluginId"`
	SessionEpoch         uint64                            `json:"sessionEpoch"`
	InstallationRevision int64                             `json:"installationRevision"`
	ActiveCollection     string                            `json:"activeCollection"`
	Request              json.RawMessage                   `json:"request"`
	Cursor               string                            `json:"cursor,omitempty"`
	Dependencies         map[string]pluginComputedRevision `json:"dependencies,omitempty"`
}
type pluginDescribeRequest struct {
	Accepts    []string `json:"accepts"`
	Collection string   `json:"collection,omitempty"`
}
type pluginQueryRequest struct {
	Contract   string                   `json:"contract"`
	Collection string                   `json:"collection"`
	Fields     []string                 `json:"fields"`
	IDs        *[]string                `json:"ids,omitempty"`
	Filters    []query.FilterExpression `json:"filters,omitempty"`
	Sorts      []query.SortCondition    `json:"sorts,omitempty"`
	PageSize   *int                     `json:"pageSize,omitempty"`
}

// A cursor carries the same filters as the original request. Preserve numeric
// literals, including nested lists, exactly as query.TableQuery decodes them.
func (r *pluginQueryRequest) UnmarshalJSON(raw []byte) error {
	type wire pluginQueryRequest
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	decoder.UseNumber()
	return decoder.Decode((*wire)(r))
}

type pluginComputedRevision struct {
	Definition int    `json:"definition"`
	Watermark  string `json:"watermark"`
}
type pluginInstallation struct {
	InstallationID string `json:"installationId"`
	PackageHash    string `json:"packageHash"`
	Revision       int64  `json:"revision"`
	Status         string `json:"status"`
	Manifest       struct {
		Compatibility struct {
			PluginAPI string `json:"pluginApi"`
			Dataset   string `json:"dataset,omitempty"`
		} `json:"compatibility"`
		Permissions struct {
			Transactions *transactionrules.Declaration `json:"transactions,omitempty"`
			Model        *pluginmodel.Declaration      `json:"model,omitempty"`
			// Declared suggestion only (#591): protection stays OFF until the
			// workspace manager enables it in the host; each field must exist in
			// the sibling model declaration.
			FieldProtection *fieldprotection.Declaration `json:"fieldProtection,omitempty"`
			PrivateStorage  bool                         `json:"privateStorage"`
			Files           []string                     `json:"files"`
		} `json:"permissions"`
	} `json:"manifest"`
}

func pluginDataError(code string) error {
	return &query.ProductError{Code: code, Message: "plugin data request could not be completed"}
}
func pluginHas(values []string, value string) bool {
	for _, item := range values {
		if item == value {
			return true
		}
	}
	return false
}
func registerPluginDataRoutes(r *router.Router[*core.RequestEvent], app core.App, source *queryschema.Source, workspaceID string, epoch uint64) {
	r.POST(pluginDataPath, func(event *core.RequestEvent) error {
		raw, err := io.ReadAll(io.LimitReader(event.Request.Body, maxQueryRequestBytes+1))
		var input pluginDataRequest
		if err != nil || len(raw) > maxQueryRequestBytes || decodePluginParams(raw, &input) != nil || input.SessionEpoch != epoch || epoch == 0 {
			return event.JSON(http.StatusBadRequest, map[string]any{"code": "plugin_capability_invalid", "message": "plugin data request is invalid"})
		}
		result, err := executePluginData(event.Request.Context(), app, source, workspaceID, input)
		if err != nil {
			code := "plugin_query_failed"
			var domain *query.ProductError
			if errors.As(err, &domain) {
				code = domain.Code
			}
			if errors.Is(err, context.Canceled) {
				code = "plugin_cancel_requested"
			}
			if errors.Is(err, context.DeadlineExceeded) {
				code = "plugin_timeout"
			}
			return event.JSON(http.StatusConflict, map[string]any{"code": code, "message": "plugin data request could not be completed"})
		}
		return event.JSON(http.StatusOK, result)
	})
}
func executePluginData(ctx context.Context, app core.App, source *queryschema.Source, workspaceID string, input pluginDataRequest) (map[string]any, error) {
	var result map[string]any
	err := app.RunInTransaction(func(tx core.App) error {
		store := pluginstore.New(tx, workspaceID)
		raw, err := store.GetInstallation(ctx, input.ProjectKey, input.PluginID)
		var installed pluginInstallation
		if err != nil || len(raw) == 0 || json.Unmarshal(raw, &installed) != nil || installed.Status != "enabled" {
			return pluginDataError("plugin_read_denied")
		}
		if input.InstallationID == "" || input.PackageHash == "" || installed.InstallationID != input.InstallationID || strings.TrimPrefix(installed.PackageHash, "sha256:") != strings.TrimPrefix(input.PackageHash, "sha256:") || installed.Revision != input.InstallationRevision {
			return pluginDataError("plugin_cursor_stale")
		}
		if installed.Manifest.Compatibility.PluginAPI != "2.x" {
			if installed.Manifest.Compatibility.PluginAPI != "3.x" {
				return pluginDataError("plugin_api_unsupported")
			}
		}
		switch input.Operation {
		case "dataset.open", "dataset.validate":
			if installed.Manifest.Compatibility.PluginAPI != "3.x" || installed.Manifest.Compatibility.Dataset != "" && installed.Manifest.Compatibility.Dataset != pluginDatasetContract {
				return pluginDataError("plugin_api_unsupported")
			}
			var request pluginDatasetRequest
			if decodePluginParams(input.Request, &request) != nil {
				return pluginDataError("plugin_capability_invalid")
			}
			result, err = executePluginDataset(ctx, tx, source, installed, input.ActiveCollection, input.Operation, request)
			return err
		case "describe":
			var request pluginDescribeRequest
			if decodePluginParams(input.Request, &request) != nil || !reflect.DeepEqual(request.Accepts, []string{pluginDataContract}) {
				return pluginDataError("plugin_api_unsupported")
			}
			if request.Collection != "" {
				descriptor, schema, err := source.DescribeSelectionTable(ctx, tx, request.Collection)
				if err != nil {
					return pluginDataError("plugin_query_failed")
				}
				result = pluginTableMetadata(schema, descriptor)
				return nil
			}
			tables := []any{}
			catalog, err := schemaapi.New(tx).List(ctx)
			if err != nil {
				return pluginDataError("plugin_query_failed")
			}
			for _, table := range catalog {
				tables = append(tables, map[string]any{"collection": table.Snapshot.TableID, "displayName": table.Snapshot.DisplayName, "schemaRevision": table.Snapshot.SchemaRevision})
			}
			result = map[string]any{"contract": pluginDataContract, "tables": tables}
			return nil
		case "query", "exportQuery":
			var request pluginQueryRequest
			if decodePluginParams(input.Request, &request) != nil || request.Contract != "vibetable.plugin-query.v2" || request.Collection == "" || request.Fields == nil {
				return pluginDataError("plugin_capability_invalid")
			}
			var rawFields map[string]json.RawMessage
			_ = json.Unmarshal(input.Request, &rawFields)
			for _, key := range []string{"ids", "filters", "sorts", "pageSize"} {
				if value, ok := rawFields[key]; ok && string(value) == "null" {
					return pluginDataError("plugin_capability_invalid")
				}
			}
			size := 100
			if request.PageSize != nil {
				size = *request.PageSize
			}
			if size < 1 || size > 200 || request.IDs != nil && len(*request.IDs) > 200 {
				return pluginDataError("plugin_query_limit")
			}
			scoped := &pluginQuerySource{source: source, request: request, expected: input.Dependencies}
			_, _, err = scoped.DescribeSelectionTable(ctx, tx, request.Collection)
			if err != nil {
				return err
			}
			q := scoped.normalized
			port := query.NewProjectedPort(tx, scoped, func(window query.CursorWindow) (bool, error) {
				return pluginPageFits(scoped.projectPage(window, input.Operation), pluginPageResponseBytes)
			})
			var page query.CursorWindow
			if input.Cursor == "" {
				page, err = port.OpenCursor(ctx, request.Collection, q)
			} else {
				page, err = port.FetchCursor(ctx, input.Cursor)
			}
			if err != nil {
				return err
			}
			if input.Cursor != "" && !reflect.DeepEqual(page.Snapshot.NormalizedQuery, q) {
				return pluginDataError("plugin_cursor_invalid")
			}
			result = scoped.projectPage(page, input.Operation)
			return nil
		default:
			return pluginDataError("plugin_capability_invalid")
		}
	})
	return result, err
}

// Only the requested fields, public page metadata and row guards cross the
// plugin boundary. Predicate columns and the query snapshot stay internal.
func (scoped *pluginQuerySource) projectPage(page query.CursorWindow, operation string) map[string]any {
	items := []any{}
	guards := map[string]any{}
	complete := true
	for _, row := range page.Rows {
		if id, ok := row["id"].(string); ok && scoped.names["id"] != "" {
			guards[id] = row[productrow.DigestField]
		}
		item := map[string]any{}
		for _, id := range scoped.request.Fields {
			name := scoped.names[id]
			value := row[name]
			field := scoped.computed[name]
			if field.ComputedEnvelope {
				state, fresh := "updating", false
				if envelope, ok := value.(map[string]any); ok {
					if status, exists := envelope["state"].(string); exists {
						state, fresh = status, field.ComputedReady && status == "ready"
						value = envelope["value"]
					}
				}
				if !fresh {
					value = nil
					complete = false
				}
				value = map[string]any{"state": state, "value": value, "fresh": fresh}
			}
			item[id] = value
		}
		items = append(items, item)
	}
	result := map[string]any{"contract": "vibetable.plugin-query-page.v2", "items": items, "nextCursor": page.NextCursor, "filteredRows": page.FilteredRows, "totalRows": page.TotalRows,
		"schemaRevision": page.Snapshot.SchemaRevision, "dataRevision": page.Snapshot.DataRevision, "complete": complete, "dependencies": scoped.current, "rowGuards": guards}
	if operation == "exportQuery" {
		result["clockPeriod"] = page.Snapshot.ClockPeriod
	}
	return result
}

// Match the BFF PocketBase transport's response limit and router.Event.JSON
// encoding. Stop at the limit without allocating a second copy of a wide page.
const pluginPageResponseBytes = 16 << 20

type pluginPageBudget int

func (b *pluginPageBudget) Write(p []byte) (int, error) {
	if len(p) > int(*b) {
		return 0, io.ErrShortWrite
	}
	*b -= pluginPageBudget(len(p))
	return len(p), nil
}

func pluginPageFits(page map[string]any, limit int) (bool, error) {
	remaining := pluginPageBudget(limit)
	err := jsonv2.MarshalWrite(&remaining, page, jsontext.AllowDuplicateNames(true), jsontext.AllowInvalidUTF8(true))
	if errors.Is(err, io.ErrShortWrite) {
		return false, nil
	}
	return err == nil, err
}

func pluginFieldNames(schema v2.SchemaSnapshot) map[string]string {
	result := map[string]string{"id": "id"}
	for _, field := range schema.Fields {
		result[field.Identity.FieldID] = field.Identity.PhysicalName
	}
	return result
}
func pluginFieldOperators(field query.FieldDescriptor) []string {
	if field.ComputedEnvelope {
		return []string{}
	}
	result := []string{"is_null", "is_not_null"}
	if field.Enum != nil {
		if field.Enum.Multiple {
			return append(result, "contains")
		}
		return append(result, "eq", "ne", "in")
	}
	switch field.Type {
	case query.FieldTypeText:
		return append(result, "eq", "ne", "in", "contains", "starts_with", "ends_with")
	case query.FieldTypeNumber, query.FieldTypeDate:
		return append(result, "eq", "ne", "in", "gt", "lt", "gte", "lte", "between")
	case query.FieldTypeBool, query.FieldTypeRelation, query.FieldTypeMultiRelation:
		return append(result, "eq", "ne", "in")
	case query.FieldTypeJSON:
		return append(result, "contains")
	default:
		return result
	}
}
func pluginSortable(field query.FieldDescriptor) bool {
	return !field.ComputedEnvelope && field.Enum == nil && (field.Type == query.FieldTypeText || field.Type == query.FieldTypeNumber || field.Type == query.FieldTypeBool || field.Type == query.FieldTypeDate)
}
func pluginTableMetadata(schema v2.SchemaSnapshot, descriptor query.TableDescriptor) map[string]any {
	allowed := pluginFieldNames(schema)
	fields := []any{}
	if _, ok := allowed["id"]; ok {
		fields = append(fields, map[string]any{"fieldId": "id", "displayName": "ID", "logicalType": "text", "resultType": "text", "readonly": true, "nullable": false, "display": nil, "options": []any{}, "constraints": nil, "filterOperators": pluginFieldOperators(descriptor.Fields["id"]), "sortable": true})
	}
	for _, field := range schema.Fields {
		name, ok := allowed[field.Identity.FieldID]
		if !ok {
			continue
		}
		d := descriptor.Fields[name]
		options := []any{}
		if field.Select != nil {
			for _, option := range field.Select.Options {
				options = append(options, option)
			}
		}
		resultType := string(d.Type)
		if field.Formula != nil {
			resultType = string(field.Formula.ResultType)
		}
		item := map[string]any{"fieldId": field.Identity.FieldID, "displayName": field.DisplayName, "logicalType": field.LogicalType, "resultType": resultType, "readonly": describeFieldReadonly(schema, field), "nullable": !field.Value.Required, "display": field.Display, "options": options, "constraints": field.Constraints, "filterOperators": pluginFieldOperators(d), "sortable": pluginSortable(d)}
		if field.Formula != nil && field.Formula.ResultElementType != "" {
			item["resultElementType"] = field.Formula.ResultElementType
		}
		fields = append(fields, item)
	}
	return map[string]any{"contract": pluginDataContract, "collection": schema.TableID, "displayName": schema.DisplayName, "schemaRevision": schema.SchemaRevision, "fields": fields}
}

// Narrow only this plugin port. Ordinary product queries keep their existing behavior.
type pluginQuerySource struct {
	readonly   bool
	source     *queryschema.Source
	request    pluginQueryRequest
	expected   map[string]pluginComputedRevision
	current    map[string]pluginComputedRevision
	names      map[string]string
	computed   map[string]query.FieldDescriptor
	normalized query.TableQuery
}

func (s *pluginQuerySource) DescribeQueryTable(ctx context.Context, app core.App, table string) (query.TableDescriptor, error) {
	d, _, err := s.DescribeSelectionTable(ctx, app, table)
	return d, err
}
func (s *pluginQuerySource) DescribeSelectionTable(ctx context.Context, app core.App, table string) (query.TableDescriptor, v2.SchemaSnapshot, error) {
	if table != s.request.Collection {
		return query.TableDescriptor{}, v2.SchemaSnapshot{}, pluginDataError("plugin_cursor_invalid")
	}
	var d query.TableDescriptor
	var schema v2.SchemaSnapshot
	var err error
	if s.readonly {
		ids := append([]string{}, s.request.Fields...)
		var visit func([]query.FilterExpression)
		visit = func(filters []query.FilterExpression) {
			for _, f := range filters {
				ids = append(ids, f.Field)
				visit(f.Filters)
			}
		}
		visit(s.request.Filters)
		for _, sort := range s.request.Sorts {
			ids = append(ids, sort.Field)
		}
		d, schema, err = s.source.DescribeProjectionTable(ctx, app, table, ids)
	} else {
		d, schema, err = s.source.DescribeSelectionTable(ctx, app, table)
	}
	if err != nil {
		return d, schema, pluginDataError("plugin_query_failed")
	}
	s.names = pluginFieldNames(schema)
	used := map[string]bool{}
	require := func(id string) (string, error) {
		name, ok := s.names[id]
		if !ok || strings.Contains(id, ".") {
			return "", pluginDataError("plugin_read_denied")
		}
		used[name] = true
		return name, nil
	}
	// Filters and ordering require descriptors, not output columns. The primary
	// key still travels internally for keyset pagination and row guards.
	d.ProjectionFields = []string{"id"}
	for _, id := range s.request.Fields {
		name, err := require(id)
		if err != nil {
			return d, schema, err
		}
		if !slices.Contains(d.ProjectionFields, name) {
			d.ProjectionFields = append(d.ProjectionFields, name)
		}
	}
	// Each description maps field IDs to physical names in place. Copy the
	// filter tree without a JSON round trip that changes the value types.
	q := query.TableQuery{
		Limit:   100,
		Filters: append([]query.FilterExpression(nil), s.request.Filters...),
		Sorts:   append([]query.SortCondition(nil), s.request.Sorts...),
	}
	if s.request.PageSize != nil {
		q.Limit = *s.request.PageSize
	}
	var walk func([]query.FilterExpression) error
	walk = func(filters []query.FilterExpression) error {
		for i := range filters {
			f := &filters[i]
			f.Filters = append([]query.FilterExpression(nil), f.Filters...)
			if len(f.Filters) > 0 {
				if err := walk(f.Filters); err != nil {
					return err
				}
				continue
			}
			name, err := require(f.Field)
			if err != nil {
				return err
			}
			if d.Fields[name].ComputedEnvelope {
				return pluginDataError("plugin_query_computed_unsupported")
			}
			if !pluginHas(pluginFieldOperators(d.Fields[name]), string(f.Operator)) {
				return pluginDataError("query.operator.unsupported")
			}
			f.Field = name
		}
		return nil
	}
	if err := walk(q.Filters); err != nil {
		return d, schema, err
	}
	for i := range q.Sorts {
		name, err := require(q.Sorts[i].Field)
		if err != nil {
			return d, schema, err
		}
		if !pluginSortable(d.Fields[name]) {
			return d, schema, pluginDataError("query.cursor.unsupported_sort")
		}
		q.Sorts[i].Field = name
	}
	if s.request.IDs != nil {
		if _, err := require("id"); err != nil {
			return d, schema, err
		}
		values := make([]any, len(*s.request.IDs))
		for i, id := range *s.request.IDs {
			if id == "" {
				return d, schema, pluginDataError("plugin_capability_invalid")
			}
			values[i] = id
		}
		if len(values) == 0 {
			q.Filters = []query.FilterExpression{{Field: "id", Operator: query.OperatorEqual, Value: ""}}
		} else {
			q.Filters = []query.FilterExpression{{GroupLogic: query.LogicAnd, Filters: []query.FilterExpression{{Filters: q.Filters, GroupLogic: query.LogicAnd}, {Field: "id", Operator: query.OperatorIn, Value: values}}}}
			if len(s.request.Filters) == 0 {
				q.Filters = []query.FilterExpression{{Field: "id", Operator: query.OperatorIn, Value: values}}
			}
		}
	}
	// The primary key is internal keyset transport; it is never projected unless granted.
	used["id"] = true
	s.current = map[string]pluginComputedRevision{}
	s.computed = map[string]query.FieldDescriptor{}
	narrowed := map[string]query.FieldDescriptor{}
	presence := map[string]string{}
	for name := range used {
		field := d.Fields[name]
		if field.ComputedEnvelope {
			s.current[name] = pluginComputedRevision{field.ComputedDefinitionVersion, field.ComputedDependencyWatermark}
			s.computed[name] = field
			field.PreserveComputedEnvelope = true
		}
		if field.Relation != nil {
			copy := *field.Relation
			// Strip every label source so this port returns raw relation IDs only.
			copy.DisplayField = ""
			copy.PrimaryDisplayField = ""
			copy.Fields = map[string]query.FieldDescriptor{}
			copy.PresenceFields = nil
			field.Relation = &copy
		}
		narrowed[name] = field
		if value := d.PresenceFields[name]; value != "" {
			presence[name] = value
		}
	}
	if s.expected != nil && !reflect.DeepEqual(s.expected, s.current) {
		return d, schema, pluginDataError("plugin_cursor_stale")
	}
	archiveField := d.Fields[d.ArchiveField]
	archivePresence := d.PresenceFields[d.ArchiveField]
	d.Fields = narrowed
	d.PresenceFields = presence
	// Digest fields remain internal and produce only the existing opaque row guard.
	// Archive filtering remains internal; it must not turn into a visible field.
	if d.ArchiveField != "" {
		if _, ok := d.Fields[d.ArchiveField]; !ok {
			d.Fields[d.ArchiveField] = archiveField
			if archivePresence != "" {
				d.PresenceFields[d.ArchiveField] = archivePresence
			}
		}
	}
	s.normalized, err = query.Normalize(q)
	if err != nil {
		return d, schema, err
	}
	return d, schema, nil
}

var _ query.Source = (*pluginQuerySource)(nil)
