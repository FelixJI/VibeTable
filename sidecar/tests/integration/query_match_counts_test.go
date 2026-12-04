package integration_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

func TestUpsertKeyCountsMatchPageEquality(t *testing.T) {
	app := bootstrapApp(t, queryTempDir(t))
	defer resetApp(t, app)
	for _, statement := range []string{
		"CREATE TABLE match_rows(id TEXT PRIMARY KEY, code TEXT COLLATE NOCASE, n INTEGER, present INTEGER, status TEXT, choice TEXT)",
		"CREATE INDEX present_keys ON match_rows(code) WHERE present = 1",
		"INSERT INTO match_rows VALUES ('a','Yes',9007199254740992,1,'open','stored'),('b','yes',9007199254740993,1,'open','other'),('c','YES',42,1,'archived','stored'),('d','',0,0,'open','other'),('e','',0,1,'open','other'),('f','yes',9007199254740993,1,'open','other')",
	} {
		if _, err := app.DB().NewQuery(statement).Execute(); err != nil {
			t.Fatal(err)
		}
	}
	port := query.NewPort(app, &staticQuerySource{descriptor: query.TableDescriptor{
		DatabaseID: "local", TableID: "grid", PhysicalName: "match_rows", PrimaryKey: "id", SchemaRevision: "s1", DataRevision: 1,
		ArchiveMode: query.ArchiveModeStatus, ArchiveField: "status", ArchiveValue: "archived",
		PresenceFields: map[string]string{"code": "present", "n": "present"},
		Fields: map[string]query.FieldDescriptor{
			"id": {PhysicalName: "id", Type: query.FieldTypeText}, "code": {PhysicalName: "code", Type: query.FieldTypeText},
			"raw_code": {PhysicalName: "code", Type: query.FieldTypeText},
			"n":        {PhysicalName: "n", Type: query.FieldTypeNumber}, "status": {PhysicalName: "status", Type: query.FieldTypeText},
			"choice": {PhysicalName: "choice", Type: query.FieldTypeText, Enum: &query.EnumDescriptor{Options: []query.EnumValueDescriptor{{Value: "option", StorageValue: "stored"}}}},
		},
	}})
	ctx := context.Background()
	for _, tc := range []struct {
		field  string
		values []any
	}{
		{"code", []any{"Yes", "", "no", "yes", "Yes"}},
		{"raw_code", []any{"yes", "YES", "", "no"}},
		{"n", []any{json.Number("9007199254740992"), json.Number("9007199254740993"), 42, 0, json.Number("9007199254740994")}},
		{"choice", []any{"option", "option"}},
	} {
		got, err := port.MatchCounts(ctx, "grid", tc.field, tc.values)
		if err != nil {
			t.Fatal(err)
		}
		for i, value := range tc.values {
			page, err := port.QueryPage(ctx, "grid", query.TableQuery{Limit: 2, Filters: []query.FilterExpression{{Field: tc.field, Operator: query.OperatorEqual, Value: value}}})
			if err != nil || got[i] != len(page.Rows) {
				t.Fatalf("%s = %v: got %d matches, page has %d, error=%v", tc.field, value, got[i], len(page.Rows), err)
			}
		}
	}
	if _, err := port.MatchCounts(ctx, "grid", "n", []any{"invalid"}); err == nil {
		t.Fatal("expected numeric key error")
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := port.MatchCounts(canceled, "grid", "code", []any{"Yes"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled: %v", err)
	}

	searches := 0
	for _, database := range []*dbx.DB{app.ConcurrentDB().(*dbx.DB), app.NonconcurrentDB().(*dbx.DB)} {
		previous := database.QueryLogFunc
		database.QueryLogFunc = func(ctx context.Context, elapsed time.Duration, stmt string, rows *sql.Rows, err error) {
			if strings.Contains(stmt, "match_rows") {
				searches++
			}
			if previous != nil {
				previous(ctx, elapsed, stmt, rows, err)
			}
		}
		defer func() { database.QueryLogFunc = previous }()
	}
	keys := make([]any, 1000)
	for i := range keys {
		keys[i] = fmt.Sprintf("absent-%d", i)
	}
	keys[0], keys[599], keys[999] = "Yes", "", "yes"
	want := make([]int, len(keys))
	want[0], want[599], want[999] = 1, 1, 2
	got, err := port.MatchCounts(ctx, "grid", "code", keys)
	if err != nil || !slices.Equal(got, want) || searches != 5 {
		t.Fatalf("1000 input keys: %d SQL reads, correct counts=%t, error=%v", searches, slices.Equal(got, want), err)
	}
}
