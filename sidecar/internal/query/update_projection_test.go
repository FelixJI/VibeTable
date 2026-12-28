package query

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	_ "github.com/pocketbase/pocketbase/migrations"
)

func TestUpdateProjectionKeepsExactJSONFromTextAndBlob(t *testing.T) {
	app := core.NewBaseApp(core.BaseAppConfig{DataDir: t.TempDir()})
	t.Cleanup(func() {
		if err := app.ResetBootstrapState(); err != nil {
			t.Error(err)
		}
	})
	if err := app.Bootstrap(); err != nil {
		t.Fatal(err)
	}
	app.Settings().Logs.MaxDays = 0
	ctx := context.Background()
	desc := TableDescriptor{Fields: map[string]FieldDescriptor{
		"payload": {Type: FieldTypeJSON, ExactJSON: true},
	}}
	const sql = `SELECT '{"code":9007199254740993}' AS payload
		UNION ALL SELECT CAST('{"code":9007199254740993}' AS BLOB)`
	rows, err := readQueryRows(ctx, app, sql, nil, desc)
	if err != nil || len(rows) != 2 {
		t.Fatalf("update projection: %v, %v", rows, err)
	}
	for _, row := range rows {
		raw, err := json.Marshal(row["payload"])
		if err != nil || string(raw) != `{"code":9007199254740993}` {
			t.Errorf("lost JSON integer in %T: %s (%v)", row["payload"], raw, err)
		}
	}
	unmarked := TableDescriptor{Fields: map[string]FieldDescriptor{
		"payload": {Type: FieldTypeJSON},
	}}
	display, err := readQueryRows(ctx, app, sql, nil, unmarked)
	if err != nil || len(display) != 2 {
		t.Fatalf("display projection: %v, %v", display, err)
	}
	for _, row := range display {
		value, ok := row["payload"].(map[string]any)
		if _, numeric := value["code"].(float64); !ok || !numeric {
			t.Errorf("exact JSON changed an unmarked field's number type: %v", row)
		}
	}
	absent := desc
	absent.PresenceFields = map[string]string{"payload": "__present_payload"}
	sqlMissing := "SELECT 'unused' AS payload, 0 AS " + quote(presenceAlias("payload"))
	if missing, err := readQueryRows(ctx, app, sqlMissing, nil, absent); err != nil ||
		len(missing) != 1 || missing[0]["payload"] != nil || len(missing[0]) != 1 {
		t.Fatalf("absent payload must stay null: %v, %v", missing, err)
	}
	for _, damaged := range []string{`{"code":`, `true false`, `[1] trailing`} {
		rows, err = readQueryRows(ctx, app, "SELECT {:raw} AS payload", map[string]any{"raw": damaged}, desc)
		if err == nil || rows != nil {
			t.Errorf("accepted incomplete or trailing JSON %q for a future write: %v", damaged, rows)
		}
	}
}
