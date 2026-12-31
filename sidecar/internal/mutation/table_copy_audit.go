package mutation

import (
	"context"
	"slices"
	"time"

	"github.com/pocketbase/pocketbase/core"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

// InitialRecordIDs assigns the same opaque IDs as an ordinary insert. A new
// table opens in ascending primary-key order. Order the IDs before assigning
// rows so the first opened grid and insert history match the preview.
func InitialRecordIDs(count int) []string {
	ids := make([]string, count)
	for i := range ids {
		ids[i] = newMutationID("record")
	}
	slices.Sort(ids)
	return ids
}

// AuditInitialRows records independent insert history in the enclosing
// transaction, including the ordinary durable audit outbox projection.
func AuditInitialRows(ctx context.Context, app core.App, tableID, changeSetID, operationID string, actor v2.Actor, now time.Time) error {
	definition, err := schemaexecution.Describe(ctx, app, tableID)
	if err != nil {
		return err
	}
	rows, err := app.FindRecordsByFilter(definition.PhysicalName, "", "id", 0, 0)
	if err != nil {
		return err
	}
	actorType := actor.Kind
	if actorType == "host" {
		actorType = "system"
	}
	request := Request{ContractVersion: ContractVersion, RequestID: changeSetID,
		IdempotencyKey: operationID, TableID: tableID, SchemaRevision: definition.Snapshot.SchemaRevision,
		Actor: Actor{Type: actorType, ID: actor.ID}}
	for i, row := range rows {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := saveAudit(ctx, app, changeSetID, i+1, request, definition, row.Id, OperationInsert, nil, ProductRow(app, definition, row), 1, now); err != nil {
			return err
		}
	}
	return nil
}
