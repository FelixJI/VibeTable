package migrations

import (
	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

const ambiguousLinkIndex = "idx_record_document_links_ambiguous"

func init() {
	m.Register(
		func(app core.App) error { return setAmbiguousLinkIndex(app, true) },
		func(app core.App) error { return setAmbiguousLinkIndex(app, false) },
	)
}

func setAmbiguousLinkIndex(app core.App, enabled bool) error {
	collection, err := app.FindCollectionByNameOrId(recordDocumentLinksCollection)
	if err != nil {
		return err
	}
	if enabled {
		// The original paging index prefers documentId. Index the other key
		// only for damaged rows, without selecting or rewriting either value.
		const bothKeys = `CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.documentId') IS NOT NULL AND json_type(payload_json, '$.document_id') IS NOT NULL END`
		collection.AddIndex(ambiguousLinkIndex, false, "json_extract(payload_json, '$.document_id')", bothKeys)
	} else {
		collection.RemoveIndex(ambiguousLinkIndex)
	}
	return app.Save(collection)
}
