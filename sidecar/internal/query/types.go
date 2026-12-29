package query

import (
	"bytes"
	"encoding/json"
	"fmt"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/queryfilter"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
)

type Operator = queryfilter.Operator
type Logic = queryfilter.Logic

const (
	OperatorContains   = queryfilter.OperatorContains
	OperatorEqual      = queryfilter.OperatorEqual
	OperatorNotEqual   = queryfilter.OperatorNotEqual
	OperatorStartsWith = queryfilter.OperatorStartsWith
	OperatorEndsWith   = queryfilter.OperatorEndsWith
	OperatorGreater    = queryfilter.OperatorGreater
	OperatorLess       = queryfilter.OperatorLess
	OperatorGreaterEq  = queryfilter.OperatorGreaterEq
	OperatorLessEq     = queryfilter.OperatorLessEq
	OperatorBetween    = queryfilter.OperatorBetween
	OperatorIn         = queryfilter.OperatorIn
	OperatorIsNull     = queryfilter.OperatorIsNull
	OperatorIsNotNull  = queryfilter.OperatorIsNotNull
	OperatorRegex      = queryfilter.OperatorRegex
	LogicAnd           = queryfilter.LogicAnd
	LogicOr            = queryfilter.LogicOr
)

type SortDirection string

const (
	SortAscending  SortDirection = "asc"
	SortDescending SortDirection = "desc"
)

type FieldType string

const (
	FieldTypeText          FieldType = "text"
	FieldTypeNumber        FieldType = "number"
	FieldTypeBool          FieldType = "bool"
	FieldTypeDate          FieldType = "date"
	FieldTypeJSON          FieldType = "json"
	FieldTypeRelation      FieldType = "relation"
	FieldTypeMultiRelation FieldType = "multiRelation"
	// fieldTypeJSONScalar is an internal descriptor produced when resolving a
	// path below a JSON field. It never appears in normalized schema or on the
	// wire; it lets the compiler apply scalar-only operators without treating
	// the containing JSON document as untyped text.
	fieldTypeJSONScalar FieldType = "jsonScalar"
)

type ArchiveMode string

const (
	ArchiveModeNone      ArchiveMode = "none"
	ArchiveModeStatus    ArchiveMode = "status"
	ArchiveModeDeletedAt ArchiveMode = "deletedAt"
)

type FilterExpression = queryfilter.FilterExpression

type SortCondition struct {
	Field     string        `json:"field"`
	Direction SortDirection `json:"direction,omitempty"`
	NullsLast *bool         `json:"nullsLast,omitempty"`
}

type TableQuery struct {
	Keyword string             `json:"keyword,omitempty"`
	Filters []FilterExpression `json:"filters,omitempty"`
	Sorts   []SortCondition    `json:"sorts,omitempty"`
	Offset  int                `json:"offset"`
	Limit   int                `json:"limit"`
}

// UnmarshalJSON preserves the frozen TableQuery wire distinction between an
// omitted optional/defaulted property and an explicitly invalid zero or null.
// Direct Go callers still use Normalize's zero-value defaults.
func (query *TableQuery) UnmarshalJSON(data []byte) error {
	var properties map[string]json.RawMessage
	if err := json.Unmarshal(data, &properties); err != nil {
		return fmt.Errorf("decode table query: %w", err)
	}
	for name := range properties {
		switch name {
		case "keyword", "filters", "sorts", "offset", "limit":
		default:
			return fmt.Errorf("decode table query: unknown field %q", name)
		}
	}

	result := TableQuery{Limit: 100}
	if raw, ok := properties["keyword"]; ok && !isJSONNull(raw) {
		if err := decodeStrictJSON(raw, &result.Keyword); err != nil {
			return fmt.Errorf("decode table query keyword: %w", err)
		}
	}
	if raw, ok := properties["filters"]; ok {
		if isJSONNull(raw) {
			return fmt.Errorf("decode table query filters: null is not allowed")
		}
		if err := decodeStrictJSON(raw, &result.Filters); err != nil {
			return fmt.Errorf("decode table query filters: %w", err)
		}
	} else {
		result.Filters = []FilterExpression{}
	}
	if raw, ok := properties["sorts"]; ok {
		if isJSONNull(raw) {
			return fmt.Errorf("decode table query sorts: null is not allowed")
		}
		var encodedSorts []json.RawMessage
		if err := json.Unmarshal(raw, &encodedSorts); err != nil {
			return fmt.Errorf("decode table query sorts: %w", err)
		}
		result.Sorts = make([]SortCondition, len(encodedSorts))
		for index, encoded := range encodedSorts {
			var sortProperties map[string]json.RawMessage
			if err := json.Unmarshal(encoded, &sortProperties); err != nil {
				return fmt.Errorf("decode table query sorts[%d]: %w", index, err)
			}
			if nullsLast, exists := sortProperties["nullsLast"]; exists &&
				isJSONNull(nullsLast) {
				return fmt.Errorf(
					"decode table query sorts[%d].nullsLast: null is not allowed",
					index,
				)
			}
			if err := decodeStrictJSON(encoded, &result.Sorts[index]); err != nil {
				return fmt.Errorf("decode table query sorts[%d]: %w", index, err)
			}
			if result.Sorts[index].NullsLast == nil {
				defaultNullsLast := true
				result.Sorts[index].NullsLast = &defaultNullsLast
			}
		}
	} else {
		result.Sorts = []SortCondition{}
	}
	if raw, ok := properties["offset"]; ok {
		if isJSONNull(raw) {
			return fmt.Errorf("decode table query offset: null is not allowed")
		}
		if err := json.Unmarshal(raw, &result.Offset); err != nil {
			return fmt.Errorf("decode table query offset: %w", err)
		}
	}
	if raw, ok := properties["limit"]; ok {
		if isJSONNull(raw) {
			return fmt.Errorf("decode table query limit: null is not allowed")
		}
		if err := json.Unmarshal(raw, &result.Limit); err != nil {
			return fmt.Errorf("decode table query limit: %w", err)
		}
		if result.Limit < 1 || result.Limit > 500 {
			return fmt.Errorf("decode table query limit: must be between 1 and 500")
		}
	}

	*query = result
	return nil
}

func decodeStrictJSON(raw []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	decoder.UseNumber()
	return decoder.Decode(target)
}

func isJSONNull(raw []byte) bool {
	return bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

type RelationDescriptor struct {
	// Keep target snapshot metadata private to the read transaction.
	TableID        string `json:"-"`
	SchemaRevision string `json:"-"`
	DataRevision   int64  `json:"-"`
	ClockPeriod    string `json:"-"`

	DisplayField string `json:"displayField,omitempty"`
	// PrimaryDisplayField is the target table's global primary display
	// physical name; it backs the auxiliary label and the empty-label
	// fallback in the shared relation label projection.
	PrimaryDisplayField string                     `json:"primaryDisplayField,omitempty"`
	PresenceFields      map[string]string          `json:"presenceFields,omitempty"`
	TableName           string                     `json:"tableName"`
	PrimaryKey          string                     `json:"primaryKey"`
	RowRevisionName     string                     `json:"rowRevisionName,omitempty"`
	Fields              map[string]FieldDescriptor `json:"fields"`
	Multiple            bool                       `json:"multiple"`
}

type EnumValueDescriptor struct {
	Value        any    `json:"value"`
	StorageValue string `json:"storageValue"`
}

type EnumDescriptor struct {
	ScalarStorage bool                  `json:"-"`
	Multiple      bool                  `json:"multiple"`
	Options       []EnumValueDescriptor `json:"options"`
}

type FieldDescriptor struct {
	PhysicalName                string              `json:"physicalName"`
	Type                        FieldType           `json:"type"`
	AutoDate                    bool                `json:"autoDate,omitempty"`
	Searchable                  bool                `json:"searchable,omitempty"`
	ExactJSON                   bool                `json:"-"`
	PreserveComputedEnvelope    bool                `json:"-"`
	ComputedEnvelope            bool                `json:"computedEnvelope,omitempty"`
	ComputedReady               bool                `json:"computedReady,omitempty"`
	ComputedStatus              string              `json:"computedStatus,omitempty"`
	ComputedError               *ComputedDiagnostic `json:"computedError,omitempty"`
	ComputedDefinitionVersion   int                 `json:"computedDefinitionVersion,omitempty"`
	ComputedDependencyWatermark string              `json:"computedDependencyWatermark,omitempty"`
	Relation                    *RelationDescriptor `json:"relation,omitempty"`
	Enum                        *EnumDescriptor     `json:"enum,omitempty"`
}

type ComputedDiagnostic struct {
	Code    string         `json:"code"`
	Path    string         `json:"path"`
	Message string         `json:"message"`
	Details map[string]any `json:"details"`
}

type TableDescriptor struct {
	ClockPeriod    string                     `json:"clockPeriod,omitempty"`
	DatabaseID     string                     `json:"databaseId"`
	TableID        string                     `json:"tableId"`
	PhysicalName   string                     `json:"physicalName"`
	PrimaryKey     string                     `json:"primaryKey"`
	SchemaRevision string                     `json:"schemaRevision"`
	DataRevision   int64                      `json:"dataRevision"`
	Fields         map[string]FieldDescriptor `json:"fields"`

	// ProjectionFields narrows read-only projections independently of predicate fields.
	// Nil retains the ordinary full-row query contract.
	ProjectionFields []string `json:"-"`
	// DigestFields includes every normalized product field, including
	// non-queryable secrets. QueryPort hashes their raw values server-side but
	// never returns those values.
	DigestFields []string `json:"-"`
	// DigestProjector is supplied by the product schema adapter. It must use
	// the same projection as MutationKernel before a row digest is computed.
	DigestProjector func(*core.Record) map[string]any `json:"-"`
	// PresenceFields maps product field aliases to hidden companion columns.
	// QueryCompiler selects them only as transport-internal projection inputs.
	PresenceFields  map[string]string `json:"-"`
	RowRevisionName string            `json:"-"`
	ArchiveMode     ArchiveMode       `json:"archiveMode,omitempty"`
	ArchiveField    string            `json:"archiveField,omitempty"`
	ArchiveValue    any               `json:"archiveValue,omitempty"`
}

type CompiledQuery struct {
	// FilterRelations contains only tables dereferenced by the predicate.
	// Sorting, relation labels and comparisons against stored IDs do not affect membership.
	FilterRelations map[string]*RelationDescriptor `json:"-"`

	// MatchedKeysSQL is an unordered projection of the same predicate without
	// the grid window. It never returns field values or the physical row ID
	// when the descriptor identifies records by a different primary key.
	MatchedKeysSQL string         `json:"-"`
	PendingSQL     string         `json:"-"`
	SQL            string         `json:"sql"`
	CountSQL       string         `json:"countSql"`
	TotalSQL       string         `json:"totalSql"`
	Params         map[string]any `json:"params"`
	Fields         []string       `json:"fields"`
}

type QuerySnapshot struct {
	ClockPeriod     string     `json:"clockPeriod,omitempty"`
	SnapshotID      string     `json:"snapshotId"`
	Digest          string     `json:"digest"`
	DatabaseID      string     `json:"databaseId"`
	Table           string     `json:"table"`
	SchemaRevision  string     `json:"schemaRevision"`
	DataRevision    int64      `json:"dataRevision"`
	NormalizedQuery TableQuery `json:"normalizedQuery"`
}

type SnapshotValidation struct {
	Valid                 bool   `json:"valid"`
	Reason                string `json:"reason,omitempty"`
	CurrentDataRevision   int64  `json:"currentDataRevision"`
	CurrentSchemaRevision string `json:"currentSchemaRevision"`
}

type Page struct {
	ComputedPending bool             `json:"computedPending,omitempty"`
	Rows            []map[string]any `json:"rows"`
	Offset          int              `json:"offset"`
	Limit           int              `json:"limit"`
	FilteredRows    int64            `json:"filteredRows"`
	TotalRows       int64            `json:"totalRows"`
	Snapshot        QuerySnapshot    `json:"querySnapshot"`
}

type CursorWindow struct {
	Rows         []map[string]any `json:"rows"`
	NextCursor   *string          `json:"nextCursor"`
	HasMore      bool             `json:"hasMore"`
	FilteredRows int64            `json:"filteredRows"`
	TotalRows    int64            `json:"totalRows"`
	Snapshot     QuerySnapshot    `json:"querySnapshot"`
}

// SelectionProjection is the authoritative table-selection read model. The
// schema and initial cursor window are projected by one read transaction, so
// callers never have to compare and assemble independently loaded revisions.
type SelectionProjection struct {
	SchemaSnapshot v2.SchemaSnapshot `json:"schemaSnapshot"`
	CursorWindow   CursorWindow      `json:"cursorWindow"`
}

type AggregateFunction string

const (
	AggregateCount         AggregateFunction = "count"
	AggregateCountDistinct AggregateFunction = "countDistinct"
	AggregateSum           AggregateFunction = "sum"
	AggregateAvg           AggregateFunction = "avg"
	AggregateMin           AggregateFunction = "min"
	AggregateMax           AggregateFunction = "max"
)

type AggregateMetric struct {
	Function AggregateFunction `json:"function"`
	Field    string            `json:"field,omitempty"`
	Alias    string            `json:"alias"`
}

type AggregateTimeBucket struct {
	Field    string      `json:"field"`
	Unit     GroupBucket `json:"unit"`
	Timezone string      `json:"timezone,omitempty"`
}

type AggregateQuery struct {
	Filters    []FilterExpression   `json:"filters,omitempty"`
	GroupBy    []string             `json:"groupBy,omitempty"`
	Metrics    []AggregateMetric    `json:"metrics"`
	TimeBucket *AggregateTimeBucket `json:"timeBucket,omitempty"`
	TopN       int                  `json:"topN,omitempty"`
	Limit      int                  `json:"limit,omitempty"`
}

type AggregateResult struct {
	Rows []map[string]any `json:"rows"`
}

type GroupBucket string

const (
	GroupBucketValue   GroupBucket = "value"
	GroupBucketYear    GroupBucket = "year"
	GroupBucketQuarter GroupBucket = "quarter"
	GroupBucketMonth   GroupBucket = "month"
	GroupBucketWeek    GroupBucket = "week"
	GroupBucketDay     GroupBucket = "day"
	GroupBucketHour    GroupBucket = "hour"
	GroupBucketNumber  GroupBucket = "number"
)

type GroupSpec struct {
	Field          string        `json:"field"`
	Direction      SortDirection `json:"direction,omitempty"`
	Bucket         GroupBucket   `json:"bucket,omitempty"`
	NumberInterval float64       `json:"numberInterval,omitempty"`
}

type SummarySpec struct {
	Field    string            `json:"field"`
	Function AggregateFunction `json:"function"`
}

// ViewQuery is the single authoritative read model used by every product
// layout. Record and group pagination are independent; summaries always use
// the complete filtered result rather than the current record page.
type ViewQuery struct {
	Query       TableQuery    `json:"query"`
	Groups      []GroupSpec   `json:"groups,omitempty"`
	Summaries   []SummarySpec `json:"summaries,omitempty"`
	GroupOffset int           `json:"groupOffset,omitempty"`
	GroupLimit  int           `json:"groupLimit,omitempty"`
}

type GroupRow struct {
	Key             []any  `json:"key"`
	Count           int64  `json:"count"`
	Summaries       []any  `json:"summaries"`
	ParentCount     *int64 `json:"parentCount,omitempty"`
	ParentSummaries []any  `json:"parentSummaries,omitempty"`
}

type ViewResult struct {
	Page          Page       `json:"page"`
	GroupRows     []GroupRow `json:"groupRows"`
	GroupOffset   int        `json:"groupOffset"`
	GroupLimit    int        `json:"groupLimit"`
	HasMoreGroups bool       `json:"hasMoreGroups"`
}

type ProductError struct {
	Code      string         `json:"code"`
	Path      string         `json:"path"`
	Message   string         `json:"message"`
	Details   map[string]any `json:"details,omitempty"`
	Retryable bool           `json:"-"`
}

func (e *ProductError) Error() string {
	return fmt.Sprintf("%s at %s: %s", e.Code, e.Path, e.Message)
}

func (e ProductError) MarshalJSON() ([]byte, error) {
	details := e.Details
	if details == nil {
		details = map[string]any{}
	}
	return json.Marshal(struct {
		ContractVersion string         `json:"contractVersion"`
		Code            string         `json:"code"`
		Path            string         `json:"path"`
		Message         string         `json:"message"`
		Details         map[string]any `json:"details"`
		Retryable       bool           `json:"retryable"`
	}{
		ContractVersion: "2.0",
		Code:            e.Code, Path: e.Path, Message: e.Message,
		Details: details, Retryable: e.Retryable,
	})
}

func (query TableQuery) MarshalCanonical() ([]byte, error) {
	return json.Marshal(query)
}
