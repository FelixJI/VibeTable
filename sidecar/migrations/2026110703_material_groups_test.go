package migrations

import (
	"testing"

	"github.com/pocketbase/pocketbase"
	"github.com/pocketbase/pocketbase/core"
)

func TestMaterialGroupsMigrationStartsEmptyAndKeepsExistingLinks(t *testing.T) {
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
	const file = "2026110703_material_groups.go"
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
	if app.HasTable(materialGroupsCollection) {
		t.Fatal("material groups leaked into historical bootstrap")
	}
	if _, err := app.DB().NewQuery(`INSERT INTO vibetable_record_document_links (id,logical_id,payload_json)
		VALUES ('legacy','link-1','{"documentId":"22222222-2222-4222-8222-222222222222"}')`).Execute(); err != nil {
		t.Fatal(err)
	}
	runner := core.NewMigrationsRunner(app, upgrade)
	if applied, err := runner.Up(); err != nil || len(applied) != 1 || applied[0] != file {
		t.Fatalf("material group upgrade: %v %v", applied, err)
	}
	collection, err := app.FindCollectionByNameOrId(materialGroupsCollection)
	if err != nil {
		t.Fatal(err)
	}
	logical, ok := collection.Fields.GetByName("logical_id").(*core.TextField)
	payload, jsonField := collection.Fields.GetByName("payload_json").(*core.JSONField)
	if !ok || !logical.Required || logical.Max != 128 || !jsonField || !payload.Required || collection.GetIndex("uniq_vibetable_material_groups_logical_id") == "" {
		t.Fatal("missing material group schema or uniqueness constraint")
	}
	if applied, err := runner.Up(); err != nil || len(applied) != 0 {
		t.Fatalf("material group rerun: %v %v", applied, err)
	}
	if rows, err := app.FindAllRecords(collection); err != nil || len(rows) != 0 {
		t.Fatalf("upgrade inferred groups from existing links: %v %v", rows, err)
	}
	if _, err := runner.Down(1); err != nil || app.HasTable(materialGroupsCollection) {
		t.Fatalf("material group rollback: %v", err)
	}
	if link, err := app.FindRecordById(recordDocumentLinksCollection, "legacy"); err != nil || link.GetString("logical_id") != "link-1" {
		t.Fatalf("migration lost the existing link: %v %v", link, err)
	}
}
