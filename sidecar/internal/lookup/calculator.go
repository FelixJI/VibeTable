package lookup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"

	"github.com/pocketbase/dbx"
	"github.com/pocketbase/pocketbase/core"

	"github.com/vibetable/vibetable/sidecar/internal/formula"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/productrow"
	"github.com/vibetable/vibetable/sidecar/internal/relatedcomputation"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

const (
	cellProvenancePageSize     = 100
	lookupTraversalBatch       = 256
	lookupMaterializationBytes = 32 << 20
)

type Calculator struct{}

func NewCalculator() *Calculator {
	return &Calculator{}
}

type ValueProvenance struct {
	Collection      string `json:"collection"`
	CollectionLabel string `json:"collectionLabel"`
	ItemID          string `json:"itemId"`
	RecordLabel     string `json:"recordLabel"`
	FieldID         string `json:"fieldId"`
	FieldLabel      string `json:"fieldLabel"`
	Value           any    `json:"value"`
}

type CellValue struct {
	State                string            `json:"state"`
	Value                any               `json:"value"`
	Provenance           []ValueProvenance `json:"provenance"`
	ProvenanceTotal      int               `json:"provenanceTotal"`
	ProvenanceTotalKnown bool              `json:"provenanceTotalKnown"`
	ProvenanceOffset     int               `json:"provenanceOffset"`
	ProvenanceLimit      int               `json:"provenanceLimit"`
	ProvenanceHasMore    bool              `json:"provenanceHasMore"`
	Diagnostic           *Diagnostic       `json:"diagnostic,omitempty"`
}

type Diagnostic struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	PathIndex *int   `json:"pathIndex,omitempty"`
}

func (calculator *Calculator) Calculate(
	ctx context.Context,
	app core.App,
	definition schemaexecution.Table,
	record *core.Record,
) (map[string]any, error) {
	ctx = withComputedSourceReads(ctx)
	var cells map[string]CellValue
	var err error
	if selected := formula.EvaluationFields(ctx); selected != nil {
		ids := map[string]bool{}
		var fieldToCalculate v2.FieldDefinition
		for _, field := range definition.Snapshot.Fields {
			if field.Lookup != nil && selected[field.Identity.FieldID] {
				ids[field.Identity.FieldID] = true
				fieldToCalculate = field
			}
		}
		if len(ids) == 0 {
			return map[string]any{}, nil
		}
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		cache, _ := ctx.Value(aggregateBatchKey{}).(*aggregateBatch)
		key, reuse := cache.key(definition, fieldToCalculate, record, len(ids))
		if reuse {
			if value, ok := cache.values[key]; ok {
				return map[string]any{fieldToCalculate.Identity.PhysicalName: value}, nil
			}
		}
		batch, batchErr := calculator.CalculateCellsBatch(ctx, app, definition, []*core.Record{record}, ids)
		err = batchErr
		cells = batch[record.Id]
		if cell, ok := cells[fieldToCalculate.Identity.PhysicalName]; reuse && ok && err == nil && cell.State == "ok" && len(cache.values) < 256 {
			cache.values[key] = cell.Value
		}
	} else {
		cells, err = calculator.calculateCells(ctx, app, definition, record)
	}
	if err != nil {
		return nil, err
	}
	result := make(map[string]any, len(cells))
	for physicalName, cell := range cells {
		result[physicalName] = cell.Value
	}
	return result, nil
}

func (calculator *Calculator) CalculateCells(
	ctx context.Context,
	app core.App,
	definition schemaexecution.Table,
	record *core.Record,
) (map[string]CellValue, error) {
	result, err := calculator.CalculateCellsBatch(ctx, app, definition, []*core.Record{record}, nil)
	if err != nil {
		return nil, err
	}
	return result[record.Id], nil
}

func (calculator *Calculator) calculateCells(
	ctx context.Context,
	app core.App,
	definition schemaexecution.Table,
	record *core.Record,
) (map[string]CellValue, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	result := map[string]CellValue{}
	var conditionFields []v2.FieldDefinition
	for _, field := range definition.Snapshot.Fields {
		if field.Lookup != nil && field.Lookup.Condition != nil {
			conditionFields = append(conditionFields, field)
		}
	}
	if len(conditionFields) > 0 {
		readBudget := materializationBudget{remainingBytes: lookupMaterializationBytes}
		valueBudget := materializationBudget{remainingBytes: lookupMaterializationBytes}
		cells, err := calculateConditionCells(ctx, app, definition, []*core.Record{record}, conditionFields, 0, cellProvenancePageSize, &readBudget, &valueBudget)
		if err != nil {
			return nil, err
		}
		result = cells[record.Id]
	}
	for _, field := range definition.Snapshot.Fields {
		if field.LogicalType != v2.LogicalLookup || field.Lookup == nil {
			continue
		}
		if field.Lookup.Condition != nil {
			continue
		}
		resolved, err := lookupPathValues(ctx, app, definition, record, field)
		if err != nil {
			if isMissingLookupSource(err) {
				result[field.Identity.PhysicalName] = missingLookupSourceCell()
				continue
			}
			return nil, err
		}
		values, provenance := resolvedValues(resolved)
		value, aggregateErr := aggregateLookupValues(
			v2.ResolvedLookupAggregation(*field.Lookup), values,
		)
		if aggregateErr != nil {
			return nil, aggregateErr
		}
		visibleProvenance := provenance
		if len(visibleProvenance) > cellProvenancePageSize {
			visibleProvenance = visibleProvenance[:cellProvenancePageSize]
		}
		result[field.Identity.PhysicalName] = CellValue{
			State: "ok", Value: value, Provenance: visibleProvenance,
			ProvenanceTotal: len(resolved), ProvenanceTotalKnown: true, ProvenanceOffset: 0,
			ProvenanceLimit:   cellProvenancePageSize,
			ProvenanceHasMore: len(resolved) > len(visibleProvenance),
		}
	}
	return result, nil
}

func (calculator *Calculator) CalculateFieldPage(
	ctx context.Context,
	app core.App,
	definition schemaexecution.Table,
	record *core.Record,
	field v2.FieldDefinition,
	offset int,
	limit int,
) (CellValue, error) {
	if field.LogicalType != v2.LogicalLookup || field.Lookup == nil ||
		offset < 0 || limit < 1 || limit > 500 {
		return CellValue{}, lookupError(
			"lookup.request.invalid", "lookup value page request is invalid",
		)
	}
	ctx = withComputedSourceReads(ctx)
	result, err := calculateLookupGroups(
		ctx, app, definition, []*core.Record{record}, [][]v2.FieldDefinition{{field}}, offset, limit,
	)
	if err != nil {
		return CellValue{}, err
	}
	return result[record.Id][field.Identity.PhysicalName], nil
}

func isMissingLookupSource(err error) bool {
	var productErr *mutation.ProductError
	return errors.As(err, &productErr) &&
		productErr.Code == "mutation.lookup.target_not_found"
}

func missingLookupSourceCell() CellValue {
	return CellValue{
		State: "invalid", Value: nil, Provenance: []ValueProvenance{},
		ProvenanceTotalKnown: true, ProvenanceLimit: cellProvenancePageSize,
		Diagnostic: &Diagnostic{
			Code:    "lookup.value.source_missing",
			Message: "关联的来源记录已不存在，请重新选择关联记录",
		},
	}
}

func resolvedValues(resolved []lookupPathValue) ([]any, []ValueProvenance) {
	values := make([]any, 0, len(resolved))
	provenance := make([]ValueProvenance, 0, len(resolved))
	for _, item := range resolved {
		values = append(values, item.value)
		provenance = append(provenance, ValueProvenance{
			Collection: item.collection, CollectionLabel: item.collectionLabel,
			ItemID: item.itemID, RecordLabel: item.recordLabel,
			FieldID: item.fieldID, FieldLabel: item.fieldLabel, Value: item.value,
		})
	}
	return values, provenance
}

type traversalNode struct {
	definition schemaexecution.Table
	record     *core.Record
}

type lookupPathValue struct {
	collection      string
	collectionLabel string
	itemID          string
	recordLabel     string
	fieldID         string
	fieldLabel      string
	value           any
}

func describedLookupValue(
	definition schemaexecution.Table,
	record *core.Record,
	field v2.FieldDefinition,
	value any,
) lookupPathValue {
	collectionLabel := strings.TrimSpace(definition.Snapshot.DisplayName)
	if collectionLabel == "" {
		collectionLabel = "关联表"
	}
	fieldLabel := strings.TrimSpace(field.DisplayName)
	if fieldLabel == "" {
		fieldLabel = "关联字段"
	}
	recordLabel := ""
	if definition.PrimaryDisplayFieldID != "" {
		if displayField, found := fieldByID(definition, definition.PrimaryDisplayFieldID); found {
			recordLabel = strings.TrimSpace(fmt.Sprint(
				decodeLookupFieldValue(displayField, record),
			))
		}
	}
	if recordLabel == "" {
		recordLabel = strings.TrimSpace(fmt.Sprint(value))
	}
	if recordLabel == "" || recordLabel == "<nil>" {
		recordLabel = "未命名记录"
	}
	return lookupPathValue{
		collection: definition.Snapshot.TableID, collectionLabel: collectionLabel,
		itemID: record.Id, recordLabel: recordLabel,
		fieldID: field.Identity.FieldID, fieldLabel: fieldLabel, value: value,
	}
}

type materializationBudget struct {
	remainingBytes int
}

func (budget *materializationBudget) consume(value any) error {
	raw, err := json.Marshal(value)
	if err != nil {
		return lookupError(
			"mutation.lookup.invalid_value", "lookup value could not be measured",
		)
	}
	cost := max(len(raw), 1)
	if cost > budget.remainingBytes {
		return lookupError(
			"lookup.value.too_expensive",
			"lookup materialization exceeds the memory budget; use paged source details",
		)
	}
	budget.remainingBytes -= cost
	return nil
}

type lookupPageCollector struct {
	offset int
	limit  int
	total  int
	values []lookupPathValue
	sink   func([]lookupPathValue) error
}

var errLookupPageComplete = errors.New("lookup page is complete")

func (collector *lookupPageCollector) rangeFor(count int) (int, int, bool) {
	startAt := collector.total
	collector.total += count
	pageStart := collector.offset
	pageEnd := collector.offset + collector.limit
	stop := collector.total > pageEnd
	if startAt >= pageEnd || collector.total <= pageStart {
		return 0, 0, stop
	}
	start := max(pageStart-startAt, 0)
	end := min(pageEnd-startAt, count)
	return start, end, stop
}

func (collector *lookupPageCollector) appendProjected(values []lookupPathValue) error {
	if collector.sink != nil {
		return collector.sink(values)
	}
	collector.values = append(collector.values, values...)
	return nil
}

func walkLookupPage(
	ctx context.Context,
	app core.App,
	source traversalNode,
	lookupField v2.FieldDefinition,
	path []v2.LookupPathStep,
	pathIndex int,
	definitions map[string]schemaexecution.Table,
	collector *lookupPageCollector,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	step := path[pathIndex]
	relation, found := fieldByID(source.definition, step.RelationFieldID)
	if !found || relation.Relation == nil {
		return lookupError(
			"mutation.lookup.schema_invalid", "lookup path relation metadata is unavailable",
		)
	}
	ids := relationIDs(source.record.GetRaw(relation.Identity.PhysicalName))
	target, err := describeLookupTable(
		ctx, app, relation.Relation.TargetTableID, definitions,
	)
	if err != nil {
		return err
	}
	if pathIndex == len(path)-1 {
		start, end, stop := collector.rangeFor(len(ids))
		for batchStart := start; batchStart < end; batchStart += lookupTraversalBatch {
			batchEnd := min(batchStart+lookupTraversalBatch, end)
			nodes, loadErr := loadLookupRecords(ctx, app, target, ids[batchStart:batchEnd])
			if loadErr != nil {
				return loadErr
			}
			values, projectErr := projectLookupNodes(ctx, app, nodes, lookupField)
			if projectErr != nil {
				return projectErr
			}
			if appendErr := collector.appendProjected(values); appendErr != nil {
				return appendErr
			}
		}
		if stop {
			return errLookupPageComplete
		}
		return nil
	}
	for start := 0; start < len(ids); start += lookupTraversalBatch {
		end := min(start+lookupTraversalBatch, len(ids))
		nodes, loadErr := loadLookupRecords(ctx, app, target, ids[start:end])
		if loadErr != nil {
			return loadErr
		}
		for _, node := range nodes {
			if walkErr := walkLookupPage(
				ctx, app, node, lookupField, path, pathIndex+1, definitions, collector,
			); walkErr != nil {
				return walkErr
			}
		}
	}
	return nil
}

func lookupPathValues(
	ctx context.Context,
	app core.App,
	sourceDefinition schemaexecution.Table,
	record *core.Record,
	lookupField v2.FieldDefinition,
) ([]lookupPathValue, error) {
	path := lookupField.Lookup.Path
	if len(path) == 0 {
		return nil, lookupError(
			"mutation.lookup.schema_invalid", "lookup path metadata is unavailable",
		)
	}
	values := []lookupPathValue{}
	budget := &materializationBudget{remainingBytes: lookupMaterializationBytes}
	collector := lookupPageCollector{
		offset: 0,
		limit:  int(^uint(0) >> 1),
		sink: func(batch []lookupPathValue) error {
			for _, value := range batch {
				if err := budget.consume(value.value); err != nil {
					return err
				}
			}
			values = append(values, batch...)
			return nil
		},
	}
	err := walkLookupPage(
		ctx, app, traversalNode{definition: sourceDefinition, record: record},
		lookupField, path, 0, map[string]schemaexecution.Table{}, &collector,
	)
	if errors.Is(err, errLookupPageComplete) {
		err = nil
	}
	return values, err
}

func projectLookupNodes(
	ctx context.Context,
	app core.App,
	nodes []traversalNode,
	lookupField v2.FieldDefinition,
) ([]lookupPathValue, error) {
	values := make([]lookupPathValue, 0, len(nodes))
	// Aggregations reduce product values: a presence-gated number reads as
	// null (not zero) and computed sources participate only through a fresh
	// envelope verified against the existing expectation contract. The
	// default values shape keeps the historical raw read.
	aggregated := lookupAggregationTraversesFullSet(v2.ResolvedLookupAggregation(*lookupField.Lookup))
	for _, node := range nodes {
		targetField, found := fieldByID(node.definition, lookupField.Lookup.TargetFieldID)
		if !found {
			return nil, lookupError(
				"mutation.lookup.schema_invalid", "lookup target field is unavailable",
			)
		}
		value, readErr := lookupTargetValue(ctx, app, node.definition, targetField, node.record)
		if readErr != nil {
			return nil, readErr
		}
		if aggregated && !formula.IsComputedSource(targetField) {
			value = productrow.Project([]v2.FieldDefinition{targetField}, node.record)[targetField.Identity.PhysicalName]
		}
		values = append(values, describedLookupValue(
			node.definition, node.record, targetField, value,
		))
	}
	return values, nil
}

// withComputedSourceReads equips the standalone Lookup entry points (grid
// batches, single cells and paged source details that bypass the mutation
// composite) with one pinned evaluation instant, one dependency-graph cache
// and the shared freshness reader. A context that already carries a reader
// (the composite's transaction reader) is returned untouched.
func withComputedSourceReads(ctx context.Context) context.Context {
	if formula.ComputedSourceReaderFor(ctx) != nil {
		return ctx
	}
	return formula.WithComputedSourceReader(
		relatedcomputation.EnsureClockCache(formula.EnsureEvaluationTime(ctx)),
		relatedcomputation.NewSourceReader().Read,
	)
}

// lookupTargetValue keeps the stored provider value for ordinary target
// fields. A schema-declared computed target must resolve through the batch
// freshness reader: a stale or unreadable source fails closed, and a missing
// reader never falls back to leaking the stored envelope as a value.
func lookupTargetValue(
	ctx context.Context,
	app core.App,
	definition schemaexecution.Table,
	field v2.FieldDefinition,
	record *core.Record,
) (any, error) {
	if !formula.IsComputedSource(field) {
		return record.GetRaw(field.Identity.PhysicalName), nil
	}
	reader := formula.ComputedSourceReaderFor(ctx)
	if reader == nil {
		return nil, &formula.Error{
			ContractVersion: formula.ContractVersion,
			Code:            "formula.dependency",
			Message:         "computed lookup source has no batch freshness reader",
			Details: map[string]any{
				"sourceTableId": definition.Snapshot.TableID,
				"sourceFieldId": field.Identity.FieldID,
			},
		}
	}
	return reader(
		ctx, app, definition.Snapshot.TableID, definition.Snapshot.Fields, field, record,
	)
}

func decodeLookupFieldValue(field v2.FieldDefinition, record *core.Record) any {
	// Lookup targets are existing provider rows. V2 select storage is the
	// stable optionId, so the physical value is already the product value and
	// preserves the historical behavior for rows created before companions.
	return record.GetRaw(field.Identity.PhysicalName)
}

func canonicalLookupValue(values []any) any {
	if len(values) == 0 {
		return nil
	}
	if len(values) == 1 {
		return values[0]
	}
	return values
}

func describeLookupTable(
	ctx context.Context,
	app core.App,
	tableID string,
	cache map[string]schemaexecution.Table,
) (schemaexecution.Table, error) {
	if err := ctx.Err(); err != nil {
		return schemaexecution.Table{}, err
	}
	if target, found := cache[tableID]; found {
		return target, nil
	}
	target, err := schemaexecution.Describe(ctx, app, tableID)
	if err != nil {
		if err := ctx.Err(); err != nil {
			return schemaexecution.Table{}, err
		}
		return schemaexecution.Table{}, lookupError(
			"mutation.lookup.schema_invalid",
			"lookup target schema is unavailable",
		)
	}
	cache[tableID] = target
	return target, nil
}

func loadLookupRecords(
	ctx context.Context,
	app core.App,
	target schemaexecution.Table,
	recordIDs []string,
) ([]traversalNode, error) {
	if len(recordIDs) == 0 {
		return []traversalNode{}, nil
	}
	loaded, err := queryLookupRecords(ctx, app, target, recordIDs)
	if err != nil {
		return nil, err
	}
	values := make([]traversalNode, 0, len(recordIDs))
	for _, recordID := range recordIDs {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		targetRecord := loaded[recordID]
		if targetRecord == nil {
			return nil, lookupError(
				"mutation.lookup.target_not_found",
				"lookup relation references a missing record",
			)
		}
		values = append(values, traversalNode{
			definition: target,
			record:     targetRecord,
		})
	}
	return values, nil
}

func queryLookupRecords(
	ctx context.Context, app core.App, target schemaexecution.Table, recordIDs []string,
) (map[string]*core.Record, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	result := map[string]*core.Record{}
	if len(recordIDs) == 0 {
		return result, nil
	}
	collection, err := app.FindCollectionByNameOrId(target.PhysicalName)
	if err != nil {
		return nil, lookupError("mutation.lookup.storage_failed", "lookup target storage is unavailable")
	}
	seen := map[string]bool{}
	ids := make([]any, 0, len(recordIDs))
	for _, id := range recordIDs {
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	for start := 0; start < len(ids); start += lookupTraversalBatch {
		var records []*core.Record
		err := app.RecordQuery(collection).WithContext(ctx).
			AndWhere(dbx.In("id", ids[start:min(start+lookupTraversalBatch, len(ids))]...)).All(&records)
		if err != nil {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			return nil, lookupError("mutation.lookup.storage_failed", "lookup target records could not be loaded")
		}
		for _, record := range records {
			result[record.Id] = record
		}
	}
	return result, nil
}

func relationIDs(value any) []string {
	if value == nil {
		return []string{}
	}
	if text, ok := value.(string); ok {
		if text == "" {
			return []string{}
		}
		return []string{text}
	}
	reflected := reflect.ValueOf(value)
	if reflected.Kind() != reflect.Array && reflected.Kind() != reflect.Slice {
		return []string{}
	}
	result := make([]string, 0, reflected.Len())
	for index := 0; index < reflected.Len(); index++ {
		text, ok := reflected.Index(index).Interface().(string)
		if ok && text != "" {
			result = append(result, text)
		}
	}
	return result
}

func fieldByID(
	definition schemaexecution.Table,
	fieldID string,
) (v2.FieldDefinition, bool) {
	return definition.Field(fieldID)
}

func lookupError(code, message string) *mutation.ProductError {
	return &mutation.ProductError{
		ContractVersion: mutation.ContractVersion,
		Code:            code,
		Message:         message,
		Details:         map[string]any{},
	}
}
