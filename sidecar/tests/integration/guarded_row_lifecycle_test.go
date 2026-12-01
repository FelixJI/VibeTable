package integration_test

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

func TestGuardedWireDeleteRefusesStaleAndContradictoryBatches(t *testing.T) {
	app := bootstrapApp(t, queryTempDir(t))
	defer resetApp(t, app)
	ctx := t.Context()
	table := createV2IntegrationTable(t, ctx, app, "Guarded import", "guarded_import")
	field := createV2IntegrationField(t, ctx, app, table.TableID, fieldDraftForIntegration(t, v2.LogicalText, "Title"), "guarded_import_title")
	desc, err := schemaexecution.Describe(ctx, app, table.TableID)
	if err != nil {
		t.Fatal(err)
	}
	kernel := mutation.New(app, mutation.MetadataSchemaSource{})
	id := "guardedimport01"
	insert := mutation.Operation{Kind: mutation.OperationInsert, RecordID: &id, Values: map[string]any{field.FieldID: "initial"}}
	apply := func(key string, ops ...mutation.Operation) (mutation.Receipt, error) {
		t.Helper()
		// RPC clients send the serialized discriminated operation, including both
		// optimistic concurrency guards. Exercise precisely that boundary.
		raw, err := json.Marshal(mutationRequest(table.TableID, desc.Snapshot.SchemaRevision, key, ops...))
		if err != nil {
			t.Fatal(err)
		}
		var req mutation.Request
		if err := mutation.DecodeStrict(raw, &req); err != nil {
			t.Fatal(err)
		}
		return kernel.Apply(ctx, req)
	}
	created, err := apply("seed", insert)
	if err != nil {
		t.Fatal(err)
	}
	guard := created.AffectedRows[0]
	del := mutation.Operation{Kind: mutation.OperationDelete, RecordID: &id, ExpectedRevision: &guard.Revision, ExpectedDigest: &guard.Digest}
	update := mutation.Operation{Kind: mutation.OperationUpdate, RecordID: &id, Values: map[string]any{field.FieldID: "revised"}}
	for _, tc := range []struct {
		key, code string
		ops       []mutation.Operation
	}{
		{"reinsert existing", "mutation.record.already_exists", []mutation.Operation{insert}},
		{"recreate deleted in batch", "mutation.record.deleted_in_batch", []mutation.Operation{del, insert}},
		{"update deleted in batch", "mutation.record.deleted_in_batch", []mutation.Operation{del, update}},
		{"archive unsupported", "mutation.archive.unsupported", []mutation.Operation{{Kind: mutation.OperationArchive, RecordID: &id}}},
		{"restore unsupported", "mutation.archive.unsupported", []mutation.Operation{{Kind: mutation.OperationRestore, RecordID: &id}}},
	} {
		_, err := apply(tc.key, tc.ops...)
		var problem *mutation.ProductError
		if !errors.As(err, &problem) || problem.Code != tc.code {
			t.Fatalf("%s returned %v, want %s", tc.key, err, tc.code)
		}
		row, err := app.FindRecordById(desc.PhysicalName, id)
		if err != nil || row.GetString(field.Definition.Identity.PhysicalName) != "initial" {
			t.Fatalf("%s partially committed: %#v %v", tc.key, row, err)
		}
	}
	revised, err := apply("update", update)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := apply("old-delete", del); err == nil {
		t.Fatal("stale wire guards ignored")
	}
	current := revised.AffectedRows[0]
	del.ExpectedRevision, del.ExpectedDigest = &current.Revision, &current.Digest
	receipt, err := apply("guarded-delete", del)
	if err != nil || len(receipt.AffectedRows) != 1 || receipt.AffectedRows[0].Operation != mutation.OperationDelete {
		t.Fatalf("fresh delete: %#v %v", receipt, err)
	}
}
