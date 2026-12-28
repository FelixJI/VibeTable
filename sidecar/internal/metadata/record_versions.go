package metadata

import (
	"context"
	"encoding/json"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/filehistory"
	"github.com/vibetable/vibetable/sidecar/internal/query"
)

// Pass the active document IDs and their effective revisions once. A missing
// document must remain visible as unavailable. Count uses, not distinct records
// or files: two roles for the same contract may require different evidence.
const recordPinsSQL = recordLinksSQL + `, effective AS MATERIALIZED (
	SELECT key AS document_id, value AS current_id FROM json_each({:effective})
), review AS (
	SELECT r, link_id FROM links LEFT JOIN effective ON doc = document_id
	WHERE pin IS NOT NULL AND pin IS NOT current_id AND r IN (SELECT record_id FROM matched)
), page AS (
	SELECT r, link_id FROM review ORDER BY r, link_id LIMIT {:rowLimit} OFFSET {:rowOffset}
)
SELECT 1 AS totals, (SELECT COUNT(*) FROM review) AS n,
	` + invalidRecordLinksSQL + ` AS invalid, '' AS record_id, '' AS link_id, '' AS payload
UNION ALL
SELECT 0, 0, 0, page.r, page.link_id, stored.payload_json
FROM page JOIN vibetable_record_document_links stored ON stored.logical_id = page.link_id
ORDER BY totals DESC, record_id, link_id`

type RecordPin struct {
	LinkID     string                    `json:"linkId"`
	RecordID   string                    `json:"recordId"`
	Title      *string                   `json:"title"`
	Summary    *string                   `json:"summary"`
	Role       string                    `json:"role"`
	DocumentID string                    `json:"documentId"`
	RevisionID string                    `json:"revisionId"`
	Versions   filehistory.PinComparison `json:"versions"`
}

type RecordPinPage struct {
	TableID          string      `json:"tableId"`
	Version          string      `json:"version"`
	TopologyRevision uint64      `json:"topologyRevision"`
	Offset           int         `json:"offset"`
	Total            int64       `json:"total"`
	Items            []RecordPin `json:"items"`
}

func (service *ContentService) ReadRecordPins(
	ctx context.Context, table string, input query.TableQuery, page RecordWindow, history *filehistory.Service,
) (RecordPinPage, error) {
	if !page.Valid() || history == nil {
		return RecordPinPage{}, linkReadError(ctx)
	}
	var result RecordPinPage
	comparisons, topology, err := history.ComparePins(ctx, func(effective map[string]string) ([]filehistory.RevisionPin, error) {
		encoded, err := json.Marshal(effective)
		if err != nil {
			return nil, err
		}
		err = service.store.app.RunInTransaction(func(tx core.App) error {
			var readErr error
			result, readErr = service.recordPins(ctx, tx, table, input, page, string(encoded))
			return readErr
		})
		if err != nil {
			return nil, linkReadError(ctx)
		}
		pins := make([]filehistory.RevisionPin, len(result.Items))
		for i, item := range result.Items {
			pins[i] = filehistory.RevisionPin{DocumentID: item.DocumentID, RevisionID: item.RevisionID}
		}
		return pins, nil
	})
	if err != nil {
		return RecordPinPage{}, err
	}
	result.TopologyRevision = topology
	for i, comparison := range comparisons {
		result.Items[i].Versions = comparison
	}
	return result, nil
}

func (service *ContentService) recordPins(
	ctx context.Context, tx core.App, table string, input query.TableQuery, page RecordWindow, effective string,
) (RecordPinPage, error) {
	plan, err := service.planRecordSelection(ctx, tx, table, input)
	if err != nil {
		return RecordPinPage{}, err
	}
	params := dbx.Params(plan.Params)
	params["table"], params["uuid"], params["effective"] = table, revisionPattern, effective
	params["rowLimit"], params["rowOffset"] = page.Limit, page.Offset
	var rows []struct {
		Totals   bool   `db:"totals"`
		Total    int64  `db:"n"`
		Invalid  bool   `db:"invalid"`
		RecordID string `db:"record_id"`
		LinkID   string `db:"link_id"`
		Payload  string `db:"payload"`
	}
	statement := "WITH matched(record_id) AS (" + plan.MatchedKeysSQL + recordPinsSQL
	if err := tx.DB().NewQuery(statement).WithContext(ctx).Bind(params).All(&rows); err != nil {
		return RecordPinPage{}, err
	}
	if len(rows) == 0 || !rows[0].Totals || rows[0].Invalid ||
		int64(len(rows)-1) != min(int64(page.Limit), max(0, rows[0].Total-int64(page.Offset))) {
		return RecordPinPage{}, linkReadError(ctx)
	}
	result := RecordPinPage{
		TableID: table, Version: plan.versionJSON, Offset: page.Offset,
		Total: rows[0].Total, Items: make([]RecordPin, 0, len(rows)-1),
	}
	ids := make([]string, 0, len(rows)-1)
	for _, row := range rows[1:] {
		payload, revision, err := canonicalPayload([]byte(row.Payload))
		if err != nil {
			return RecordPinPage{}, err
		}
		snapshot, err := linkSnapshot(Item{Payload: payload, Revision: revision})
		link := snapshot.Link
		if err != nil || link.RevisionId == nil || link.TableId != table || link.RecordId != row.RecordID || link.LinkId != row.LinkID {
			return RecordPinPage{}, linkReadError(ctx)
		}
		result.Items = append(result.Items, RecordPin{
			RecordID: link.RecordId, LinkID: link.LinkId, Role: link.Role,
			DocumentID: link.DocumentId, RevisionID: *link.RevisionId,
		})
		if len(ids) == 0 || ids[len(ids)-1] != row.RecordID {
			ids = append(ids, row.RecordID)
		}
	}
	labels, err := query.NewPort(tx, service.source).ReadRowLabels(ctx, table, ids, page.labels())
	if err != nil {
		return RecordPinPage{}, err
	}
	for i, item := range result.Items {
		label, ok := labels.ByID[item.RecordID]
		if !ok {
			return RecordPinPage{}, linkReadError(ctx)
		}
		result.Items[i].Title = referenceLabel(label.Title, query.RowLabelLimit)
		result.Items[i].Summary = referenceLabel(label.Summary, query.RowLabelLimit)
	}
	return result, ctx.Err()
}
