package migrations

import (
	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

const recordDocumentLookupIndex = "idx_record_document_links_document"

func init() {
	m.Register(
		func(app core.App) error { return setRecordDocumentLookupIndex(app, true) },
		func(app core.App) error { return setRecordDocumentLookupIndex(app, false) },
	)
}

func setRecordDocumentLookupIndex(app core.App, enabled bool) error {
	collection, err := app.FindCollectionByNameOrId(recordDocumentLinksCollection)
	if err != nil {
		return err
	}
	if enabled {
		// Intentionally not unique: historical duplicates must be preserved.
		const columns = "(CASE WHEN json_valid(payload_json) THEN COALESCE(json_extract(payload_json, '$.documentId'), json_extract(payload_json, '$.document_id')) END), `logical_id`"
		collection.AddIndex(recordDocumentLookupIndex, false, columns, "")
	} else {
		collection.RemoveIndex(recordDocumentLookupIndex)
	}
	return app.Save(collection)
}
