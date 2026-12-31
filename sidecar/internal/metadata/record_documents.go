package metadata

import (
	"context"
	"encoding/json"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

// All projections use the same matching keys, archive policy and validity
// checks. Validate before applying any per-page or revision filters.
const recordLinksSQL = `), links AS (
	` + linkKeysSQL + `, ` + linkDocumentSQL + ` AS doc, logical_id AS link_id
	FROM vibetable_record_document_links
	WHERE json_extract(payload_json, '$.tableId') = {:table}
	   OR json_extract(payload_json, '$.table_id') = {:table}
)`

const invalidRecordLinksSQL = `EXISTS(SELECT 1 FROM links WHERE invalid_keys OR r = '' OR doc IS NULL
		OR doc NOT GLOB {:uuid} OR (pin IS NOT NULL AND pin NOT GLOB {:uuid}))`

const recordScopeSQL = recordLinksSQL + `, used AS (
	SELECT r, doc FROM links WHERE r IN (SELECT record_id FROM matched)
)
SELECT 1 AS totals, (SELECT COUNT(*) FROM matched) AS records,
	(SELECT COUNT(DISTINCT r) FROM used) AS linked,
	` + invalidRecordLinksSQL + ` AS invalid,
	'' AS item_id`

const unlinkedSQL = ` UNION ALL
SELECT 0, 0, 0, 0, record_id FROM (
    SELECT record_id FROM matched EXCEPT SELECT r FROM used
    ORDER BY 1 LIMIT {:rowLimit} OFFSET {:rowOffset}
)
ORDER BY totals DESC, item_id`

type recordSelectionVersion struct {
	Records filehistory.RecordQueryVersion            `json:"records"`
	Related map[string]filehistory.RecordQueryVersion `json:"related,omitempty"`
	Links   int64                                     `json:"links"`
}

type recordSelection struct {
	descriptor      query.TableDescriptor
	matched, linked int64
	ids             []string
	version         recordSelectionVersion
	versionJSON     string
}

type recordSelectionPlan struct {
	descriptor query.TableDescriptor
	query.CompiledQuery
	version     recordSelectionVersion
	versionJSON string
}

// Capture the same source, predicate dependencies and link revision for both
// projections and for a final version-only check before installing a row.
func (service *ContentService) planRecordSelection(
	ctx context.Context, tx core.App, table string, input query.TableQuery,
) (recordSelectionPlan, error) {
	var version recordSelectionVersion
	descriptor, err := service.source.DescribeQueryTable(ctx, tx, table)
	if err != nil {
		return recordSelectionPlan{}, err
	}
	if descriptor.SchemaRevision == "" {
		return recordSelectionPlan{}, linkReadError(ctx)
	}
	plan, err := query.Compile(descriptor, input)
	if err != nil {
		return recordSelectionPlan{}, err
	}
	params := dbx.Params(plan.Params)
	if plan.PendingSQL != "" {
		var pending bool
		if err := tx.DB().NewQuery(plan.PendingSQL).WithContext(ctx).Bind(params).Row(&pending); err != nil {
			return recordSelectionPlan{}, err
		}
		if pending {
			return recordSelectionPlan{}, linkReadError(ctx)
		}
	}
	version.Links, err = currentMetadataRevision(ctx, tx, NamespaceRecordDocumentLinks)
	if err != nil {
		return recordSelectionPlan{}, err
	}
	version.Records = filehistory.RecordQueryVersion{
		Schema: descriptor.SchemaRevision, Data: descriptor.DataRevision, ClockPeriod: descriptor.ClockPeriod,
	}
	if len(plan.FilterRelations) > 0 {
		version.Related = make(map[string]filehistory.RecordQueryVersion, len(plan.FilterRelations))
		for id, target := range plan.FilterRelations {
			if id == "" || target.SchemaRevision == "" {
				return recordSelectionPlan{}, linkReadError(ctx)
			}
			version.Related[id] = filehistory.RecordQueryVersion{
				Schema: target.SchemaRevision, Data: target.DataRevision, ClockPeriod: target.ClockPeriod,
			}
		}
	}

	observed, err := json.Marshal(version)
	if err != nil {
		return recordSelectionPlan{}, err
	}
	return recordSelectionPlan{descriptor: descriptor, CompiledQuery: plan, version: version, versionJSON: string(observed)}, ctx.Err()
}

// ReadRecordSelectionVersion never materializes matching keys, counts or labels.
func (service *ContentService) ReadRecordSelectionVersion(ctx context.Context, table string, input query.TableQuery) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	var version string
	err := service.store.app.RunInTransaction(func(tx core.App) error {
		plan, err := service.planRecordSelection(ctx, tx, table, input)
		if err != nil {
			return err
		}
		version = plan.versionJSON
		return ctx.Err()
	})
	if err != nil {
		return "", linkReadError(ctx)
	}
	return version, nil
}

// A nil page requests distinct documents. Otherwise only the requested
// slice of record keys without a direct use crosses the SQLite driver.
func (service *ContentService) selectRecords(
	ctx context.Context, tx core.App, table string, input query.TableQuery, page *RecordWindow,
) (recordSelection, error) {
	plan, err := service.planRecordSelection(ctx, tx, table, input)
	if err != nil {
		return recordSelection{}, err
	}
	params := dbx.Params(plan.Params)
	var rows []struct {
		Totals  bool   `db:"totals"`
		Records int64  `db:"records"`
		Linked  int64  `db:"linked"`
		Invalid bool   `db:"invalid"`
		ID      string `db:"item_id"`
	}
	params["table"], params["uuid"] = table, revisionPattern
	projection := " UNION ALL SELECT DISTINCT 0, 0, 0, 0, doc FROM used"
	if page != nil {
		projection = unlinkedSQL
		params["rowLimit"], params["rowOffset"] = page.Limit, page.Offset
	}
	statement := "WITH matched(record_id) AS (" + plan.MatchedKeysSQL + recordScopeSQL + projection
	if err := tx.DB().NewQuery(statement).WithContext(ctx).Bind(params).All(&rows); err != nil {
		return recordSelection{}, err
	}
	result := recordSelection{descriptor: plan.descriptor, version: plan.version, versionJSON: plan.versionJSON}
	found := false
	for _, row := range rows {
		if row.Totals {
			if row.Invalid || row.Linked > row.Records {
				return recordSelection{}, linkReadError(ctx)
			}
			found = true
			result.matched, result.linked = row.Records, row.Linked
		} else {
			result.ids = append(result.ids, row.ID)
		}
	}
	if !found {
		return recordSelection{}, linkReadError(ctx)
	}
	return result, ctx.Err()
}

func (service *ContentService) ReadRecordDocuments(
	ctx context.Context, table string, input query.TableQuery,
) (filehistory.DocumentReferences, error) {
	var result filehistory.DocumentReferences
	if err := ctx.Err(); err != nil {
		return result, err
	}
	err := service.store.app.RunInTransaction(func(tx core.App) error {
		set, err := service.selectRecords(ctx, tx, table, input, nil)
		if err != nil {
			return err
		}
		result.Revision = set.version.Links
		result.RecordVersion = set.version.Records
		result.RelationVersions = set.version.Related
		result.Linked = make(map[string]bool, len(set.ids))
		for _, id := range set.ids {
			if !contentDocumentID.MatchString(id) {
				return linkReadError(ctx)
			}
			result.Linked[id] = true
		}
		result.Summary = &filehistory.RecordDocumentSummary{
			MatchedRecords: set.matched, LinkedRecords: set.linked, DocumentCount: len(result.Linked),
			Version: set.versionJSON,
		}
		return ctx.Err()
	})
	if err != nil {
		return filehistory.DocumentReferences{}, linkReadError(ctx)
	}
	return result, nil
}

type RecordWindow struct {
	Offset, Limit int
	LabelFields   []string
}

func (w RecordWindow) Valid() bool {
	if w.Offset < 0 || w.Offset > 1<<31-1 || w.Limit < 1 || w.Limit > 100 || len(w.LabelFields) > 2 {
		return false
	}
	for i, id := range w.LabelFields {
		if id == "" || i > 0 && w.LabelFields[i-1] == id {
			return false
		}
	}
	return true
}

// An empty field selection requests keys alone. Do not implicitly read a
// hidden title or summary field.
func (w RecordWindow) labels() *query.RowLabelFields {
	if len(w.LabelFields) == 0 {
		return nil
	}
	fields := &query.RowLabelFields{TitleID: w.LabelFields[0], ExcludeEditors: true}
	if len(w.LabelFields) == 2 {
		fields.SummaryID = w.LabelFields[1]
	}
	return fields
}

type UnlinkedRecord struct {
	RecordID string  `json:"recordId"`
	Title    *string `json:"title"`
	Summary  *string `json:"summary"`
}

type UnlinkedRecords struct {
	TableID        string           `json:"tableId"`
	Offset         int              `json:"offset"`
	MatchedRecords int64            `json:"matchedRecords"`
	LinkedRecords  int64            `json:"linkedRecords"`
	Version        string           `json:"version"`
	Items          []UnlinkedRecord `json:"items"`
}

func (service *ContentService) ReadUnlinkedRecords(
	ctx context.Context, table string, input query.TableQuery, page RecordWindow,
) (UnlinkedRecords, error) {
	if err := ctx.Err(); err != nil {
		return UnlinkedRecords{}, err
	}
	if !page.Valid() {
		return UnlinkedRecords{}, linkReadError(ctx)
	}
	var result UnlinkedRecords
	err := service.store.app.RunInTransaction(func(tx core.App) error {
		set, err := service.selectRecords(ctx, tx, table, input, &page)
		if err != nil {
			return err
		}
		outstanding := set.matched - set.linked - int64(page.Offset)
		if int64(len(set.ids)) != min(int64(page.Limit), max(0, outstanding)) {
			return linkReadError(ctx)
		}
		labels, err := query.NewPort(tx, service.source).ReadRowLabels(ctx, table, set.ids, page.labels())
		if err != nil {
			return err
		}
		result = UnlinkedRecords{
			TableID: table, Offset: page.Offset, MatchedRecords: set.matched, LinkedRecords: set.linked,
			Version: set.versionJSON, Items: make([]UnlinkedRecord, 0, len(set.ids)),
		}
		for _, key := range set.ids {
			row, ok := labels.ByID[key]
			if !ok || key == "" {
				return linkReadError(ctx)
			}
			result.Items = append(result.Items, UnlinkedRecord{
				RecordID: key, Title: referenceLabel(row.Title, query.RowLabelLimit), Summary: referenceLabel(row.Summary, query.RowLabelLimit),
			})
		}
		return ctx.Err()
	})
	if err != nil {
		return UnlinkedRecords{}, linkReadError(ctx)
	}
	return result, nil
}
