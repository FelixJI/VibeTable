package integration_test

import (
	"errors"
	"fmt"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/query"
)

func TestGroupedViewUsesIdenticalSearchFilterAndArchiveScopeForTotals(t *testing.T) {
	app := newBootstrappedApp(t)
	defer resetApp(t, app)
	_, err := app.DB().NewQuery(`CREATE TABLE view_sales(id TEXT PRIMARY KEY, name TEXT, state TEXT, value REAL, booked TEXT, archive TEXT);
		INSERT INTO view_sales VALUES
		('a','50% promo','open',10,'2026-10-01 01:30:00',''),
		('b','50% promo','open',20,'2026-10-01 23:30:00',''),
		('c','50% promo','closed',30,'2026-10-02 00:01:00',''),
		('d','500 promo','open',100,'2026-10-02 02:00:00',''),
		('e','50% promo','open',900,'2026-10-02 02:01:00','archived');`).Execute()
	if err != nil {
		t.Fatal(err)
	}
	source := &staticQuerySource{descriptor: query.TableDescriptor{DatabaseID: "local", TableID: "sales", PhysicalName: "view_sales", PrimaryKey: "id", SchemaRevision: "schema-1", DataRevision: 1,
		ArchiveMode: query.ArchiveModeStatus, ArchiveField: "archive", ArchiveValue: "archived",
		Fields: map[string]query.FieldDescriptor{
			"id": {PhysicalName: "id", Type: query.FieldTypeText}, "name": {PhysicalName: "name", Type: query.FieldTypeText, Searchable: true},
			"state": {PhysicalName: "state", Type: query.FieldTypeText}, "value": {PhysicalName: "value", Type: query.FieldTypeNumber},
			"archive": {PhysicalName: "archive", Type: query.FieldTypeText}, "booked": {PhysicalName: "booked", Type: query.FieldTypeDate},
		}}}
	port := query.NewPort(app, source)
	input := query.ViewQuery{Query: query.TableQuery{Keyword: "50%", Limit: 1, Filters: []query.FilterExpression{{Field: "value", Operator: query.OperatorGreater, Value: 0}}},
		Groups:    []query.GroupSpec{{Field: "state", Direction: query.SortDescending}, {Field: "booked", Bucket: query.GroupBucketDay}},
		Summaries: []query.SummarySpec{{Field: "value", Function: query.AggregateMax}}, GroupLimit: 1}
	page, err := port.ExecuteViewQuery(t.Context(), "sales", input)
	if err != nil || page.Page.FilteredRows != 3 || len(page.Page.Rows) != 1 || len(page.GroupRows) != 1 || !page.HasMoreGroups {
		t.Fatalf("view page=%#v err=%v", page, err)
	}
	open := page.GroupRows[0]
	if fmt.Sprint(open.Key[0]) != "open" || open.Count != 2 || fmt.Sprint(open.Summaries[0]) != "20" || open.ParentCount == nil || *open.ParentCount != 2 || fmt.Sprint(open.ParentSummaries[0]) != "20" {
		t.Fatalf("row totals=%#v", open)
	}
	input.GroupOffset = 1
	page, err = port.ExecuteViewQuery(t.Context(), "sales", input)
	if err != nil || page.HasMoreGroups || len(page.GroupRows) != 1 || page.GroupRows[0].Count != 1 || fmt.Sprint(page.GroupRows[0].Key[0]) != "closed" || fmt.Sprint(page.GroupRows[0].Summaries[0]) != "30" {
		t.Fatalf("next groups=%#v err=%v", page, err)
	}

	// Dashboard pivots use the same source. A per-day COUNT(field) must
	// exclude SQL NULL values, independently of the total row count.
	if _, err := app.DB().NewQuery("UPDATE view_sales SET value = NULL WHERE id='b'").Execute(); err != nil {
		t.Fatal(err)
	}
	agg, err := port.Aggregate(t.Context(), "sales", query.AggregateQuery{TimeBucket: &query.AggregateTimeBucket{Field: "booked", Unit: query.GroupBucketDay, Timezone: "UTC"},
		Metrics: []query.AggregateMetric{{Function: query.AggregateCount, Field: "value", Alias: "priced"}, {Function: query.AggregateCount, Alias: "total"}}})
	if err != nil || len(agg.Rows) != 2 {
		t.Fatalf("daily counts %#v err=%v", agg, err)
	}
	var found bool
	for _, row := range agg.Rows {
		if fmt.Sprint(row["booked"]) == "2026-10-01T00:00:00Z" {
			found = true
			if fmt.Sprint(row["priced"]) != "1" || fmt.Sprint(row["total"]) != "2" {
				t.Fatalf("incorrect null handling: %#v", row)
			}
		}
	}
	if !found {
		t.Fatalf("UTC day missing: %#v", agg)
	}

	for _, tc := range []struct {
		name, code string
		change     func(*query.ViewQuery)
	}{
		{"duplicate axes", "view.group.duplicate", func(v *query.ViewQuery) { v.Groups = []query.GroupSpec{{Field: "state"}, {Field: "state"}} }},
		{"text bucket on amounts", "view.group.invalid_bucket", func(v *query.ViewQuery) {
			v.Groups = []query.GroupSpec{{Field: "value", Bucket: query.GroupBucketMonth}}
		}},
		{"summarize labels", "view.summary.unsupported_field", func(v *query.ViewQuery) {
			v.Summaries = []query.SummarySpec{{Field: "state", Function: query.AggregateSum}}
		}},
		{"invalid group page", "view.group.invalid_page", func(v *query.ViewQuery) { v.GroupOffset = -1 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bad := input
			tc.change(&bad)
			_, err := port.ExecuteViewQuery(t.Context(), "sales", bad)
			var failure *query.ProductError
			if !errors.As(err, &failure) || failure.Code != tc.code {
				t.Fatalf("error=%v want %s", err, tc.code)
			}
		})
	}
}
