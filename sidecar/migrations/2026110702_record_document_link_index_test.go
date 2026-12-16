package migrations

import (
	"fmt"
	"reflect"
	"testing"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase"
	"github.com/pocketbase/pocketbase/core"
)

func TestRecordDocumentLookupIndexMigrationPreservesHistoricalDuplicates(t *testing.T) {
	app := pocketbase.NewWithConfig(pocketbase.Config{DefaultDataDir: t.TempDir(), HideStartBanner: true})
	Register(app)
	if err := app.Bootstrap(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := app.ResetBootstrapState(); err != nil {
			t.Error(err)
		}
	})
	const file = "2026110702_record_document_link_index.go"
	var legacy, migrations core.MigrationsList
	for _, migration := range core.AppMigrations.Items() {
		if migration.File == file {
			migrations.Register(migration.Up, migration.Down, migration.File)
			break
		}
		legacy.Register(migration.Up, migration.Down, migration.File)
	}
	if len(migrations.Items()) != 1 {
		t.Fatal("missing record/document lookup index migration")
	}
	if _, err := core.NewMigrationsRunner(app, legacy).Up(); err != nil {
		t.Fatal(err)
	}
	const payload = `{"contractVersion":"1.0","linkId":%q,"documentId":"22222222-2222-4222-8222-222222222222","tableId":"articles","recordId":"record-1","role":"reference","order":0}`
	for _, id := range []string{"legacy-1", "legacy-2"} {
		if _, err := app.DB().NewQuery(`INSERT INTO vibetable_record_document_links (id, logical_id, payload_json) VALUES ({:id}, {:logical}, {:payload})`).
			Bind(dbx.Params{"id": id, "logical": id, "payload": fmt.Sprintf(payload, id)}).Execute(); err != nil {
			t.Fatal(err)
		}
	}
	assertState := func(wantIndex int) {
		t.Helper()
		var payloads []string
		if err := app.DB().NewQuery(`SELECT payload_json FROM vibetable_record_document_links ORDER BY logical_id`).Column(&payloads); err != nil {
			t.Fatal(err)
		}
		if want := []string{fmt.Sprintf(payload, "legacy-1"), fmt.Sprintf(payload, "legacy-2")}; !reflect.DeepEqual(payloads, want) {
			t.Fatalf("historical payloads changed: %v", payloads)
		}
		var found int
		err := app.DB().NewQuery(`SELECT COUNT(*) FROM sqlite_schema WHERE type='index' AND name={:name}`).
			Bind(dbx.Params{"name": recordDocumentLookupIndex}).Row(&found)
		if err != nil || found != wantIndex {
			t.Fatalf("index count = %d, want %d, err=%v", found, wantIndex, err)
		}
	}
	runner := core.NewMigrationsRunner(app, migrations)
	assertState(0)
	if applied, err := runner.Up(); err != nil || !reflect.DeepEqual(applied, []string{file}) {
		t.Fatalf("upgrade = %v %v", applied, err)
	}
	assertState(1)
	if applied, err := runner.Up(); err != nil || len(applied) != 0 {
		t.Fatalf("rerun = %v %v", applied, err)
	}
	assertState(1)
	if reverted, err := runner.Down(1); err != nil || !reflect.DeepEqual(reverted, []string{file}) {
		t.Fatalf("rollback = %v %v", reverted, err)
	}
	assertState(0)
}
