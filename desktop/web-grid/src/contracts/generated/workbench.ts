// Generated from contracts/workbench/workbench.schema.json; do not edit.

export interface ViewFilter {
  readonly fieldId: string;
  readonly operator: "eq" | "ne" | "contains" | "startsWith" | "gt" | "gte" | "lt" | "lte" | "isNull" | "isNotNull";
  readonly value: string | number | boolean | null;
}

export interface ViewSort {
  readonly fieldId: string;
  readonly direction: "asc" | "desc";
}

export interface ViewQuery {
  readonly contractVersion: "1.0";
  readonly tableId: string;
  readonly fields: ReadonlyArray<string>;
  readonly filters: ReadonlyArray<ViewFilter>;
  readonly sorts: ReadonlyArray<ViewSort>;
  readonly cursor: string | null;
  readonly pageSize: number;
}

export interface BindingVariable {
  readonly variableId: string;
  readonly targetFieldId: string;
  readonly operator: "eq" | "ne" | "contains" | "startsWith" | "gt" | "gte" | "lt" | "lte" | "isNull" | "isNotNull";
  readonly source: "literal" | "selectedRecordField";
  readonly sourceBindingId: string | null;
  readonly sourceFieldId: string | null;
  readonly value: string | number | boolean | null;
}

export interface DataBinding {
  readonly bindingId: string;
  readonly query: ViewQuery;
  readonly variables: ReadonlyArray<BindingVariable>;
}

export interface ContentProfile {
  readonly contractVersion: "1.0";
  readonly tableId: string;
  readonly titleFieldId: string;
  readonly bodyFieldId: string;
  readonly summaryFieldId: string | null;
  readonly searchableFieldIds: ReadonlyArray<string>;
}

export interface ContentProfileSnapshot {
  readonly profile: ContentProfile;
  readonly revision: string;
}

export interface ContentProfileLoadRequest {
  readonly tableId: string;
}

export interface ContentProfileCommitRequest {
  readonly profile: ContentProfile;
  readonly expectedRevision: string | null;
  readonly idempotencyKey: string;
}

export interface ContentProfileDeleteRequest {
  readonly tableId: string;
  readonly expectedRevision: string;
  readonly idempotencyKey: string;
}

export interface ContentProfileDeleteResult {
  readonly tableId: string;
}

export interface RecordDocumentLink {
  readonly contractVersion: "1.0";
  readonly linkId: string;
  readonly tableId: string;
  readonly recordId: string;
  readonly documentId: string;
  readonly revisionId?: string | null;
  readonly role: "source" | "reference" | "supporting" | "output";
  readonly order: number;
}

export interface RecordDocumentLinkSnapshot {
  readonly link: RecordDocumentLink;
  readonly revision: string;
}

export interface RecordDocumentLinkListRequest {
  readonly tableId: string;
  readonly recordId: string;
}

export interface RecordDocumentLinkListResult {
  readonly items: ReadonlyArray<RecordDocumentLinkSnapshot>;
}

export interface RecordDocumentReference {
  readonly link: RecordDocumentLink;
  readonly revision: string;
  readonly recordAvailable: boolean;
  readonly tableDisplayName?: string | null;
  readonly recordTitle?: string | null;
  readonly recordSummary?: string | null;
  readonly recordDetail?: string | null;
}

export interface RecordDocumentLinkByDocumentRequest {
  readonly documentId: string;
  readonly offset: number;
  readonly limit: number;
  readonly versionScope?: "all" | "follow" | "pinned" | null;
  readonly detailTableId?: string | null;
  readonly detailFieldId?: string | null;
}

export interface RecordDocumentLinkByDocumentResult {
  readonly items: ReadonlyArray<RecordDocumentReference>;
  readonly total: number;
  readonly recordCount?: number | null;
  readonly followCount?: number | null;
  readonly pinnedCount?: number | null;
  readonly followRecordCount?: number | null;
  readonly pinnedRecordCount?: number | null;
  readonly detailFieldName?: string | null;
}

export interface RecordDocumentLinkCommitRequest {
  readonly link: RecordDocumentLink;
  readonly expectedRevision: string | null;
  readonly idempotencyKey: string;
}

export interface RecordDocumentLinkRepairRequest {
  readonly linkId: string;
  readonly documentId: string;
  readonly revisionId?: string | null;
  readonly expectedRevision: string;
  readonly idempotencyKey: string;
}

export interface RecordDocumentLinkDeleteRequest {
  readonly linkId: string;
  readonly expectedRevision: string;
  readonly idempotencyKey: string;
}

export interface RecordDocumentLinkDeleteResult {
  readonly linkId: string;
}

export interface MaterialMember {
  readonly documentId: string;
  readonly revisionId: string;
  readonly purpose: "draft" | "publication" | "signed" | "supporting";
  readonly representative: boolean;
}

export interface MaterialGroup {
  readonly contractVersion: "1.0";
  readonly groupId: string;
  readonly title: string;
  readonly members: ReadonlyArray<MaterialMember>;
  readonly pairConfirmed: boolean;
}

export interface MaterialGroupSnapshot {
  readonly group: MaterialGroup;
  readonly revision: string;
}

export interface MaterialGroupByDocumentRequest {
  readonly documentId: string;
  readonly offset: number;
  readonly limit: number;
}

export interface MaterialGroupByDocumentResult {
  readonly items: ReadonlyArray<MaterialGroupSnapshot>;
  readonly total: number;
}

export interface MaterialGroupCommitRequest {
  readonly group: MaterialGroup;
  readonly expectedRevision: string | null;
  readonly idempotencyKey: string;
}

export interface MaterialGroupDeleteRequest {
  readonly groupId: string;
  readonly expectedRevision: string;
  readonly idempotencyKey: string;
}

export interface MaterialGroupDeleteResult {
  readonly groupId: string;
}

export interface SearchFilter {
  readonly field: "kind" | "tableId" | "fieldId" | "mimeType" | "extension" | "sizeBytes" | "revisionTime" | "status";
  readonly operator: "eq" | "ne" | "contains" | "gt" | "gte" | "lt" | "lte" | "before" | "after";
  readonly value: string | number | boolean | null;
}

export interface SearchSort {
  readonly field: "score" | "revisionTime" | "title" | "sizeBytes";
  readonly direction: "asc" | "desc";
}

export interface SearchOpenTarget {
  readonly kind: "record" | "attachment" | "file";
  readonly tableId: string | null;
  readonly recordId: string | null;
  readonly fieldId: string | null;
  readonly documentId: string | null;
}

export interface SearchMetadataItem {
  readonly key: string;
  readonly value: string | number | boolean | null;
}

export interface SearchRequest {
  readonly contractVersion: "1.0";
  readonly query: string;
  readonly logic: "and" | "or";
  readonly filters: ReadonlyArray<SearchFilter>;
  readonly sorts: ReadonlyArray<SearchSort>;
  readonly scope: "current" | "history";
  readonly cursor: string | null;
  readonly limit: number;
}

export interface SearchHit {
  readonly contractVersion: "1.0";
  readonly hitId: string;
  readonly kind: "record" | "attachment" | "file";
  readonly canonicalId: string;
  readonly title: string;
  readonly snippet: string | null;
  readonly highlights: ReadonlyArray<string>;
  readonly sourceRevision: string;
  readonly score: number;
  readonly revisionTime: string;
  readonly metadata: ReadonlyArray<SearchMetadataItem>;
  readonly openTarget: SearchOpenTarget;
}

export interface SearchResolveRequest {
  readonly contractVersion: "1.0";
  readonly scope: "current" | "history";
  readonly hit: SearchHit;
}

export interface SearchResolveResult {
  readonly status: "current" | "stale";
  readonly hit: SearchHit;
}

export interface SearchStatus {
  readonly state: "idle" | "building" | "ready" | "degraded" | "failed";
  readonly generation: number;
  readonly checkpoint: string | null;
  readonly processed: number;
  readonly total: number | null;
  readonly errorCode: string | null;
}

export interface FormulaTextPosition {
  readonly line: number;
  readonly character: number;
}

export interface FormulaTextRange {
  readonly start: FormulaTextPosition;
  readonly end: FormulaTextPosition;
}

export interface FormulaAuthorToken {
  readonly range: FormulaTextRange;
  readonly kind: "field" | "relation" | "relationTarget" | "table" | "sourceField";
  readonly fieldId: string | null;
  readonly tableId?: string | null;
  readonly relationFieldId: string | null;
  readonly targetFieldId: string | null;
}

export interface FormulaAuthorDocument {
  readonly displaySource: string;
  readonly tokens: ReadonlyArray<FormulaAuthorToken>;
  readonly documentRevision: number;
}

export interface ComputedCellEnvelope {
  readonly state: "ready" | "updating" | "failed" | "cancelled" | "invalid" | "too_expensive";
  readonly value: string | number | boolean | ReadonlyArray<string | number | boolean | null> | null;
  readonly definitionVersion: number;
  readonly sourceDataRevision: number;
  readonly dependencyWatermark: number;
  readonly diagnostic: string | null;
}

export interface SchemaAuditEvent {
  readonly eventId: string;
  readonly workspaceId: string;
  readonly tableId: string;
  readonly fieldId: string | null;
  readonly operation: "field.create" | "field.update" | "field.delete" | "table.update";
  readonly schemaRevision: number;
  readonly occurredAt: string;
  readonly actorId: string;
}
