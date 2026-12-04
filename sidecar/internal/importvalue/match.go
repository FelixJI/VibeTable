package importvalue

import (
	"context"

	"github.com/vibetable/vibetable/sidecar/internal/fieldchange"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

// NewWithQuery enables product upserts. Paste and scoped plugins provide explicit row modes.
func NewWithQuery(catalog *fieldchange.Catalog, port *query.Port) *Service {
	service := New(catalog)
	service.matcher = func(ctx context.Context, tableID, physicalField string, value any) (int, error) {
		page, err := port.QueryPage(ctx, tableID, query.TableQuery{
			Limit: 2,
			Filters: []query.FilterExpression{{
				Field: physicalField, Operator: query.OperatorEqual, Value: value,
			}},
		})
		if err != nil {
			return 0, err
		}
		return len(page.Rows), nil
	}
	return service
}
