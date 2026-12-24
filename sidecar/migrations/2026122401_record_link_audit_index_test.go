package migrations

import (
	"reflect"
	"testing"

	"github.com/pocketbase/pocketbase"
	"github.com/pocketbase/pocketbase/core"
)

func TestRecordLinkAuditIndexPreservesExistingHistory(t *testing.T) {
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
	const file = "2026122401_record_link_audit_index.go"
	var legacy, upgrade core.MigrationsList
	for _, migration := range core.AppMigrations.Items() {
		if migration.File == file {
			upgrade.Register(migration.Up, migration.Down, migration.File)
			break
		}
		legacy.Register(migration.Up, migration.Down, migration.File)
	}
	if _, err := core.NewMigrationsRunner(app, legacy).Up(); err != nil {
		t.Fatal(err)
	}
	// One link change set with two events, plus an unrelated business change.
	if _, err := app.DB().NewQuery(`INSERT INTO vibetable_audit_events
		(id, change_set_id, sequence, table_id, record_id, data_revision, after_json)
		VALUES ('a', 'batch', 1, 'metadata:record_document_links', 'one', 1, '{"role":"source"}'),
		       ('b', 'batch', 2, 'metadata:record_document_links', 'two', 1, '{"role":"reference"}'),
		       ('c', 'other', 1, 'orders', 'sale', 5, '{"number":42}')`).Execute(); err != nil {
		t.Fatal(err)
	}
	assertHistory := func(indexes int) {
		t.Helper()
		var count int
		if err := app.DB().NewQuery(`SELECT count(*) FROM sqlite_schema WHERE type='index' AND name='idx_record_link_audit_revision'`).
			Row(&count); err != nil || count != indexes {
			t.Fatalf("index count = %d, want %d, error %v", count, indexes, err)
		}
		var payloads []string
		if err := app.DB().NewQuery(`SELECT after_json FROM vibetable_audit_events ORDER BY id`).Column(&payloads); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(payloads, []string{`{"role":"source"}`, `{"role":"reference"}`, `{"number":42}`}) {
			t.Fatalf("changed historical events: %v", payloads)
		}
	}
	assertHistory(0)
	runner := core.NewMigrationsRunner(app, upgrade)
	if got, err := runner.Up(); err != nil || !reflect.DeepEqual(got, []string{file}) {
		t.Fatalf("upgrade: %v %v", got, err)
	}
	assertHistory(1)
	if got, err := runner.Up(); err != nil || len(got) != 0 {
		t.Fatalf("repeat upgrade: %v %v", got, err)
	}
	assertHistory(1)
	if got, err := runner.Down(1); err != nil || !reflect.DeepEqual(got, []string{file}) {
		t.Fatalf("rollback: %v %v", got, err)
	}
	assertHistory(0)
}
