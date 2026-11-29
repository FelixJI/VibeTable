package lookup

import (
	"context"
	"encoding/json"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/productrow"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

type aggregateBatchKey struct{}
type aggregateKey struct{ table, field, operands string }
type aggregateBatch struct {
	writtenTable string
	values       map[aggregateKey]any
}

func (*Calculator) BeginMaterialization(ctx context.Context, tableID string) context.Context {
	return context.WithValue(ctx, aggregateBatchKey{}, &aggregateBatch{
		writtenTable: tableID, values: make(map[aggregateKey]any),
	})
}

// Within the transaction the foreign source and schema remain unchanged.
// Only reuse a scalar calculated with the full per-call budget. Multiple
// lookups share that budget and must still be evaluated together.
func (batch *aggregateBatch) key(table schemaexecution.Table, field v2.FieldDefinition, record *core.Record, count int) (aggregateKey, bool) {
	if batch == nil || count != 1 || field.Lookup.Condition == nil ||
		field.Lookup.Condition.SourceTableID == batch.writtenTable ||
		!v2.LookupAggregationNumeric(v2.ResolvedLookupAggregation(*field.Lookup)) {
		return aggregateKey{}, false
	}
	var operands []any
	for _, rule := range field.Lookup.Condition.Rules {
		if rule.Operand == nil || rule.Operand.Kind != "field" {
			continue
		}
		input, ok := table.Field(rule.Operand.FieldID)
		if !ok {
			return aggregateKey{}, false
		}
		row := productrow.Project([]v2.FieldDefinition{input}, record)
		operands = append(operands, row[input.Identity.PhysicalName])
	}
	raw, err := json.Marshal(operands)
	if err != nil || len(raw) > 1024 {
		return aggregateKey{}, false
	}
	return aggregateKey{table.Snapshot.TableID, field.Identity.FieldID, string(raw)}, true
}
