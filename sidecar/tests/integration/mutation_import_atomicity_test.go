package integration_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

// Multi-table imports are previewed before the receipt can be persisted.
// Authorization, cancellation and invalid input must leave both tables at
// their original revision so the corrected import can be retried.
func TestTwoTableRawImportPreviewAndApplyAreAtomicAcrossFailures(t *testing.T) {
	ctx := t.Context()
	app := bootstrapApp(t, queryTempDir(t))
	defer resetApp(t, app)
	kernel := mutation.New(app, mutation.MetadataSchemaSource{})
	requests := []mutation.Request{}
	tables := []schemaexecution.Table{}
	names := []string{}
	recordID := "importrecord001"
	for _, name := range []string{"income", "expenses"} {
		table := createV2IntegrationTable(t, ctx, app, name, "import_"+name)
		field := createV2IntegrationField(t, ctx, app, table.TableID, fieldDraftForIntegration(t, v2.LogicalNumber, "Amount"), "import_"+name+"_amount")
		desc, err := schemaexecution.Describe(ctx, app, table.TableID)
		if err != nil {
			t.Fatal(err)
		}
		tables = append(tables, desc)
		names = append(names, field.Definition.Identity.PhysicalName)
		requests = append(requests, mutationRequest(table.TableID, desc.Snapshot.SchemaRevision, "import-"+name, mutation.Operation{Kind: mutation.OperationInsert, RecordID: &recordID, Values: map[string]any{}, RawValues: map[string]any{field.FieldID: "$1,234.50"}}))
	}
	snapshot := func() []int {
		t.Helper()
		names := []string{tables[0].PhysicalName, tables[1].PhysicalName, "vibetable_audit_events", "vibetable_outbox"}
		counts := make([]int, 0, len(names))
		for _, name := range names {
			records, err := app.FindAllRecords(name)
			if err != nil {
				t.Fatal(err)
			}
			counts = append(counts, len(records))
		}
		return counts
	}
	before := snapshot()
	allow := func(context.Context, core.App, string, string) error { return nil }
	denied := errors.New("permission changed since preview")
	authorize := func(_ context.Context, _ core.App, tableID, operation string) error {
		if tableID == requests[1].TableID && operation == "insert" {
			return denied
		}
		return nil
	}
	preview, err := kernel.InspectPlan(ctx, requests, allow)
	if err != nil || len(preview.Rows) != 2 || len(preview.Effects) != 2 || !slices.Equal(before, snapshot()) {
		t.Fatalf("preview leaked writes %#v: %v", preview, err)
	}
	noCommit := func(core.App, mutation.PlanReceipt) error {
		t.Fatal("rejected plan reached durable commit")
		return nil
	}
	if _, err := kernel.ApplyPlan(ctx, requests, authorize, noCommit); !errors.Is(err, denied) {
		t.Fatalf("authorization: %v", err)
	}
	invalid := slices.Clone(requests)
	invalid[1].Operations = slices.Clone(requests[1].Operations)
	for field := range invalid[1].Operations[0].RawValues {
		invalid[1].Operations[0].RawValues = map[string]any{field: "not an amount"}
	}
	if _, err := kernel.ApplyPlan(ctx, invalid, allow, noCommit); err == nil {
		t.Fatal("invalid import value was accepted")
	}
	if !slices.Equal(before, snapshot()) {
		t.Fatal("rejected import changed storage")
	}
	cancelled, cancel := context.WithCancel(ctx)
	if _, err := kernel.ApplyPlan(cancelled, requests, allow, func(_ core.App, receipt mutation.PlanReceipt) error {
		if len(receipt.Rows) != 2 {
			t.Fatalf("partial import: %#v", receipt)
		}
		cancel()
		return nil
	}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation during receipt persistence: %v", err)
	}
	if !slices.Equal(before, snapshot()) {
		t.Fatal("cancelled import changed storage")
	}
	receipt, err := kernel.ApplyPlan(ctx, requests, allow, func(core.App, mutation.PlanReceipt) error { return nil })
	if err != nil || len(receipt.Rows) != 2 || len(receipt.Revisions) != 2 {
		t.Fatalf("corrected retry: %#v %v", receipt, err)
	}
	for i, table := range tables {
		row, err := app.FindRecordById(table.PhysicalName, recordID)
		if err != nil {
			t.Fatal(err)
		}
		if got := row.GetFloat(names[i]); got != 1234.5 {
			t.Fatalf("imported %v into %s", got, names[i])
		}
	}
}
