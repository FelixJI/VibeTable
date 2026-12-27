package metadata

import (
	"context"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

// Join the complete predicate to direct uses inside SQLite. Only a totals
// row and distinct document IDs cross the driver, even if many records share
// the same material. Keep malformed keys visible to the validation query.
const recordDocumentsSQL = `), links AS (
	` + linkKeysSQL + `, ` + linkDocumentSQL + ` AS doc
	FROM vibetable_record_document_links
	WHERE json_extract(payload_json, '$.tableId') = {:table}
	   OR json_extract(payload_json, '$.table_id') = {:table}
), used AS (
	SELECT r, doc FROM links WHERE r IN (SELECT record_id FROM matched)
)
SELECT 1 AS totals, (SELECT COUNT(*) FROM matched) AS records,
	(SELECT COUNT(DISTINCT r) FROM used) AS linked,
	EXISTS(SELECT 1 FROM links WHERE invalid_keys OR r = '' OR doc IS NULL
		OR doc NOT GLOB {:uuid} OR (pin IS NOT NULL AND pin NOT GLOB {:uuid})) AS invalid,
	'' AS document_id
UNION ALL
SELECT DISTINCT 0, 0, 0, 0, doc FROM used`

func (service *ContentService) ReadRecordDocuments(
	ctx context.Context, table string, input query.TableQuery,
) (filehistory.DocumentReferences, error) {
	var result filehistory.DocumentReferences
	if err := ctx.Err(); err != nil {
		return result, err
	}
	err := service.store.app.RunInTransaction(func(tx core.App) error {
		descriptor, err := service.source.DescribeQueryTable(ctx, tx, table)
		if err != nil {
			return err
		}
		plan, err := query.Compile(descriptor, input)
		if err != nil {
			return err
		}
		params := dbx.Params(plan.Params)
		if plan.PendingSQL != "" {
			var pending bool
			if err := tx.DB().NewQuery(plan.PendingSQL).WithContext(ctx).Bind(params).Row(&pending); err != nil {
				return err
			}
			if pending {
				return linkReadError(ctx)
			}
		}
		result.Revision, err = currentMetadataRevision(ctx, tx, NamespaceRecordDocumentLinks)
		if err != nil {
			return err
		}
		result.RecordVersion = filehistory.RecordQueryVersion{
			Schema: descriptor.SchemaRevision, Data: descriptor.DataRevision, ClockPeriod: descriptor.ClockPeriod,
		}
		if len(plan.FilterRelations) > 0 {
			result.RelationVersions = make(map[string]filehistory.RecordQueryVersion, len(plan.FilterRelations))
			for id, target := range plan.FilterRelations {
				if id == "" || target.SchemaRevision == "" {
					return linkReadError(ctx)
				}
				result.RelationVersions[id] = filehistory.RecordQueryVersion{
					Schema: target.SchemaRevision, Data: target.DataRevision, ClockPeriod: target.ClockPeriod,
				}
			}
		}
		var rows []struct {
			Totals   bool   `db:"totals"`
			Records  int64  `db:"records"`
			Linked   int64  `db:"linked"`
			Invalid  bool   `db:"invalid"`
			Document string `db:"document_id"`
		}
		params["table"], params["uuid"] = table, revisionPattern
		statement := "WITH matched(record_id) AS (" + plan.MatchedKeysSQL + recordDocumentsSQL
		if err := tx.DB().NewQuery(statement).WithContext(ctx).Bind(params).All(&rows); err != nil {
			return err
		}
		result.Linked = make(map[string]bool, len(rows))
		for _, row := range rows {
			if row.Totals {
				if row.Invalid {
					return linkReadError(ctx)
				}
				result.Summary = &filehistory.RecordDocumentSummary{
					MatchedRecords: row.Records, LinkedRecords: row.Linked,
				}
			} else if contentDocumentID.MatchString(row.Document) {
				result.Linked[row.Document] = true
			} else {
				return linkReadError(ctx)
			}
		}
		if result.Summary == nil {
			return linkReadError(ctx)
		}
		result.Summary.DocumentCount = len(result.Linked)
		return ctx.Err()
	})
	if err != nil {
		return filehistory.DocumentReferences{}, linkReadError(ctx)
	}
	return result, nil
}
