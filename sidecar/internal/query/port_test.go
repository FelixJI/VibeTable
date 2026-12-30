package query

import (
	"database/sql"
	"encoding/json"
	"testing"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	_ "modernc.org/sqlite"
)

type queryRowsApp struct {
	core.App
	db dbx.Builder
}

func (app queryRowsApp) DB() dbx.Builder { return app.db }

func TestReadQueryRowsPreservesStoredJSONAndLogicalNulls(t *testing.T) {
	conn, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	app := queryRowsApp{db: dbx.NewFromDB(conn, "sqlite")}
	field := FieldDescriptor{Type: FieldTypeJSON, ExactJSON: true}
	descriptor := TableDescriptor{
		Fields:         map[string]FieldDescriptor{"doc": field, "code": field, "optional": field},
		PresenceFields: map[string]string{"optional": "has_optional"},
	}

	// An absent field may still have a non-JSON placeholder in its storage column.
	const document = `{"id":9007199254740993,"amount":1.0000000000000001}`
	statement := `SELECT CAST({:doc} AS BLOB) AS doc, 9007199254740993 AS code,
		'' AS optional, 0 AS ` + presenceAlias("optional")
	rows, err := readQueryRows(t.Context(), app, statement, map[string]any{"doc": document}, descriptor)
	if err != nil || len(rows) != 1 {
		t.Fatalf("stored JSON row = %v, %v", rows, err)
	}
	row := rows[0]
	doc, ok := row["doc"].(map[string]any)
	if !ok || doc["id"] != json.Number("9007199254740993") || doc["amount"] != json.Number("1.0000000000000001") {
		t.Fatalf("decoded document = %#v", row["doc"])
	}
	if row["code"] != int64(9007199254740993) {
		t.Errorf("native integer = %#v", row["code"])
	}
	if value, ok := row["optional"]; !ok || value != nil {
		t.Errorf("absent JSON field should read as null, got %v", row)
	}

	// The same placeholder must fail the whole read when the field is present.
	statement = `SELECT 'null' AS optional, 1 AS ` + presenceAlias("optional") +
		` UNION ALL SELECT '', 1`
	rows, err = readQueryRows(t.Context(), app, statement, nil, descriptor)
	if err == nil || rows != nil {
		t.Fatalf("invalid stored JSON returned a partial result: %v, %v", rows, err)
	}
}
