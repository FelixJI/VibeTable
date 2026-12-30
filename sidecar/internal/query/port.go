package query

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"
	pbtypes "github.com/pocketbase/pocketbase/tools/types"

	"github.com/vibetable/vibetable/sidecar/internal/autodateobs"
	"github.com/vibetable/vibetable/sidecar/internal/productrow"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

type SchemaSource interface {
	DescribeQueryTable(
		ctx context.Context,
		app core.App,
		tableID string,
	) (TableDescriptor, error)
}

// SelectionSchemaSource supplies both query execution metadata and the schema
// projection from the same app handle. Production adapters must derive both
// values from that handle rather than reopening an independent read.
type SelectionSchemaSource interface {
	DescribeSelectionTable(
		ctx context.Context,
		app core.App,
		tableID string,
	) (TableDescriptor, v2.SchemaSnapshot, error)
}

type Source interface {
	SchemaSource
	SelectionSchemaSource
}

type QueryPort interface {
	QueryPage(ctx context.Context, tableID string, input TableQuery) (Page, error)
	OpenCursor(ctx context.Context, tableID string, input TableQuery) (CursorWindow, error)
	FetchCursor(ctx context.Context, cursor string) (CursorWindow, error)
	ExecuteViewQuery(ctx context.Context, tableID string, input ViewQuery) (ViewResult, error)
	ReadRows(ctx context.Context, tableID string, rowIDs []string) ([]map[string]any, error)
	Aggregate(ctx context.Context, tableID string, input AggregateQuery) (AggregateResult, error)
	ValidateSnapshot(
		ctx context.Context,
		snapshot QuerySnapshot,
		currentQuery *TableQuery,
	) (SnapshotValidation, error)
}

type SelectionPort interface {
	OpenSelectionProjection(
		ctx context.Context,
		tableID string,
		input TableQuery,
	) (SelectionProjection, error)
}

type cursorEnvelope struct {
	Version  int           `json:"version"`
	Snapshot QuerySnapshot `json:"snapshot"`
	After    []any         `json:"after"`
	AnchorID string        `json:"anchorId,omitempty"`
	PageSize int           `json:"pageSize"`
	Digest   string        `json:"digest"`
}

const (
	maxCursorBytes       = 64 << 10
	defaultViewGroupRows = 100
	maxViewGroupRows     = 5000
)

type Port struct {
	app            core.App
	source         Source
	projectionFits func(CursorWindow) (bool, error)
}

func NewPort(app core.App, source Source) *Port {
	return &Port{app: app, source: source}
}

// NewProjectedPort is for consumers that serialize their own page instead of
// a Product CursorWindow. Only the complete-page fallback uses their wire size.
func NewProjectedPort(app core.App, source Source, fits func(CursorWindow) (bool, error)) *Port {
	return &Port{app: app, source: source, projectionFits: fits}
}

func (port *Port) OpenCursor(
	ctx context.Context,
	tableID string,
	input TableQuery,
) (CursorWindow, error) {
	if input.Offset != 0 {
		return CursorWindow{}, productError(
			"query.cursor.invalid", "offset", "cursor queries cannot use offset", nil,
		)
	}
	normalized, err := Normalize(input)
	if err != nil {
		return CursorWindow{}, err
	}
	return port.cursorWindow(ctx, tableID, normalized, nil)
}

// OpenSelectionProjection returns the complete table-selection projection
// from one authoritative read transaction. A concurrent schema write may
// commit before or after this transaction, but cannot split its schema and
// cursor revisions.
func (port *Port) OpenSelectionProjection(
	ctx context.Context,
	tableID string,
	input TableQuery,
) (SelectionProjection, error) {
	if input.Offset != 0 {
		return SelectionProjection{}, productError(
			"query.cursor.invalid", "offset", "cursor queries cannot use offset", nil,
		)
	}
	normalized, err := Normalize(input)
	if err != nil {
		return SelectionProjection{}, err
	}
	if err := port.validateConfigured(); err != nil {
		return SelectionProjection{}, err
	}
	if err := ctx.Err(); err != nil {
		return SelectionProjection{}, err
	}
	var result SelectionProjection
	err = port.app.RunInTransaction(func(txApp core.App) error {
		descriptor, schema, describeErr := port.source.DescribeSelectionTable(
			ctx, txApp, tableID,
		)
		if describeErr != nil {
			return port.mapDescribeError(describeErr)
		}
		if schema.TableID != descriptor.TableID ||
			schema.SchemaRevision != descriptor.SchemaRevision ||
			schema.DataRevision != descriptor.DataRevision {
			return productError(
				"query.schema.failed", "table",
				"selection schema revisions do not match query metadata", nil,
			)
		}
		window, windowErr := port.cursorWindowInTransaction(
			ctx, txApp, descriptor, normalized, nil, &schema,
		)
		if windowErr != nil {
			return windowErr
		}
		result = SelectionProjection{SchemaSnapshot: schema, CursorWindow: window}
		return nil
	})
	if err != nil {
		return SelectionProjection{}, operationError(err)
	}
	return result, nil
}

func (port *Port) FetchCursor(ctx context.Context, cursor string) (CursorWindow, error) {
	envelope, err := decodeCursor(cursor)
	if err != nil {
		return CursorWindow{}, err
	}
	if err := port.validateSnapshotSignature(envelope.Snapshot); err != nil {
		return CursorWindow{}, err
	}
	return port.cursorWindow(
		ctx,
		envelope.Snapshot.Table,
		envelope.Snapshot.NormalizedQuery,
		&envelope,
	)
}

func (port *Port) cursorWindow(
	ctx context.Context,
	tableID string,
	normalized TableQuery,
	prior *cursorEnvelope,
) (CursorWindow, error) {
	if err := port.validateConfigured(); err != nil {
		return CursorWindow{}, err
	}
	if err := ctx.Err(); err != nil {
		return CursorWindow{}, err
	}
	var result CursorWindow
	err := port.app.RunInTransaction(func(txApp core.App) error {
		descriptor, err := port.describe(ctx, txApp, tableID)
		if err != nil {
			return err
		}
		result, err = port.cursorWindowInTransaction(
			ctx, txApp, descriptor, normalized, prior, nil,
		)
		return err
	})
	if err != nil {
		return CursorWindow{}, operationError(err)
	}
	return result, nil
}

// Aim for 3 MiB of schema and projected rows in the 4 MiB Product
// response. The rest covers schema defaults, snapshot, cursor and envelope.
// Count escaped JSON after label and row-guard projection. A single row
// cannot be split: always make progress and let the transport enforce its
// hard limit if that row itself cannot be returned.
func cursorRowCount(rows []map[string]any, schema *v2.SchemaSnapshot) (int, error) {
	if len(rows) < 2 {
		return len(rows), nil
	}
	remaining := 3 << 20
	if schema != nil {
		raw, err := json.Marshal(schema)
		if err != nil {
			return 0, err
		}
		remaining -= len(raw) + 1
	}
	n, err := rowsWithinBytes(rows, remaining)
	return max(n, 1), err
}

// Stop counting as soon as the budget is exhausted, even for a very large table.
func rowsWithinBytes(rows []map[string]any, remaining int) (int, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	for i, row := range rows {
		buffer.Reset()
		if err := encoder.Encode(row); err != nil {
			return 0, err
		}
		// The encoder's newline accounts for the separator between rows.
		remaining -= buffer.Len()
		if remaining < 0 {
			return i, nil
		}
	}
	return len(rows), nil
}

// A complete page may fit without a cursor, even though its filter snapshot
// cannot travel in one. Measure the result with its metadata before using
// the reserved space. Product RPC still checks the final envelope.
func completeWindowFits(window CursorWindow, schema *v2.SchemaSnapshot) (bool, error) {
	rows := window.Rows
	window.Rows = []map[string]any{}
	var metadata any = window
	if schema != nil {
		metadata = SelectionProjection{SchemaSnapshot: *schema, CursorWindow: window}
	}
	raw, err := json.Marshal(metadata)
	if err != nil {
		return false, err
	}
	// The last row has no comma. The empty array already includes both brackets.
	n, err := rowsWithinBytes(rows, (4<<20)-len(raw)+1)
	return n == len(rows), err
}

func (port *Port) cursorWindowInTransaction(
	ctx context.Context,
	app core.App,
	descriptor TableDescriptor,
	normalized TableQuery,
	prior *cursorEnvelope,
	schema *v2.SchemaSnapshot,
) (CursorWindow, error) {
	var after []any
	if prior != nil {
		expected := prior.Snapshot
		if descriptor.DatabaseID != expected.DatabaseID ||
			descriptor.SchemaRevision != expected.SchemaRevision ||
			descriptor.DataRevision != expected.DataRevision ||
			descriptor.ClockPeriod != expected.ClockPeriod {
			return CursorWindow{}, productError(
				"query.cursor_stale", "cursor",
				"cursor revisions no longer match the authoritative table", nil,
			)
		}
		after = prior.After
		if prior.AnchorID != "" {
			// The revision check and the anchor read must share this transaction.
			anchor, err := compileTableQuery(descriptor, normalized, &cursorPage{anchorID: prior.AnchorID})
			if err != nil {
				return CursorWindow{}, err
			}
			rows, err := queryDynamicRows(app.DB().NewQuery(anchor.SQL).WithContext(ctx).Bind(dbx.Params(anchor.Params)))
			if err != nil {
				return CursorWindow{}, operationError(err)
			}
			if len(rows) != 1 {
				return CursorWindow{}, productError("query.cursor_stale", "cursor", "cursor row is no longer available", nil)
			}
			after = make([]any, len(anchor.Fields))
			for i, field := range anchor.Fields {
				after[i] = rows[0][field]
			}
		}
	}
	plan, err := CompileKeyset(descriptor, normalized, after, normalized.Limit+1)
	if err != nil {
		return CursorWindow{}, err
	}
	rows, err := port.queryRows(ctx, app, plan.SQL, plan.Params, descriptor)
	if err != nil {
		return CursorWindow{}, operationError(err)
	}
	// A short page still needs a cursor from its last delivered row, with
	// the original sort order, requested limit and revision-bound snapshot.
	count, err := cursorRowCount(rows[:min(len(rows), normalized.Limit)], schema)
	if err != nil {
		return CursorWindow{}, operationError(err)
	}
	filteredRows, totalRows, err := pageCounts(ctx, app, plan)
	if err != nil {
		return CursorWindow{}, operationError(err)
	}
	snapshot := QuerySnapshot{}
	if prior == nil {
		snapshot, err = port.buildSnapshot(descriptor, normalized)
		if err != nil {
			return CursorWindow{}, err
		}
	} else {
		snapshot = prior.Snapshot
	}
	window := CursorWindow{
		Rows: rows, FilteredRows: filteredRows, TotalRows: totalRows, Snapshot: snapshot,
	}
	if count == len(rows) {
		return window, nil
	}
	lastID, ok := rows[count-1][descriptor.PrimaryKey].(string)
	if !ok || lastID == "" {
		return CursorWindow{}, productError("query.cursor.invalid", "rows", "cursor row has no primary key", nil)
	}
	envelope := cursorEnvelope{Version: 1, Snapshot: snapshot, PageSize: normalized.Limit}
	if len(normalized.Sorts) == 0 {
		envelope.After = []any{lastID}
	} else {
		// Bind only the last delivered row. Even short sort values can
		// differ from the cell projection, and long ones can exceed 64 KiB.
		envelope.AnchorID = lastID
	}
	encoded, err := encodeCursor(envelope)
	if errors.Is(err, errCursorTooLarge) && len(rows) <= normalized.Limit {
		// The limit+1 probe proved there is no subsequent page.
		var fits bool
		var sizeErr error
		if schema == nil && port.projectionFits != nil {
			fits, sizeErr = port.projectionFits(window)
		} else {
			fits, sizeErr = completeWindowFits(window, schema)
		}
		if sizeErr != nil {
			return CursorWindow{}, operationError(sizeErr)
		}
		if fits {
			return window, nil
		}
	}
	if err != nil {
		return CursorWindow{}, err
	}
	window.Rows = rows[:count]
	window.NextCursor = &encoded
	window.HasMore = true
	return window, nil
}

var errCursorTooLarge = productError("query.cursor.invalid", "cursor", "query exceeds the cursor size limit", nil)

func encodeCursor(envelope cursorEnvelope) (string, error) {
	envelope.Digest = ""
	raw, err := json.Marshal(envelope)
	if err != nil {
		return "", productError("query.cursor.invalid", "cursor", "cursor could not be encoded", nil)
	}
	if len(raw)+hex.EncodedLen(sha256.Size) > maxCursorBytes {
		return "", errCursorTooLarge
	}
	sum := sha256.Sum256(raw)
	envelope.Digest = hex.EncodeToString(sum[:])
	raw, err = json.Marshal(envelope)
	if err != nil {
		return "", productError("query.cursor.invalid", "cursor", "cursor could not be encoded", nil)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func decodeCursor(value string) (cursorEnvelope, error) {
	raw, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil || len(raw) > maxCursorBytes {
		return cursorEnvelope{}, productError("query.cursor.invalid", "cursor", "cursor is invalid", nil)
	}
	var envelope cursorEnvelope
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	decoder.UseNumber()
	if err := decoder.Decode(&envelope); err != nil || envelope.Version != 1 ||
		envelope.PageSize < 1 || envelope.PageSize > 500 ||
		(envelope.AnchorID == "") == (len(envelope.After) == 0) {
		return cursorEnvelope{}, productError("query.cursor.invalid", "cursor", "cursor is invalid", nil)
	}
	provided := envelope.Digest
	envelope.Digest = ""
	canonical, err := json.Marshal(envelope)
	if err != nil {
		return cursorEnvelope{}, productError("query.cursor.invalid", "cursor", "cursor is invalid", nil)
	}
	sum := sha256.Sum256(canonical)
	if provided != hex.EncodeToString(sum[:]) {
		return cursorEnvelope{}, productError("query.cursor.invalid", "cursor", "cursor integrity check failed", nil)
	}
	envelope.Digest = provided
	envelope.Snapshot.NormalizedQuery.Limit = envelope.PageSize
	return envelope, nil
}

func (port *Port) QueryPage(
	ctx context.Context,
	tableID string,
	input TableQuery,
) (Page, error) {
	if err := port.validateConfigured(); err != nil {
		return Page{}, err
	}
	if err := ctx.Err(); err != nil {
		return Page{}, err
	}
	var result Page
	err := port.app.RunInTransaction(func(txApp core.App) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		descriptor, err := port.describe(ctx, txApp, tableID)
		if err != nil {
			return err
		}
		normalized, err := Normalize(input)
		if err != nil {
			return err
		}
		result, err = port.executePage(ctx, txApp, descriptor, normalized)
		return err
	})
	if err != nil {
		return Page{}, operationError(err)
	}
	return result, nil
}

func (port *Port) ExecuteViewQuery(
	ctx context.Context,
	tableID string,
	input ViewQuery,
) (ViewResult, error) {
	if err := port.validateConfigured(); err != nil {
		return ViewResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return ViewResult{}, err
	}
	normalized, err := Normalize(input.Query)
	if err != nil {
		return ViewResult{}, err
	}
	if input.GroupOffset < 0 {
		return ViewResult{}, productError(
			"view.group.invalid_page", "groupOffset", "groupOffset cannot be negative", nil,
		)
	}
	if input.GroupLimit == 0 {
		input.GroupLimit = defaultViewGroupRows
	}
	if input.GroupLimit < 1 || input.GroupLimit > maxViewGroupRows {
		return ViewResult{}, productError(
			"view.group.invalid_page", "groupLimit", "groupLimit must be between 1 and 5000", nil,
		)
	}
	var result ViewResult
	err = port.app.RunInTransaction(func(txApp core.App) error {
		descriptor, err := port.describe(ctx, txApp, tableID)
		if err != nil {
			return err
		}
		page, err := port.executePage(ctx, txApp, descriptor, normalized)
		if err != nil {
			return err
		}
		if len(input.Groups) == 0 && len(input.Summaries) == 0 {
			result = ViewResult{
				Page: page, GroupRows: []GroupRow{},
				GroupOffset: input.GroupOffset, GroupLimit: input.GroupLimit,
			}
			return nil
		}
		plan, err := compileViewGroups(
			descriptor,
			normalized,
			input.Groups,
			input.Summaries,
			input.GroupOffset,
			input.GroupLimit+1,
		)
		if err != nil {
			return err
		}
		rows, err := queryDynamicRows(
			txApp.DB().NewQuery(plan.sql).WithContext(ctx).Bind(dbx.Params(plan.params)),
		)
		if err != nil {
			return operationError(err)
		}
		hasMore := len(rows) > input.GroupLimit
		if hasMore {
			rows = rows[:input.GroupLimit]
		}
		groupRows, err := decodeViewGroupRows(rows, plan)
		if err != nil {
			return err
		}
		result = ViewResult{
			Page: page, GroupRows: groupRows,
			GroupOffset: input.GroupOffset, GroupLimit: input.GroupLimit,
			HasMoreGroups: hasMore,
		}
		return nil
	})
	if err != nil {
		return ViewResult{}, operationError(err)
	}
	return result, nil
}

func pageCounts(ctx context.Context, app core.App, plan CompiledQuery) (int64, int64, error) {
	count := func(statement string) (int64, error) {
		var rows int64
		err := app.DB().NewQuery(statement).WithContext(ctx).Bind(dbx.Params(plan.Params)).Row(&rows)
		return rows, err
	}
	filtered, err := count(plan.CountSQL)
	if err != nil || plan.CountSQL == plan.TotalSQL {
		return filtered, filtered, err
	}
	total, err := count(plan.TotalSQL)
	return filtered, total, err
}

func (port *Port) executePage(
	ctx context.Context,
	app core.App,
	descriptor TableDescriptor,
	normalized TableQuery,
) (Page, error) {
	plan, err := Compile(descriptor, normalized)
	if err != nil {
		return Page{}, err
	}
	rows, err := port.queryRows(ctx, app, plan.SQL, plan.Params, descriptor)
	if err != nil {
		return Page{}, operationError(err)
	}
	filteredRows, totalRows, err := pageCounts(ctx, app, plan)
	if err != nil {
		return Page{}, operationError(err)
	}
	var pending bool
	if plan.PendingSQL != "" {
		if err := app.DB().NewQuery(plan.PendingSQL).WithContext(ctx).Bind(dbx.Params(plan.Params)).Row(&pending); err != nil {
			return Page{}, operationError(err)
		}
	}
	snapshot, err := port.buildSnapshot(descriptor, normalized)
	if err != nil {
		return Page{}, err
	}
	return Page{
		Rows: rows, Offset: normalized.Offset, Limit: normalized.Limit, ComputedPending: pending,
		FilteredRows: filteredRows, TotalRows: totalRows,
		Snapshot: snapshot,
	}, nil
}

func decodeViewGroupRows(
	rows []map[string]any,
	plan compiledViewGroups,
) ([]GroupRow, error) {
	result := make([]GroupRow, 0, len(rows))
	for _, row := range rows {
		key := make([]any, len(plan.groupFields))
		for index, descriptor := range plan.groupFields {
			value := row[fmt.Sprintf("group_%d", index)]
			if plan.groupBuckets[index] == GroupBucketValue {
				value = decodeFieldValue(value, descriptor)
			}
			key[index] = value
		}
		count, ok := integerResult(row["row_count"])
		if !ok {
			return nil, productError(
				"query.storage.failed", "groupRows.count", "group count is invalid", nil,
			)
		}
		summaries := make([]any, plan.summaryCount)
		for index := range summaries {
			summaries[index] = row[fmt.Sprintf("summary_%d", index)]
		}
		groupRow := GroupRow{Key: key, Count: count, Summaries: summaries}
		if len(plan.groupFields) == 2 {
			parentCount, ok := integerResult(row["parent_row_count"])
			if !ok {
				return nil, productError(
					"query.storage.failed", "groupRows.parentCount",
					"parent group count is invalid", nil,
				)
			}
			groupRow.ParentCount = &parentCount
			groupRow.ParentSummaries = make([]any, plan.summaryCount)
			for index := range groupRow.ParentSummaries {
				groupRow.ParentSummaries[index] = row[fmt.Sprintf("parent_summary_%d", index)]
			}
		}
		result = append(result, groupRow)
	}
	return result, nil
}

func integerResult(value any) (int64, bool) {
	switch typed := value.(type) {
	case int64:
		return typed, true
	case int:
		return int64(typed), true
	case float64:
		return int64(typed), typed == float64(int64(typed))
	case json.Number:
		parsed, err := typed.Int64()
		return parsed, err == nil
	default:
		return 0, false
	}
}

// MaxRowsPerRead is the maximum number of row IDs accepted by ReadRows.
const MaxRowsPerRead = maxInValues

func (port *Port) ReadRows(
	ctx context.Context,
	tableID string,
	rowIDs []string,
) ([]map[string]any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(rowIDs) == 0 {
		return []map[string]any{}, nil
	}
	if len(rowIDs) > MaxRowsPerRead {
		return nil, productError("query.rows.limit", "rowIds", "at most 200 row ids are allowed", nil)
	}
	descriptor, err := port.describe(ctx, port.app, tableID)
	if err != nil {
		return nil, err
	}
	primaryKey := descriptor.PrimaryKey
	values := make([]any, len(rowIDs))
	for index := range rowIDs {
		values[index] = rowIDs[index]
	}
	page, err := port.QueryPage(ctx, tableID, TableQuery{
		Filters: []FilterExpression{{
			Field: primaryKey, Operator: OperatorIn, Value: values, Logic: LogicAnd,
		}},
		Limit: len(values),
	})
	if err != nil {
		return nil, err
	}
	byID := make(map[string]map[string]any, len(page.Rows))
	for _, row := range page.Rows {
		byID[fmt.Sprint(row[primaryKey])] = row
	}
	result := make([]map[string]any, 0, len(rowIDs))
	for _, id := range rowIDs {
		if row, ok := byID[id]; ok {
			result = append(result, row)
		}
	}
	return result, nil
}

// ExistingRowIDs reads only primary keys, respecting the same archive policy as
// ReadRows. Callers can batch checks using their transaction's app handle.
func (port *Port) ExistingRowIDs(ctx context.Context, tableID string, rowIDs []string) (map[string]bool, error) {
	labels, err := port.ReadRowLabels(ctx, tableID, rowIDs, nil)
	if err != nil {
		return nil, err
	}
	found := make(map[string]bool, len(labels.ByID))
	for id := range labels.ByID {
		found[id] = true
	}
	return found, nil
}

// RowLabelProjection describes the only fields eligible for a reference preview.
// An empty field means no label is available. The primary key is always authoritative.
type RowLabelProjection struct {
	TableName              string
	Title, Summary, Detail v2.FieldDefinition
}

type RowLabelFields struct {
	TitleID, SummaryID, DetailID string
	// Automatic labels from grid columns must not project rich text bodies.
	ExcludeEditors bool
}

const RowLabelLimit = 160

type RowLabel struct {
	Title, Summary, Detail string
}

type RowLabels struct {
	TableName       string
	DetailFieldName string
	ByID            map[string]RowLabel
}

// ReadRowLabels reads labels and availability in the caller's transaction. nil
// fields requests a keys-only check, without reading any display metadata.
func (port *Port) ReadRowLabels(ctx context.Context, tableID string, rowIDs []string, fields *RowLabelFields) (RowLabels, error) {
	if err := port.validateConfigured(); err != nil {
		return RowLabels{}, err
	}
	if err := ctx.Err(); err != nil {
		return RowLabels{}, err
	}
	if len(rowIDs) == 0 {
		return RowLabels{ByID: map[string]RowLabel{}}, nil
	}
	if len(rowIDs) > maxInValues {
		return RowLabels{}, productError("query.rows.limit", "rowIds", "at most 200 row ids are allowed", nil)
	}
	var descriptor TableDescriptor
	var labels RowLabelProjection
	var err error
	if source, ok := port.source.(interface {
		DescribeRowLabels(context.Context, core.App, string, RowLabelFields) (TableDescriptor, RowLabelProjection, error)
	}); fields != nil && ok {
		descriptor, labels, err = source.DescribeRowLabels(ctx, port.app, tableID, *fields)
	} else if source, ok := port.source.(interface {
		DescribeProjectionTable(context.Context, core.App, string, []string) (TableDescriptor, v2.SchemaSnapshot, error)
	}); ok {
		descriptor, _, err = source.DescribeProjectionTable(ctx, port.app, tableID, nil)
	} else {
		descriptor, err = port.describe(ctx, port.app, tableID)
	}
	if err != nil {
		return RowLabels{}, port.mapDescribeError(err)
	}
	primaryKey := descriptor.PrimaryKey
	descriptor.ProjectionFields = []string{primaryKey}
	presence := descriptor.PresenceFields
	descriptor.PresenceFields = map[string]string{}
	columns := []string{quote(primaryKey)}
	for _, field := range []v2.FieldDefinition{labels.Title, labels.Summary, labels.Detail} {
		name := field.Identity.PhysicalName
		if name == "" || slices.Contains(descriptor.ProjectionFields, name) {
			continue
		}
		descriptor.ProjectionFields = append(descriptor.ProjectionFields, name)
		column := quote(name)
		// Bound long editor values before materializing a page in the driver.
		if descriptor.Fields[name].Type == FieldTypeText && field.Select == nil {
			column = fmt.Sprintf("substr(%s, 1, %d) AS %s", column, RowLabelLimit+1, column)
		}
		columns = append(columns, column)
		if flag := presence[name]; flag != "" {
			descriptor.PresenceFields[name] = flag
			columns = append(columns, quote(presenceAlias(name)))
		}
	}
	values := make([]any, len(rowIDs))
	for i, id := range rowIDs {
		values[i] = id
	}
	compiled, err := Compile(descriptor, TableQuery{
		Filters: []FilterExpression{{Field: primaryKey, Operator: OperatorIn, Value: values, Logic: LogicAnd}},
		Limit:   len(values),
	})
	if err != nil {
		return RowLabels{}, err
	}
	sql := compiled.SQL
	if len(columns) > 1 {
		sql = "SELECT " + strings.Join(columns, ", ") + " FROM (" + sql + ")"
	}
	rows, err := readQueryRows(ctx, port.app, sql, compiled.Params, descriptor)
	if err != nil {
		return RowLabels{}, err
	}
	result := RowLabels{TableName: labels.TableName, DetailFieldName: labels.Detail.DisplayName, ByID: make(map[string]RowLabel, len(rows))}
	for _, row := range rows {
		result.ByID[fmt.Sprint(row[primaryKey])] = RowLabel{
			Title:   labelValue(row, labels.Title),
			Summary: labelValue(row, labels.Summary),
			Detail:  labelValue(row, labels.Detail),
		}
	}
	return result, nil
}

func labelValue(row map[string]any, field v2.FieldDefinition) string {
	value, ok := relationLabelScalar(row[field.Identity.PhysicalName])
	if !ok {
		return ""
	}
	if field.Select != nil {
		for _, option := range field.Select.Options {
			if option.State == v2.OptionActive && option.OptionID == value {
				return option.Label
			}
		}
		return ""
	}
	return fmt.Sprint(value)
}

func (port *Port) Aggregate(
	ctx context.Context,
	tableID string,
	input AggregateQuery,
) (AggregateResult, error) {
	if err := port.validateConfigured(); err != nil {
		return AggregateResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return AggregateResult{}, err
	}
	var result AggregateResult
	err := port.app.RunInTransaction(func(txApp core.App) error {
		descriptor, err := port.describe(ctx, txApp, tableID)
		if err != nil {
			return err
		}
		sql, params, err := CompileAggregate(descriptor, input)
		if err != nil {
			return err
		}
		groupFields := make(map[string]FieldDescriptor, len(input.GroupBy))
		resolver := &compiler{descriptor: descriptor}
		for index, group := range input.GroupBy {
			resolved, err := resolver.resolve(
				group,
				fmt.Sprintf("groupBy[%d]", index),
			)
			if err != nil {
				return err
			}
			groupFields[group] = resolved.descriptor
		}
		rows, err := queryDynamicRows(
			txApp.DB().NewQuery(sql).WithContext(ctx).Bind(dbx.Params(params)))
		if err != nil {
			return operationError(err)
		}
		for _, row := range rows {
			for _, group := range input.GroupBy {
				if value, ok := row[group]; ok {
					row[group] = decodeFieldValue(value, groupFields[group])
				}
			}
		}
		result = AggregateResult{Rows: rows}
		return nil
	})
	if err != nil {
		return AggregateResult{}, operationError(err)
	}
	return result, nil
}

func (port *Port) ValidateSnapshot(
	ctx context.Context,
	snapshot QuerySnapshot,
	currentQuery *TableQuery,
) (SnapshotValidation, error) {
	if err := port.validateConfigured(); err != nil {
		return SnapshotValidation{}, err
	}
	if err := ctx.Err(); err != nil {
		return SnapshotValidation{}, err
	}
	if err := port.validateSnapshotSignature(snapshot); err != nil {
		return SnapshotValidation{}, err
	}
	descriptor, err := port.describe(ctx, port.app, snapshot.Table)
	if err != nil {
		return SnapshotValidation{}, err
	}
	result := SnapshotValidation{
		Valid: true, CurrentDataRevision: descriptor.DataRevision,
		CurrentSchemaRevision: descriptor.SchemaRevision,
	}
	if descriptor.DatabaseID != snapshot.DatabaseID || descriptor.ClockPeriod != snapshot.ClockPeriod {
		result.Valid, result.Reason = false, "query_changed"
		return result, nil
	}
	if currentQuery != nil {
		normalized, err := Normalize(*currentQuery)
		if err != nil {
			return SnapshotValidation{}, err
		}
		if !queriesEqual(snapshot.NormalizedQuery, normalized) {
			result.Valid, result.Reason = false, "query_changed"
			return result, nil
		}
	}
	if descriptor.SchemaRevision != snapshot.SchemaRevision {
		result.Valid, result.Reason = false, "schema_changed"
		return result, nil
	}
	if descriptor.DataRevision != snapshot.DataRevision {
		result.Valid, result.Reason = false, "application_write"
		return result, nil
	}
	return result, nil
}

func (port *Port) describe(
	ctx context.Context,
	app core.App,
	tableID string,
) (TableDescriptor, error) {
	if err := port.validateConfigured(); err != nil {
		return TableDescriptor{}, err
	}
	if err := ctx.Err(); err != nil {
		return TableDescriptor{}, err
	}
	descriptor, err := port.source.DescribeQueryTable(ctx, app, tableID)
	if err != nil {
		return TableDescriptor{}, port.mapDescribeError(err)
	}
	return descriptor, nil
}

func (port *Port) mapDescribeError(err error) error {
	if contextError(err) != nil {
		return contextError(err)
	}
	var productErr *ProductError
	if errors.As(err, &productErr) {
		return productErr
	}
	return productError(
		"query.schema.failed", "table", "query schema could not be loaded", nil)
}

func (port *Port) validateConfigured() error {
	if port.app == nil || port.source == nil {
		return productError("query.port.unconfigured", "", "query port is not configured", nil)
	}
	return nil
}

func (port *Port) queryRows(
	ctx context.Context,
	app core.App,
	sql string,
	params map[string]any,
	descriptor TableDescriptor,
) ([]map[string]any, error) {
	rows, err := readQueryRows(ctx, app, sql, params, descriptor)
	if err != nil {
		return nil, err
	}
	if err := projectRelationLabels(ctx, app, descriptor, rows); err != nil {
		return nil, err
	}
	if err := AttachRowDigests(ctx, app, descriptor, rows); err != nil {
		return nil, err
	}
	return rows, nil
}

// digestBatchRows bounds how many complete PocketBase records AttachRowDigests holds at
// once while hashing a page.
const digestBatchRows = 256

// AttachRowDigests is the single row-guard contract: it hashes the raw product
// values of each listed row server-side and never returns those values. Ports
// and bounded snapshot readers share it so every plugin read path produces the
// same opaque digest for the same stored row. It is all-or-nothing: rows only
// receive their digests once every row has been hashed, so a cancelled, missing
// or unencodable row never leaves a half guarded page behind. Complete records
// (unprojected fields included) exist only one bounded batch at a time: a batch
// is read, hashed into the side array and dropped before the next one loads, so
// a 4096-row page never accumulates 4096 full records beside its digests.
func AttachRowDigests(ctx context.Context, app core.App, descriptor TableDescriptor, rows []map[string]any) error {
	// Provider-neutral/query-compiler tests and virtual sources may not have a
	// PocketBase record collection: they carry neither a digest projector nor
	// digest fields and opt out. A product descriptor always carries its
	// projector, so a table with no business field still guards every row: the
	// digest covers an empty value set and data.query and snapshots serve the
	// same opaque guard for the same stored row.
	if descriptor.DigestProjector == nil && len(descriptor.DigestFields) == 0 {
		return nil
	}
	if len(rows) == 0 {
		return nil
	}
	collection, err := app.FindCollectionByNameOrId(descriptor.PhysicalName)
	if err != nil {
		return err
	}
	recordIDs := make([]string, len(rows))
	for index, row := range rows {
		recordIDs[index] = fmt.Sprint(row[descriptor.PrimaryKey])
		if recordIDs[index] == "" {
			return errors.New("query row omitted its primary key")
		}
	}
	// Hash into a side array first; the rows are published only as a complete set.
	digests := make([]any, len(rows))
	for start := 0; start < len(recordIDs); start += digestBatchRows {
		if err := ctx.Err(); err != nil {
			return err
		}
		end := min(start+digestBatchRows, len(recordIDs))
		// Complete PocketBase records (including Original) for the existing
		// digest contract, loaded once within this transaction and dropped at
		// the end of the loop iteration.
		batch, err := app.FindRecordsByIds(collection, recordIDs[start:end],
			func(statement *dbx.SelectQuery) error {
				statement.WithContext(ctx)
				return nil
			})
		if err != nil {
			return err
		}
		records := make(map[string]*core.Record, len(batch))
		for _, record := range batch {
			records[record.Id] = record
		}
		for index := start; index < end; index++ {
			if err := ctx.Err(); err != nil {
				return err
			}
			record := records[recordIDs[index]]
			if record == nil {
				return errors.New("query row record could not be read")
			}
			digest, err := rowDigest(descriptor, record)
			if err != nil {
				return err
			}
			digests[index] = digest
		}
	}
	for index, row := range rows {
		row[productrow.DigestField] = digests[index]
	}
	return nil
}

// rowDigest projects one stored record the way its descriptor's digest contract
// reads it (product values, presence flags and decoded field values) and
// returns the opaque digest; the raw values never leave this function.
func rowDigest(descriptor TableDescriptor, record *core.Record) (any, error) {
	var digestRow map[string]any
	if descriptor.DigestProjector != nil {
		digestRow = descriptor.DigestProjector(record)
	} else {
		digestRow = productrow.FromRecord(descriptor.DigestFields, record)
		for name, presence := range descriptor.PresenceFields {
			if !record.GetBool(presence) {
				digestRow[name] = nil
			}
		}
		for name, field := range descriptor.Fields {
			if value, exists := digestRow[name]; exists {
				digestRow[name] = decodeFieldValue(value, field)
			}
		}
	}
	return productrow.Digest(digestRow)
}

func truthyPresence(value any) bool {
	switch typed := value.(type) {
	case bool:
		return typed
	case int64:
		return typed != 0
	case float64:
		return typed != 0
	case []byte:
		return string(typed) == "1" || string(typed) == "true"
	case string:
		return typed == "1" || typed == "true"
	default:
		return false
	}
}

type rowsQuery interface {
	Rows() (*dbx.Rows, error)
}

func queryDynamicRows(query rowsQuery) ([]map[string]any, error) {
	rows, err := query.Rows()
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	result := make([]map[string]any, 0)
	for rows.Next() {
		values := make([]any, len(columns))
		pointers := make([]any, len(columns))
		for index := range values {
			pointers[index] = &values[index]
		}
		if err := rows.Scan(pointers...); err != nil {
			return nil, err
		}
		item := make(map[string]any, len(columns))
		for index, name := range columns {
			item[name] = values[index]
		}
		result = append(result, item)
	}
	return result, rows.Err()
}

func decodeValue(value any, fieldType FieldType) any {
	if value == nil {
		return nil
	}
	if fieldType == FieldTypeBool {
		switch raw := value.(type) {
		case int64:
			return raw != 0
		case bool:
			return raw
		}
	}
	if fieldType == FieldTypeJSON || fieldType == FieldTypeMultiRelation {
		var decoded any
		switch raw := value.(type) {
		case string:
			if json.Unmarshal([]byte(raw), &decoded) == nil {
				return decoded
			}
		case []byte:
			if json.Unmarshal(raw, &decoded) == nil {
				return decoded
			}
		}
	}
	return value
}

func decodeFieldValue(value any, field FieldDescriptor) any {
	if field.ComputedEnvelope {
		if !field.ComputedReady {
			return map[string]any{
				"state":      field.ComputedStatus,
				"value":      nil,
				"diagnostic": field.ComputedError,
			}
		}
		var decoded any
		switch typed := value.(type) {
		case string:
			if json.Unmarshal([]byte(typed), &decoded) == nil {
				value = decoded
			}
		case []byte:
			if json.Unmarshal(typed, &decoded) == nil {
				value = decoded
			}
		}
		if envelope, ok := value.(map[string]any); ok {
			if envelope["state"] == "ready" {
				if field.PreserveComputedEnvelope {
					return envelope
				}
				return envelope["value"]
			}
			return map[string]any{
				"state":      envelope["state"],
				"value":      nil,
				"diagnostic": envelope["diagnostic"],
			}
		}
		return map[string]any{
			"state": "updating", "value": nil,
			"diagnostic": map[string]any{
				"code":    "calculation.pending",
				"message": "computed value is waiting for recalculation",
				"details": map[string]any{},
			},
		}
	}
	if field.AutoDate && value != nil {
		var raw string
		switch typed := value.(type) {
		case string:
			raw = typed
		case []byte:
			raw = string(typed)
		}
		if raw != "" {
			parsed, err := time.Parse(pbtypes.DefaultDateLayout, raw)
			if err != nil {
				autodateobs.Increment(autodateobs.ReadParseFailed)
				return value
			}
			value = parsed.UTC().Format(time.RFC3339Nano)
		}
	}
	return decodeEnumValue(field.Enum, decodeValue(value, field.Type))
}

var snapshotIDPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

func (port *Port) buildSnapshot(
	descriptor TableDescriptor,
	normalized TableQuery,
) (QuerySnapshot, error) {
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return QuerySnapshot{}, productError(
			"query.snapshot.failed", "", "query snapshot could not be issued", nil)
	}
	snapshot := QuerySnapshot{
		ClockPeriod: descriptor.ClockPeriod, SnapshotID: hex.EncodeToString(nonce),
		DatabaseID:      descriptor.DatabaseID,
		Table:           descriptor.TableID,
		SchemaRevision:  descriptor.SchemaRevision,
		DataRevision:    descriptor.DataRevision,
		NormalizedQuery: normalized,
	}
	digest, err := snapshotDigest(snapshot)
	if err != nil {
		return QuerySnapshot{}, err
	}
	snapshot.Digest = digest
	return snapshot, nil
}

func snapshotDigest(snapshot QuerySnapshot) (string, error) {
	payload := struct {
		SnapshotID     string     `json:"snapshotId"`
		DatabaseID     string     `json:"databaseId"`
		Table          string     `json:"table"`
		SchemaRevision string     `json:"schemaRevision"`
		DataRevision   int64      `json:"dataRevision"`
		Query          TableQuery `json:"query"`
		ClockPeriod    string     `json:"clockPeriod,omitempty"`
	}{
		snapshot.SnapshotID,
		snapshot.DatabaseID,
		snapshot.Table,
		snapshot.SchemaRevision,
		snapshot.DataRevision,
		snapshot.NormalizedQuery,
		snapshot.ClockPeriod,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", productError(
			"query.snapshot.failed", "", "query snapshot could not be encoded", nil)
	}
	digest := sha256.Sum256(raw)
	return hex.EncodeToString(digest[:]), nil
}

func (port *Port) validateSnapshotSignature(snapshot QuerySnapshot) error {
	if !snapshotIDPattern.MatchString(snapshot.SnapshotID) {
		return productError(
			"query.snapshot.invalid", "snapshotId", "query snapshot id is invalid", nil)
	}
	provided, err := hex.DecodeString(snapshot.Digest)
	if err != nil || len(provided) != sha256.Size {
		return productError(
			"query.snapshot.invalid", "digest", "query snapshot digest is invalid", nil)
	}
	expected, err := snapshotDigest(snapshot)
	if err != nil {
		return err
	}
	expectedBytes, _ := hex.DecodeString(expected)
	if string(provided) != string(expectedBytes) {
		return productError(
			"query.snapshot.invalid", "digest", "query snapshot digest is invalid", nil)
	}
	return nil
}

func queriesEqual(left, right TableQuery) bool {
	leftRaw, _ := json.Marshal(left)
	rightRaw, _ := json.Marshal(right)
	return string(leftRaw) == string(rightRaw)
}

func storageError(err error) *ProductError {
	return productError(
		"query.storage.failed", "", "query storage operation failed", nil,
	)
}

func contextError(err error) error {
	switch {
	case errors.Is(err, context.Canceled):
		return context.Canceled
	case errors.Is(err, context.DeadlineExceeded):
		return context.DeadlineExceeded
	default:
		return nil
	}
}

func operationError(err error) error {
	if cancellation := contextError(err); cancellation != nil {
		return cancellation
	}
	var productErr *ProductError
	if errors.As(err, &productErr) {
		return productErr
	}
	return storageError(err)
}

func readQueryRows(ctx context.Context, app core.App, sql string, params map[string]any, descriptor TableDescriptor) ([]map[string]any, error) {
	rows, err := queryDynamicRows(
		app.DB().NewQuery(sql).WithContext(ctx).Bind(dbx.Params(params)))
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		for name, value := range row {
			field, ok := descriptor.Fields[name]
			if !ok {
				continue
			}
			// Files, selections and computed results also use FieldTypeJSON.
			// Only a real JSON column contains a user document to round-trip.
			if field.ExactJSON && value != nil {
				if _, tracked := descriptor.PresenceFields[name]; tracked && !truthyPresence(row[presenceAlias(name)]) {
					continue // The presence projection below owns the logical null.
				}
				var raw []byte
				switch stored := value.(type) {
				case string:
					raw = []byte(stored)
				case []byte:
					raw = stored
				default:
					continue // Native scalar returned by the provider.
				}
				var document any
				if !json.Valid(raw) || decodeStrictJSON(raw, &document) != nil {
					return nil, errors.New("invalid stored JSON document")
				}
				row[name] = document
				continue
			}
			row[name] = decodeFieldValue(value, field)
		}
		for name := range descriptor.PresenceFields {
			alias := presenceAlias(name)
			if !truthyPresence(row[alias]) {
				row[name] = nil
			}
			delete(row, alias)
		}
	}
	return rows, nil
}
