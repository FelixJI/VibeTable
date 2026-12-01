package integration_test

import (
	"context"
	"errors"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/query"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

// A workspace can close while grid, selection and dashboard reads are still
// outstanding. They must expose a consistent terminal status to the caller.
func TestWorkspaceQueryClientsHandleClosedWorkspaceAndMissingTable(t *testing.T) {
	app := newBootstrappedApp(t)
	defer resetApp(t, app)
	catalog := &staticQuerySource{descriptor: query.TableDescriptor{DatabaseID: "local", TableID: "sales", PhysicalName: "query_sales", PrimaryKey: "id", SchemaRevision: "s1", DataRevision: 1, Fields: map[string]query.FieldDescriptor{"id": {PhysicalName: "id", Type: query.FieldTypeText}}}}
	if _, err := app.DB().NewQuery("CREATE TABLE query_sales (id TEXT PRIMARY KEY); INSERT INTO query_sales VALUES ('a'),('b')").Execute(); err != nil {
		t.Fatal(err)
	}
	port := query.NewPort(app, catalog)
	input := query.TableQuery{Limit: 1}
	first, err := port.OpenCursor(t.Context(), "sales", input)
	if err != nil || first.NextCursor == nil {
		t.Fatalf("opening cursor: %#v, %v", first, err)
	}
	queries := []struct {
		name    string
		execute func(context.Context, *query.Port) error
	}{
		{"grid", func(ctx context.Context, p *query.Port) error { _, err := p.QueryPage(ctx, "sales", input); return err }},
		{"view", func(ctx context.Context, p *query.Port) error {
			_, err := p.ExecuteViewQuery(ctx, "sales", query.ViewQuery{Query: input})
			return err
		}},
		{"dashboard", func(ctx context.Context, p *query.Port) error {
			_, err := p.Aggregate(ctx, "sales", query.AggregateQuery{Metrics: []query.AggregateMetric{{Alias: "n", Function: query.AggregateCount}}})
			return err
		}},
		{"selection", func(ctx context.Context, p *query.Port) error {
			_, err := p.OpenSelectionProjection(ctx, "sales", input)
			return err
		}},
		{"selected rows", func(ctx context.Context, p *query.Port) error {
			_, err := p.ReadRows(ctx, "sales", []string{"a"})
			return err
		}},
		{"next page", func(ctx context.Context, p *query.Port) error {
			_, err := p.FetchCursor(ctx, *first.NextCursor)
			return err
		}},
	}
	if _, err := app.DB().NewQuery("DROP TABLE query_sales").Execute(); err != nil {
		t.Fatal(err)
	}
	closed, cancel := context.WithCancel(t.Context())
	cancel()
	// A removed table may still have a cached descriptor, or the catalog
	// itself may already be closed. Neither can be presented as an empty page.
	for _, tc := range queries {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.execute(closed, port); !errors.Is(err, context.Canceled) {
				t.Fatalf("cancelled read: %v", err)
			}
			for _, test := range []struct {
				port *query.Port
				code string
			}{
				{port, "query.storage.failed"}, {query.NewPort(nil, nil), "query.port.unconfigured"},
				{query.NewPort(app, offlineCatalog{err: errors.New("catalog closed")}), "query.schema.failed"},
				{query.NewPort(app, offlineCatalog{err: &query.ProductError{Code: "table.removed"}}), "table.removed"},
			} {
				err := tc.execute(t.Context(), test.port)
				var failure *query.ProductError
				if !errors.As(err, &failure) || failure.Code != test.code {
					t.Fatalf("read after close: %v, want %s", err, test.code)
				}
			}
		})
	}
	absent := query.NewPort(app, offlineCatalog{err: context.Canceled})
	if _, err := absent.ValidateSnapshot(t.Context(), first.Snapshot, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("snapshot while closing catalog: %v", err)
	}
}

type offlineCatalog struct{ err error }

func (s offlineCatalog) DescribeQueryTable(context.Context, core.App, string) (query.TableDescriptor, error) {
	return query.TableDescriptor{}, s.err
}
func (s offlineCatalog) DescribeSelectionTable(context.Context, core.App, string) (query.TableDescriptor, v2.SchemaSnapshot, error) {
	return query.TableDescriptor{}, v2.SchemaSnapshot{}, s.err
}
