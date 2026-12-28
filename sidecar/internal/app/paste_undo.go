package app

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/vibetable/vibetable/sidecar/internal/fieldvalue"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

// An inverse is a separate single-use plan. Only the workspace owner holds
// original values and the guards from the forward commit.
const (
	pasteUndoTTL  = time.Hour
	maxPasteUndos = 50 // historyStore.MAX_STACK
)

func pasteOriginal(ctx context.Context, field v2.FieldDefinition, value any) (any, error) {
	// The query port may return the PocketBase storage layout for date columns.
	// Other columns are already typed. Parsing JSON strings or text as
	// clipboard input here would lose values such as "false" or whitespace.
	switch field.LogicalType {
	case v2.LogicalDate, v2.LogicalDateTime:
		normalized, err := fieldvalue.New().NormalizeRawInput(ctx, field, value)
		return normalized.Value, err
	}
	return value, nil
}

func (owner *pasteOwner) prepareInverse(ctx context.Context, table schemaexecution.Table, rows []pasteRow, guards map[string]string) ([]mutation.Operation, error) {
	seen := make(map[string]bool)
	inverse := []mutation.Operation{}
	for _, row := range rows {
		if row.Kind == "insert" {
			return nil, nil
		}
		if row.Kind != "update" || len(row.Changes) == 0 {
			continue
		}
		key := pasteKey(row.TargetRowKey)
		digest := guards[key]
		if seen[key] || !strings.HasPrefix(digest, "sha256:") {
			return nil, nil
		}
		seen[key] = true
		values := make(map[string]any, len(row.Changes))
		for name, change := range row.Changes {
			values[name] = change["before"]
		}
		// Reserve space for both guards in the request size preflight. These
		// placeholders are always replaced by the actual committed row guards.
		maxRevision := "row_9223372036854775807"
		inverse = append(inverse, mutation.Operation{
			Kind: mutation.OperationUpdate, RecordID: &key, Values: values,
			ExpectedRevision: &maxRevision, ExpectedDigest: &digest,
		})
	}
	if len(inverse) == 0 {
		return nil, nil
	}
	identifier := strings.Repeat("0", 36)
	request := pasteMutationRequest(identifier, identifier, table.Snapshot.TableID, table.Snapshot.SchemaRevision, inverse)
	if _, err := owner.kernel.Preview(ctx, request); err != nil {
		var productErr *mutation.ProductError
		if errors.As(err, &productErr) && (productErr.Code == "mutation.body.limit" ||
			productErr.Code == "mutation.field.invalid_value") {
			// Existing data may no longer validate under the current schema, or
			// exceed a single request. Never split a restore into partial writes.
			return nil, nil
		}
		return nil, err
	}
	return inverse, nil
}

func (owner *pasteOwner) storePlan(token string, plan *pasteStoredPlan) {
	now := owner.now()
	var oldest string
	count := 0
	for key, current := range owner.plans {
		if !now.Before(current.expiresAt) {
			delete(owner.plans, key)
			continue
		}
		if current.isUndo && !current.consumed {
			count++
			if oldest == "" || current.expiresAt.Before(owner.plans[oldest].expiresAt) {
				oldest = key
			}
		}
	}
	if plan.isUndo && count >= maxPasteUndos {
		delete(owner.plans, oldest)
	}
	owner.plans[token] = plan
}

func (stored *pasteStoredPlan) consume() {
	// Retain only the tombstone needed to reject reuse, not the cell contents.
	*stored = pasteStoredPlan{consumed: true, expiresAt: stored.expiresAt}
}

func pasteDataRevision(receipt mutation.Receipt) *int64 {
	if receipt.NewRevision == nil {
		return nil
	}
	number, ok := strings.CutPrefix(*receipt.NewRevision, "data_")
	revision, err := strconv.ParseInt(number, 10, 64)
	if !ok || err != nil || revision <= 0 {
		return nil
	}
	return &revision
}

func (owner *pasteOwner) issueUndo(stored *pasteStoredPlan, receipt mutation.Receipt) *pasteUndoTicket {
	if stored.isUndo || len(stored.inverse) == 0 || len(stored.inverse) != len(receipt.AffectedRows) {
		return nil
	}
	for index, row := range receipt.AffectedRows {
		op := &stored.inverse[index]
		if row.Operation != mutation.OperationUpdate || row.RecordID != *op.RecordID || row.Revision == "" || row.Digest == "" {
			return nil
		}
		op.ExpectedRevision, op.ExpectedDigest = &row.Revision, &row.Digest
	}
	token, err := pasteToken()
	if err != nil {
		// A committed forward write must still be reported as committed.
		return nil
	}
	expires := owner.now().Add(pasteUndoTTL)
	owner.storePlan(token, &pasteStoredPlan{
		collection: stored.collection, schemaRevision: stored.schemaRevision, expiresAt: expires,
		workspaceID: stored.workspaceID, userID: stored.userID, isUndo: true, inverse: stored.inverse,
	})
	return &pasteUndoTicket{Token: token, SchemaRevision: stored.schemaRevision, ExpiresAt: float64(expires.UnixNano()) / 1e9}
}
