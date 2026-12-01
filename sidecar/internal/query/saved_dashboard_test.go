package query_test

import (
	"errors"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/query"
)

// Persisted dashboards can outlive the field or metric they referenced.
// A diagnostic must identify the failing control so the user can repair it.
func TestSavedDashboardIdentifiesStaleFieldsAndIncompatibleAggregations(t *testing.T) {
	descriptor := descriptorFixture()
	count := []query.AggregateMetric{{Alias: "total", Function: query.AggregateCount}}
	for _, tc := range []struct {
		name, code, path string
		input            query.AggregateQuery
	}{
		{"deleted axis", "query.field.unknown", "groupBy[0]", query.AggregateQuery{GroupBy: []string{"removed"}, Metrics: count}},
		{"deleted filter", "query.field.unknown", "filters[0].field", query.AggregateQuery{Filters: []query.FilterExpression{{Field: "removed", Operator: query.OperatorEqual, Value: "old"}}, Metrics: count}},
		{"deleted bucket", "query.field.unknown", "timeBucket.field", query.AggregateQuery{TimeBucket: &query.AggregateTimeBucket{Field: "removed", Unit: query.GroupBucketDay}, Metrics: count}},
		{"bucket changed to number", "query.aggregate.type_mismatch", "timeBucket.field", query.AggregateQuery{TimeBucket: &query.AggregateTimeBucket{Field: "amount", Unit: query.GroupBucketDay}, Metrics: count}},
		{"duplicate calendar axis", "query.aggregate.duplicate_group", "timeBucket.field", query.AggregateQuery{GroupBy: []string{"created_at"}, TimeBucket: &query.AggregateTimeBucket{Field: "created_at", Unit: query.GroupBucketDay}, Metrics: count}},
		{"unsupported reporting period", "query.aggregate.invalid_time_bucket", "timeBucket.unit", query.AggregateQuery{TimeBucket: &query.AggregateTimeBucket{Field: "created_at", Unit: "fiscal"}, Metrics: count}},
		{"unsupported reporting zone", "query.aggregate.invalid_timezone", "timeBucket.timezone", query.AggregateQuery{TimeBucket: &query.AggregateTimeBucket{Field: "created_at", Unit: query.GroupBucketDay, Timezone: "Asia/Shanghai"}, Metrics: count}},
		{"removed count column", "query.field.unknown", "metrics[0].field", query.AggregateQuery{Metrics: []query.AggregateMetric{{Alias: "known", Field: "removed", Function: query.AggregateCount}}}},
		{"removed distinct column", "query.field.unknown", "metrics[0].field", query.AggregateQuery{Metrics: []query.AggregateMetric{{Alias: "distinct_items", Field: "removed", Function: query.AggregateCountDistinct}}}},
		{"removed value column", "query.field.unknown", "metrics[0].field", query.AggregateQuery{Metrics: []query.AggregateMetric{{Alias: "sales", Field: "removed", Function: query.AggregateSum}}}},
		{"invalid metric name", "query.aggregate.invalid_alias", "metrics[0].alias", query.AggregateQuery{Metrics: []query.AggregateMetric{{Alias: "total rows", Function: query.AggregateCount}}}},
		{"unsupported metric", "query.aggregate.invalid_function", "metrics[0].function", query.AggregateQuery{Metrics: []query.AggregateMetric{{Alias: "median", Field: "amount", Function: "median"}}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := query.CompileAggregate(descriptor, tc.input)
			var problem *query.ProductError
			if !errors.As(err, &problem) || problem.Code != tc.code || problem.Path != tc.path {
				t.Fatalf("diagnostic %v; want %s (%s)", err, tc.code, tc.path)
			}
		})
	}
}
