package query

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

func TestCursorWindowReservesSchemaOnlyOnOpenAndCountsEscapedValues(t *testing.T) {
	// The same text and header data fit together before JSON escaping.
	// On the wire the schema needs about 1 MiB and each row about 0.8 MiB.
	schema := v2.SchemaSnapshot{}
	row := map[string]any{}
	for n := range 36 {
		id := fmt.Sprintf("f%03d", n)
		schema.Fields = append(schema.Fields, v2.FieldDefinition{DisplayName: id + strings.Repeat("&", 5000)})
		row[id] = strings.Repeat("&", 4000)
	}
	rows := []map[string]any{row, row, row, row}
	if n, err := cursorRowCount(rows, &schema); err != nil || n != 2 {
		t.Fatalf("selection with schema: %d, %v", n, err)
	}
	if n, err := cursorRowCount(rows, nil); err != nil || n != 3 {
		t.Fatalf("continuation without schema: %d, %v", n, err)
	}
	// Bad JSON is a projection error, not a short window with a cursor
	// that would retry the same unencodable value.
	rows[1] = map[string]any{"f001": json.RawMessage("{")}
	if _, err := cursorRowCount(rows, nil); err == nil {
		t.Fatal("invalid JSON in a row should fail the window")
	}
	schema.Fields[0].Value.Default.Value = json.RawMessage("{")
	if _, err := cursorRowCount(rows[2:], &schema); err == nil {
		t.Fatal("invalid JSON in a field default should fail the selection")
	}
}

func TestCompleteWindowCountsEscapedRowsSnapshotAndOpeningSchema(t *testing.T) {
	window := CursorWindow{
		Rows: []map[string]any{{"code": strings.Repeat("&", 12000)}, {"code": ""}},
		Snapshot: QuerySnapshot{NormalizedQuery: TableQuery{Limit: 500, Filters: []FilterExpression{
			{Field: "code", Operator: OperatorEqual, Value: strings.Repeat("&", 12000)},
		}}},
	}
	// Fill the result exactly, using the real JSON encoding as the oracle.
	raw, err := json.Marshal(window)
	if err != nil {
		t.Fatal(err)
	}
	filler := strings.Repeat("a", (4<<20)-len(raw))
	window.Rows[1]["code"] = filler
	if ok, err := completeWindowFits(window, nil); err != nil || !ok {
		t.Fatalf("complete window rejected: %v", err)
	}
	if ok, err := completeWindowFits(window, &v2.SchemaSnapshot{}); err != nil || ok {
		t.Fatalf("opening schema was not counted: %v", err)
	}
	window.Rows[1]["code"] = filler + "a"
	if ok, err := completeWindowFits(window, nil); err != nil || ok {
		t.Fatalf("oversized result accepted: %v", err)
	}
	window.Rows[1]["code"] = json.RawMessage("{")
	if _, err := completeWindowFits(window, nil); err == nil {
		t.Fatal("the withheld row must be encodable before returning a complete page")
	}
}

func TestCursorNeverIssuesAnUnreadableContinuation(t *testing.T) {
	// A long filter is part of the snapshot and cannot be reconstructed
	// from the last row. Reject it before advertising a next page.
	envelope := cursorEnvelope{
		Version: 1, PageSize: 1, After: []any{"last"},
		Snapshot: QuerySnapshot{NormalizedQuery: TableQuery{Limit: 1, Filters: []FilterExpression{
			{Field: "code", Operator: OperatorNotEqual, Value: strings.Repeat("&", 12000)},
		}}},
	}
	if token, err := encodeCursor(envelope); err == nil || token != "" {
		t.Fatal("issued a cursor with an oversized query snapshot")
	}
}
