package migrations

import (
	"reflect"
	"testing"

	"github.com/pocketbase/pocketbase"
	"github.com/pocketbase/pocketbase/core"
)

func TestAmbiguousLinkIndexPreservesBothKeysAndLegacyLinks(t *testing.T) {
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
	const file = "2026122601_ambiguous_document_link_index.go"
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

	if _, err := app.DB().NewQuery(`INSERT INTO vibetable_record_document_links
		(id, logical_id, payload_json) VALUES
		('a','one','{"document_id":"old","documentId":"new"}'),
		('b','two','{"document_id":"old"}'),
		('c','three','{"documentId":"new"}')`).Execute(); err != nil {
		t.Fatal(err)
	}
	assertLinks := func(wantIndex int) {
		t.Helper()
		var found int
		if err := app.DB().NewQuery(`SELECT count(*) FROM sqlite_schema WHERE type='index'
			AND name='idx_record_document_links_ambiguous'`).Row(&found); err != nil || found != wantIndex {
			t.Fatalf("ambiguous index count %d, want %d: %v", found, wantIndex, err)
		}
		var rows []string
		if err := app.DB().NewQuery(`SELECT logical_id || ':' || payload_json
			FROM vibetable_record_document_links ORDER BY id`).Column(&rows); err != nil {
			t.Fatal(err)
		}
		want := []string{`one:{"document_id":"old","documentId":"new"}`, `two:{"document_id":"old"}`, `three:{"documentId":"new"}`}
		if !reflect.DeepEqual(rows, want) {
			t.Fatalf("changed stored links: %v", rows)
		}
	}
	assertLinks(0)
	runner := core.NewMigrationsRunner(app, upgrade)
	if got, err := runner.Up(); err != nil || !reflect.DeepEqual(got, []string{file}) {
		t.Fatalf("upgrade: %v %v", got, err)
	}
	assertLinks(1)
	if got, err := runner.Up(); err != nil || len(got) != 0 {
		t.Fatalf("repeat upgrade: %v %v", got, err)
	}
	assertLinks(1)
	if got, err := runner.Down(1); err != nil || !reflect.DeepEqual(got, []string{file}) {
		t.Fatalf("rollback: %v %v", got, err)
	}
	assertLinks(0)
}
