package migrations

import (
	"database/sql"
	"errors"
	"fmt"

	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

const materialGroupsCollection = "vibetable_material_groups"

func init() {
	m.Register(func(app core.App) error {
		if _, err := app.FindCollectionByNameOrId(materialGroupsCollection); err == nil {
			return fmt.Errorf("internal collection %s already exists", materialGroupsCollection)
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		return app.Save(buildInternalCollection(internalCollection{
			name: materialGroupsCollection,
			fields: []internalField{
				{name: "logical_id", kind: "text", required: true, max: 128},
				{name: "payload_json", kind: "json", required: true},
			},
			unique: []string{"logical_id"},
		}))
	}, func(app core.App) error {
		collection, err := app.FindCollectionByNameOrId(materialGroupsCollection)
		if err != nil {
			return err
		}
		return app.Delete(collection)
	})
}
