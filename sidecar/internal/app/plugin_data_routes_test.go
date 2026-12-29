package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/pocketbase/pocketbase/tools/router"
	"github.com/vibetable/vibetable/sidecar/internal/fieldchange"
	"github.com/vibetable/vibetable/sidecar/internal/jobs"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/pluginstore"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	"github.com/vibetable/vibetable/sidecar/internal/relatedcomputation"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemacore"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

func TestPluginDataFiltersWideLocalSheet(t *testing.T) {
	ctx := t.Context()
	table, value := wideLocalSheet(60)
	id, pb, _ := importLocalSheetForCursor(t, table)
	description, err := schemaexecution.Describe(ctx, pb, id)
	if err != nil {
		t.Fatal(err)
	}
	source, err := queryschema.New(pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	var fields []string
	var filters []query.FilterExpression
	for i, f := range description.Snapshot.Fields {
		key := f.Identity.FieldID
		fields = append(fields, key)
		if i > 0 {
			filters = append(filters, query.FilterExpression{Field: key, Operator: query.OperatorEqual, Value: value})
		}
	}
	const workspace = "11111111-1111-4111-8111-111111111111"
	input, _ := surfaceIOInstallation(t, pb, workspace, id, append([]string{"id"}, fields...), "read", "query")
	kernel := mutation.New(pb, mutation.MetadataSchemaSource{})
	for _, tc := range []struct {
		method string
		fields []string
	}{
		{"data.query", []string{"id"}},
		{"data.exportQuery", fields},
	} {
		t.Run(tc.method, func(t *testing.T) {
			request := input
			request.Method = tc.method
			raw, err := json.Marshal(map[string]any{
				"contract": "vibetable.plugin-query.v2", "collection": id, "fields": tc.fields,
				"pageSize": 100, "filters": filters,
			})
			if err != nil {
				t.Fatal(err)
			}
			request.Request = raw
			out, err := executePluginSurfaceAPI(ctx, pb, source, kernel, workspace, request, nil)
			if err != nil {
				t.Fatal(err)
			}
			page := out.(map[string]any)
			rows := page["items"].([]any)
			if len(rows) != 60 || page["nextCursor"].(*string) != nil || len(page["rowGuards"].(map[string]any)) != 60 {
				t.Fatalf("incomplete page of %d rows", len(rows))
			}
			seen := map[string]bool{}
			for _, item := range rows {
				row := item.(map[string]any)
				key, _ := row[tc.fields[0]].(string)
				if key == "" || seen[key] || len(row) != len(tc.fields) {
					t.Fatal("unexpected projection or duplicate record")
				}
				seen[key] = true
				for _, field := range tc.fields[1:] {
					if row[field] != value {
						t.Fatal("long text missing from export")
					}
				}
			}
			// Measure the real PocketBase JSON response, including guards and
			// computed dependencies. Its escaping differs from Product RPC.
			wire := httptest.NewRecorder()
			event := router.Event{Response: wire, Request: httptest.NewRequest(http.MethodPost, pluginSurfaceAPIPath, nil)}
			if err := event.JSON(http.StatusOK, page); err != nil {
				t.Fatal(err)
			}
			n := wire.Body.Len()
			t.Logf("plugin response: %d bytes", n)
			if fits, err := pluginPageFits(page, n); err != nil || !fits {
				t.Fatalf("valid page rejected: %v", err)
			}
			if fits, err := pluginPageFits(page, n-1); err != nil || fits {
				t.Fatalf("oversized page accepted: %v", err)
			}
		})
	}
}

func TestPluginDataOrdinaryReadsPreserveProjectionAndPagination(t *testing.T) {
	pb := schemaProductStore(t)
	ctx := context.Background()
	lifecycle, err := schemacore.NewTableLifecycle(pb)
	if err != nil {
		t.Fatal(err)
	}
	table, err := lifecycle.Create(ctx, v2.TableCreateIntent{DisplayName: "Plugin synthetic 550", OperationID: "plugin-data-table", Actor: v2.Actor{ID: "local-user", Kind: "user"}})
	if err != nil {
		t.Fatal(err)
	}
	number := createSchemaProductField(t, pb, table.TableID, v2.LogicalNumber, "Amount", "plugin-data-number").Definition
	date := createSchemaProductField(t, pb, table.TableID, v2.LogicalDate, "Date", "plugin-data-date").Definition
	boolean := createSchemaProductField(t, pb, table.TableID, v2.LogicalBool, "Enabled", "plugin-data-bool").Definition
	hidden := createSchemaProductField(t, pb, table.TableID, v2.LogicalText, "Secret", "plugin-data-hidden").Definition

	target, err := lifecycle.Create(ctx, v2.TableCreateIntent{DisplayName: "Other business table", OperationID: "plugin-data-target", Actor: v2.Actor{ID: "local-user", Kind: "user"}})
	if err != nil {
		t.Fatal(err)
	}
	label := createSchemaProductField(t, pb, target.TableID, v2.LogicalText, "Business label", "plugin-data-target-label").Definition
	defaults, _ := v2.RecommendedDefaults(v2.LogicalRelation)
	link := applySchemaProductField(t, pb, v2.FieldChangeIntent{Action: v2.ActionCreate, TableID: table.TableID, Draft: &v2.FieldDraft{DisplayName: "Link", LogicalType: v2.LogicalRelation, Value: defaults.Value, Constraints: defaults.Constraints, Storage: defaults.Storage, Display: defaults.Display, Relation: &v2.RelationSpec{TargetTableID: target.TableID, Cardinality: "one", DeletePolicy: "setNull", DisplayField: label.Identity.FieldID}}, RelationPair: &v2.RelationPairDraft{ReciprocalDisplayName: "Backlink", ReciprocalCardinality: "many", SourceDisplayFieldID: hidden.Identity.FieldID}}, "plugin-data-link").Definition
	targetDescription, err := schemaexecution.Describe(ctx, pb, target.TableID)
	if err != nil {
		t.Fatal(err)
	}
	targetCollection, err := pb.FindCollectionByNameOrId(targetDescription.PhysicalName)
	if err != nil {
		t.Fatal(err)
	}
	targetRecord := core.NewRecord(targetCollection)
	targetRecord.Set(label.Identity.PhysicalName, "A value in the other table")
	targetRecord.Set(label.Value.Presence.PhysicalName, true)
	if err = pb.Save(targetRecord); err != nil {
		t.Fatal(err)
	}
	source, err := queryschema.New(pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	descriptor, err := source.DescribeQueryTable(ctx, pb, table.TableID)
	if err != nil {
		t.Fatal(err)
	}
	collection, err := pb.FindCollectionByNameOrId(descriptor.PhysicalName)
	if err != nil {
		t.Fatal(err)
	}
	if err := pb.RunInTransaction(func(tx core.App) error {
		for i := 0; i < 550; i++ {
			r := core.NewRecord(collection)
			r.Id = fmt.Sprintf("article%08d", i)
			r.Set(number.Identity.PhysicalName, i/3)
			r.Set(number.Value.Presence.PhysicalName, i != 0)
			r.Set(boolean.Identity.PhysicalName, i%2 == 1)
			r.Set(boolean.Value.Presence.PhysicalName, true)
			r.Set(date.Identity.PhysicalName, fmt.Sprintf("2025-01-%02d 00:00:00.000Z", i%28+1))
			r.Set(date.Value.Presence.PhysicalName, i != 1)
			r.Set(hidden.Identity.PhysicalName, "ordinary extension")
			r.Set(hidden.Value.Presence.PhysicalName, true)
			r.Set(link.Identity.PhysicalName, targetRecord.Id)
			r.Set(link.Value.Presence.PhysicalName, true)
			if err := tx.Save(r); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	const workspaceID = "0f8f4a3b-2c1d-4e5f-8091-a2b3c4d5e6f7"
	store := pluginstore.New(pb, workspaceID)
	oracle, err := os.ReadFile("../../../contracts/v2/plugin-catalog-python-oracle.json")
	if err != nil {
		t.Fatal(err)
	}
	var document struct {
		Cases []struct {
			Name   string          `json:"name"`
			Result json.RawMessage `json:"result"`
		} `json:"cases"`
	}
	if err = json.Unmarshal(oracle, &document); err != nil {
		t.Fatal(err)
	}
	var snapshot map[string]any
	if err := json.Unmarshal(document.Cases[0].Result, &snapshot); err != nil {
		t.Fatal(err)
	}
	snapshot["projectKey"] = store.ProjectKey()
	snapshot["status"] = "enabled"
	snapshot["revision"] = 1
	manifest := snapshot["manifest"].(map[string]any)
	manifest["compatibility"].(map[string]any)["pluginApi"] = "2.x"
	manifest["permissions"].(map[string]any)["data"] = []any{map[string]any{"collection": table.TableID, "operations": []string{"read"}, "fields": []string{"id"}}}
	raw, _ := json.Marshal(snapshot)
	if _, err = store.SaveInstallation(ctx, raw, nil); err != nil {
		t.Fatal(err)
	}
	input := pluginDataRequest{InstallationID: installationRecordID(t, store, snapshot["pluginId"].(string)), PackageHash: snapshot["packageHash"].(string), ProjectKey: store.ProjectKey(), PluginID: snapshot["pluginId"].(string), InstallationRevision: 1, ActiveCollection: table.TableID}
	call := func(operation string, request any, cursor string, deps map[string]pluginComputedRevision) (map[string]any, error) {
		input.Operation = operation
		input.Request, _ = json.Marshal(request)
		input.Cursor = cursor
		input.Dependencies = deps
		return executePluginData(ctx, pb, source, workspaceID, input)
	}
	metadata, err := call("describe", pluginDescribeRequest{Accepts: []string{pluginDataContract}, Collection: table.TableID}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	metadataJSON, _ := json.Marshal(metadata)
	for _, secret := range []string{target.TableID, label.Identity.FieldID, "Other business table", "Business label", "A value in the other table"} {
		if strings.Contains(string(metadataJSON), secret) {
			t.Fatalf("target metadata leaked %s", secret)
		}
	}
	catalogResult, err := call("describe", pluginDescribeRequest{Accepts: []string{pluginDataContract}}, "", nil)
	if err != nil || len(catalogResult["tables"].([]any)) != 2 {
		t.Fatalf("authorized catalog=%#v err=%v", catalogResult, err)
	}
	fields := metadata["fields"].([]any)
	if len(fields) != 6 {
		t.Fatalf("authorized fields = %v", fields)
	}
	size := 200
	for _, sortID := range []string{number.Identity.FieldID, date.Identity.FieldID} {
		request := pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: table.TableID, Fields: []string{"id", number.Identity.FieldID, date.Identity.FieldID, boolean.Identity.FieldID, link.Identity.FieldID}, Sorts: []query.SortCondition{{Field: sortID, Direction: query.SortAscending}}, PageSize: &size}
		ids := map[string]bool{}
		captured := []any{}
		aliases := map[string]string{number.Identity.FieldID: "fld_amount", date.Identity.FieldID: "fld_date", boolean.Identity.FieldID: "fld_enabled", link.Identity.FieldID: "fld_link", hidden.Identity.FieldID: "fld_extension"}
		cursor := ""
		var deps map[string]pluginComputedRevision
		lengths := []int{}
		for {
			page, err := call("query", request, cursor, deps)
			if err != nil {
				t.Fatal(err)
			}
			items := page["items"].([]any)
			if sortID == number.Identity.FieldID {
				copyItems := []any{}
				for _, rawRow := range items {
					row := rawRow.(map[string]any)
					copyItems = append(copyItems, map[string]any{"id": fmt.Sprintf("record-%03d", len(ids)+len(copyItems)+1), "fld_amount": row[number.Identity.FieldID], "fld_date": row[date.Identity.FieldID], "fld_enabled": row[boolean.Identity.FieldID], "fld_link": "target-record"})
				}
				next := any(nil)
				if page["nextCursor"].(*string) != nil {
					next = fmt.Sprintf("fixture-page-%d", len(captured)+2)
				}
				captured = append(captured, map[string]any{"contract": "vibetable.plugin-query-page.v2", "items": copyItems, "nextCursor": next, "filteredRows": 550, "totalRows": 550, "schemaRevision": "schema-fixture", "dataRevision": page["dataRevision"], "complete": page["complete"]})
			}
			lengths = append(lengths, len(items))
			for _, item := range items {
				row := item.(map[string]any)
				id := row["id"].(string)
				if ids[id] {
					t.Fatalf("duplicate %s", id)
				}
				ids[id] = true
				if row[link.Identity.FieldID] != targetRecord.Id {
					t.Fatalf("relation original ID changed=%#v", row)
				}
				if _, ok := row[hidden.Identity.FieldID]; ok {
					t.Fatal("hidden field leaked")
				}
			}
			if page["filteredRows"] != int64(550) && page["filteredRows"] != 550 {
				t.Fatalf("count = %#v", page)
			}
			cursor = ""
			if next := page["nextCursor"].(*string); next != nil {
				cursor = *next
			}
			deps = page["dependencies"].(map[string]pluginComputedRevision)
			if cursor == "" {
				break
			}
		}
		if target := os.Getenv("VIBETABLE_PLUGIN_DATA_CAPTURE"); target != "" && sortID == number.Identity.FieldID {
			normalized := []any{}
			for _, rawField := range metadata["fields"].([]any) {
				f := rawField.(map[string]any)
				if alias, ok := aliases[f["fieldId"].(string)]; ok {
					f["fieldId"] = alias
				}
				normalized = append(normalized, f)
			}
			description := map[string]any{"contract": pluginDataContract, "collection": "articles", "displayName": "Plugin synthetic 550", "schemaRevision": "schema-fixture", "fields": normalized}
			fixture := map[string]any{"producer": "sidecar/internal/app/plugin_data_routes_test.go TestPluginDataOrdinaryReadsPreserveProjectionAndPagination", "normalization": "table, field, record IDs and cursor handles replaced by fixture identities; schema revision replaced by schema-fixture; values and capability metadata unchanged", "description": description, "request": map[string]any{"contract": "vibetable.plugin-query.v2", "collection": "articles", "fields": []string{"id", "fld_amount", "fld_date", "fld_enabled", "fld_link"}, "sorts": []any{map[string]any{"field": "fld_amount", "direction": "asc"}}, "pageSize": 200}, "pages": captured, "rejectCases": []any{
				map[string]any{"name": "unknown projection", "patch": map[string]any{"fields": []string{"fld_unknown"}}, "code": "plugin_read_denied"},
				map[string]any{"name": "unknown filter", "patch": map[string]any{"filters": []any{map[string]any{"field": "fld_unknown", "operator": "eq", "value": "ordinary extension"}}}, "code": "plugin_read_denied"},
				map[string]any{"name": "unknown sort", "patch": map[string]any{"sorts": []any{map[string]any{"field": "fld_unknown"}}}, "code": "plugin_read_denied"},
				map[string]any{"name": "unknown table ID selection", "patch": map[string]any{"collection": "unavailable", "ids": []string{"record-001"}}, "code": "plugin_query_failed"},
				map[string]any{"name": "relation target path", "patch": map[string]any{"fields": []string{"fld_amount.label"}}, "code": "plugin_read_denied"},
				map[string]any{"name": "raw SQL", "patch": map[string]any{"sql": "select *"}, "code": "plugin_capability_invalid"},
				map[string]any{"name": "page size exceeds budget", "patch": map[string]any{"pageSize": 201}, "code": "plugin_query_limit"},
				map[string]any{"name": "unsupported operator", "patch": map[string]any{"filters": []any{map[string]any{"field": "fld_amount", "operator": "regex", "value": ".*"}}}, "code": "query.operator.unsupported"},
			}}
			encoded, _ := json.MarshalIndent(fixture, "", "  ")
			if err := os.WriteFile(target, append(encoded, '\n'), 0600); err != nil {
				t.Fatal(err)
			}
		}
		if len(ids) != 550 || fmt.Sprint(lengths) != "[200 200 150]" {
			t.Fatalf("rows=%d pages=%v", len(ids), lengths)
		}
	}

	// Even small exports can need a cursor when the projected rows are wide.
	// A resumed numeric filter must match its original JSON, including arrays.
	t.Run("numeric filter continuation", func(t *testing.T) {
		limit := 2
		for _, op := range []string{"query", "exportQuery"} {
			request := pluginQueryRequest{
				Contract: "vibetable.plugin-query.v2", Collection: table.TableID, Fields: []string{"id"}, PageSize: &limit,
				Sorts: []query.SortCondition{{Field: number.Identity.FieldID, Direction: query.SortAscending}},
				Filters: []query.FilterExpression{{
					Filters: []query.FilterExpression{
						{Field: number.Identity.FieldID, Operator: query.OperatorGreaterEq, Value: 1},
						{Field: number.Identity.FieldID, Operator: query.OperatorIn, Value: []any{0, 1, 1.5}},
					},
				}},
			}
			first, err := call(op, request, "", nil)
			if err != nil {
				t.Fatal(err)
			}
			cursor := first["nextCursor"].(*string)
			if cursor == nil || first["filteredRows"] != int64(3) || len(first["items"].([]any)) != limit {
				t.Fatalf("%s: expected 2 of 3 records, got %#v", op, first)
			}
			deps := first["dependencies"].(map[string]pluginComputedRevision)
			last, err := call(op, request, *cursor, deps)
			if err != nil {
				t.Fatalf("%s: same numeric filters rejected on continuation: %v", op, err)
			}
			items := append(first["items"].([]any), last["items"].([]any)...)
			if len(items) != 3 || last["nextCursor"].(*string) != nil {
				t.Fatalf("%s: unexpected continuation %#v", op, last)
			}
			for i, item := range items {
				if item.(map[string]any)["id"] != fmt.Sprintf("article%08d", i+3) {
					t.Fatalf("%s: missing or reordered numeric match: %v", op, items)
				}
			}
			// A float64 round trip would silently turn this distinct literal into 1.
			request.Filters[0].Filters[0].Value = json.Number("1.00000000000000001")
			if page, err := call(op, request, *cursor, deps); page != nil || surfaceErrorCode(t, err) != "plugin_cursor_invalid" {
				t.Fatalf("%s: changed filter accepted: %v %v", op, page, err)
			}
		}
	})

	// The narrowed plugin descriptor must strip every relation label source
	// (raw-ID projection is asserted by the pagination loop above, target
	// data exclusion by the metadata scan above).
	scoped := &pluginQuerySource{
		source: source,
		request: pluginQueryRequest{
			Contract:   "vibetable.plugin-query.v2",
			Collection: table.TableID,
			Fields:     []string{"id", link.Identity.FieldID},
		},
	}
	narrowed, _, err := scoped.DescribeSelectionTable(ctx, pb, table.TableID)
	if err != nil {
		t.Fatal(err)
	}
	relation := narrowed.Fields[link.Identity.PhysicalName].Relation
	if relation == nil || relation.DisplayField != "" || relation.PrimaryDisplayField != "" || len(relation.Fields) != 0 || len(relation.PresenceFields) != 0 {
		t.Fatalf("raw-ID descriptor retained relation label sources: %#v", relation)
	}

	fixtureRaw, err := os.ReadFile("../../../tests/contract/fixtures/plugin-capabilities-v2.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Request     map[string]any `json:"request"`
		RejectCases []struct {
			Name  string         `json:"name"`
			Patch map[string]any `json:"patch"`
			Code  string         `json:"code"`
		} `json:"rejectCases"`
	}
	if err = json.Unmarshal(fixtureRaw, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, item := range fixture.RejectCases {
		request := map[string]any{}
		for k, v := range fixture.Request {
			request[k] = v
		}
		for k, v := range item.Patch {
			request[k] = v
		}
		encoded, _ := json.Marshal(request)
		wire := strings.NewReplacer("articles", table.TableID, "fld_amount", number.Identity.FieldID, "fld_date", date.Identity.FieldID, "fld_enabled", boolean.Identity.FieldID, "fld_extension", hidden.Identity.FieldID, "fld_link", link.Identity.FieldID).Replace(string(encoded))
		input.Operation = "query"
		input.Request = json.RawMessage(wire)
		input.Cursor = ""
		input.Dependencies = nil
		_, err := executePluginData(ctx, pb, source, workspaceID, input)
		var product *query.ProductError
		if !errors.As(err, &product) || product.Code != item.Code {
			t.Fatalf("conformance %s: %v want %s", item.Name, err, item.Code)
		}
	}
	for _, request := range []pluginQueryRequest{
		{Contract: "vibetable.plugin-query.v2", Collection: table.TableID, Fields: []string{hidden.Identity.FieldID}},
		{Contract: "vibetable.plugin-query.v2", Collection: table.TableID, Fields: []string{"id"}, Filters: []query.FilterExpression{{Field: hidden.Identity.FieldID, Operator: query.OperatorEqual, Value: "ordinary extension"}}},
		{Contract: "vibetable.plugin-query.v2", Collection: table.TableID, Fields: []string{"id"}, Sorts: []query.SortCondition{{Field: hidden.Identity.FieldID, Direction: query.SortAscending}}},
	} {
		if page, err := call("query", request, "", nil); err != nil || page["filteredRows"] != int64(550) {
			t.Fatalf("ordinary extension query %+v: %v %v", request, page, err)
		}
	}

	other, err := call("exportQuery", pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: target.TableID, Fields: []string{label.Identity.FieldID}}, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	items := other["items"].([]any)
	if len(items) != 1 || !reflect.DeepEqual(items[0], map[string]any{label.Identity.FieldID: "A value in the other table"}) {
		t.Fatalf("export under narrow legacy metadata did not preserve projection: %v", items)
	}
	for _, internal := range []string{"_superusers", "vibetable_tables", targetCollection.Name} {
		if result, err := call("query", pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: internal, Fields: []string{"id"}}, "", nil); result != nil || surfaceErrorCode(t, err) != "plugin_query_failed" {
			t.Fatalf("internal collection %s produced data: %v %v", internal, result, err)
		}
	}

	// The legacy Node/BFF cross-process bridge (VIBETABLE_PLUGIN_HOST_CONTRACT)
	// retired with the Worker execution chain (#486). The Go-native 550
	// read/grant/cursor guarantees above stay authoritative here; the live
	// cross-process guarantees migrated to
	// TestPluginSurfaceReal550ReadWriteAndLiveAuthority in
	// plugin_surface_api_test.go, the Host PluginSurfaceApiTests and the real
	// plugin_surface_api.mjs driver.

	selected, err := pb.FindRecordsByFilter(collection.Name, "", "+id", 2, 0)
	if err != nil {
		t.Fatal(err)
	}
	ids := []string{selected[0].Id, selected[1].Id}
	byID, err := call("query", pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: table.TableID, Fields: []string{"id", boolean.Identity.FieldID}, IDs: &ids}, "", nil)
	if err != nil || len(byID["items"].([]any)) != 2 {
		t.Fatalf("ID read=%#v err=%v", byID, err)
	}
	empty, err := call("query", pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: table.TableID, Fields: []string{"id"}, Filters: []query.FilterExpression{{Field: number.Identity.FieldID, Operator: query.OperatorGreater, Value: 1000}}}, "", nil)
	if err != nil || len(empty["items"].([]any)) != 0 || empty["filteredRows"] != int64(0) || empty["totalRows"] != int64(550) {
		t.Fatalf("empty=%#v err=%v", empty, err)
	}
	base := pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: table.TableID, Fields: []string{"id"}, PageSize: &size}
	first, err := call("query", base, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	metadataRecord, err := pb.FindFirstRecordByFilter("vibetable_tables", "table_id={:table}", map[string]any{"table": table.TableID})
	if err != nil {
		t.Fatal(err)
	}
	metadataRecord.Set("data_revision", metadataRecord.GetInt("data_revision")+1)
	if err = pb.Save(metadataRecord); err != nil {
		t.Fatal(err)
	}
	if _, err = call("query", base, *first["nextCursor"].(*string), first["dependencies"].(map[string]pluginComputedRevision)); err == nil {
		t.Fatal("accepted data-stale cursor")
	}
	first, err = call("query", base, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	metadataRecord.Set("schema_revision", metadataRecord.GetInt("schema_revision")+1)
	if err = pb.Save(metadataRecord); err != nil {
		t.Fatal(err)
	}
	if _, err = call("query", base, *first["nextCursor"].(*string), first["dependencies"].(map[string]pluginComputedRevision)); err == nil {
		t.Fatal("accepted schema-stale cursor")
	}
	refreshed, err := call("describe", pluginDescribeRequest{Accepts: []string{pluginDataContract}, Collection: table.TableID}, "", nil)
	if err != nil || refreshed["schemaRevision"] == metadata["schemaRevision"] {
		t.Fatal("metadata revision did not refresh")
	}
	snapshot["revision"] = 2
	raw, _ = json.Marshal(snapshot)
	expectedInstall := int64(1)
	if _, err = store.SaveInstallation(ctx, raw, &expectedInstall); err != nil {
		t.Fatal(err)
	}
	if _, err = call("query", base, "", nil); err == nil {
		t.Fatal("accepted installation revision change")
	}
	input.InstallationRevision = 2
	revision := int64(2)
	snapshot["revision"] = 3
	snapshot["status"] = "disabled"
	raw, _ = json.Marshal(snapshot)
	if _, err = store.SaveInstallation(ctx, raw, &revision); err != nil {
		t.Fatal(err)
	}
	if _, err = call("query", base, "", nil); err == nil {
		t.Fatal("accepted revoked installation")
	}
	input.InstallationRevision = 2
	if _, err := call("describe", pluginDescribeRequest{Accepts: []string{pluginDataContract}}, "", nil); err == nil {
		t.Fatal("accepted stale installation")
	}
}

// Keep real enqueueing without a runner racing the manually staged formula state.
type pluginComputedBackfillQueue struct{ *jobs.Service }

func (pluginComputedBackfillQueue) Start(string) bool { return false }

func TestPluginDataComputedFreshnessAndDependencyCursor(t *testing.T) {
	pb := schemaProductStore(t)
	ctx := context.Background()
	lifecycle, err := schemacore.NewTableLifecycle(pb)
	if err != nil {
		t.Fatal(err)
	}
	create := func(name string) v2.TableCreateReceipt {
		r, e := lifecycle.Create(ctx, v2.TableCreateIntent{DisplayName: name, OperationID: "plugin-computed-" + name, Actor: v2.Actor{ID: "local-user", Kind: "user"}})
		if e != nil {
			t.Fatal(e)
		}
		return r
	}
	leaf := create("leaf")
	root := create("root")
	amount := createSchemaProductField(t, pb, leaf.TableID, v2.LogicalNumber, "Amount", "plugin-computed-amount").Definition
	defaults, _ := v2.RecommendedDefaults(v2.LogicalFormula)
	catalog := fieldchange.NewCatalog(pb)
	revisions, err := catalog.Revisions(ctx, root.TableID)
	if err != nil {
		t.Fatal(err)
	}
	backfill := jobs.New(pb, nil)
	t.Cleanup(backfill.Shutdown)
	plans := fieldchange.NewPocketBasePlanStore(pb)
	actor := v2.Actor{ID: "local-user", Kind: "user"}
	intent := v2.FieldChangeIntent{Action: v2.ActionCreate, TableID: root.TableID, ExpectedSchemaRev: revisions.Schema, Actor: actor, Draft: &v2.FieldDraft{DisplayName: "Related total", LogicalType: v2.LogicalFormula, Value: defaults.Value, Constraints: defaults.Constraints, Storage: defaults.Storage, Display: defaults.Display, Formula: &v2.FormulaDraftSpec{Language: "cel-v2", Source: fmt.Sprintf(`SUM(PROJECT(TABLE("%s"), CurrentValue.%s))`, leaf.TableID, amount.Identity.PhysicalName)}}}
	plan, err := fieldchange.NewPlanner(catalog, catalog, plans, v2.NewIdentityAllocator(nil)).Plan(ctx, intent)
	if err != nil {
		t.Fatal(err)
	}
	receipt, err := fieldchange.NewExecutor(pb, plans, fieldchange.WithFormulaBackfillScheduler(pluginComputedBackfillQueue{backfill})).Apply(ctx, v2.ApplyRequest{PlanID: plan.PlanID, PlanHash: plan.PlanHash, OperationID: "plugin-computed-apply", Actor: actor})
	if err != nil {
		t.Fatal(err)
	}
	formula := *receipt.Definition
	runtime, err := pb.FindFirstRecordByFilter("vibetable_formulas", "table_id={:table}", map[string]any{"table": root.TableID})
	if err != nil {
		t.Fatal(err)
	}
	runtime.Set("status", "ready")
	if err = pb.Save(runtime); err != nil {
		t.Fatal(err)
	}
	described, err := schemaexecution.Describe(ctx, pb, root.TableID)
	if err != nil {
		t.Fatal(err)
	}
	expectation, err := relatedcomputation.ExpectationFor(ctx, pb, root.TableID, described.Snapshot.Fields, formula.Identity.FieldID, 1)
	if err != nil {
		t.Fatal(err)
	}
	collection, err := pb.FindCollectionByNameOrId(described.PhysicalName)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		r := core.NewRecord(collection)
		r.Set(relatedcomputation.RowRevisionField, 1)
		r.Set(formula.Identity.PhysicalName, relatedcomputation.Ready(0, relatedcomputation.CellVersion{DefinitionVersion: expectation.DefinitionVersion, SourceDataRevision: 1, DependencyWatermark: expectation.DependencyWatermark}))
		if err = pb.Save(r); err != nil {
			t.Fatal(err)
		}
	}
	const workspaceID = "0f8f4a3b-2c1d-4e5f-8091-a2b3c4d5e6f7"
	store := pluginstore.New(pb, workspaceID)
	oracle, err := os.ReadFile("../../../contracts/v2/plugin-catalog-python-oracle.json")
	if err != nil {
		t.Fatal(err)
	}
	var document struct {
		Cases []struct {
			Result json.RawMessage `json:"result"`
		} `json:"cases"`
	}
	_ = json.Unmarshal(oracle, &document)
	var snapshot map[string]any
	_ = json.Unmarshal(document.Cases[0].Result, &snapshot)
	snapshot["projectKey"] = store.ProjectKey()
	snapshot["status"] = "enabled"
	snapshot["revision"] = 1
	manifest := snapshot["manifest"].(map[string]any)
	manifest["compatibility"].(map[string]any)["pluginApi"] = "2.x"
	manifest["permissions"].(map[string]any)["data"] = []any{map[string]any{"collection": root.TableID, "operations": []string{"read", "query"}, "fields": []string{"id", formula.Identity.FieldID}}}
	raw, _ := json.Marshal(snapshot)
	if _, err = store.SaveInstallation(ctx, raw, nil); err != nil {
		t.Fatal(err)
	}
	source, _ := queryschema.New(pb.DataDir())
	size := 1
	request := pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: root.TableID, Fields: []string{"id", formula.Identity.FieldID}, PageSize: &size}
	payload, _ := json.Marshal(request)
	input := pluginDataRequest{InstallationID: installationRecordID(t, store, snapshot["pluginId"].(string)), PackageHash: snapshot["packageHash"].(string), Operation: "query", ProjectKey: store.ProjectKey(), PluginID: snapshot["pluginId"].(string), InstallationRevision: 1, Request: payload}
	page, err := executePluginData(ctx, pb, source, workspaceID, input)
	if err != nil {
		t.Fatal(err)
	}
	cell := page["items"].([]any)[0].(map[string]any)[formula.Identity.FieldID].(map[string]any)
	if cell["fresh"] != true || cell["value"] != float64(0) {
		t.Fatalf("fresh JSON = %#v", cell)
	}
	input.Cursor = *page["nextCursor"].(*string)
	input.Dependencies = page["dependencies"].(map[string]pluginComputedRevision)
	leafMetadata, err := pb.FindFirstRecordByFilter("vibetable_tables", "table_id={:table}", map[string]any{"table": leaf.TableID})
	if err != nil {
		t.Fatal(err)
	}
	if err = relatedcomputation.AdvanceInputRevisions(ctx, pb, leaf.TableID, []v2.FieldDefinition{*amount}, map[string]any{amount.Identity.PhysicalName: 0}, map[string]any{amount.Identity.PhysicalName: 1}, "update", int64(leafMetadata.GetInt("data_revision")+1)); err != nil {
		t.Fatal(err)
	}
	leafMetadata.Set("data_revision", leafMetadata.GetInt("data_revision")+1)
	if err = pb.Save(leafMetadata); err != nil {
		t.Fatal(err)
	}
	if _, err = executePluginData(ctx, pb, source, workspaceID, input); err == nil {
		t.Fatal("accepted dependency-stale continuation")
	}
	input.Cursor = ""
	input.Dependencies = nil
	page, err = executePluginData(ctx, pb, source, workspaceID, input)
	if err != nil {
		t.Fatal(err)
	}
	cell = page["items"].([]any)[0].(map[string]any)[formula.Identity.FieldID].(map[string]any)
	if cell["fresh"] != false || cell["value"] != nil || page["complete"] != false {
		t.Fatalf("stale envelope leaked = %#v", page)
	}
	if _, ok := cell["diagnostic"]; ok {
		t.Fatal("internal computed diagnostic leaked")
	}
}

func TestPluginInstalledPackagesUseOrdinaryAPIsOnNewBusinessTable(t *testing.T) {
	const workspace = "11111111-1111-4111-8111-111111111111"
	const entry = "ui/index.html"
	ctx := t.Context()
	pb := schemaProductStore(t)
	store := pluginstore.New(pb, workspace)
	source, err := queryschema.New(pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	kernel := mutation.New(pb, mutation.MetadataSchemaSource{})
	call := func(input pluginSurfaceAPIRequest, method string, params any) (any, error) {
		t.Helper()
		input.Method = method
		input.Request, _ = json.Marshal(params)
		return executePluginSurfaceAPI(ctx, pb, source, kernel, workspace, input, nil)
	}
	lifecycle, err := schemacore.NewTableLifecycle(pb)
	if err != nil {
		t.Fatal(err)
	}
	original, err := lifecycle.Create(ctx, v2.TableCreateIntent{
		DisplayName: "Legacy declared table", OperationID: "plugin-installed-base",
		Actor: v2.Actor{Kind: "user", ID: "test"},
	})
	if err != nil {
		t.Fatal(err)
	}

	inputs := []pluginSurfaceAPIRequest{}
	for _, example := range []struct {
		id, hash string
		legacy   bool
	}{
		{"com.example.legacytrust", strings.Repeat("1", 64), true},
		{"com.example.newtrust", strings.Repeat("2", 64), false},
	} {
		manifest := map[string]any{
			"$schema": "vibetable.plugin-manifest.v2", "pluginId": example.id, "version": "1.0.0",
			"displayName": map[string]any{}, "description": map[string]any{},
			"compatibility": map[string]any{"pluginApi": "3.x"},
			"ui":            map[string]any{"customViews": []any{map[string]any{"viewId": "open", "actionId": "open", "entry": entry}}},
			"actions":       []any{map[string]any{"actionId": "open", "risk": "read", "mode": "local", "invocation": "manual"}},
		}
		if example.legacy {
			manifest["permissions"] = map[string]any{"data": []any{
				map[string]any{"collection": original.TableID, "fields": []string{"id"}, "operations": []string{"read"}},
			}}
		}
		packageHash := "sha256:" + example.hash
		plan, _ := json.Marshal(map[string]any{"planId": "install-" + example.id, "projectRevision": "epoch-7", "projectKey": store.ProjectKey(),
			"sourceType": "package", "sourceLocation": "host-managed", "packageHash": packageHash, "manifest": manifest, "schemas": map[string]any{}})
		revision, _ := json.Marshal(map[string]any{"projectKey": store.ProjectKey(), "pluginId": example.id, "version": "1.0.0",
			"packageHash": packageHash, "localPath": "host-managed", "manifest": manifest, "state": "current"})
		installed, err := store.CommitInstall(ctx, plan, revision)
		var snapshot pluginInstallation
		if err != nil || json.Unmarshal(installed, &snapshot) != nil || snapshot.Status != "disabled" {
			t.Fatalf("install %s: %v", example.id, err)
		}
		input := pluginSurfaceAPIRequest{ProjectKey: store.ProjectKey(), PluginID: example.id, PackageHash: example.hash,
			InstallationID: snapshot.InstallationID, InstallationRevision: snapshot.Revision, ActionID: "open", Entry: entry, SessionEpoch: 7,
			ActiveCollection: original.TableID, SurfaceToken: example.id, RequestID: "install-read-" + example.id}
		if _, err := call(input, "data.describe", pluginDescribeRequest{Accepts: []string{pluginDataContract}}); surfaceErrorCode(t, err) != "plugin_read_denied" {
			t.Fatalf("disabled package discovered business data: %v", err)
		}
		enabled, err := store.SetEnabledForInstallation(ctx, input.ProjectKey, input.PluginID, true, input.InstallationID, input.InstallationRevision)
		if err != nil || json.Unmarshal(enabled, &snapshot) != nil || snapshot.Status != "enabled" {
			t.Fatalf("enable %s: %v", example.id, err)
		}
		input.InstallationRevision = snapshot.Revision
		inputs = append(inputs, input)
	}

	created, err := lifecycle.Create(ctx, v2.TableCreateIntent{
		DisplayName: "Ordinary plugin-created table", OperationID: "post-enable-business-table",
		Actor: v2.Actor{Kind: "plugin", ID: inputs[0].PluginID},
	})
	if err != nil {
		t.Fatal(err)
	}
	field := createSchemaProductField(t, pb, created.TableID, v2.LogicalText, "Ordinary note", "post-enable-note")
	for _, input := range inputs {
		t.Run(input.PluginID, func(t *testing.T) {
			read := func() map[string]any {
				t.Helper()
				result, err := call(input, "data.query", pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: created.TableID, Fields: []string{"id", field.FieldID}})
				if err != nil {
					t.Fatal(err)
				}
				return result.(map[string]any)
			}
			change := func(kind string, row map[string]any) mutation.Receipt {
				t.Helper()
				input.RequestID = input.PluginID + "-" + kind
				operation := map[string]any{"kind": kind}
				if kind != "delete" {
					operation["values"] = map[string]any{field.FieldID: kind}
				}
				if row != nil {
					operation["primaryKey"] = row["id"]
					operation["expectedDigest"] = read()["rowGuards"].(map[string]any)[row["id"].(string)]
				}
				plan := map[string]any{"contract": "vibetable.surface-mutation-plan.v1", "collection": created.TableID, "schemaRevision": field.SchemaRevision, "operations": []any{operation}}
				if _, err := call(input, "mutation.preview", plan); err != nil {
					t.Fatalf("%s preview failed: %v", kind, err)
				}
				if _, err := call(input, "audit.start", map[string]any{"taskId": input.RequestID, "plan": plan}); err != nil {
					t.Fatalf("%s audit start failed: %v", kind, err)
				}
				if kind == "create" {
					operation["values"] = map[string]any{field.FieldID: "changed-after-audit"}
					if result, err := call(input, "mutation.commit", plan); result != nil || surfaceErrorCode(t, err) != "plugin_audit_invalid" {
						t.Fatalf("changed audited plan returned %+v %v", result, err)
					}
					operation["values"] = map[string]any{field.FieldID: kind}
				}
				result, err := call(input, "mutation.commit", plan)
				if err != nil {
					t.Fatalf("%s commit failed: %v", kind, err)
				}
				return result.(mutation.Receipt)
			}
			var row map[string]any
			for _, kind := range []string{"create", "update", "delete"} {
				if receipt := change(kind, row); receipt.Status != mutation.StatusApplied || len(receipt.AffectedRows) != 1 {
					t.Fatalf("%s receipt: %+v", kind, receipt)
				}
				rows := read()["items"].([]any)
				if kind == "delete" {
					if len(rows) != 0 {
						t.Fatalf("deleted row still readable: %+v", rows)
					}
					continue
				}
				if len(rows) != 1 {
					t.Fatalf("%s returned %d rows", kind, len(rows))
				}
				row = rows[0].(map[string]any)
				if row[field.FieldID] != kind {
					t.Fatalf("%s value: %+v", kind, row)
				}
			}
		})
	}
}
