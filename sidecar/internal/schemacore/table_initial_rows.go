package schemacore

import (
	"context"
	"errors"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/fieldchange"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/relatedcomputation"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaapi"
	"github.com/vibetable/vibetable/sidecar/internal/schemaerror"
)

// CreateTextTable initializes the schema and insert history in the enclosing
// transaction. Returned row IDs follow input order, independent of SQL order.
// The caller owns the receipt for the full request, including the source rows.
func (lifecycle *TableLifecycle) CreateTextTable(ctx context.Context, intent v2.TableCreateIntent, columns []string, rows [][]string, displayColumn int) (v2.TableCreateReceipt, []string, error) {
	if !lifecycle.app.IsTransactional() || intent.SourceTableID != "" || displayColumn < 0 || displayColumn >= len(columns) || len(rows) == 0 {
		return v2.TableCreateReceipt{}, nil, errors.New("text table requires a new table in a transaction")
	}
	var ids []string
	receipt, err := lifecycle.createWithPlan(ctx, intent, "table-seed:"+intent.OperationID, func(tx core.App, receipt v2.TableCreateReceipt) error {
		table, err := tx.FindFirstRecordByFilter("vibetable_tables", "table_id={:id}", dbx.Params{"id": receipt.TableID})
		if err != nil {
			return err
		}
		collection, err := tx.FindCollectionByNameOrId(table.GetString("collection_id"))
		if err != nil {
			return err
		}
		allocator := v2.NewIdentityAllocator(nil)
		fields := make([]v2.FieldDefinition, len(columns))
		for i, name := range columns {
			f, err := initialTextField(ctx, allocator, name)
			if err != nil {
				return err
			}
			if err = fieldchange.InstallCopiedField(tx, collection, receipt.TableID, f); err != nil {
				return err
			}
			fields[i] = f
		}
		table.Set("primary_display_field_id", fields[displayColumn].Identity.FieldID)
		table.Set("data_revision", 1)
		if err := tx.Save(table); err != nil {
			return err
		}
		if err := schemaapi.New(tx).SyncComputedMetadataForTable(ctx, receipt.TableID); err != nil {
			return err
		}
		ids = mutation.InitialRecordIDs(len(rows))
		for rowIndex, values := range rows {
			if err := ctx.Err(); err != nil {
				return err
			}
			if len(values) > len(fields) {
				return errors.New("initial row exceeds the column count")
			}
			record := core.NewRecord(collection)
			record.Set("id", ids[rowIndex])
			record.Set(relatedcomputation.RowRevisionField, 1)
			// Omitted trailing cells are missing, distinct from an empty string.
			for i, value := range values {
				record.Set(fields[i].Identity.PhysicalName, value)
				record.Set(fields[i].Value.Presence.PhysicalName, true)
			}
			if err := tx.Save(record); err != nil {
				return err
			}
		}
		return mutation.AuditInitialRows(ctx, tx, receipt.TableID, "table-seed:"+intent.OperationID, intent.OperationID, intent.Actor, lifecycle.clock().UTC())
	})
	if err != nil {
		return v2.TableCreateReceipt{}, nil, err
	}
	if len(ids) != len(rows) {
		// An earlier plain create or an expired outer receipt cannot establish
		// that this operation created the requested rows and their references.
		return v2.TableCreateReceipt{}, nil, &schemaerror.ProductError{Code: "schema.table.operation_conflict", Path: "operationId", Message: "A table already exists for this operation."}
	}
	return receipt, ids, nil
}

func initialTextField(ctx context.Context, allocator *v2.IdentityAllocator, name string) (v2.FieldDefinition, error) {
	id, err := allocator.AllocateField(ctx)
	if err != nil {
		return v2.FieldDefinition{}, err
	}
	recommended, err := v2.RecommendedDefaults(v2.LogicalText)
	if err != nil {
		return v2.FieldDefinition{}, err
	}
	recommended.Value.Presence, err = allocator.AllocatePresence(ctx, id.PhysicalName)
	if err != nil {
		return v2.FieldDefinition{}, err
	}
	field := v2.FieldDefinition{Contract: v2.Contract, Identity: id, DisplayName: name, LogicalType: v2.LogicalText,
		Lifecycle: v2.Lifecycle{State: v2.LifecycleActive}, Value: recommended.Value, Constraints: recommended.Constraints, Storage: recommended.Storage, Display: recommended.Display}
	return field, v2.Validate(field)
}
