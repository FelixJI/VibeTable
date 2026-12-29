package schemacore

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/productrow"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaerror"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

func TestCreateTextTableCommitsOrderedRowsAndHistory(t *testing.T) {
	app := commitProjectionApp(t)
	intent := v2.TableCreateIntent{
		DisplayName: "文件台账",
		OperationID: "operation-text-table-order",
		Actor:       v2.Actor{ID: "local-user", Kind: "user"},
	}
	columns := []string{"备注", "路径"}
	input := [][]string{{"", "目录/Z.txt"}, {}, {"留存", "目录/A.txt"}}
	var receipt v2.TableCreateReceipt
	var ids []string
	seed := func(tx core.App) error {
		lifecycle, err := NewTableLifecycle(tx)
		if err != nil {
			return err
		}
		receipt, ids, err = lifecycle.CreateTextTable(t.Context(), intent, columns, input, 1)
		return err
	}
	if err := app.RunInTransaction(seed); err != nil {
		t.Fatal(err)
	}
	if receipt.TableID != PreviewTableID(intent.OperationID) || len(ids) != len(input) {
		t.Fatalf("table receipt and initial row IDs = %+v, %v", receipt, ids)
	}

	table, err := schemaexecution.Describe(t.Context(), app, receipt.TableID)
	if err != nil {
		t.Fatal(err)
	}
	fields := table.Snapshot.Fields
	if len(fields) != len(columns) || table.Snapshot.DataRevision != 1 || table.Snapshot.SchemaRevision != receipt.SchemaRevision {
		t.Fatalf("initial schema = %+v", table.Snapshot)
	}
	for index, field := range fields {
		if field.DisplayName != columns[index] || field.LogicalType != v2.LogicalText {
			t.Fatalf("column %d = %+v, want text column %q", index, field, columns[index])
		}
	}
	if table.PrimaryDisplayFieldID != fields[1].Identity.FieldID {
		t.Fatalf("primary display field = %q, want %q", table.PrimaryDisplayFieldID, fields[1].Identity.FieldID)
	}

	rows, err := app.FindRecordsByFilter(table.PhysicalName, "", "id", 0, 0)
	if err != nil || len(rows) != len(ids) {
		t.Fatalf("rows in default ID order = %d, %v, want %d", len(rows), err, len(ids))
	}
	for index, record := range rows {
		if record.Id != ids[index] {
			t.Fatalf("row %d ID = %q, want %q", index, record.Id, ids[index])
		}
		row := productrow.Project(fields, record)
		for col, field := range fields {
			var want any
			if col < len(input[index]) {
				want = input[index][col]
			}
			if got := row[field.Identity.PhysicalName]; got != want {
				t.Errorf("row %d column %q = %#v, want %#v", index, field.DisplayName, got, want)
			}
		}
	}

	committed, committedIDs := receipt, ids
	err = app.RunInTransaction(seed)
	var conflict *schemaerror.ProductError
	if !errors.As(err, &conflict) || conflict.Code != "schema.table.operation_conflict" || receipt != (v2.TableCreateReceipt{}) || len(ids) != 0 {
		t.Fatalf("seed replay without an outer receipt = %+v, %v, %v", receipt, ids, err)
	}
	history, err := app.FindRecordsByFilter("vibetable_audit_events", "table_id={:table}", "sequence", 0, 0,
		dbx.Params{"table": committed.TableID})
	if err != nil {
		t.Fatal(err)
	}
	var auditedIDs []string
	for _, event := range history {
		if event.GetString("operation") != "insert" {
			t.Fatalf("unexpected initial history operation %q", event.GetString("operation"))
		}
		auditedIDs = append(auditedIDs, event.GetString("record_id"))
	}
	if !slices.Equal(auditedIDs, committedIDs) {
		t.Fatalf("initial insert history row IDs = %v, want %v", auditedIDs, committedIDs)
	}
}

func TestCreateTextTableRollsBackInvalidLastRowAndRetries(t *testing.T) {
	app := commitProjectionApp(t)
	intent := v2.TableCreateIntent{
		DisplayName: "重试台账",
		OperationID: "operation-text-table-row-rollback",
		Actor:       v2.Actor{ID: "local-user", Kind: "user"},
	}
	columns := []string{"路径"}
	tableID, physicalName := tableIdentities(intent.OperationID)
	seed := func(rows [][]string, afterSeed error) error {
		return app.RunInTransaction(func(tx core.App) error {
			lifecycle, err := NewTableLifecycle(tx)
			if err != nil {
				return err
			}
			receipt, ids, err := lifecycle.CreateTextTable(t.Context(), intent, columns, rows, 0)
			if err != nil {
				return err
			}
			if receipt.TableID != tableID || len(ids) != len(rows) {
				t.Errorf("seed receipt = %+v, %v", receipt, ids)
			}
			return afterSeed
		})
	}
	assertRolledBack := func() {
		t.Helper()
		if _, err := app.FindCollectionByNameOrId(physicalName); err == nil {
			t.Fatal("rolled-back table still has a PocketBase collection")
		}
		for _, collection := range []string{"vibetable_tables", "vibetable_fields", "vibetable_schema_audit", "vibetable_audit_events"} {
			count, err := app.CountRecords(collection, dbx.HashExp{"table_id": tableID})
			if err != nil || count != 0 {
				t.Fatalf("rolled-back %s records = %d, %v", collection, count, err)
			}
		}
	}
	if err := seed([][]string{{"目录/Z.txt"}, {"目录/A.txt", "越界单元格"}}, nil); err == nil ||
		!strings.Contains(err.Error(), "initial row exceeds the column count") {
		t.Fatalf("invalid last row error = %v", err)
	}
	assertRolledBack()

	rows := [][]string{{"目录/Z.txt"}, {"目录/A.txt"}}
	callerErr := errors.New("source references could not be committed")
	if err := seed(rows, callerErr); !errors.Is(err, callerErr) {
		t.Fatalf("outer transaction error = %v, want %v", err, callerErr)
	}
	assertRolledBack()
	if err := seed(rows, nil); err != nil {
		t.Fatalf("retry with corrected rows failed: %v", err)
	}
	if count, err := app.CountRecords(physicalName); err != nil || count != int64(len(rows)) {
		t.Fatalf("rows after retry = %d, %v, want %d", count, err, len(rows))
	}
}

func TestCreateTextTableRequiresTransactionAndRejectsPlainCreateIdentity(t *testing.T) {
	app := commitProjectionApp(t)
	intent := v2.TableCreateIntent{
		DisplayName: "已存在的表",
		OperationID: "operation-text-table-existing-plain",
		Actor:       v2.Actor{ID: "local-user", Kind: "user"},
	}
	lifecycle, err := NewTableLifecycle(app)
	if err != nil {
		t.Fatal(err)
	}
	columns, rows := []string{"路径"}, [][]string{{"目录/A.txt"}}
	if _, ids, err := lifecycle.CreateTextTable(t.Context(), intent, columns, rows, 0); err == nil || len(ids) != 0 {
		t.Fatalf("create without enclosing transaction = %v, %v", ids, err)
	}
	plain, err := lifecycle.Create(t.Context(), intent)
	if err != nil {
		t.Fatalf("plain create failed after refused seed: %v", err)
	}
	err = app.RunInTransaction(func(tx core.App) error {
		seedLifecycle, err := NewTableLifecycle(tx)
		if err != nil {
			return err
		}
		_, _, err = seedLifecycle.CreateTextTable(t.Context(), intent, columns, rows, 0)
		return err
	})
	var conflict *schemaerror.ProductError
	if !errors.As(err, &conflict) || conflict.Code != "schema.table.operation_conflict" {
		t.Fatalf("seed conflict with plain table = %v", err)
	}
	table, err := schemaexecution.Describe(t.Context(), app, plain.TableID)
	if err != nil || len(table.Snapshot.Fields) != 0 || table.Snapshot.DataRevision != 0 {
		t.Fatalf("plain table after seed conflict = %+v, %v", table, err)
	}
}

func TestCreateTextTableRollsBackFailedWritesAndCancellation(t *testing.T) {
	for _, stage := range []string{"field-definition", "field-registration", "table-metadata", "record-storage", "cancellation-after-first-record"} {
		t.Run(stage, func(t *testing.T) {
			app := commitProjectionApp(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			intent := v2.TableCreateIntent{
				DisplayName: "失败台账",
				OperationID: "operation-text-table-veto",
				Actor:       v2.Actor{ID: "local-user", Kind: "user"},
			}
			_, physicalName := tableIdentities(intent.OperationID)
			before := copyRecordCounts(t, app)
			columns := []string{"路径", "备注"}
			rows := [][]string{{"目录/A.txt", ""}, {"目录/B.txt"}}
			veto := errors.New("PocketBase rejected " + stage)
			matches := func(err error) bool { return errors.Is(err, veto) }
			var rowWrites, wantRowWrites int
			switch stage {
			case "field-definition":
				columns[1] = ""
				matches = func(err error) bool {
					var invalid *v2.ProductError
					return errors.As(err, &invalid) && invalid.Code == "field.contract.invalid" && invalid.Path == "displayName"
				}
			case "field-registration":
				app.OnRecordCreate("vibetable_fields").BindFunc(func(event *core.RecordEvent) error {
					if event.Record.GetString("display_name") == columns[1] {
						return veto
					}
					return event.Next()
				})
			case "table-metadata":
				app.OnRecordUpdate("vibetable_tables").BindFunc(func(event *core.RecordEvent) error {
					if event.Record.GetString("primary_display_field_id") == "" || event.Record.GetInt("data_revision") != 1 {
						t.Errorf("seed metadata update must publish a primary field and data revision")
					}
					return veto
				})
			case "record-storage", "cancellation-after-first-record":
				wantRowWrites = 2
				cancelled := stage == "cancellation-after-first-record"
				if cancelled {
					wantRowWrites = 1
					matches = func(err error) bool { return errors.Is(err, context.Canceled) }
				}
				app.OnRecordCreate(physicalName).BindFunc(func(event *core.RecordEvent) error {
					rowWrites++
					if rowWrites == 2 && !cancelled {
						return veto
					}
					if err := event.Next(); err != nil {
						return err
					}
					if cancelled {
						cancel()
					}
					return nil
				})
			}
			err := app.RunInTransaction(func(tx core.App) error {
				lifecycle, err := NewTableLifecycle(tx)
				if err != nil {
					return err
				}
				receipt, ids, err := lifecycle.CreateTextTable(ctx, intent, columns, rows, 0)
				if receipt != (v2.TableCreateReceipt{}) || len(ids) != 0 {
					t.Errorf("failed seed returned receipt %+v and row IDs %v", receipt, ids)
				}
				return err
			})
			if !matches(err) || rowWrites != wantRowWrites {
				t.Fatalf("%s failure = %v with %d row writes, want the injected failure with %d row writes",
					stage, err, rowWrites, wantRowWrites)
			}
			assertCopyRolledBack(t, app, before, intent.OperationID)
		})
	}
}
