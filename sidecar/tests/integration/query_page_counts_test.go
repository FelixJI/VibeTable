package integration_test

import (
	"context"
	"database/sql"
	"strings"
	"testing"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

func TestGridPageCountsReuseOnlyIdenticalQueries(t *testing.T) {
	app := bootstrapApp(t, queryTempDir(t))
	defer resetApp(t, app)
	collection := core.NewBaseCollection("grid_count_rows")
	collection.Fields.Add(&core.TextField{Name: "status"})
	if err := app.Save(collection); err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{"open", "closed", "archived"} {
		saveRecord(t, app, collection, map[string]any{"status": status})
	}
	port := query.NewPort(app, &staticQuerySource{descriptor: query.TableDescriptor{
		DatabaseID: "local", TableID: "grid", PhysicalName: collection.Name, PrimaryKey: "id",
		SchemaRevision: "schema-1", DataRevision: 1, ArchiveMode: query.ArchiveModeStatus,
		ArchiveField: "status", ArchiveValue: "archived",
		Fields: map[string]query.FieldDescriptor{
			"id":     {PhysicalName: "id", Type: query.FieldTypeText},
			"status": {PhysicalName: "status", Type: query.FieldTypeText, Searchable: true},
		},
	}})
	counts := 0
	for _, database := range []*dbx.DB{app.ConcurrentDB().(*dbx.DB), app.NonconcurrentDB().(*dbx.DB)} {
		previous := database.QueryLogFunc
		database.QueryLogFunc = func(ctx context.Context, elapsed time.Duration, statement string, rows *sql.Rows, err error) {
			if strings.Contains(statement, "SELECT COUNT(*) FROM \"grid_count_rows\"") {
				counts++
			}
			if previous != nil {
				previous(ctx, elapsed, statement, rows, err)
			}
		}
		defer func() { database.QueryLogFunc = previous }()
	}
	for _, tc := range []struct {
		name     string
		input    query.TableQuery
		filtered int64
		queries  int
	}{
		{"all active", query.TableQuery{Limit: 1}, 2, 1},
		{"filter", query.TableQuery{Limit: 1, Filters: []query.FilterExpression{{Field: "status", Operator: query.OperatorEqual, Value: "open"}}}, 1, 2},
		{"keyword", query.TableQuery{Limit: 1, Keyword: "nothing"}, 0, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			check := func(label string, filtered, total int64, err error) {
				t.Helper()
				if err != nil || filtered != tc.filtered || total != 2 || counts != tc.queries {
					t.Fatalf("%s: filtered=%d total=%d count queries=%d want=%d error=%v", label, filtered, total, counts, tc.queries, err)
				}
			}
			ctx := context.Background()
			counts = 0
			page, err := port.QueryPage(ctx, "grid", tc.input)
			check("page", page.FilteredRows, page.TotalRows, err)
			counts = 0
			window, err := port.OpenCursor(ctx, "grid", tc.input)
			check("open cursor", window.FilteredRows, window.TotalRows, err)
			if tc.filtered > int64(tc.input.Limit) {
				if window.NextCursor == nil {
					t.Fatal("missing next cursor")
				}
				counts = 0
				next, err := port.FetchCursor(ctx, *window.NextCursor)
				check("next cursor", next.FilteredRows, next.TotalRows, err)
			}
		})
	}
}
