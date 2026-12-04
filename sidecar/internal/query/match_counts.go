package query

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
)

// MatchCounts returns 0, 1 or 2 (ambiguous) for each input value in order.
func (port *Port) MatchCounts(ctx context.Context, tableID, field string, values []any) ([]int, error) {
	if err := port.validateConfigured(); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	counts := make([]int, len(values))
	if len(values) == 0 {
		return counts, nil
	}
	err := port.app.RunInTransaction(func(app core.App) error {
		table, err := port.describe(ctx, app, tableID)
		if err != nil {
			return err
		}
		if err := validateDescriptor(table); err != nil {
			return err
		}
		definition, ok := table.Fields[field]
		if ok && !definition.ComputedEnvelope && definition.Enum == nil {
			switch definition.Type {
			case FieldTypeText, FieldTypeNumber, FieldTypeBool, FieldTypeDate:
				for start := 0; start < len(values); start += maxInValues {
					end := min(start+maxInValues, len(values))
					batch, err := countScalarKeys(ctx, app, table, field, values[start:end])
					if err != nil {
						return err
					}
					copy(counts[start:end], batch)
				}
				return nil
			}
		}
		// Special fields (e.g. selects with a distinct storage representation) retain the
		// full equality predicate. Only the first two matches matter.
		for i, value := range values {
			plan, err := Compile(table, TableQuery{Limit: 2, Filters: []FilterExpression{
				{Field: field, Operator: OperatorEqual, Value: value},
			}})
			if err != nil {
				return err
			}
			if err := app.DB().NewQuery("SELECT COUNT(*) FROM (" + plan.SQL + ")").
				WithContext(ctx).Bind(dbx.Params(plan.Params)).Row(&counts[i]); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, operationError(err)
	}
	return counts, nil
}

func countScalarKeys(ctx context.Context, app core.App, table TableDescriptor, field string, values []any) ([]int, error) {
	c := compiler{descriptor: table, params: make(map[string]any)}
	definition := table.Fields[field]
	requested := make([]string, len(values))
	for i, value := range values {
		const path = "filters[0]"
		if value == nil {
			return nil, invalidValue(path, "operator requires a value")
		}
		if err := validateTypedFilterValue(definition.Type, OperatorEqual, value, path); err != nil {
			return nil, err
		}
		if definition.Type == FieldTypeDate {
			normalized, err := normalizeDateFilterValue(value, path, definition.AutoDate)
			if err != nil {
				return nil, err
			}
			value = normalized
		}
		requested[i] = "(" + strconv.Itoa(i) + "," + c.bind(value) + ")"
	}
	column := quote(definition.PhysicalName)
	var presenceFilter string
	if presence := table.PresenceFields[field]; presence != "" {
		// Use the predicate of the partial unique index, preserving explicit zero/false/empty.
		// The usual CASE expression for presence has binary collation.
		column += " COLLATE BINARY"
		presenceFilter = " AND " + quote(presence) + " = 1"
	}
	where := column + " IN (SELECT needle FROM requested)" + presenceFilter
	archive, err := c.compileArchive()
	if err != nil {
		return nil, err
	}
	if archive != "" {
		where += " AND (" + archive + ")"
	}
	// Compare and regroup inside SQLite so affinity, collation and integer precision
	// apply equally to stored and requested keys, including repeated inputs.
	statement := "WITH requested(pos, needle) AS (VALUES " + strings.Join(requested, ",") + "), " +
		"hits(value, matches) AS (SELECT " + column + ", MIN(COUNT(*),2) FROM main." +
		quote(table.PhysicalName) + " WHERE " + where + " GROUP BY " + column + ") " +
		"SELECT COALESCE(hits.matches,0) FROM requested LEFT JOIN hits ON hits.value = requested.needle ORDER BY requested.pos"
	var counts []int
	if err := app.DB().NewQuery(statement).WithContext(ctx).Bind(dbx.Params(c.params)).Column(&counts); err != nil {
		return nil, err
	}
	if len(counts) != len(values) {
		return nil, fmt.Errorf("key lookup returned %d counts for %d inputs", len(counts), len(values))
	}
	return counts, nil
}
