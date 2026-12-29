package app

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/pocketbase/pocketbase"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
	"github.com/vibetable/vibetable/sidecar/internal/sourceimport"
)

func importLocalSheetForCursor(t *testing.T, table sourceimport.Table) (string, *pocketbase.PocketBase, *query.Port) {
	t.Helper()
	ctx := t.Context()
	fixture := newSourceImportAuthorityFixture(t)
	source := sourceExecutionSnapshot()
	source.Provider, source.DisplayName = "csv", "登记.csv"
	source.Tables = []sourceimport.Table{table}
	plan, err := sourceimport.Preview(ctx, source, sourceimport.Options{SelectedTableIDs: []string{"sheet"}}, nil)
	if err != nil || !plan.CanApply {
		t.Fatalf("preview: %v, %v", err, plan.Diagnostics)
	}
	executor := sourceimport.NewExecutor(fixture.authority, sourceimport.NewJournal(fixture.app), nil)
	result, err := executor.Execute(ctx, plan, "sheet-wide", 7)
	if err != nil || result.State != "succeeded" || result.Created != len(table.Records) || len(result.Targets) != 1 {
		t.Fatalf("commit: %v, created=%d state=%s", err, result.Created, result.State)
	}
	id := result.Targets[0].TableID
	schema, err := queryschema.New(fixture.app.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	port := query.NewPort(fixture.app, schema)
	pb := fixture.app.(*pocketbase.PocketBase)
	return id, pb, port
}

func TestLocalSheetContinuesAcrossBlankSortValues(t *testing.T) {
	ctx := t.Context()
	table := sourceimport.Table{
		ID: "sheet", Name: "登记", Version: "v1", PrimaryFieldID: "f001",
		Fields: []sourceimport.Field{
			{ID: "f001", Name: "编号", Kind: "text", ValueKind: v2.LogicalText},
			{ID: "f002", Name: "审批", Kind: "text", ValueKind: v2.LogicalText},
		},
	}
	for i, status := range []any{nil, "B", nil, "A", nil, "B", nil, nil} {
		code := fmt.Sprintf("%03d", i+1)
		table.Records = append(table.Records, sourceimport.Record{
			ID: code, Values: map[string]any{"f001": code, "f002": status},
		})
	}
	id, pb, port := importLocalSheetForCursor(t, table)
	description, err := schemaexecution.Describe(ctx, pb, id)
	if err != nil {
		t.Fatal(err)
	}
	code := description.Snapshot.Fields[0].Identity.PhysicalName
	status := description.Snapshot.Fields[1].Identity.PhysicalName
	f := cursorHTTPFixture{mux: cursorProductHTTPMux(t, pb, port)}
	for _, tc := range []struct {
		nullsLast bool
		direction query.SortDirection
		want      []string
	}{
		{true, query.SortAscending, []string{"004", "002", "006", "001", "003", "005", "007", "008"}},
		{false, query.SortDescending, []string{"001", "003", "005", "007", "008", "002", "006", "004"}},
	} {
		t.Run(fmt.Sprintf("nullsLast=%t", tc.nullsLast), func(t *testing.T) {
			q := query.TableQuery{Limit: 2, Sorts: []query.SortCondition{
				{Field: status, Direction: tc.direction, NullsLast: &tc.nullsLast},
				{Field: code, Direction: query.SortAscending},
			}}
			w := cursorHTTPWindow(t, f.request(t, ctx, "query.cursorOpen", map[string]any{"tableId": id, "query": q}))
			for start := 0; start < len(tc.want); start += q.Limit {
				if start > 0 {
					w = cursorHTTPWindow(t, f.request(t, ctx, "query.cursorFetch", map[string]any{"cursor": *w.NextCursor}))
				}
				end := start + q.Limit
				if len(w.Rows) != q.Limit || w.HasMore != (end < len(tc.want)) || w.HasMore != (w.NextCursor != nil) {
					t.Fatalf("offset %d: rows=%d more=%t", start, len(w.Rows), w.HasMore)
				}
				for i, row := range w.Rows {
					if row[code] != tc.want[start+i] {
						t.Fatalf("row %d: got %v, want %s", start+i, row[code], tc.want[start+i])
					}
				}
			}
		})
	}
}

func wideLocalSheet(count int) (sourceimport.Table, string) {
	table := sourceimport.Table{ID: "sheet", Name: "登记", Version: "v1", PrimaryFieldID: "f001"}
	for i, name := range []string{"编号", "甲", "乙", "丙"} {
		table.Fields = append(table.Fields, sourceimport.Field{
			ID: fmt.Sprintf("f%03d", i+1), Name: name, Kind: "text", ValueKind: v2.LogicalText,
		})
	}
	// Each field fits comfortably in a text cell. Their combined escaped
	// JSON exceeds the cursor limit, and all three keys tie across pages.
	value := strings.Repeat("&", 4000)
	for i := 1; i <= count; i++ {
		code := fmt.Sprintf("%03d", i)
		table.Records = append(table.Records, sourceimport.Record{
			ID: code, Values: map[string]any{"f001": code, "f002": value, "f003": value, "f004": value},
		})
	}
	return table, value
}

func TestLocalSheetContinuesPastTiedLongSortKeys(t *testing.T) {
	ctx := t.Context()
	table, value := wideLocalSheet(48)
	remaining := map[string]bool{}
	for _, record := range table.Records {
		remaining[record.ID] = true
	}
	id, pb, port := importLocalSheetForCursor(t, table)
	description, err := schemaexecution.Describe(ctx, pb, id)
	if err != nil {
		t.Fatal(err)
	}
	fields := description.Snapshot.Fields
	q := query.TableQuery{Limit: 500}
	for _, field := range fields[1:] {
		q.Sorts = append(q.Sorts, query.SortCondition{Field: field.Identity.PhysicalName, Direction: query.SortAscending})
	}
	f := cursorHTTPFixture{mux: cursorProductHTTPMux(t, pb, port)}
	w := cursorHTTPWindow(t, f.request(t, ctx, "query.cursorOpen", map[string]any{"tableId": id, "query": q}))
	if !w.HasMore || len(w.Snapshot.NormalizedQuery.Sorts) != 3 {
		t.Fatal("expected multiple windows with all three sorts")
	}
	snapshot := w.Snapshot.SnapshotID
	lastID := ""
	for {
		if w.Snapshot.SnapshotID != snapshot || w.FilteredRows != 48 || len(w.Rows) == 0 || w.HasMore != (w.NextCursor != nil) {
			t.Fatal("missing rows or incorrect window metadata")
		}
		t.Logf("sorted rows=%d, more=%v", len(w.Rows), w.HasMore)
		for _, row := range w.Rows {
			code := row[fields[0].Identity.PhysicalName].(string)
			rowID := row["id"].(string)
			if !remaining[code] || rowID <= lastID {
				t.Fatalf("duplicate, unexpected or out-of-order row %q", code)
			}
			delete(remaining, code)
			lastID = rowID
		}
		if !w.HasMore {
			break
		}
		w = cursorHTTPWindow(t, f.request(t, ctx, "query.cursorFetch", map[string]any{"cursor": *w.NextCursor}))
	}
	if len(remaining) != 0 {
		t.Fatalf("missing %d rows", len(remaining))
	}

	// An OR filter must still apply when reconstructing the last row.
	// Put the visible code last in the sort to verify descending order.
	codeField := fields[0].Identity.PhysicalName
	q.Sorts = append(q.Sorts, query.SortCondition{Field: codeField, Direction: query.SortDescending})
	q.Limit = 4
	q.Filters = []query.FilterExpression{
		{Field: codeField, Operator: query.OperatorStartsWith, Value: "04"},
		{Field: codeField, Operator: query.OperatorEqual, Value: "031", Logic: query.LogicOr},
	}
	checkFiltered := func(q query.TableQuery) string {
		t.Helper()
		selection, err := port.OpenSelectionProjection(ctx, id, q)
		if err != nil {
			t.Fatal(err)
		}
		w := selection.CursorWindow
		if w.NextCursor == nil {
			t.Fatal("missing filtered continuation")
		}
		first := *w.NextCursor
		want := []string{"048", "047", "046", "045", "044", "043", "042", "041", "040", "031"}
		for {
			if w.FilteredRows != 10 || w.TotalRows != 48 || len(w.Rows) != min(q.Limit, len(want)) {
				t.Fatal("incorrect filtered window")
			}
			for _, row := range w.Rows {
				if row[codeField] != want[0] {
					t.Fatalf("got %v, want %s", row[codeField], want[0])
				}
				want = want[1:]
			}
			if w.HasMore != (len(want) > 0) || w.HasMore != (w.NextCursor != nil) {
				t.Fatal("incorrect filtered continuation")
			}
			if len(want) == 0 {
				break
			}
			w = cursorHTTPWindow(t, f.request(t, ctx, "query.cursorFetch", map[string]any{"cursor": *w.NextCursor}))
		}
		return first
	}
	first := checkFiltered(q)
	q.Sorts = q.Sorts[3:]
	checkFiltered(q)

	// This result fits one Product response, but the escaped filter values
	// alone exceed the cursor limit. The row budget must not force a cursor.
	t.Run("complete page with long filters", func(t *testing.T) {
		filtered := query.TableQuery{Limit: 500}
		for _, field := range fields[1:] {
			filtered.Filters = append(filtered.Filters, query.FilterExpression{
				Field: field.Identity.PhysicalName, Operator: query.OperatorEqual, Value: value,
			})
		}
		params := map[string]any{"tableId": id, "query": filtered}
		for _, method := range []string{"query.cursorOpen", "query.selectionOpen"} {
			t.Run(method, func(t *testing.T) {
				client := f
				if method == "query.selectionOpen" {
					client.mux = selectionProductHTTPMux(t, pb, port)
				}
				response := client.request(t, ctx, method, params)
				if response.Error != nil {
					t.Fatalf("open with three long filters: %+v", response.Error)
				}
				t.Logf("complete result: %d bytes", len(response.Result))
				if method == "query.selectionOpen" {
					var opened struct {
						Window json.RawMessage `json:"cursorWindow"`
					}
					if err := json.Unmarshal(response.Result, &opened); err != nil {
						t.Fatal(err)
					}
					response.Result = opened.Window
				}
				window := cursorHTTPWindow(t, response)
				if window.HasMore || window.NextCursor != nil || len(window.Rows) != 48 ||
					window.FilteredRows != 48 || len(window.Snapshot.NormalizedQuery.Filters) != 3 {
					t.Fatalf("expected all 48 matching rows, got %d", len(window.Rows))
				}
			})
		}

		filtered.Limit = 47
		response := f.request(t, ctx, "query.cursorOpen", map[string]any{"tableId": id, "query": filtered})
		if response.Error == nil || response.Error.Data["code"] != "query.cursor.invalid" || len(response.Result) != 0 {
			t.Fatal("returned an incomplete or oversized page when continuation was required")
		}
	})

	createSchemaProductField(t, pb, id, v2.LogicalText, "状态", "sheet-stale")
	stale := f.request(t, ctx, "query.cursorFetch", map[string]any{"cursor": first})
	if stale.Error == nil || stale.Error.Data["code"] != "query.cursor_stale" || len(stale.Result) != 0 {
		t.Fatal("continued a sorted selection across a schema change")
	}
}

// The worker sends arrays, while the desktop query returns the physical
// field name on every cell. A valid sheet can exceed one Product RPC frame.
func TestLocalSheetOpensAndContinuesAcrossProductFrames(t *testing.T) {
	ctx := t.Context()
	table := sourceimport.Table{ID: "sheet", Name: "登记", Version: "v1", PrimaryFieldID: "f001"}
	value := strings.Repeat("A", 400)
	for n := 1; n <= 20; n++ {
		table.Fields = append(table.Fields, sourceimport.Field{
			ID: fmt.Sprintf("f%03d", n), Name: fmt.Sprintf("c%02d", n), Kind: "text", ValueKind: v2.LogicalText,
		})
	}
	for n := 1; n <= 500; n++ {
		row := sourceimport.Record{ID: fmt.Sprintf("r%04d", n), Values: map[string]any{}}
		for _, field := range table.Fields {
			row.Values[field.ID] = value
		}
		table.Records = append(table.Records, row)
	}
	id, pb, port := importLocalSheetForCursor(t, table)
	mux := selectionProductHTTPMux(t, pb, port)
	response := schemaProductRequestForMethod(t, mux, ctx, "query.selectionOpen",
		`{"tableId":"`+id+`","query":{"limit":500}}`, schemaListWire)
	if response.Error != nil {
		t.Fatalf("after importing %d records, opening table: %+v", len(table.Records), response.Error)
	}
	var opened struct {
		Window query.CursorWindow `json:"cursorWindow"`
	}
	if err := json.Unmarshal(response.Result, &opened); err != nil {
		t.Fatal(err)
	}
	w := opened.Window
	if !w.HasMore || w.NextCursor == nil {
		t.Fatal("expected a continuation for the wide sheet")
	}
	cursors := cursorProductHTTPMux(t, pb, port)
	seen := map[string]bool{}
	for {
		if len(w.Rows) == 0 || int(w.TotalRows) != len(table.Records) || w.FilteredRows != w.TotalRows ||
			w.Snapshot.SnapshotID != opened.Window.Snapshot.SnapshotID || w.HasMore != (w.NextCursor != nil) {
			t.Fatalf("invalid window after %d records", len(seen))
		}
		t.Logf("received %d complete rows, more=%v", len(w.Rows), w.HasMore)
		for _, row := range w.Rows {
			key, _ := row["id"].(string)
			if key == "" || seen[key] {
				t.Fatal("missing or repeated record")
			}
			seen[key] = true
			cells := 0
			for _, cell := range row {
				if cell == value {
					cells++
				}
			}
			if cells != len(table.Fields) {
				t.Fatalf("expected %d full text fields, got %d", len(table.Fields), cells)
			}
		}
		if !w.HasMore {
			break
		}
		w = cursorHTTPWindow(t, schemaProductRequestForMethod(t, cursors, ctx, "query.cursorFetch",
			`{"cursor":"`+*w.NextCursor+`"}`, schemaListWire))
	}
	if len(seen) != len(table.Records) {
		t.Fatalf("received only %d records", len(seen))
	}
}

func TestLocalSheetBlocksHeadersThatCannotOpenWithoutAnyRecords(t *testing.T) {
	ctx := t.Context()
	fixture := newSourceImportAuthorityFixture(t)
	source := sourceExecutionSnapshot()
	source.Provider, source.DisplayName = "xlsx", "交接.xlsx"
	table := sourceimport.Table{ID: "sheet", Name: "交接", Version: "v1", PrimaryFieldID: "f001"}
	// Each name fits the field limit. Escaping the names in a schema
	// response already exceeds the RPC frame even on a header-only sheet.
	for n := 1; n <= 71; n++ {
		id := fmt.Sprintf("f%03d", n)
		table.Fields = append(table.Fields, sourceimport.Field{
			ID: id, Name: id + strings.Repeat("&", 9996), Kind: "text", ValueKind: v2.LogicalText,
		})
	}
	source.Tables = []sourceimport.Table{table}
	plan, err := sourceimport.Preview(ctx, source, sourceimport.Options{SelectedTableIDs: []string{"sheet"}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	executor := sourceimport.NewExecutor(fixture.authority, sourceimport.NewJournal(fixture.app), nil)
	result, executeErr := executor.Execute(ctx, plan, "sheet-wide-header", 7)
	tables, err := fixture.app.FindAllRecords("vibetable_tables")
	if err != nil {
		t.Fatal(err)
	}
	if plan.CanApply || len(plan.Diagnostics) != 1 || executeErr == nil || len(tables) != 0 {
		t.Fatalf("canApply=%v diagnostics=%d tables=%d state=%s err=%v", plan.CanApply, len(plan.Diagnostics), len(tables), result.State, executeErr)
	}
	d := plan.Diagnostics[0]
	if !d.Blocking || d.TableID != "sheet" || d.FieldID == "" || !strings.Contains(d.Message, "缩短列名") {
		t.Fatalf("no header remedy: %+v", d)
	}
}

func TestLocalSheetPreflightAndStoredNamesAgree(t *testing.T) {
	tableLimit := strings.Repeat("合", 128)
	headerLimit := strings.Repeat("名", 10000)
	for _, tc := range []struct {
		label, target, header, want, fieldID string
	}{
		{"at both limits", tableLimit, headerLimit, "", ""},
		{"long table", strings.Repeat("A", 129), "编号", "128", ""},
		{"control character", "合同\t登记", "编号", "控制字符", ""},
		{"long header", "归档", strings.Repeat("A", 10001), "10000", "f001"},
	} {
		t.Run(tc.label, func(t *testing.T) {
			ctx := context.Background()
			fixture := newSourceImportAuthorityFixture(t)
			source := sourceExecutionSnapshot()
			source.Provider, source.DisplayName = "csv", "交接.csv"
			source.Tables = []sourceimport.Table{{
				ID: "sheet", Name: "交接", Version: "v1", PrimaryFieldID: "f001",
				Fields:  []sourceimport.Field{{ID: "f001", Name: tc.header, Kind: "text", ValueKind: v2.LogicalText}},
				Records: []sourceimport.Record{{ID: "r0001", Values: map[string]any{"f001": "001"}}},
			}}
			plan, err := sourceimport.Preview(ctx, source, sourceimport.Options{
				SelectedTableIDs: []string{"sheet"},
				TargetNames:      []sourceimport.TargetName{{TableID: "sheet", Name: tc.target}},
			}, nil)
			if err != nil {
				t.Fatal(err)
			}
			executor := sourceimport.NewExecutor(fixture.authority, sourceimport.NewJournal(fixture.app), nil)
			result, executeErr := executor.Execute(ctx, plan, "sheet-names", 7)
			tables, err := fixture.app.FindAllRecords("vibetable_tables")
			if err != nil {
				t.Fatal(err)
			}
			if tc.want != "" {
				if plan.CanApply || executeErr == nil || len(tables) != 0 || len(plan.Diagnostics) != 1 {
					t.Fatalf("invalid name: canApply=%v, diagnostics=%d, tables=%d, state=%s, execution=%v",
						plan.CanApply, len(plan.Diagnostics), len(tables), result.State, executeErr)
				}
				d := plan.Diagnostics[0]
				if !d.Blocking || d.TableID != "sheet" || d.FieldID != tc.fieldID || !strings.Contains(d.Message, tc.want) {
					t.Fatalf("missing name correction: %+v", d)
				}
				return
			}
			if !plan.CanApply || executeErr != nil || result.State != "succeeded" || result.Created != 1 || len(tables) != 1 {
				t.Fatalf("names at limit: canApply=%v, tables=%d, state=%s, execution=%v", plan.CanApply, len(tables), result.State, executeErr)
			}
			table, err := schemaexecution.Describe(ctx, fixture.app, tables[0].GetString("table_id"))
			if err != nil || table.Snapshot.DisplayName != tc.target || len(table.Snapshot.Fields) != 1 ||
				table.Snapshot.Fields[0].DisplayName != tc.header {
				t.Fatalf("names must round-trip without truncation: %v", err)
			}
		})
	}
}

func TestLocalSheetIdentifiesOversizedTextOutsideTheSample(t *testing.T) {
	source := sourceExecutionSnapshot()
	source.Provider, source.DisplayName = "csv", "交接.csv"
	source.Tables = []sourceimport.Table{{
		ID: "sheet", Name: "交接", Version: "v1", PrimaryFieldID: "f001",
		Fields: []sourceimport.Field{
			{ID: "f001", Name: "编号", Kind: "text", ValueKind: v2.LogicalText},
			{ID: "f002", Name: "备注", Kind: "text", ValueKind: v2.LogicalText},
		},
	}}
	for i, id := range []string{"r0001", "r0002", "r0003", "r0004", "r0005", "r0006"} {
		text := "正常"
		if i == 4 {
			text = strings.Repeat("甲", 1666) + "AB" // 5000 UTF-8 bytes
		}
		if i == 5 {
			text = strings.Repeat("甲", 1667)
		}
		source.Tables[0].Records = append(source.Tables[0].Records, sourceimport.Record{
			ID: id, Values: map[string]any{"f001": id, "f002": text},
		})
	}
	plan, err := sourceimport.Preview(context.Background(), source, sourceimport.Options{SelectedTableIDs: []string{"sheet"}}, nil)
	if err != nil || plan.CanApply || len(plan.Diagnostics) != 1 {
		t.Fatalf("expected only the sixth record to be blocked: %v, %+v", err, plan.Diagnostics)
	}
	d := plan.Diagnostics[0]
	if !d.Blocking || d.FieldID != "f002" || d.RecordID != "r0006" || !strings.Contains(d.Message, "5001") ||
		!strings.Contains(d.Message, "5000") || !strings.Contains(d.Message, "UTF-8") || !strings.Contains(d.Message, "拆分") ||
		strings.Contains(d.Message, "甲") {
		t.Fatalf("missing size and corrective guidance or leaked cell value: %+v", d)
	}
}

// A worksheet has no required key. An empty primary cell is different from
// losing a row, and a header-only file must still yield an editable table.
func TestLocalSheetPreservesEmptyCellsAndLiteralTextThroughQuery(t *testing.T) {
	for _, input := range []struct {
		name string
		rows []sourceimport.Record
	}{
		{"header only", []sourceimport.Record{}},
		{"empty key and literal cells", []sourceimport.Record{
			{ID: "r0001", Values: map[string]any{"f001": nil, "f002": "000.50", "f003": "  甲  "}},
			{ID: "r0002", Values: map[string]any{"f001": "00123", "f002": nil, "f003": "东区, \"一组\"\r\n交接"}},
		}},
	} {
		t.Run(input.name, func(t *testing.T) {
			ctx := context.Background()
			fixture := newSourceImportAuthorityFixture(t)
			source := sourceExecutionSnapshot()
			source.Provider, source.DisplayName = "csv", "交接清单.csv"
			source.Tables = []sourceimport.Table{{
				ID: "sheet", Name: "交接清单", Version: "v1", PrimaryFieldID: "f001",
				Fields: []sourceimport.Field{
					{ID: "f001", Name: "编号", Kind: "text", ValueKind: v2.LogicalText},
					{ID: "f002", Name: "金额", Kind: "text", ValueKind: v2.LogicalText},
					{ID: "f003", Name: "备注", Kind: "text", ValueKind: v2.LogicalText},
				},
				Records: input.rows,
			}}
			options := sourceimport.Options{SelectedTableIDs: []string{"sheet"}}
			plan, err := sourceimport.Preview(ctx, source, options, nil)
			if err != nil || !plan.CanApply {
				t.Fatalf("preview: %v, %+v", err, plan.Diagnostics)
			}
			executor := sourceimport.NewExecutor(fixture.authority, sourceimport.NewJournal(fixture.app), nil)
			result, err := executor.Execute(ctx, plan, "sheet-job", 7)
			if err != nil || result.State != "succeeded" || len(result.Targets) != 1 || result.Created != len(input.rows) {
				t.Fatalf("commit: %v, %+v", err, result)
			}

			id := result.Targets[0].TableID
			// Read in the same order as schema.describe, not the internal metadata key order.
			table, err := schemaexecution.Describe(ctx, fixture.app, id)
			if err != nil || len(table.Snapshot.Fields) != len(source.Tables[0].Fields) {
				t.Fatalf("describe: %v, got %d fields", err, len(table.Snapshot.Fields))
			}
			for index, field := range table.Snapshot.Fields {
				if field.DisplayName != source.Tables[0].Fields[index].Name || field.LogicalType != v2.LogicalText {
					t.Fatalf("unexpected column %d: %s (%s)", index, field.DisplayName, field.LogicalType)
				}
			}
			schema, err := queryschema.New(fixture.app.DataDir())
			if err != nil {
				t.Fatal(err)
			}
			page, err := query.NewPort(fixture.app, schema).QueryPage(ctx, id, query.TableQuery{Limit: 10})
			if err != nil || len(page.Rows) != len(input.rows) {
				t.Fatalf("query: %v, got %d rows", err, len(page.Rows))
			}
			mapping := sourceExecutionMappings(t, result)
			byID := map[string]map[string]any{}
			for _, row := range page.Rows {
				byID[row["id"].(string)] = row
			}
			for _, record := range input.rows {
				key := sourceimport.Key{Provider: source.Provider, ContainerID: source.ContainerID, TableID: "sheet", RecordID: record.ID}
				row := byID[mapping[key].LocalID]
				if row == nil {
					t.Fatalf("missing source row %s", record.ID)
				}
				for index, field := range table.Snapshot.Fields {
					expected := record.Values[source.Tables[0].Fields[index].ID]
					if value, ok := row[field.Identity.PhysicalName]; !ok || value != expected {
						t.Fatalf("%s/%s: got %#v (present=%v), want %#v", record.ID, field.DisplayName, value, ok, expected)
					}
				}
			}
		})
	}
}
