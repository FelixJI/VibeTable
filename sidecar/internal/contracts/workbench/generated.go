// Code generated from contracts/workbench/workbench.schema.json; DO NOT EDIT.
package workbench

type ViewFilter struct {
	FieldId  string `json:"fieldId"`
	Operator string `json:"operator"`
	Value    any    `json:"value"`
}

type ViewSort struct {
	FieldId   string `json:"fieldId"`
	Direction string `json:"direction"`
}

type ViewQuery struct {
	ContractVersion string       `json:"contractVersion"`
	TableId         string       `json:"tableId"`
	Fields          []string     `json:"fields"`
	Filters         []ViewFilter `json:"filters"`
	Sorts           []ViewSort   `json:"sorts"`
	Cursor          *string      `json:"cursor"`
	PageSize        int64        `json:"pageSize"`
}

type BindingVariable struct {
	VariableId      string  `json:"variableId"`
	TargetFieldId   string  `json:"targetFieldId"`
	Operator        string  `json:"operator"`
	Source          string  `json:"source"`
	SourceBindingId *string `json:"sourceBindingId"`
	SourceFieldId   *string `json:"sourceFieldId"`
	Value           any     `json:"value"`
}

type DataBinding struct {
	BindingId string            `json:"bindingId"`
	Query     ViewQuery         `json:"query"`
	Variables []BindingVariable `json:"variables"`
}

type ContentProfile struct {
	ContractVersion    string   `json:"contractVersion"`
	TableId            string   `json:"tableId"`
	TitleFieldId       string   `json:"titleFieldId"`
	BodyFieldId        string   `json:"bodyFieldId"`
	SummaryFieldId     *string  `json:"summaryFieldId"`
	SearchableFieldIds []string `json:"searchableFieldIds"`
}

type ContentProfileSnapshot struct {
	Profile  ContentProfile `json:"profile"`
	Revision string         `json:"revision"`
}

type ContentProfileLoadRequest struct {
	TableId string `json:"tableId"`
}

type ContentProfileCommitRequest struct {
	Profile          ContentProfile `json:"profile"`
	ExpectedRevision *string        `json:"expectedRevision"`
	IdempotencyKey   string         `json:"idempotencyKey"`
}

type ContentProfileDeleteRequest struct {
	TableId          string `json:"tableId"`
	ExpectedRevision string `json:"expectedRevision"`
	IdempotencyKey   string `json:"idempotencyKey"`
}

type ContentProfileDeleteResult struct {
	TableId string `json:"tableId"`
}

type RecordDocumentLink struct {
	ContractVersion string  `json:"contractVersion"`
	LinkId          string  `json:"linkId"`
	TableId         string  `json:"tableId"`
	RecordId        string  `json:"recordId"`
	DocumentId      string  `json:"documentId"`
	RevisionId      *string `json:"revisionId,omitempty"`
	Role            string  `json:"role"`
	Order           int64   `json:"order"`
}

type RecordDocumentLinkSnapshot struct {
	Link     RecordDocumentLink `json:"link"`
	Revision string             `json:"revision"`
}

type RecordDocumentLinkListRequest struct {
	TableId  string `json:"tableId"`
	RecordId string `json:"recordId"`
}

type RecordDocumentLinkListResult struct {
	Items []RecordDocumentLinkSnapshot `json:"items"`
}

type RecordDocumentReference struct {
	Link             RecordDocumentLink `json:"link"`
	Revision         string             `json:"revision"`
	RecordAvailable  bool               `json:"recordAvailable"`
	TableDisplayName *string            `json:"tableDisplayName,omitempty"`
	RecordTitle      *string            `json:"recordTitle,omitempty"`
	RecordSummary    *string            `json:"recordSummary,omitempty"`
	RecordDetail     *string            `json:"recordDetail,omitempty"`
}

type RecordDocumentLinkByDocumentRequest struct {
	DocumentId    string  `json:"documentId"`
	Offset        int64   `json:"offset"`
	Limit         int64   `json:"limit"`
	VersionScope  *string `json:"versionScope,omitempty"`
	DetailTableId *string `json:"detailTableId,omitempty"`
	DetailFieldId *string `json:"detailFieldId,omitempty"`
}

type RecordDocumentLinkByDocumentResult struct {
	Items             []RecordDocumentReference `json:"items"`
	Total             int64                     `json:"total"`
	RecordCount       *int64                    `json:"recordCount,omitempty"`
	FollowCount       *int64                    `json:"followCount,omitempty"`
	PinnedCount       *int64                    `json:"pinnedCount,omitempty"`
	FollowRecordCount *int64                    `json:"followRecordCount,omitempty"`
	PinnedRecordCount *int64                    `json:"pinnedRecordCount,omitempty"`
	DetailFieldName   *string                   `json:"detailFieldName,omitempty"`
}

type RecordDocumentLinkCommitRequest struct {
	Link             RecordDocumentLink `json:"link"`
	ExpectedRevision *string            `json:"expectedRevision"`
	IdempotencyKey   string             `json:"idempotencyKey"`
}

type RecordDocumentLinkRepairRequest struct {
	LinkId           string  `json:"linkId"`
	DocumentId       string  `json:"documentId"`
	RevisionId       *string `json:"revisionId,omitempty"`
	ExpectedRevision string  `json:"expectedRevision"`
	IdempotencyKey   string  `json:"idempotencyKey"`
}

type RecordDocumentLinkDeleteRequest struct {
	LinkId           string `json:"linkId"`
	ExpectedRevision string `json:"expectedRevision"`
	IdempotencyKey   string `json:"idempotencyKey"`
}

type RecordDocumentLinkDeleteResult struct {
	LinkId string `json:"linkId"`
}

type MaterialMember struct {
	DocumentId     string `json:"documentId"`
	RevisionId     string `json:"revisionId"`
	Purpose        string `json:"purpose"`
	Representative bool   `json:"representative"`
}

type MaterialGroup struct {
	ContractVersion string           `json:"contractVersion"`
	GroupId         string           `json:"groupId"`
	Title           string           `json:"title"`
	Members         []MaterialMember `json:"members"`
	PairConfirmed   bool             `json:"pairConfirmed"`
}

type MaterialGroupSnapshot struct {
	Group    MaterialGroup `json:"group"`
	Revision string        `json:"revision"`
}

type MaterialGroupByDocumentRequest struct {
	DocumentId string `json:"documentId"`
	Offset     int64  `json:"offset"`
	Limit      int64  `json:"limit"`
}

type MaterialGroupByDocumentResult struct {
	Items []MaterialGroupSnapshot `json:"items"`
	Total int64                   `json:"total"`
}

type MaterialGroupCommitRequest struct {
	Group            MaterialGroup `json:"group"`
	ExpectedRevision *string       `json:"expectedRevision"`
	IdempotencyKey   string        `json:"idempotencyKey"`
}

type MaterialGroupDeleteRequest struct {
	GroupId          string `json:"groupId"`
	ExpectedRevision string `json:"expectedRevision"`
	IdempotencyKey   string `json:"idempotencyKey"`
}

type MaterialGroupDeleteResult struct {
	GroupId string `json:"groupId"`
}

type SearchFilter struct {
	Field    string `json:"field"`
	Operator string `json:"operator"`
	Value    any    `json:"value"`
}

type SearchSort struct {
	Field     string `json:"field"`
	Direction string `json:"direction"`
}

type SearchOpenTarget struct {
	Kind       string  `json:"kind"`
	TableId    *string `json:"tableId"`
	RecordId   *string `json:"recordId"`
	FieldId    *string `json:"fieldId"`
	DocumentId *string `json:"documentId"`
}

type SearchMetadataItem struct {
	Key   string `json:"key"`
	Value any    `json:"value"`
}

type SearchRequest struct {
	ContractVersion string         `json:"contractVersion"`
	Query           string         `json:"query"`
	Logic           string         `json:"logic"`
	Filters         []SearchFilter `json:"filters"`
	Sorts           []SearchSort   `json:"sorts"`
	Scope           string         `json:"scope"`
	Cursor          *string        `json:"cursor"`
	Limit           int64          `json:"limit"`
}

type SearchHit struct {
	ContractVersion string               `json:"contractVersion"`
	HitId           string               `json:"hitId"`
	Kind            string               `json:"kind"`
	CanonicalId     string               `json:"canonicalId"`
	Title           string               `json:"title"`
	Snippet         *string              `json:"snippet"`
	Highlights      []string             `json:"highlights"`
	SourceRevision  string               `json:"sourceRevision"`
	Score           float64              `json:"score"`
	RevisionTime    string               `json:"revisionTime"`
	Metadata        []SearchMetadataItem `json:"metadata"`
	OpenTarget      SearchOpenTarget     `json:"openTarget"`
}

type SearchResolveRequest struct {
	ContractVersion string    `json:"contractVersion"`
	Scope           string    `json:"scope"`
	Hit             SearchHit `json:"hit"`
}

type SearchResolveResult struct {
	Status string    `json:"status"`
	Hit    SearchHit `json:"hit"`
}

type SearchStatus struct {
	State      string  `json:"state"`
	Generation int64   `json:"generation"`
	Checkpoint *string `json:"checkpoint"`
	Processed  int64   `json:"processed"`
	Total      *int64  `json:"total"`
	ErrorCode  *string `json:"errorCode"`
}

type FormulaTextPosition struct {
	Line      int64 `json:"line"`
	Character int64 `json:"character"`
}

type FormulaTextRange struct {
	Start FormulaTextPosition `json:"start"`
	End   FormulaTextPosition `json:"end"`
}

type FormulaAuthorToken struct {
	Range           FormulaTextRange `json:"range"`
	Kind            string           `json:"kind"`
	FieldId         *string          `json:"fieldId"`
	TableId         *string          `json:"tableId,omitempty"`
	RelationFieldId *string          `json:"relationFieldId"`
	TargetFieldId   *string          `json:"targetFieldId"`
}

type FormulaAuthorDocument struct {
	DisplaySource    string               `json:"displaySource"`
	Tokens           []FormulaAuthorToken `json:"tokens"`
	DocumentRevision int64                `json:"documentRevision"`
}

type ComputedCellEnvelope struct {
	State               string  `json:"state"`
	Value               any     `json:"value"`
	DefinitionVersion   int64   `json:"definitionVersion"`
	SourceDataRevision  int64   `json:"sourceDataRevision"`
	DependencyWatermark int64   `json:"dependencyWatermark"`
	Diagnostic          *string `json:"diagnostic"`
}

type SchemaAuditEvent struct {
	EventId        string  `json:"eventId"`
	WorkspaceId    string  `json:"workspaceId"`
	TableId        string  `json:"tableId"`
	FieldId        *string `json:"fieldId"`
	Operation      string  `json:"operation"`
	SchemaRevision int64   `json:"schemaRevision"`
	OccurredAt     string  `json:"occurredAt"`
	ActorId        string  `json:"actorId"`
}
