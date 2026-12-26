package migrations

import (
	"github.com/pocketbase/pocketbase/core"
	m "github.com/pocketbase/pocketbase/migrations"
)

const recordLinkAuditIndex = "idx_record_link_audit_revision"

func init() {
	m.Register(
		func(app core.App) error { return setRecordLinkAuditIndex(app, true) },
		func(app core.App) error { return setRecordLinkAuditIndex(app, false) },
	)
}

func setRecordLinkAuditIndex(app core.App, enabled bool) error {
	events, err := app.FindCollectionByNameOrId("vibetable_audit_events")
	if err != nil {
		return err
	}
	if enabled {
		// The same change set can contain several link events. Cover the distinct
		// revision count without indexing unrelated business records.
		events.AddIndex(recordLinkAuditIndex, false, "`table_id`, `change_set_id`", "table_id = 'metadata:record_document_links'")
	} else {
		events.RemoveIndex(recordLinkAuditIndex)
	}
	return app.Save(events)
}
