package schemacore

import (
	"database/sql"
	"errors"
	"testing"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

func TestTableSettingsAuditRollbackLeavesRevisionAvailableForRetry(t *testing.T) {
	app := commitProjectionApp(t)
	lifecycle, err := NewTableLifecycle(app)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	actor := v2.Actor{ID: "operator", Kind: "user"}
	table, err := lifecycle.Create(ctx, v2.TableCreateIntent{DisplayName: "Profiles", OperationID: "create-profiles", Actor: actor})
	if err != nil {
		t.Fatal(err)
	}
	settings := v2.TableSettingsIntent{TableID: table.TableID, ExpectedSchemaRev: table.SchemaRevision,
		OperationID: "update-profiles", Actor: actor, ArchivePolicy: v2.ArchivePolicy{Mode: "none"}}
	readTable := func() *core.Record {
		t.Helper()
		record, err := app.FindFirstRecordByFilter("vibetable_tables", "table_id={:id}", dbx.Params{"id": table.TableID})
		if err != nil {
			t.Fatal(err)
		}
		return record
	}
	before := readTable()
	unavailable := errors.New("audit store unavailable")
	hook := app.OnRecordCreate("vibetable_schema_audit").BindFunc(func(*core.RecordEvent) error { return unavailable })
	_, err = lifecycle.Configure(ctx, settings)
	app.OnRecordCreate("vibetable_schema_audit").Unbind(hook)
	if !errors.Is(err, unavailable) {
		t.Fatalf("configure returned %v", err)
	}
	after := readTable()
	if after.GetInt("schema_revision") != before.GetInt("schema_revision") || after.GetString("archive_policy") != before.GetString("archive_policy") {
		t.Fatal("settings changed despite audit failure")
	}
	if _, err := app.FindFirstRecordByFilter("vibetable_schema_audit", "operation_id={:id}", dbx.Params{"id": settings.OperationID}); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("unexpected audit lookup result after rollback: %v", err)
	}
	retry, err := lifecycle.Configure(ctx, settings)
	if err != nil {
		t.Fatal(err)
	}
	replay, err := lifecycle.Configure(ctx, settings)
	if err != nil || replay != retry || readTable().GetInt("schema_revision") != before.GetInt("schema_revision")+1 {
		t.Fatalf("retry=%#v replay=%#v error=%v", retry, replay, err)
	}
}
