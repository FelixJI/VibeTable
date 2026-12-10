package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/pluginstore"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaapi"
	"github.com/vibetable/vibetable/sidecar/internal/schemacore"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

// Snapshot tests reuse the same registered business tables as data.versions.

func snapshotQuery(table versionsTable, fields ...string) pluginQueryRequest {
	return pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: table.id, Fields: fields}
}

func snapshotRequest(sources ...pluginQueryRequest) pluginSnapshotRequest {
	request := pluginSnapshotRequest{Contract: pluginSnapshotContract}
	for _, source := range sources {
		request.Sources = append(request.Sources, pluginSnapshotSource{Query: source})
	}
	return request
}

// snapshotEchoRequest feeds an open result back the way the Host does: the
// original sources plus the open result's versions and the binding record it
// was opened under, re-marshaled verbatim.
func snapshotEchoRequest(request pluginSnapshotRequest, open map[string]any) json.RawMessage {
	binding, _ := json.Marshal(open["binding"])
	return snapshotEchoBinding(request, open, string(binding))
}

// snapshotEchoBinding echoes an open result with an explicit binding member.
func snapshotEchoBinding(request pluginSnapshotRequest, open map[string]any, binding string) json.RawMessage {
	sources, _ := json.Marshal(request.Sources)
	versions, _ := json.Marshal(open["versions"])
	return json.RawMessage(`{"contract":"` + pluginSnapshotContract + `","sources":` + string(sources) + `,"versions":` + string(versions) + `,"binding":` + binding + `}`)
}

// snapshotBinding checks the binding member retained for Host wire compatibility.
func snapshotBinding(t *testing.T, open map[string]any) (int64, bool) {
	t.Helper()
	switch binding := open["binding"].(type) {
	case *int64:
		if binding == nil {
			return 0, false
		}
		return *binding, true
	case nil:
		return 0, false
	}
	t.Fatalf("binding member %v (%T)", open["binding"], open["binding"])
	return 0, false
}

// snapshotCall runs one snapshot operation through the surface API the way the
// Host does and returns the result or the product code.
func (f *dataReadFixture) snapshotCall(t *testing.T, app core.App, method string, request any) (map[string]any, string) {
	t.Helper()
	input := f.input
	input.Method = method
	switch value := request.(type) {
	case json.RawMessage:
		input.Request = value
	default:
		input.Request, _ = json.Marshal(request)
	}
	result, err := executePluginSurfaceAPI(context.Background(), app, f.source, nil, f.workspace, input, nil)
	if err == nil {
		opened, _ := result.(map[string]any)
		if opened == nil {
			t.Fatalf("unexpected result %+v", result)
		}
		return opened, ""
	}
	if result != nil {
		t.Fatalf("failure leaked a result: %+v", result)
	}
	var product *query.ProductError
	if !errors.As(err, &product) {
		t.Fatalf("non-product error: %v", err)
	}
	return nil, product.Code
}

func (f *versionsFixture) snapshotCtx(ctx context.Context, t *testing.T, app core.App, method string, request any) (map[string]any, string) {
	t.Helper()
	input := f.input
	input.Method = method
	switch value := request.(type) {
	case json.RawMessage:
		input.Request = value
	default:
		input.Request, _ = json.Marshal(request)
	}
	result, err := executePluginSurfaceAPI(ctx, app, f.source, nil, f.workspace, input, nil)
	if err == nil {
		opened, _ := result.(map[string]any)
		if opened == nil {
			t.Fatalf("unexpected result %+v", result)
		}
		return opened, ""
	}
	if result != nil {
		t.Fatalf("failure leaked a result: %+v", result)
	}
	var product *query.ProductError
	if !errors.As(err, &product) {
		t.Fatalf("non-product error: %v", err)
	}
	return nil, product.Code
}

func (f *versionsFixture) snapshot(t *testing.T, app core.App, method string, request any) (map[string]any, string) {
	t.Helper()
	return f.snapshotCtx(context.Background(), t, app, method, request)
}

// snapshotRecorder hooks both dbx pools (a transaction copies the log hook)
// and wraps the app so top-level transactions are counted.
func snapshotRecorder(f *versionsFixture) (*versionsSQLRecorder, *versionsTxHook) {
	recorder := &versionsSQLRecorder{}
	for _, pool := range []dbx.Builder{f.pb.ConcurrentDB(), f.pb.NonconcurrentDB()} {
		pool.(*dbx.DB).QueryLogFunc = recorder.log
	}
	return recorder, &versionsTxHook{App: f.pb, recorder: recorder}
}

func snapshotSource(t *testing.T, open map[string]any, collection string) map[string]any {
	t.Helper()
	sources, _ := open["sources"].([]any)
	for _, item := range sources {
		if source, ok := item.(map[string]any); ok && source["collection"] == collection {
			return source
		}
	}
	t.Fatalf("missing source %s: %+v", collection, open)
	return nil
}

// snapshotGuards folds a corpus source's aligned [id, digest] pairs back into the
// data.query rowGuards map (rows the plugin may not address carry null).
func snapshotGuards(source map[string]any) map[string]any {
	guards := map[string]any{}
	for _, entry := range source["rowGuards"].([]any) {
		if pair, ok := entry.([]any); ok {
			guards[pair[0].(string)] = pair[1]
		}
	}
	return guards
}

// legacyQuery walks the ordinary data.query cursor pages exactly like the SDK
// does and returns every item and row guard in order.
func (f *versionsFixture) legacyQuery(t *testing.T, app core.App, r pluginQueryRequest, pageSize int) ([]any, map[string]any) {
	t.Helper()
	items, guards := []any{}, map[string]any{}
	input := f.input
	input.Method = "data.query"
	request := r
	request.PageSize = &pageSize
	for {
		input.Request, _ = json.Marshal(request)
		result, err := executePluginSurfaceAPI(context.Background(), app, f.source, nil, f.workspace, input, nil)
		if err != nil {
			t.Fatal(err)
		}
		page := result.(map[string]any)
		items = append(items, page["items"].([]any)...)
		for id, guard := range page["rowGuards"].(map[string]any) {
			guards[id] = guard
		}
		var next string
		if cursor, ok := page["nextCursor"].(*string); ok && cursor != nil {
			next = *cursor
		}
		if next == "" {
			return items, guards
		}
		input.Cursor = next
		input.Dependencies = page["dependencies"].(map[string]pluginComputedRevision)
	}
}

func (f *versionsFixture) addRow(t *testing.T, table versionsTable, name, secret string) {
	t.Helper()
	ctx := context.Background()
	schema, err := schemaexecution.Describe(ctx, f.pb, table.id)
	if err != nil {
		t.Fatal(err)
	}
	collection, err := f.pb.FindCollectionByNameOrId(table.physical)
	if err != nil {
		t.Fatal(err)
	}
	row := core.NewRecord(collection)
	for id, value := range map[string]string{table.nameID: name, table.secretID: secret} {
		field, ok := schema.Field(id)
		if !ok {
			t.Fatalf("field %s missing", id)
		}
		row.Set(field.Identity.PhysicalName, value)
		row.Set(field.Value.Presence.PhysicalName, true)
	}
	if err = f.pb.Save(row); err != nil {
		t.Fatal(err)
	}
}

func TestPluginSurfaceSnapshotMatchesLegacyQueryRowsGuardsAndVersions(t *testing.T) {
	f := newVersionsFixture(t, 3)
	f.grantAll(t)
	for i := 1; i <= 4; i++ {
		f.addRow(t, f.tables[0], fmt.Sprintf("row-%d", i), fmt.Sprintf("secret-%d", i))
	}
	full := func(table versionsTable) []string { return []string{"id", table.nameID, table.secretID} }
	request := snapshotRequest(snapshotQuery(f.tables[0], full(f.tables[0])...), snapshotQuery(f.tables[1], full(f.tables[1])...), snapshotQuery(f.tables[2], "id"))
	open, code := f.snapshot(t, f.pb, "snapshot.open", request)
	if code != "" {
		t.Fatal(code)
	}
	if open["contract"] != pluginSnapshotContract || len(open["sources"].([]any)) != 3 {
		t.Fatalf("open shape: %+v", open)
	}
	// Row by row and guard by guard the snapshot is the legacy query, in order.
	for i, table := range f.tables {
		source := snapshotSource(t, open, table.id)
		projection := full(table)
		if i == 2 {
			projection = []string{"id"}
		}
		items, guards := f.legacyQuery(t, f.pb, snapshotQuery(table, projection...), 2)
		if !reflect.DeepEqual(fmt.Sprint(source["items"]), fmt.Sprint(items)) || !reflect.DeepEqual(snapshotGuards(source), guards) {
			t.Fatalf("source %s diverged from data.query:\n%v\n%v", table.id, source["items"], items)
		}
		if fmt.Sprint(source["fields"]) != fmt.Sprint(projection) || fmt.Sprint(source["computedFields"]) != "[]" || source["complete"] != true {
			t.Fatalf("projection echo %s: %+v", table.id, source)
		}
		expected := int64(1)
		if i == 0 {
			expected = 5
		}
		if source["filteredRows"] != expected || source["totalRows"] != expected || int64(len(source["items"].([]map[string]any))) != expected {
			t.Fatalf("source counts %s: %+v", table.id, source)
		}
	}
	// The version vector is the data.versions vector for the same projection.
	versions, code := f.call(t, f.pb, versionsRequest([]pluginVersionsSource{{Collection: f.tables[0].id, Fields: full(f.tables[0])}, {Collection: f.tables[1].id, Fields: full(f.tables[1])}, {Collection: f.tables[2].id, Fields: []string{"id"}}}, nil))
	if code != "" || !reflect.DeepEqual(open["versions"], versions["versions"]) {
		t.Fatalf("snapshot versions differ from data.versions: %+v vs %+v (%s)", open["versions"], versions["versions"], code)
	}
	// Filters, sorts and ids follow the query contract and the legacy result.
	filtered := snapshotQuery(f.tables[0], full(f.tables[0])...)
	filterValue := []any{"row-2", "row-4"}
	filtered.Filters = []query.FilterExpression{{Field: f.tables[0].nameID, Operator: query.OperatorIn, Value: filterValue}}
	filtered.Sorts = []query.SortCondition{{Field: f.tables[0].nameID, Direction: query.SortDescending}}
	open, code = f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(filtered))
	if code != "" {
		t.Fatal(code)
	}
	items, guards := f.legacyQuery(t, f.pb, filtered, 1)
	source := snapshotSource(t, open, f.tables[0].id)
	if !reflect.DeepEqual(fmt.Sprint(source["items"]), fmt.Sprint(items)) || !reflect.DeepEqual(snapshotGuards(source), guards) || source["filteredRows"] != int64(2) || source["totalRows"] != int64(5) {
		t.Fatalf("filtered snapshot diverged: %+v vs %v", source, items)
	}
	byID := snapshotQuery(f.tables[0], full(f.tables[0])...)
	ids := []string{}
	nameColumn := f.physical(t, f.tables[0], f.tables[0].nameID)
	for _, row := range f.rows(t, f.tables[0]) {
		if name := row.GetString(nameColumn); name == "row-2" || name == "row-4" {
			ids = append(ids, row.Id)
		}
	}
	if len(ids) != 2 {
		t.Fatalf("fixture rows: %v", ids)
	}
	byID.IDs = &ids
	open, code = f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(byID))
	if code != "" {
		t.Fatal(code)
	}
	items, guards = f.legacyQuery(t, f.pb, byID, 1)
	source = snapshotSource(t, open, f.tables[0].id)
	if !reflect.DeepEqual(fmt.Sprint(source["items"]), fmt.Sprint(items)) || !reflect.DeepEqual(snapshotGuards(source), guards) || source["filteredRows"] != int64(2) || source["totalRows"] != int64(5) {
		t.Fatalf("ids snapshot diverged: %+v vs %v", source, items)
	}
	// data.query guards every row by id whenever id is granted, projected or
	// not. The corpus keeps the same guards aligned with items (one pair per
	// row, no id added to the public rows) so the Host can slice them at any
	// offset without exposing an unprojected id.
	bare := snapshotQuery(f.tables[0], f.tables[0].nameID)
	bare.Filters = filtered.Filters
	bare.Sorts = filtered.Sorts
	open, code = f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(bare))
	if code != "" {
		t.Fatal(code)
	}
	source = snapshotSource(t, open, f.tables[0].id)
	bareItems, guards := f.legacyQuery(t, f.pb, bare, 1)
	addressed, _ := f.legacyQuery(t, f.pb, filtered, 1)
	pairs := source["rowGuards"].([]any)
	rows := source["items"].([]map[string]any)
	if !reflect.DeepEqual(fmt.Sprint(rows), fmt.Sprint(bareItems)) || len(pairs) != len(rows) || len(rows) != 2 || len(addressed) != 2 || !reflect.DeepEqual(snapshotGuards(source), guards) {
		t.Fatalf("unprojected id snapshot diverged: %+v vs %v", rows, bareItems)
	}
	for i, row := range rows {
		id := addressed[i].(map[string]any)["id"].(string)
		pair := pairs[i].([]any)
		if _, leaked := row["id"]; leaked || pair[0] != id || pair[1] != guards[id] {
			t.Fatalf("row %d leaked id or lost its guard: %+v %v", i, row, pair)
		}
	}
}

// physical resolves a canonical field id to its stored column name.
func (f *versionsFixture) physical(t *testing.T, table versionsTable, fieldID string) string {
	t.Helper()
	schema, err := schemaexecution.Describe(context.Background(), f.pb, table.id)
	if err != nil {
		t.Fatal(err)
	}
	field, ok := schema.Field(fieldID)
	if !ok {
		t.Fatalf("field %s missing", fieldID)
	}
	return field.Identity.PhysicalName
}

// rows lists a fixture table's business records through the ordinary record API.
func (f *versionsFixture) rows(t *testing.T, table versionsTable) []*core.Record {
	t.Helper()
	records, err := f.pb.FindRecordsByFilter(table.physical, "id != ''", "id", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	return records
}

func TestPluginSurfaceSnapshotValidateIgnoresWritesButRejectsStaleSchemaAndIdentity(t *testing.T) {
	f := newVersionsFixture(t, 2)
	f.grantAll(t)
	request := snapshotRequest(f.snapshotQueries("id", "name")...)
	open, code := f.snapshot(t, f.pb, "snapshot.open", request)
	if code != "" {
		t.Fatal(code)
	}
	echo := snapshotEchoRequest(request, open)
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); code != "" || result["valid"] != true {
		t.Fatalf("fresh validate: %+v %q", result, code)
	}
	// A later row write is a new read point, not a stale snapshot: the open
	// handle keeps validating and a fresh open sees the write.
	f.addRow(t, f.tables[0], "later", "later-secret")
	f.bump(t, f.tables[0])
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); code != "" || result["valid"] != true {
		t.Fatalf("write invalidated an open snapshot: %+v %q", result, code)
	}
	again, code := f.snapshot(t, f.pb, "snapshot.open", request)
	if code != "" || snapshotSource(t, again, f.tables[0].id)["filteredRows"] != int64(2) {
		t.Fatalf("fresh open missed the write: %+v %q", again, code)
	}
	// A changed package declaration still retires the previous installation revision.
	f.regrant(t, []pluginReadGrant{{Collection: f.tables[0].id, Operations: []string{"read"}, Fields: []string{"id"}}})
	f.input.InstallationRevision--
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); result != nil || code != "plugin_cursor_stale" {
		t.Fatalf("old installation validated the corpus: %+v, %q", result, code)
	}
	f.input.InstallationRevision++
	if result, code := f.snapshot(t, f.pb, "snapshot.open", request); code != "" || len(result["sources"].([]any)) != 2 {
		t.Fatalf("current installation could not reopen its ordinary projections: %+v, %q", result, code)
	}
	// The fixture's input now carries the new installation revision; a stale
	// Host still on the previous revision is told so instead of being served.
	f.regrant(t, []pluginReadGrant{{Collection: f.tables[0].id, Operations: []string{"read", "query"}, Fields: []string{"id", f.tables[0].nameID}},
		{Collection: f.tables[1].id, Operations: []string{"read", "query"}, Fields: []string{"id", f.tables[1].nameID}}})
	request = snapshotRequest(f.snapshotQueries("id", "name")...)
	open, code = f.snapshot(t, f.pb, "snapshot.open", request)
	if code != "" {
		t.Fatal(code)
	}
	echo = snapshotEchoRequest(request, open)
	f.input.InstallationRevision--
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); result != nil || code != "plugin_cursor_stale" {
		t.Fatalf("stale installation returned %+v, %q", result, code)
	}
	f.input.InstallationRevision++
	// A schema change (new field) is a new projection universe: stale.
	createSchemaProductField(t, f.pb, f.tables[1].id, v2.LogicalText, "Extra", "snapshot-extra")
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); result != nil || code != "plugin_snapshot_stale" {
		t.Fatalf("schema change returned %+v, %q", result, code)
	}
	// A legacy wildcard cannot make an unknown field readable.
	f.regrant(t, []pluginReadGrant{{Collection: f.tables[0].id, Operations: []string{"read", "query"}, Fields: []string{"*"}}})
	if result, code := f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(snapshotQuery(f.tables[0], "id", "unknown-field"))); result != nil || code != "plugin_read_denied" {
		t.Fatalf("unknown field returned %+v, %q", result, code)
	}
}

// Snapshot filters share data.query filter semantics, including nested groups.
func TestPluginSurfaceSnapshotGroupedFiltersFollowQuery(t *testing.T) {
	f := newVersionsFixture(t, 1)
	f.grantAll(t)
	table := f.tables[0]
	for i := 1; i <= 4; i++ {
		f.addRow(t, table, fmt.Sprintf("row-%d", i), fmt.Sprintf("secret-%d", i))
	}
	// name in (row-2, row-4) AND (secret = secret-2 OR secret = secret-4),
	// nested two levels: the shape data.query normalizes.
	grouped := snapshotQuery(table, "id", table.nameID)
	grouped.Filters = []query.FilterExpression{{Filters: []query.FilterExpression{
		{Field: table.nameID, Operator: query.OperatorIn, Value: []any{"row-2", "row-4"}},
		{GroupLogic: query.LogicOr, Filters: []query.FilterExpression{
			{Field: table.secretID, Operator: query.OperatorEqual, Value: "secret-2"},
			{Field: table.secretID, Operator: query.OperatorEqual, Value: "secret-4"},
		}},
	}}}
	recorder, hook := snapshotRecorder(f)
	open, code := f.snapshot(t, hook, "snapshot.open", snapshotRequest(grouped))
	if code != "" {
		t.Fatal(code)
	}
	items, guards := f.legacyQuery(t, f.pb, grouped, 1)
	source := snapshotSource(t, open, table.id)
	if !reflect.DeepEqual(fmt.Sprint(source["items"]), fmt.Sprint(items)) || !reflect.DeepEqual(snapshotGuards(source), guards) || source["filteredRows"] != int64(2) {
		t.Fatalf("grouped snapshot diverged from data.query: %+v vs %v", source, items)
	}
	// Every leaf is granted, so the plain grouped source stays on the fast
	// path (no per-source describe) and reports readable row identity.
	before := len(recorder.snapshot())
	if result, code := f.snapshot(t, hook, "snapshot.validate", snapshotEchoRequest(snapshotRequest(grouped), open)); code != "" || result["valid"] != true || result["identity"].(map[string]bool)[table.id] != true {
		t.Fatalf("grouped validate: %+v %q", result, code)
	}
	for _, statement := range recorder.snapshot()[before:] {
		if strings.Contains(statement.statement, "`vibetable_fields`") || strings.Contains(statement.statement, "`vibetable_formulas`") {
			t.Fatalf("grouped filter took the describe path: %s", statement.statement)
		}
	}
	// Narrow historical metadata does not remove a predicate from the business schema.
	f.regrant(t, []pluginReadGrant{{Collection: table.id, Operations: []string{"read", "query"}, Fields: []string{"id", table.nameID}}})
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", snapshotEchoRequest(snapshotRequest(grouped), open)); code != "" || result["valid"] != true {
		t.Fatalf("ordinary predicate failed under current installation: %+v, %q", result, code)
	}
	// An unknown field rejects the open at any depth.
	deep := snapshotQuery(table, "id", table.nameID)
	deep.Filters = []query.FilterExpression{{Filters: []query.FilterExpression{{GroupLogic: query.LogicOr, Filters: []query.FilterExpression{
		{Field: table.nameID, Operator: query.OperatorEqual, Value: "row-1"},
		{Field: "unknown-field", Operator: query.OperatorEqual, Value: "secret-1"},
	}}}}}
	if result, code := f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(deep)); result != nil || code != "plugin_read_denied" {
		t.Fatalf("unknown nested leaf returned %+v, %q", result, code)
	}
	// A group node cannot double as a predicate: the shared query compiler
	// rejects it, so a group's own field is never a read to authorize.
	stray := snapshotQuery(table, "id", table.nameID)
	stray.Filters = []query.FilterExpression{{Field: table.secretID, Filters: []query.FilterExpression{{Field: table.nameID, Operator: query.OperatorEqual, Value: "row-1"}}}}
	if result, code := f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(stray)); result != nil || code != "query.filter.invalid_group" {
		t.Fatalf("group with a predicate returned %+v, %q", result, code)
	}
}

func TestPluginSurfaceSnapshotIDsFilterWithoutExpandingProjection(t *testing.T) {
	f := newVersionsFixture(t, 1)
	table := f.tables[0]
	for i := 1; i <= 3; i++ {
		f.addRow(t, table, fmt.Sprintf("row-%d", i), fmt.Sprintf("secret-%d", i))
	}
	rows := f.rows(t, table)
	ids := []string{rows[0].Id, rows[2].Id}
	byID := snapshotQuery(table, table.nameID)
	byID.IDs = &ids
	f.regrant(t, []pluginReadGrant{{Collection: table.id, Operations: []string{"read"}, Fields: []string{table.nameID}}})
	opened, code := f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(byID))
	if code != "" {
		t.Fatalf("ID filter under narrow legacy metadata: %q", code)
	}
	source := snapshotSource(t, opened, table.id)
	items := source["items"].([]map[string]any)
	guards := snapshotGuards(source)
	if len(items) != len(ids) || len(guards) != len(ids) {
		t.Fatalf("ID filter returned the wrong rows: %+v", source)
	}
	for _, id := range ids {
		if guards[id] == nil {
			t.Fatalf("ID filter lost guard for %s", id)
		}
	}
	for _, item := range items {
		if len(item) != 1 || item[table.nameID] == nil {
			t.Fatalf("ID filter changed the projected fields: %+v", item)
		}
	}
	echo := snapshotEchoRequest(snapshotRequest(byID), opened)
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); code != "" || result["valid"] != true {
		t.Fatalf("current install did not validate the ID filter: %+v %q", result, code)
	}
	f.regrant(t, nil)
	f.input.InstallationRevision--
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); code != "plugin_cursor_stale" || result != nil {
		t.Fatalf("retired installation reused an ID-filtered snapshot: %+v %q", result, code)
	}
}

// Validate reports business row identity for each source independently of projection.
func TestPluginSurfaceSnapshotValidateReportsRowIdentityPerSource(t *testing.T) {
	f := newVersionsFixture(t, 2)
	f.grantAll(t)
	f.addRow(t, f.tables[0], "later", "later-secret")
	bare := snapshotRequest(snapshotQuery(f.tables[0], f.tables[0].nameID), snapshotQuery(f.tables[1], "id"))
	open, code := f.snapshot(t, f.pb, "snapshot.open", bare)
	if code != "" {
		t.Fatal(code)
	}
	// The corpus keeps one guard per row although no row projects id.
	source := snapshotSource(t, open, f.tables[0].id)
	if pairs := source["rowGuards"].([]any); len(pairs) != 2 || pairs[0] == nil || pairs[1] == nil {
		t.Fatalf("guards for unprojected id: %+v", pairs)
	}
	_, guards := f.legacyQuery(t, f.pb, snapshotQuery(f.tables[0], f.tables[0].nameID), 1)
	if !reflect.DeepEqual(snapshotGuards(source), guards) {
		t.Fatalf("unprojected guards diverged from data.query: %v vs %v", snapshotGuards(source), guards)
	}
	echo := snapshotEchoRequest(bare, open)
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); code != "" || !reflect.DeepEqual(result["identity"], map[string]bool{f.tables[0].id: true, f.tables[1].id: true}) {
		t.Fatalf("identity with full grants: %+v %q", result, code)
	}
	f.regrant(t, []pluginReadGrant{{Collection: f.tables[0].id, Operations: []string{"read"}, Fields: []string{f.tables[0].nameID}}})
	current := f.input
	f.input.ProjectKey = pluginstore.New(f.pb, "22222222-2222-4222-8222-222222222222").ProjectKey()
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); result != nil || code != "plugin_read_denied" {
		t.Fatalf("foreign workspace validated row identities: %+v %q", result, code)
	}
	f.input = current
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); code != "" || !reflect.DeepEqual(result["identity"], map[string]bool{f.tables[0].id: true, f.tables[1].id: true}) {
		t.Fatalf("legacy field list changed ordinary row identities: %+v %q", result, code)
	}
}

// grantAll gives every fixture table the same explicit read+query grant on id,
// name and secret so a snapshot of any projection of those columns is readable.
func (f *versionsFixture) grantAll(t *testing.T) {
	t.Helper()
	grants := []pluginReadGrant{}
	for _, table := range f.tables {
		grants = append(grants, pluginReadGrant{Collection: table.id, Operations: []string{"read", "query"}, Fields: []string{"id", table.nameID, table.secretID}})
	}
	f.regrant(t, grants)
}

func (f *versionsFixture) snapshotQueries(fields ...string) []pluginQueryRequest {
	sources := []pluginQueryRequest{}
	for _, table := range f.tables {
		// besides "id", the symbolic tokens name/secret resolve to each
		// table's own field IDs.
		ids := []string{}
		for _, id := range fields {
			switch id {
			case "name":
				id = table.nameID
			case "secret":
				id = table.secretID
			}
			ids = append(ids, id)
		}
		sources = append(sources, snapshotQuery(table, ids...))
	}
	return sources
}

func TestPluginSurfaceSnapshotMalformedRequestsFailBeforeAnyTransaction(t *testing.T) {
	f := newVersionsFixture(t, 1)
	recorder, hook := snapshotRecorder(f)
	table := f.tables[0]
	valid := `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"]}}]}`
	for name, raw := range map[string]string{
		"empty":          `[]`,
		"no sources":     `{"contract":"` + pluginSnapshotContract + `","sources":[]}`,
		"unknown key":    `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"]}}],"extra":1}`,
		"cursor":         `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"],"cursor":"c"}}]}`,
		"pageSize":       `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"],"pageSize":7}}]}`,
		"null filters":   `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"],"filters":null}}]}`,
		"duplicate":      `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"]}},{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"]}}]}`,
		"relation path":  `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id","a.b"]}}]}`,
		"active alias":   `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"$active","fields":["id"]}}]}`,
		"wrong contract": `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v1","collection":"` + table.id + `","fields":["id"]}}]}`,
		"open versions":  `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"]}}],"versions":{}}`,
		"null versions":  `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"]}}],"versions":null}`,
		"open binding":   `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"]}}],"binding":null}`,
		"null ids":       `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"],"ids":null}}]}`,
		"null sorts":     `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"],"sorts":null}}]}`,
		"null pageSize":  `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"],"pageSize":null}}]}`,
	} {
		if result, code := f.snapshot(t, hook, "snapshot.open", json.RawMessage(raw)); result != nil || code != "plugin_capability_invalid" {
			t.Fatalf("%s returned %+v, %q", name, result, code)
		}
	}
	// Too many ids is the query limit, not a capability failure.
	ids := make([]string, pluginSnapshotMaxIDs+1)
	for i := range ids {
		ids[i] = fmt.Sprintf("id-%d", i)
	}
	many := snapshotQuery(table, "id")
	many.IDs = &ids
	if result, code := f.snapshot(t, hook, "snapshot.open", snapshotRequest(many)); result != nil || code != "plugin_query_limit" {
		t.Fatalf("too many ids returned %+v, %q", result, code)
	}
	// validate without versions, or with a missing/null member, is invalid, and
	// the query-level null rules apply to validate exactly like open.
	if result, code := f.snapshot(t, hook, "snapshot.validate", json.RawMessage(valid)); result != nil || code != "plugin_capability_invalid" {
		t.Fatalf("validate without versions returned %+v, %q", result, code)
	}
	withVersions := `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"]}}],"versions":{}`
	for name, member := range map[string]string{
		"without binding": "",
		"string binding":  `,"binding":"1"`,
		"zero binding":    `,"binding":0`,
		"float binding":   `,"binding":1.5`,
	} {
		if result, code := f.snapshot(t, hook, "snapshot.validate", json.RawMessage(withVersions+member+`}`)); result != nil || code != "plugin_capability_invalid" {
			t.Fatalf("validate %s returned %+v, %q", name, result, code)
		}
	}
	nullPage := `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"],"pageSize":null}}],"versions":{},"binding":null}`
	if result, code := f.snapshot(t, hook, "snapshot.validate", json.RawMessage(nullPage)); result != nil || code != "plugin_capability_invalid" {
		t.Fatalf("validate with null pageSize returned %+v, %q", result, code)
	}
	incomplete := `{"contract":"` + pluginSnapshotContract + `","sources":[{"query":{"contract":"vibetable.plugin-query.v2","collection":"` + table.id + `","fields":["id"]}}],"versions":{"` + table.id + `":{"schemaRevision":"schema_0001","clockPeriod":"","computed":{}}}},"binding":null}`
	if result, code := f.snapshot(t, hook, "snapshot.validate", json.RawMessage(incomplete)); result != nil || code != "plugin_capability_invalid" {
		t.Fatalf("incomplete versions returned %+v, %q", result, code)
	}
	if atomic.LoadInt32(&hook.count) != 0 || len(recorder.snapshot()) != 0 {
		t.Fatalf("malformed requests reached storage: tx=%d statements=%d", hook.count, len(recorder.snapshot()))
	}
	// The valid shape opens inside exactly one transaction.
	if result, code := f.snapshot(t, hook, "snapshot.open", json.RawMessage(valid)); code != "" || result["contract"] != pluginSnapshotContract {
		t.Fatalf("valid open: %+v %q", result, code)
	}
	if atomic.LoadInt32(&hook.count) != 1 {
		t.Fatalf("open transactions: %d", hook.count)
	}
}

func TestPluginSurfaceSnapshotFortySourcesValidateWithOneBatchedRead(t *testing.T) {
	f := newVersionsFixture(t, 40)
	f.grantAll(t)
	request := snapshotRequest(f.snapshotQueries("id", "name")...)
	recorder, hook := snapshotRecorder(f)
	open, code := f.snapshot(t, hook, "snapshot.open", request)
	if code != "" || len(open["sources"].([]any)) != 40 {
		t.Fatalf("open: %+v %q", open, code)
	}
	before := len(recorder.snapshot())
	if result, code := f.snapshot(t, hook, "snapshot.validate", snapshotEchoRequest(request, open)); code != "" || result["valid"] != true {
		t.Fatalf("validate: %+v %q", result, code)
	}
	var batched, described int
	for _, statement := range recorder.snapshot()[before:] {
		if strings.Contains(statement.statement, "typeof(schema_revision)") {
			batched++
		}
		if strings.Contains(statement.statement, "`vibetable_fields`") || strings.Contains(statement.statement, "`vibetable_formulas`") {
			described++
		}
	}
	if batched != 1 || described != 0 {
		t.Fatalf("validate replayed per-source describes: batched=%d described=%d", batched, described)
	}
	// Historical physical-name metadata does not cause per-source describes.
	nameColumn := f.physical(t, f.tables[0], f.tables[0].nameID)
	f.regrant(t, []pluginReadGrant{{Collection: f.tables[0].id, Operations: []string{"read", "query"}, Fields: []string{"id", nameColumn}}})
	single := snapshotRequest(snapshotQuery(f.tables[0], "id", f.tables[0].nameID))
	open, code = f.snapshot(t, hook, "snapshot.open", single)
	if code != "" {
		t.Fatal(code)
	}
	before = len(recorder.snapshot())
	if result, code := f.snapshot(t, hook, "snapshot.validate", snapshotEchoRequest(single, open)); code != "" || result["valid"] != true {
		t.Fatalf("slow-path validate: %+v %q", result, code)
	}
	described = 0
	for _, statement := range recorder.snapshot()[before:] {
		if strings.Contains(statement.statement, "`vibetable_fields`") {
			described++
		}
	}
	if described != 0 {
		t.Fatal("legacy physical-name metadata caused source describes")
	}
	// Changing historical metadata leaves the ordinary schema available.
	f.regrant(t, []pluginReadGrant{{Collection: f.tables[0].id, Operations: []string{"read", "query"}, Fields: []string{"id", f.tables[0].secretPhysical}}})
	if result, code := f.snapshot(t, hook, "snapshot.validate", snapshotEchoRequest(single, open)); code != "" || result["valid"] != true {
		t.Fatalf("legacy physical names blocked current schema: %+v, %q", result, code)
	}
	// A schema change behind a physical-name grant is stale too.
	f.regrant(t, []pluginReadGrant{{Collection: f.tables[0].id, Operations: []string{"read", "query"}, Fields: []string{"id", nameColumn}}})
	open, code = f.snapshot(t, hook, "snapshot.open", single)
	if code != "" {
		t.Fatal(code)
	}
	createSchemaProductField(t, f.pb, f.tables[0].id, v2.LogicalText, "Extra", "snapshot-forty-extra")
	if result, code := f.snapshot(t, hook, "snapshot.validate", snapshotEchoRequest(single, open)); result != nil || code != "plugin_snapshot_stale" {
		t.Fatalf("schema change behind physical grant returned %+v, %q", result, code)
	}
}

func TestPluginSurfaceSnapshotByteBudgetAndEmptySources(t *testing.T) {
	f := newVersionsFixture(t, 2)
	f.grantAll(t)
	// An empty source is a legitimate snapshot member with no rows.
	if _, err := f.pb.DB().NewQuery("DELETE FROM `" + f.tables[1].physical + "`").Execute(); err != nil {
		t.Fatal(err)
	}
	request := snapshotRequest(f.snapshotQueries("id", "name", "secret")...)
	open, code := f.snapshot(t, f.pb, "snapshot.open", request)
	if code != "" {
		t.Fatal(code)
	}
	if source := snapshotSource(t, open, f.tables[1].id); source["filteredRows"] != int64(0) || len(source["items"].([]map[string]any)) != 0 || source["complete"] != true || len(source["rowGuards"].([]any)) != 0 {
		t.Fatalf("empty source: %+v", source)
	}
	// Bytes are bounded across all sources: 110 maximal text rows encode past
	// 512 KiB, so the open fails without a partial result.
	for i := 0; i < 110; i++ {
		f.addRow(t, f.tables[0], strings.Repeat("x", 5000), "x")
	}
	f.bump(t, f.tables[0])
	if result, code := f.snapshot(t, f.pb, "snapshot.open", request); result != nil || code != "plugin_snapshot_limit" {
		t.Fatalf("oversized snapshot returned %+v, %q", result, code)
	}
	// The same rows projected narrowly still open: the budget counts bytes,
	// not rows.
	narrow := snapshotRequest(snapshotQuery(f.tables[0], "id"), snapshotQuery(f.tables[1], "id"))
	if result, code := f.snapshot(t, f.pb, "snapshot.open", narrow); code != "" || snapshotSource(t, result, f.tables[0].id)["totalRows"] != int64(111) {
		t.Fatalf("narrow oversized projection: %+v %q", result, code)
	}
}

func TestPluginSurfaceSnapshotComputedClosureFollowsVersionsSemantics(t *testing.T) {
	f := newVersionsFixture(t, 1)
	table := f.tables[0]
	input := createVersionsFormula(t, f.pb, table.id, "snapshot-input", "Input", table.secretPhysical)
	output := createVersionsFormula(t, f.pb, table.id, "snapshot-output", "Output", input.Identity.PhysicalName)
	f.regrant(t, []pluginReadGrant{{Collection: table.id, Operations: []string{"read", "query"}, Fields: []string{"id", table.nameID, table.secretID, input.Identity.FieldID, output.Identity.FieldID}}})
	project := snapshotQuery(table, "id", output.Identity.FieldID)
	open, code := f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(project))
	if code != "" {
		t.Fatal(code)
	}
	source := snapshotSource(t, open, table.id)
	if fmt.Sprint(source["computedFields"]) != fmt.Sprint([]string{output.Identity.FieldID}) {
		t.Fatalf("computed fields: %+v", source)
	}
	items, _ := f.legacyQuery(t, f.pb, project, 200)
	if !reflect.DeepEqual(fmt.Sprint(source["items"]), fmt.Sprint(items)) {
		t.Fatalf("computed snapshot diverged from data.query: %+v vs %v", source["items"], items)
	}
	versions, code := f.call(t, f.pb, versionsRequest([]pluginVersionsSource{{Collection: table.id, Fields: []string{"id", output.Identity.FieldID}}}, nil))
	if code != "" || !reflect.DeepEqual(open["versions"], versions["versions"]) || len(versionsOf(t, open, table.id).Computed) != 1 {
		t.Fatalf("computed versions differ: %+v vs %+v (%s)", open["versions"], versions["versions"], code)
	}
	// A transitive same-row operand retains ordinary schema semantics.
	f.regrant(t, []pluginReadGrant{{Collection: table.id, Operations: []string{"read", "query"}, Fields: []string{"id", table.nameID, input.Identity.FieldID, output.Identity.FieldID}}})
	if result, code := f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(project)); code != "" || result == nil {
		t.Fatalf("legacy metadata omitted a valid transitive dependency: %+v, %q", result, code)
	}
	// An unready computed runtime is plugin_query_failed, exactly like #589.
	f.regrant(t, []pluginReadGrant{{Collection: table.id, Operations: []string{"read", "query"}, Fields: []string{"id", table.nameID, table.secretID, input.Identity.FieldID, output.Identity.FieldID}}})
	runtime, err := f.pb.FindFirstRecordByData("vibetable_formulas", "field_id", output.Identity.FieldID)
	if err != nil {
		t.Fatal(err)
	}
	runtime.Set("status", "backfilling")
	if err = f.pb.Save(runtime); err != nil {
		t.Fatal(err)
	}
	if result, code := f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(project)); result != nil || code != "plugin_query_failed" {
		t.Fatalf("unready computed returned %+v, %q", result, code)
	}
}

func TestPluginSurfaceSnapshotDoesNotReplaySemanticModelBinding(t *testing.T) {
	// Real remapping is supported for an empty table. It does not change the schema
	// or the identity of this installation, and the snapshot projects the row key.
	f := newDataReadFixture(t, false)
	request := snapshotRequest(pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: f.mapped.TableID, Fields: []string{"id"}})
	first := f.latestCompleted(t)
	opened, code := f.snapshotCall(t, f.pb, "snapshot.open", request)
	if code != "" {
		t.Fatalf("snapshot open: %q", code)
	}
	if _, bound := snapshotBinding(t, opened); bound {
		t.Fatalf("ordinary open still resolves model history: %+v", opened)
	}
	f.remap(t, f.replacement.FieldID)
	second := f.latestCompleted(t)
	if second.Seq <= first.Seq || second.State.InstallationRevision != first.State.InstallationRevision {
		t.Fatalf("remapping did not append under the same installation: %+v -> %+v", first.State, second.State)
	}
	echo := snapshotEchoRequest(request, opened)
	if result, code := f.snapshotCall(t, f.pb, "snapshot.validate", echo); code != "" || result["valid"] != true {
		t.Fatalf("ordinary snapshot after model-only remapping: %+v %q", result, code)
	}
	// A handle opened by an older Host under a concrete model sequence fails closed.
	for _, seq := range []int64{first.Seq, second.Seq, second.Seq + 1} {
		stale := snapshotEchoBinding(request, opened, fmt.Sprint(seq))
		if result, code := f.snapshotCall(t, f.pb, "snapshot.validate", stale); result != nil || code != "plugin_snapshot_stale" {
			t.Fatalf("legacy model-bound snapshot %d returned %+v %q", seq, result, code)
		}
	}
	f.input.InstallationRevision--
	if result, code := f.snapshotCall(t, f.pb, "snapshot.validate", echo); result != nil || code != "plugin_cursor_stale" {
		t.Fatalf("stale installation revision validated an ordinary snapshot: %+v %q", result, code)
	}
}

// Validate the guard batch while keeping id outside the explicit row projection.
func TestPluginSurfaceSnapshotBatchesDigestsWithoutChangingProjection(t *testing.T) {
	f := newVersionsFixture(t, 1)
	table := f.tables[0]
	recorder := &versionsSQLRecorder{}
	for _, pool := range []dbx.Builder{f.pb.ConcurrentDB(), f.pb.NonconcurrentDB()} {
		pool.(*dbx.DB).QueryLogFunc = recorder.log
	}
	hook := &versionsTxHook{App: f.pb, recorder: recorder}
	// The digest batch reads complete records: `SELECT <table>.* FROM <table>`.
	full := "SELECT `" + table.physical + "`.* FROM `" + table.physical + "`"
	digestRuns := func(statements []recordedSQL) int {
		runs := 0
		for _, statement := range statements {
			if strings.Contains(statement.statement, full) {
				runs++
			}
		}
		return runs
	}
	request := snapshotRequest(snapshotQuery(table, table.nameID))
	f.regrant(t, []pluginReadGrant{{Collection: table.id, Operations: []string{"read", "query"}, Fields: []string{table.nameID}}})
	before := len(recorder.snapshot())
	open, code := f.snapshot(t, hook, "snapshot.open", request)
	if code != "" {
		t.Fatal(code)
	}
	source := snapshotSource(t, open, table.id)
	items := source["items"].([]map[string]any)
	if runs := digestRuns(recorder.snapshot()[before:]); runs != 1 || len(items) != 1 || len(items[0]) != 1 || fmt.Sprint(items[0][table.nameID]) != "甲" {
		t.Fatalf("id-less open read full records or projected id: %+v digest runs=%d", source, runs)
	}
	if guards := source["rowGuards"].([]any); len(guards) != 1 || guards[0] == nil {
		t.Fatalf("guards for unprojected ID: %+v", guards)
	}
	// Validation keeps the same legitimate row identity without adding id to projected values.
	if result, code := f.snapshot(t, hook, "snapshot.validate", snapshotEchoRequest(request, open)); code != "" || result["valid"] != true || result["identity"].(map[string]bool)[table.id] != true {
		t.Fatalf("unprojected ID validate: %+v %q", result, code)
	}
	// Historic metadata that lists id produces the same single guard query.
	f.regrant(t, []pluginReadGrant{{Collection: table.id, Operations: []string{"read", "query"}, Fields: []string{"id", table.nameID}}})
	before = len(recorder.snapshot())
	open, code = f.snapshot(t, hook, "snapshot.open", request)
	if code != "" {
		t.Fatal(code)
	}
	source = snapshotSource(t, open, table.id)
	guards, _ := source["rowGuards"].([]any)[0].([]any)
	if runs := digestRuns(recorder.snapshot()[before:]); runs != 1 || len(guards) != 2 || guards[0] == "" || !strings.HasPrefix(fmt.Sprint(guards[1]), "sha256:") {
		t.Fatalf("control open must attach a digest by loading the record: %+v digest runs=%d", source, runs)
	}
}

// 直接授权的普通表在句柄打开之后被权威 DeleteTable 正常删除（非模型绑定）：这是语料的结构变化，
// 复核按 plugin_snapshot_stale 报告，而不是把 ErrTableNotFound 误报成 plugin_query_failed；
// 描述遇到的其它错误（这里用损坏的修订字面量制造）仍然保持 plugin_query_failed。
func TestPluginSurfaceSnapshotValidateReportsDeletedSourceAsStale(t *testing.T) {
	f := newVersionsFixture(t, 2)
	f.grantAll(t)
	request := snapshotRequest(f.snapshotQueries("id", "name")...)
	open, code := f.snapshot(t, f.pb, "snapshot.open", request)
	if code != "" {
		t.Fatal(code)
	}
	echo := snapshotEchoRequest(request, open)
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); code != "" || result["valid"] != true {
		t.Fatalf("fresh validate: %+v %q", result, code)
	}
	removed, err := schemaexecution.Describe(context.Background(), f.pb, f.tables[1].id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = schemaapi.New(f.pb).DeleteTable(context.Background(), f.tables[1].id, mustModelRevision(t, removed.Snapshot.SchemaRevision)); err != nil {
		t.Fatalf("ordinary native schema blocked: %v", err)
	}
	// 删除后的首次读取：批量修订读取因缺行不完整，复核回退到 Describe，缺表是结构变化。
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); result != nil || code != "plugin_snapshot_stale" {
		t.Fatalf("deleted source returned %+v, %q", result, code)
	}
	// 对照：非缺表的描述错误不被归并成 stale。
	if _, err = f.pb.DB().Update("vibetable_tables", dbx.Params{"schema_revision": "corrupt"}, dbx.HashExp{"table_id": f.tables[0].id}).Execute(); err != nil {
		t.Fatal(err)
	}
	if result, code := f.snapshot(t, f.pb, "snapshot.validate", echo); result != nil || code != "plugin_query_failed" {
		t.Fatalf("corrupt metadata returned %+v, %q", result, code)
	}
}

// 打开在同一事务内共享一张依赖图：授权遍历（data.versions 语义）已经证明为同行的公式，描述阶段不再
// 重复读取 computation_dependencies；关系目标上的公式不在同行授权范围内，由完整缓存首次解析，
// 且同一目标在多个来源中重复出现时只解析一次（描述阶段直接使用事务的完整缓存，不按来源复制）；
// 原始关系字段及其目标计算字段的描述行为不变。
func TestPluginSurfaceSnapshotOpenSharesResolvedDependencyGraphWithDescribe(t *testing.T) {
	f := newVersionsFixture(t, 3)
	table, other, target := f.tables[0], f.tables[1], f.tables[2]
	input := createVersionsFormula(t, f.pb, table.id, "share-input", "Input", table.secretPhysical)
	output := createVersionsFormula(t, f.pb, table.id, "share-output", "Output", input.Identity.PhysicalName)
	targetFormula := createVersionsFormula(t, f.pb, target.id, "share-target", "Target", target.secretPhysical)
	defaults, err := v2.RecommendedDefaults(v2.LogicalRelation)
	if err != nil {
		t.Fatal(err)
	}
	toTarget := func(owner versionsTable, operationID string) v2.ApplyReceipt {
		return applySchemaProductField(t, f.pb, v2.FieldChangeIntent{
			Action: v2.ActionCreate, TableID: owner.id,
			Draft: &v2.FieldDraft{DisplayName: "共享关系", LogicalType: v2.LogicalRelation, Value: defaults.Value, Constraints: defaults.Constraints, Storage: defaults.Storage, Display: defaults.Display,
				Relation: &v2.RelationSpec{TargetTableID: target.id, Cardinality: "one", DeletePolicy: "setNull", DisplayField: target.nameID}},
			RelationPair: &v2.RelationPairDraft{ReciprocalDisplayName: "反向关系 " + operationID, ReciprocalCardinality: "many", SourceDisplayFieldID: owner.nameID},
		}, operationID)
	}
	relation := toTarget(table, "share-relation")
	sameTarget := toTarget(other, "share-relation-other")
	f.regrant(t, []pluginReadGrant{
		{Collection: table.id, Operations: []string{"read", "query"}, Fields: []string{"id", table.nameID, table.secretID, input.Identity.FieldID, output.Identity.FieldID, relation.FieldID}},
		{Collection: other.id, Operations: []string{"read", "query"}, Fields: []string{"id", other.nameID, sameTarget.FieldID}},
		{Collection: target.id, Operations: []string{"read", "query"}, Fields: []string{"id", target.nameID, target.secretID, targetFormula.Identity.FieldID}},
	})
	request := snapshotRequest(snapshotQuery(table, "id", output.Identity.FieldID, relation.FieldID), snapshotQuery(other, "id", sameTarget.FieldID))
	recorder, hook := snapshotRecorder(f)
	open, code := f.snapshot(t, hook, "snapshot.open", request)
	if code != "" {
		t.Fatal(code)
	}
	if len(open["sources"].([]any)) != 2 {
		t.Fatalf("sources: %+v", open)
	}
	source := snapshotSource(t, open, table.id)
	if fmt.Sprint(source["computedFields"]) != fmt.Sprint([]string{output.Identity.FieldID}) {
		t.Fatalf("computed fields: %+v", source)
	}
	var dependencyReads int
	for _, statement := range recorder.snapshot() {
		if strings.Contains(statement.statement, "`vibetable_computation_dependencies`") {
			dependencyReads++
		}
	}
	// output 及其同行操作数 input：授权遍历各读一次，描述阶段复用；两个来源指向同一关系目标，
	// 目标公式只由完整缓存解析一次。按来源复制缓存时为 4 次，最初为 6 次。
	if dependencyReads != 3 {
		t.Fatalf("computation_dependencies reads during open: %d", dependencyReads)
	}
}

// 产品表允许只有系统 id 而没有业务字段：真实 descriptor 仍带 DigestProjector，有行且 id 已授权时，
// data.query 与快照语料必须给出同一个非空行守卫（摘要覆盖空值集），而不是跳过摘要得到空守卫。
func TestPluginSurfaceIdOnlyTableServesTheSameRowGuardOnQueryAndSnapshot(t *testing.T) {
	f := newVersionsFixture(t, 1)
	ctx := context.Background()
	lifecycle, err := schemacore.NewTableLifecycle(f.pb)
	if err != nil {
		t.Fatal(err)
	}
	created, err := lifecycle.Create(ctx, v2.TableCreateIntent{DisplayName: "仅 id 表", OperationID: "id-only", Actor: v2.Actor{ID: "local-user", Kind: "user"}})
	if err != nil {
		t.Fatal(err)
	}
	schema, err := schemaexecution.Describe(ctx, f.pb, created.TableID)
	if err != nil || len(schema.Snapshot.Fields) != 0 {
		t.Fatalf("id-only table: %+v %v", schema.Snapshot.Fields, err)
	}
	collection, err := f.pb.FindCollectionByNameOrId(schema.PhysicalName)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"idonly000000001", "idonly000000002"} {
		row := core.NewRecord(collection)
		row.Id = id
		if err = f.pb.Save(row); err != nil {
			t.Fatal(err)
		}
	}
	bare := versionsTable{id: created.TableID, physical: schema.PhysicalName}
	f.regrant(t, []pluginReadGrant{{Collection: bare.id, Operations: []string{"read", "query"}, Fields: []string{"id"}}})
	project := snapshotQuery(bare, "id")
	open, code := f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(project))
	if code != "" {
		t.Fatal(code)
	}
	source := snapshotSource(t, open, bare.id)
	items := source["items"].([]map[string]any)
	guards := source["rowGuards"].([]any)
	if len(items) != 2 || len(guards) != 2 {
		t.Fatalf("rows: %+v", source)
	}
	_, queried := f.legacyQuery(t, f.pb, snapshotQuery(bare, "id"), 200)
	for index, item := range items {
		id := fmt.Sprint(item["id"])
		pair, _ := guards[index].([]any)
		if len(pair) != 2 {
			t.Fatalf("row %s: empty snapshot guard %v", id, guards[index])
		}
		guard := fmt.Sprint(pair[1])
		if fmt.Sprint(pair[0]) != id || !strings.HasPrefix(guard, "sha256:") || queried[id] == nil || fmt.Sprint(queried[id]) != guard {
			t.Fatalf("row %s: snapshot guard %q, data.query guard %v", id, guard, queried[id])
		}
		if len(item) != 1 {
			t.Fatalf("id-only projection leaked fields: %+v", item)
		}
	}
}

// #590 后续：用户活动表同时是模型表时，清单的 $active:* 与模型的显式授权重叠，grantFor 把两者合并成
// 带 * 的一个授权，snapshot.open 因此整批 plugin_read_denied。快照只以明确表、明确字段的 read/query 授权
// 为依据：重叠的通配被忽略，模型字段与清单显式授予的扩展字段都能读出，并与同一投影的普通 data.query
// 逐行逐守卫一致、版本向量与 data.versions 相同；未授权的同行计算依赖仍整批拒绝（通配不能替代依赖
// 授权）；模型显式授权消失后的新读干净地拒绝、旧句柄因绑定记录变化报 stale；只剩通配字段时仍拒绝，
// 而普通 data.query 在纯通配下保持既有；只剩 $active 的逐字段显式授权时沿用 grantFor 既有路径（当前
// 活动表可读、不绑定模型），用户撤离活动表后续读与新 open 都干净地拒绝。
func TestPluginSurfaceSnapshotKeepsMappedAndExtensionFieldsInOrdinaryProjection(t *testing.T) {
	f := newDataReadFixture(t, true)
	table := f.mapped.TableID
	selections := pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: table, Fields: []string{f.mapped.FieldID, f.replacement.FieldID}}
	f.input.ActiveCollection = ""
	opened, code := f.snapshotCall(t, f.pb, "snapshot.open", snapshotRequest(selections))
	if code != "" {
		t.Fatalf("ordinary mapped-table projection: %q", code)
	}
	rows := snapshotSource(t, opened, table)["items"].([]map[string]any)
	if len(rows) != 1 || !reflect.DeepEqual(rows[0], map[string]any{f.mapped.FieldID: dataReadSeedValue, f.replacement.FieldID: dataReadOtherSeedValue}) {
		t.Fatalf("explicit projection of mapped and unmapped fields: %+v", rows)
	}
	if pairs := snapshotSource(t, opened, table)["rowGuards"].([]any); len(pairs) != 1 || pairs[0] == nil {
		t.Fatalf("missing row guard for ordinary model table: %+v", pairs)
	}
	versions, code := f.snapshotCall(t, f.pb, "data.versions", versionsRequest([]pluginVersionsSource{{Collection: table, Fields: selections.Fields}}, nil))
	if code != "" || !reflect.DeepEqual(opened["versions"], versions["versions"]) {
		t.Fatalf("snapshot versions %+v differ from data.versions %+v (%q)", opened["versions"], versions["versions"], code)
	}
	previous := f.input
	f.input = changeDataGrants(t, pluginstore.New(f.pb, f.workspace), f.input, nil)
	request := snapshotEchoRequest(snapshotRequest(selections), opened)
	current := f.input
	f.input = previous
	if result, code := f.snapshotCall(t, f.pb, "snapshot.validate", request); result != nil || code != "plugin_cursor_stale" {
		t.Fatalf("previous installation revision resolved the corpus: %+v %q", result, code)
	}
	f.input = current
	opened, code = f.snapshotCall(t, f.pb, "snapshot.open", snapshotRequest(selections))
	if code != "" || !reflect.DeepEqual(snapshotSource(t, opened, table)["items"], rows) {
		t.Fatalf("current revision could not open ordinary fields: %+v %q", opened, code)
	}
}

// Ordinary snapshot resources are resolved by their canonical business table IDs.
func TestPluginSurfaceSnapshotOrdinarySourcesFollowCurrentInstallationAndSchema(t *testing.T) {
	f := newVersionsFixture(t, 2)
	table := f.tables[0]
	f.input.ActiveCollection = f.tables[1].id
	f.regrant(t, []pluginReadGrant{
		{Collection: "$active", Operations: []string{"read"}, Fields: []string{"*"}},
		{Collection: f.tables[1].id, Operations: []string{"read"}, Fields: []string{"id"}},
	})
	projection := snapshotQuery(table, table.nameID)
	opened, code := f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(projection))
	if code != "" {
		t.Fatalf("ordinary off-context projection failed: %q", code)
	}
	source := snapshotSource(t, opened, table.id)
	rows, guards := f.legacyQuery(t, f.pb, projection, 2)
	if !reflect.DeepEqual(fmt.Sprint(source["items"]), fmt.Sprint(rows)) || !reflect.DeepEqual(snapshotGuards(source), guards) || len(guards) != 1 {
		t.Fatalf("snapshot diverged from data.query: %+v", source)
	}
	if items := source["items"].([]map[string]any); len(items) != 1 || len(items[0]) != 1 || items[0][table.nameID] == nil {
		t.Fatalf("snapshot added unprojected fields: %v", items)
	}
	echo := snapshotEchoRequest(snapshotRequest(projection), opened)
	result, code := f.snapshot(t, f.pb, "snapshot.validate", echo)
	if code != "" || result["valid"] != true || result["identity"].(map[string]bool)[table.id] != true {
		t.Fatalf("valid snapshot could not be reused: %+v %q", result, code)
	}

	// The historical wildcard cannot authorize internal resources or arbitrary fields.
	for _, invalid := range []struct {
		query pluginQueryRequest
		code  string
	}{
		{snapshotQuery(table, "unknown-field"), "plugin_read_denied"},
		{snapshotQuery(versionsTable{id: table.physical}, "id"), "plugin_query_failed"},
		{snapshotQuery(versionsTable{id: "vibetable_tables"}, "id"), "plugin_query_failed"},
	} {
		if result, code = f.snapshot(t, f.pb, "snapshot.open", snapshotRequest(invalid.query)); result != nil || code != invalid.code {
			t.Fatalf("bad projection %+v returned %+v %q", invalid.query, result, code)
		}
	}

	// Retiring the actual installation invalidates subsequent uses of the handle.
	if _, err := pluginstore.New(f.pb, f.workspace).SetEnabled(t.Context(), f.input.ProjectKey, f.input.PluginID, false); err != nil {
		t.Fatal(err)
	}
	if result, code = f.snapshot(t, f.pb, "snapshot.validate", echo); result != nil || code != "plugin_read_denied" {
		t.Fatalf("disabled installation validated the corpus: %+v %q", result, code)
	}
}
