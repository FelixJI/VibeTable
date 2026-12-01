package query_test

import (
	"errors"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/query"
)

func TestArchiveSchemaDriftNeverWidensPagesCursorsOrDashboardTotals(t *testing.T) {
	for _, tc := range []struct {
		name, field, path string
		mode              query.ArchiveMode
		value             any
	}{
		{"field left by disabled policy", "status", "archiveField", query.ArchiveModeNone, nil},
		{"status field changed to numeric", "amount", "archiveValue", query.ArchiveModeStatus, "closed"},
		{"status value removed", "status", "archiveValue", query.ArchiveModeStatus, ""},
		{"date field changed to numeric", "amount", "archiveField", query.ArchiveModeDeletedAt, nil},
		{"unknown policy from newer schema", "status", "archiveMode", query.ArchiveMode("flag"), "closed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := descriptorFixture()
			d.ArchiveField, d.ArchiveMode, d.ArchiveValue = tc.field, tc.mode, tc.value
			filter := []query.FilterExpression{{Field: "name", Operator: query.OperatorStartsWith, Value: "report"}}
			plan, err := query.Compile(d, query.TableQuery{Filters: filter})
			check := func(sql string, err error) {
				t.Helper()
				var e *query.ProductError
				if sql != "" || !errors.As(err, &e) || e.Code != "query.archive.invalid" || e.Path != tc.path {
					t.Fatalf("query exposed an invalid archive view: %q %v", sql, err)
				}
			}
			check(plan.SQL, err)
			plan, err = query.CompileKeyset(d, query.TableQuery{Filters: filter}, nil, 2)
			check(plan.SQL, err)
			sql, _, err := query.CompileAggregate(d, query.AggregateQuery{Filters: filter, Metrics: []query.AggregateMetric{{Alias: "n", Function: query.AggregateCount}}})
			check(sql, err)
		})
	}
}
