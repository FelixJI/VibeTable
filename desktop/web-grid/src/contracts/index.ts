import type { FormulaAuthorDocument } from "./generated/workbench";
import type {
  PluginFieldProtectionDetails, PluginFieldProtectionEnable, PluginFieldProtectionIdentity,
  PluginFieldProtectionListItem, PluginFieldProtectionProject, PluginFieldProtectionRelease,
} from "./pluginFieldProtection";
import type { ImportHistoryResult } from "./importManagement";
import type { DocumentDiffSessionResult, DocumentDiffChangePageRequest, DocumentDiffChangePageResult, DocumentDiffExportRequest, DocumentDiffExportResult } from "./documentDiffV2";
import type { WorkCalendarOverride } from "@/calendar/workCalendar";

export interface SharedWorkCalendarResult { readonly overrides: WorkCalendarOverride[]; readonly revision: string }
export interface SharedWorkCalendarCommit { readonly overrides: WorkCalendarOverride[]; readonly expectedRevision: string; readonly idempotencyKey: string }

import type { RelationInspectionRequest, RelationInspectionReport } from "@/relation-inspection/type";
import type {
  LookupListResult,
	LookupCellValue,
  LookupQueryParams,
	LookupValuePageParams,
  LookupQueryResult,
  RelationDelta,
  RelationDeltaPreview,
  RelationDeltaResult,
  RelationCreateTargetParams,
  RelationCreateTargetResult,
  RelationSearchParams,
  RelationSearchResult,
  RelationSingleUpdateResult,
  RelationUpdateSingleParams,
  SchemaDescribeParams,
  SchemaDescribeResult,
} from "./relationsLookup";
import type { FileDocumentQuery } from "./fileDocumentQuery";
import type {
  ApplyDocumentMatchesRequest, DocumentMatchPreview, DocumentMatchReceipt, DocumentMatchRequest,
} from "./documentMatches";
import type {
  ContentProfileCommitRequest,
  ContentProfileDeleteRequest,
  ContentProfileDeleteResult,
  ContentProfileLoadRequest,
  ContentProfileSnapshot,
  MaterialGroupByDocumentRequest,
  MaterialGroupByDocumentResult,
  MaterialGroupCommitRequest,
  MaterialGroupDeleteRequest,
  MaterialGroupDeleteResult,
  MaterialGroupSnapshot,
  RecordDocumentLinkCommitRequest,
  RecordDocumentLinkDeleteRequest,
  RecordDocumentLinkDeleteResult,
  RecordDocumentLinkListRequest,
  RecordDocumentLinkByDocumentRequest,
  RecordDocumentLinkListResult,
  RecordDocumentLinkByDocumentResult,
  RecordDocumentLinkRepairRequest,
  RecordDocumentLinkSnapshot,
} from "./generated/workbench";
import type {
  FieldApplyReceiptV2,
  FieldApplyRequestV2,
  FieldChangeIntentV2,
  FieldChangePlanV2,
  FieldMigrationStatusV2,
  FieldRecycleBinResultV2,
  FieldSettingsDescribeResultV2,
  FormulaPreviewRequestV2,
  LogicalTypeV2,
  SchemaSnapshotV2,
} from "./schemaV2";

/**
 * Wire contracts shared between the web grid (TypeScript) and the .NET host.
 *
 * The host owns this camelCase wire shape and forwards it over
 * `window.chrome.webview`. Provider/Python transport details stay behind the
 * WPF gateway boundary.
 *
 * Message flow:
 *   web -> host : app.ready, database.openRequested, table.selected, table.queryRequested
 *   host -> web : database.opened, table.pageLoaded, operation.failed
 *
 * `rowKey` is transport metadata: every row carries it, but the grid hides it
 * from visible columns; no synthetic `rowid` column is exposed.
 */

// ---------------------------------------------------------------------------
// Table domain (host/WebView contract)
// ---------------------------------------------------------------------------

export type ColumnDataType =
  | "text"
  | "integer"
  | "decimal"
  | "boolean"
  | "date"
  | "datetime"
  | "time"
  | "json";

export interface ColumnSchema {
  /** Programmatic column name; matches the row-dict key. */
  readonly name: string;
  /** Human-readable column heading. */
  readonly title: string;
  /** Stable logical field id; physical names remain an implementation detail. */
  readonly fieldId?: string | null;
  readonly kind?:
    | "scalar"
    | "relation"
    | "lookup"
    | "formula"
    | "attachment"
    | "system";
  readonly relationId?: string | null;
  readonly lookupId?: string | null;
  /** Normalized limits for managed attachment cells. */
  readonly attachmentPolicy?: AttachmentPolicy | null;
  /** Grid renderer type hint. */
  readonly dataType: ColumnDataType;
  /** Authoritative Formula list element type; absent for scalars and legacy hosts. */
  readonly resultElementType?: import("./generated/schemaV2").FormulaSpec["resultElementType"] | null;
  /** Whether the current product capability schema permits editing. */
  readonly editable: boolean;
  /** Whether the column may hold NULL. */
  readonly nullable: boolean;
  /**
   * Numeric scale (digits after the decimal point) from the product schema.
   * `null` for non-numeric fields or when the schema does not
   * report it. Drives decimal display precision and edit-side scale checks.
   */
  readonly scale?: number | null;
  /** Numeric precision (total significant digits) from the product schema. */
  readonly precision?: number | null;
  /**
   * Authoritative read-only display spec (canonical Schema V2 DisplaySpec)
   * projected verbatim by the schema-describe owner. Absent/null for system
   * columns or legacy hosts. Pure presentation: editors, sorting, filtering
   * and raw-value exports keep consuming the unformatted value.
   */
  readonly display?: import("./generated/schemaV2").DisplaySpec | null;
	/** Sidecar-compatible operators exposed by the authoritative host schema. */
	readonly filterOperators?: readonly FilterOperator[];
	/** Authoritative editor kind for filter operands; never inferred from row values. */
	readonly filterInput?: "text" | "number" | "boolean" | "date" | "dateTime" | "time" | "select" | "multiSelect" | "relation";
	/** Closed enum options published by SchemaCore for select-like fields. */
	readonly filterOptions?: readonly { readonly value: string; readonly label: string }[];
  /** Canonical options, including retired identities, for display only. */
  readonly enumOptions?: readonly import("./generated/schemaV2").SelectOption[];
	/** Authoritative QueryPort grouping support; never inferred in a surface editor. */
	readonly groupable?: boolean;
	/** Authoritative aggregate operations accepted for this field. */
	readonly summaryOperations?: readonly DashboardMeasurePayload["op"][];
}

export * from "./relationsLookup";
import type { FileRevisionV2 } from "./workspaceV2";
export * from "./workspaceV2";

export type TableMode = "remote";

/**
 * One page of rows. `rows` is a list of plain objects keyed by column name
 * plus the hidden `rowKey`.
 */
export interface TablePage {
  readonly windowRequestId?: string;
  readonly selectionRequestId?: string;
  readonly table: string;
  readonly columns: readonly ColumnSchema[];
  readonly rows: ReadonlyArray<Record<string, unknown>>;
  readonly offset: number;
  readonly limit: number;
  readonly totalRows: number;
  readonly mode: TableMode;
  /** Product metadata used to bind mutations to the rendered page. */
  readonly filteredRows?: number | null;
  readonly querySnapshot?: QuerySnapshot | null;
  readonly revision?: MutationRevision | null;
  /** Same filters as the normalized snapshot, before JS number conversion. */
  readonly queryFilterSource?: string;
  /** Present when the query also refreshed the editable table definition. */
  readonly editSchema?: EditSchemaResult;
  readonly groupRows?: readonly ViewGroupRow[] | null;
  readonly groupOffset?: number;
  readonly groupLimit?: number;
  readonly hasMoreGroups?: boolean;
  readonly nextCursor?: string | null;
  readonly hasMore?: boolean;
}

/** Revision-bound keyset window returned by QueryPort cursor RPCs. */
export interface QueryCursorWindow {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly filteredRows: number;
  readonly totalRows: number;
  readonly querySnapshot: QuerySnapshot;
}

/** One bounded authoritative window returned for `table.queryRequested`. */
export type TablePageLoadedPayload = TablePage;

/** Initial revision-bound cursor window for the selected table. */
export type DatasetReadyPayload = TablePage;

/** Result payload for `database.opened`. */
export interface DatabaseOpenedPayload {
  readonly [key: string]: unknown;
  readonly tables: readonly string[];
  readonly views: readonly string[];
  /** Stable host-normalized project identity used for project-local plugin state. */
  readonly projectKey?: string;
  /** Host workspace revision used to invalidate stale install plans. */
  readonly projectRevision?: string;
  /** Safe display identity; session secrets are never included. */
  readonly currentUser?: Readonly<Record<string, unknown>>;
  readonly hostVersion?: string;
  /** Correlates a renderer-requested open; absent for host-driven activation. */
  readonly openId?: string;
  /** Physical collection -> user-facing label. */
  readonly displayNames: Readonly<Record<string, string>>;
}

/** Payload produced by the web layer for `database.openRequested`. */
export interface DatabaseOpenRequestedPayload {
  readonly path: string;
  readonly openId: string;
}

/** Payload produced by the web layer for `table.selected`. */
export interface TableSelectedPayload {
  readonly table: string;
  /** A selection and its watchdog retries share a single load. */
  readonly selectionRequestId: string;
}

// ---------------------------------------------------------------------------
// B1 mutation contracts (mirror backend.contracts.mutation)
// ---------------------------------------------------------------------------

/** Editor discriminator kind. Mirrors the Python `EditorKind` literal. */
export type EditorKind =
  | "text"
  | "number"
  | "boolean"
  | "date"
  | "single_select"
  | "multi_select"
  | "json";

/** Base editor shape (discriminated by `kind`). */
export interface EditorBase {
  readonly kind: EditorKind;
}

export interface TextEditor extends EditorBase {
  readonly kind: "text";
  readonly multiline?: boolean;
  readonly maxLength?: number | null;
}

export interface NumberEditor extends EditorBase {
  readonly kind: "number";
  readonly storage: "integer" | "decimal";
  readonly precision?: number | null;
  readonly scale?: number | null;
  readonly minValue?: number | null;
  readonly maxValue?: number | null;
}

export interface BooleanEditor extends EditorBase {
  readonly kind: "boolean";
}

export interface DateEditor extends EditorBase {
  readonly kind: "date";
  readonly dateType: "date" | "datetime" | "time";
  readonly format?: string | null;
  readonly showWeekday?: boolean;
}

export interface SingleSelectEditor extends EditorBase {
  readonly kind: "single_select";
  readonly options: readonly string[];
  readonly allowCustom?: boolean;
}

export interface MultiSelectEditor extends EditorBase {
  readonly kind: "multi_select";
  readonly options: readonly string[];
  readonly allowCustom?: boolean;
}

export interface JsonEditor extends EditorBase {
  readonly kind: "json";
  readonly schema?: Readonly<Record<string, unknown>> | null;
}

export type Editor =
  | TextEditor
  | NumberEditor
  | BooleanEditor
  | DateEditor
  | SingleSelectEditor
  | MultiSelectEditor
  | JsonEditor;

/** Validation rule discriminator kind. */
export type RuleKind =
  | "required"
  | "range"
  | "precision"
  | "choice"
  | "foreign_key";

export interface ValidationRule {
  readonly kind: RuleKind;
  readonly [key: string]: unknown;
}

/** One column's editable schema. Mirrors `ColumnEditSchema`. */
export interface ColumnEditSchema {
  readonly name: string;
  readonly storageName: string;
  readonly dataType:
    | "autoNumber"
    | "text"
    | "integer"
    | "decimal"
    | "boolean"
    | "date"
    | "datetime"
    | "time"
    | "single_select"
    | "multi_select"
    | "json";
  readonly editable: boolean;
  readonly nullable: boolean;
  readonly primaryKey: boolean;
  readonly editor: Editor;
  readonly validation: readonly ValidationRule[];
  /** Authority can supply a non-null default on insert, including dynamic defaults. */
  readonly hasDefault?: boolean;
}

/** Result of `table.getEditSchema`. Mirrors `EditSchemaResult`. */
export interface EditSchemaResult {
  readonly table: string;
  readonly selectionRequestId?: string;
  readonly schemaRevision: string;
  readonly rowKeyKind: "primary_key" | "rowid" | "mapped_view" | "none";
  readonly rowKeyStable: boolean;
  readonly editable: boolean;
  readonly columns: readonly ColumnEditSchema[];
}

/** Mutation revision. Mirrors `MutationRevision`. */
export interface MutationRevision {
  readonly databaseSessionId: string;
  readonly schemaRevision: string;
  readonly dataRevision: number;
}

/** Result of `table.updateCell`. Mirrors `UpdateCellResult`. */
export interface UpdateCellResult {
  readonly rowKey: number | string;
  readonly column: string;
  readonly storedValue: unknown;
  readonly currentRow: Record<string, unknown>;
  readonly revision: MutationRevision;
}

/** Result of `table.insertRow`. Mirrors `InsertRowResult`. */
export interface InsertRowResult {
  readonly rowKey: number | string;
  readonly row: Record<string, unknown>;
  readonly revision: MutationRevision;
}

/** Result of `table.deleteRows`. Mirrors `DeleteRowsResult`. */
export interface DeleteRowsResult {
  readonly deletedRowKeys: readonly (number | string)[];
  readonly revision: MutationRevision;
}

/** A mapped mutation error forwarded by the host. */
export interface MutationErrorPayload {
  /** True only when the host proved that mutation.apply was never called. */
  readonly notSubmitted?: boolean;
  readonly kind:
    | "edit_conflict"
    | "mutation_validation"
    | "schema_mismatch"
    | "not_writable"
    | "backend_unavailable"
    | "cancelled"
    | "unknown";
  readonly message: string;
  readonly code?: string | null;
  readonly currentRow?: Record<string, unknown> | null;
  readonly conflictingRowKeys?: readonly (number | string)[] | null;
  readonly fieldErrors?: Record<string, string> | null;
}

// ---------------------------------------------------------------------------
// B1 outbound mutation request payloads (web -> host)
// ---------------------------------------------------------------------------

/** Payload produced by the web layer for `table.updateCellRequested`. */
export interface UpdateCellRequestedPayload {
  readonly table: string;
  readonly rowKey: number | string;
  readonly column: string;
  readonly oldValue: unknown;
  readonly newValue: unknown;
  readonly expectedDigest: string | null;
  readonly schemaRevision: string;
}

/** Payload produced by the web layer for `table.insertRowRequested`. */
export interface InsertRowRequestedPayload {
  readonly table: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly schemaRevision: string;
}

/** One row targeted by `table.deleteRowsRequested`. */
export interface DeleteRowRequestItem {
  readonly rowKey: number | string;
  readonly expectedDigest: string;
}

/** Payload produced by the web layer for `table.deleteRowsRequested`. */
export interface DeleteRowsRequestedPayload {
  readonly table: string;
  readonly rows: readonly DeleteRowRequestItem[];
  readonly schemaRevision: string;
}

/** Payload for `operation.failed` (rejections). */
export interface OperationFailedPayload {
  readonly windowRequestId?: string;
  readonly message: string;
  readonly code?: string;
  readonly operation?: string;
  readonly operationId?: string;
}

// ---------------------------------------------------------------------------
// B3 query/state contracts (mirror backend.contracts.query / selection /
// grid_state)
// ---------------------------------------------------------------------------

/** The 14 filter operator values. Mirrors `FilterOperator`. */
export type FilterOperator =
  | "contains"
  | "eq"
  | "ne"
  | "starts_with"
  | "ends_with"
  | "gt"
  | "lt"
  | "gte"
  | "lte"
  | "between"
  | "in"
  | "is_null"
  | "is_not_null"
  | "regex";

/** One filter condition. Mirrors `FilterCondition`. */
export interface FilterCondition {
  readonly field: string;
  readonly operator: FilterOperator;
  readonly value?: unknown;
  readonly logic?: "AND" | "OR";
}

/** One recursively nested filter group. Mirrors `FilterGroup`. */
export interface FilterGroup {
  readonly groupLogic?: "AND" | "OR";
  readonly logic?: "AND" | "OR";
  readonly filters: readonly FilterExpression[];
}

/** One predicate or nested group in a persisted view filter tree. */
export type FilterExpression = FilterCondition | FilterGroup;

/** One sort condition. Mirrors `SortCondition`. */
export interface SortCondition {
  readonly field: string;
  readonly direction?: "asc" | "desc";
  readonly nullsLast?: boolean;
}

/** One ordered, read-only grouping level in a persisted view. */
export interface GroupCondition {
  readonly field: string;
  readonly direction?: "asc" | "desc";
  readonly bucket?: "value" | "year" | "quarter" | "month" | "week" | "day" | "hour" | "number";
  readonly numberInterval?: number | null;
}

/** One numeric summary displayed for every group. */
export interface SummaryCondition {
  readonly field: string;
  readonly function: "sum" | "avg" | "min" | "max";
}

export interface ViewGroupRow {
  readonly key: readonly unknown[];
  readonly count: number;
  readonly summaries: readonly unknown[];
  readonly parentCount?: number;
  readonly parentSummaries?: readonly unknown[];
}

/** The typed query AST. Mirrors `TableQuery`. */
export interface TableQuery {
  readonly keyword?: string | null;
  readonly filters?: readonly FilterExpression[];
  readonly sorts?: readonly SortCondition[];
  readonly offset?: number;
  readonly limit?: number;
  readonly groups?: readonly GroupCondition[];
  readonly summaries?: readonly SummaryCondition[];
  readonly groupOffset?: number;
  readonly groupLimit?: number;
}

/** A stable query-view snapshot. Mirrors `QuerySnapshot`. */
export interface QuerySnapshot {
  readonly snapshotId: string;
  readonly digest: string;
  readonly databaseId: string;
  readonly table: string;
  readonly schemaRevision: string;
  readonly dataRevision: number;
  readonly normalizedQuery: Record<string, unknown>;
  /** Volatile (formula-clock) views only: the readable clock period every row of a page is fixed to. Ordinary snapshots omit the key. */
  readonly clockPeriod?: string | null;
}

/** A selection bound to a query snapshot. Mirrors `SelectionSnapshot`. */
export interface SelectionSnapshot {
  readonly querySnapshot: QuerySnapshot;
  readonly dataRevision: number;
  readonly rowKeys: readonly (number | string)[];
}

/** Result of validating a snapshot. Mirrors `SnapshotValidation`. */
export interface SnapshotValidation {
  readonly valid: boolean;
  readonly reason?:
    | "query_changed"
    | "schema_changed"
    | "application_write"
    | "external_write"
    | null;
  readonly currentDataRevision?: number | null;
  readonly currentSchemaRevision?: string | null;
}

/** One column's persisted grid state. Mirrors `ColumnState`. */
export interface ColumnState {
  readonly name: string;
  readonly width?: number | null;
  readonly visible?: boolean;
  readonly frozen?: boolean;
  readonly order?: number | null;
}

/** The full persisted grid state for one table. Mirrors `GridState`. */
export interface GridState {
  readonly columns?: readonly ColumnState[];
  readonly sorts?: readonly SortCondition[];
  readonly filters?: readonly FilterExpression[];
  readonly presetId?: string | null;
  readonly presetRevision?: string | null;
  readonly keyword?: string | null;
  readonly density?: "compact" | "comfortable" | "cozy";
  readonly forcedRemote?: boolean;
  readonly revision?: string | null;
}

/** Result of `gridState.get` / `gridState.save`. Mirrors `GridStateResult`. */
export interface GridStateResult {
  readonly state: GridState;
  readonly revision: string;
  readonly conflict: boolean;
}

/** B3 extension to `TablePage`: the query/snapshot fields are optional. */
export interface TablePageWithQuery extends TablePage {
  readonly filteredRows?: number | null;
  readonly querySnapshot?: QuerySnapshot | null;
  readonly revision?: MutationRevision | null;
}

// ---------------------------------------------------------------------------
// B2 paste contracts (mirror backend.contracts.paste)
// ---------------------------------------------------------------------------

/** One cell submitted in a paste preview request. Mirrors `PasteCell`. */
export interface PasteCellPayload {
  readonly rowIndex: number;
  readonly columnIndex: number;
  readonly column?: string | null;
  readonly rawValue: string;
  readonly parsedValue?: unknown;
}

/** The paste anchor. Mirrors `PasteStartCell`. */
export interface PasteStartCellPayload {
  readonly rowKey?: number | string | null;
  readonly column: string;
}

/** One planned change to a target row. Mirrors `PastePlanRow`. */
export interface PastePlanRow {
  readonly kind: "update" | "insert" | "skip";
  readonly targetRowKey?: number | string | null;
  readonly expectedDateUpdated?: string | null;
  readonly changes: Readonly<Record<string, {
    before: unknown; after: unknown; beforeText?: string; afterText?: string;
  }>>;
  readonly diagnostics: readonly PasteCellDiagnostic[];
}

/** A localized diagnostic for one paste cell. Mirrors `PasteCellDiagnostic`. */
export interface PasteCellDiagnostic {
  readonly rowIndex: number;
  readonly columnIndex: number;
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
}

/** Aggregated counts for a paste plan. Mirrors `PasteSummary`. */
export interface PasteSummary {
  readonly updateRows: number;
  readonly insertRows: number;
  readonly skipRows: number;
  readonly errorCount: number;
  readonly warningCount: number;
}

/** An opaque, single-use, server-bound paste handle. Mirrors `PasteToken`. */
export interface PasteToken {
  readonly token: string;
  readonly expiresAt: number;
  readonly consumed: boolean;
}

/** Result of `table.previewPaste`. Mirrors `PastePlan`. */
export interface PastePlan {
  readonly collection: string;
  readonly schemaRevision: string;
  readonly capabilityHash: string;
  readonly summary: PasteSummary;
  readonly rows: readonly PastePlanRow[];
  readonly diagnostics: readonly PasteCellDiagnostic[];
  readonly token: PasteToken;
  readonly overflow: boolean;
  readonly canUndo?: boolean;
}

/** One row that blocked an apply. Mirrors `ApplyPasteConflict`. */
export interface ApplyPasteConflict {
  readonly rowKey: number | string;
  readonly currentValue: Readonly<Record<string, unknown>>;
  readonly expectedDateUpdated?: string | null;
}

export interface PasteUndoTicket {
  readonly token: string;
  readonly schemaRevision: string;
  readonly expiresAt: number;
}

/** Result of `table.applyPaste`. Mirrors `ApplyPasteResult`. */
export interface ApplyPasteResult {
  readonly collection: string;
  readonly outcome: "committed" | "conflict" | "pending";
  readonly createdRowKeys: readonly (number | string)[];
  readonly updatedRowKeys: readonly (number | string)[];
  readonly skippedRowKeys: readonly (number | string)[];
  readonly conflicts: readonly ApplyPasteConflict[];
  readonly requestId: string;
  readonly dataRevision?: number | null;
  readonly undo?: PasteUndoTicket | null;
}

// ---------------------------------------------------------------------------
// Table-admin contracts
// ---------------------------------------------------------------------------

/** Frozen normalized product data types. No PocketBase storage names leak here. */
export const TABLE_FIELD_TYPES = [
  "shortText",
  "longText",
  "richText",
  "boolean",
  "integer",
  "float",
  "decimal",
  "date",
  "dateTime",
  "autoDate",
  "autoNumber",
  "time",
  "email",
  "url",
  "uuid",
  "select",
  "multiSelect",
  "json",
  "geoPoint",
  "geoJson",
  "file",
  "relation",
  "lookup",
  "formula",
  "list",
  "hash",
  "secret",
] as const;
export type TableFieldType = (typeof TABLE_FIELD_TYPES)[number];

export type ProductFieldKind =
  | "scalar" | "relation" | "lookup" | "formula" | "attachment" | "system";

export interface ProductErrorPayload {
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly retryable?: boolean;
}

export interface FormulaDefinition {
  readonly language: "cel-v1" | "cel-v2";
  readonly source: string;
  readonly resultType: Exclude<TableFieldType, "formula" | "relation" | "lookup" | "file" | "autoDate" | "autoNumber">;
  readonly version: number;
  readonly status: "draft" | "ready" | "backfilling" | "failed" | "cancelled";
}

export interface AttachmentPolicy {
  readonly maxFiles: number;
  readonly maxBytesPerFile: number;
  readonly allowedMimeTypes: readonly string[];
  readonly thumbnailVariants: readonly string[];
}

export interface ManagedAttachmentRef {
  readonly contractVersion: "2.0";
  readonly tableId: string;
  readonly recordId: string;
  readonly fieldId: string;
  readonly storedName: string;
  readonly originalName: string;
  readonly mimeType: string;
  readonly size: number;
  readonly sha256: string;
  readonly attachmentId: string;
  readonly thumbnails: ReadonlyArray<{
    readonly variant: string;
  }>;
}

export interface AttachmentListResult {
  readonly attachments: readonly ManagedAttachmentRef[];
}

export interface AttachmentCellActionPayload {
  readonly tableId: string;
  readonly recordId: string;
  readonly fieldId: string;
  readonly schemaRevision: string;
  readonly expectedDigest: string;
}

export interface AttachmentRemovePayload extends AttachmentCellActionPayload {
  readonly attachmentId: string;
  readonly storedName: string;
}

export interface AttachmentReplacePayload extends AttachmentCellActionPayload {
  readonly attachmentId: string;
  readonly storedName: string;
}

export interface AttachmentDownloadPayload {
  readonly attachmentId: string;
  readonly tableId: string;
  readonly recordId: string;
  readonly fieldId: string;
  readonly storedName: string;
  readonly originalName: string;
}

export type AttachmentPreviewResult =
  | { readonly outcome: "opened"; readonly reason: null }
  | {
    readonly outcome: "unavailable";
    readonly reason: "PREVIEW_HANDLER_UNAVAILABLE";
  };

export interface AttachmentDownloadResult {
  readonly outcome: "saved" | "cancelled";
}

export type FormulaPreviewRpcPayload = FormulaPreviewRequestV2;

export interface FormulaDraftValidateParams {
  readonly tableId: string;
  readonly displaySource: string;
  readonly authorDocument?: FormulaAuthorDocument;
  readonly restoreSource?: boolean;
}

export interface FormulaFunctionInfo {
  readonly name: string;
  readonly category: string;
  readonly signature: string;
  readonly description: string;
  readonly example: string;
}

export interface FormulaDraftValidationResult {
  readonly language?: "cel-v1" | "cel-v2";
  readonly resultElementType?: "number" | "bool" | "text" | "dateTime";
  readonly authorDocument?: FormulaAuthorDocument;
  readonly functions?: readonly FormulaFunctionInfo[];
  readonly canonicalSource: string;
  readonly resultType: LogicalTypeV2;
  /** Integer-only inference for number results; omitted by older hosts. */
  readonly onlyInt?: boolean;
  readonly dependencies: readonly string[];
  readonly relationAggregatePaths: readonly string[];
}

/** Unicode display-name rule. Physical identifiers are host-owned. */
export const TABLE_NAME_PATTERN = /^[^\u0000-\u001F\u007F-\u009F]{1,128}$/u;

export interface TableAdminFieldInput {
  readonly key: string;
  readonly type: TableFieldType;
}
export interface TableAdminCreatePayload {
  readonly displayName: string;
}
export interface DocumentTablePayload extends TableAdminCreatePayload {
  readonly documentSource: {
    readonly language: "zh-CN" | "en-US";
    readonly items: readonly {
      readonly documentId: string;
      readonly expectedRevisionId: string;
      readonly expectedPath: string;
      readonly versionLabel: string;
    }[];
  };
}
export interface TableAdminDeletePayload {
  readonly collection: string;
}
export interface TableCopyScope {
  readonly copyRecords: boolean;
  readonly copyViews: boolean;
}
export interface TableAdminDuplicatePayload extends Partial<TableCopyScope> {
  readonly collection: string;
  readonly displayName: string;
}
export interface CollectionsChangedPayload {
  readonly tables: readonly string[];
  readonly views?: readonly string[];
  readonly capabilityHashes?: Readonly<Record<string, string>>;
  /** Physical collection -> user-facing label. */
  readonly displayNames: Readonly<Record<string, string>>;
  readonly projectRevision?: string;
  /** Present only on the correlated create response. */
  readonly createdTableId?: string;
  /** Present only on the correlated delete response. */
  readonly deletedTableId?: string;
}

// ---------------------------------------------------------------------------
// Native dashboard bridge contracts
// ---------------------------------------------------------------------------

export type DashboardPanelType =
  | "label" | "metric" | "metric-list" | "list" | "time-series"
  | "bar" | "line" | "donut" | "pie" | "custom";

export interface DashboardPanelPositionPayload {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DashboardMeasurePayload {
  readonly key: string;
  readonly op: "count" | "countDistinct" | "sum" | "avg" | "min" | "max";
  readonly field?: string | null;
}

export interface DashboardTimeBucketPayload {
  readonly field: string;
  readonly unit: "day" | "week" | "month";
  readonly timezone?: string;
}

export interface DashboardRecordQueryPayload {
  readonly kind: "records";
  readonly collection: string;
  readonly fields: readonly string[];
  readonly filters?: readonly FilterCondition[];
  readonly sorts?: readonly SortCondition[];
  readonly limit?: number;
}

export interface DashboardAggregateQueryPayload {
  readonly kind: "aggregate";
  readonly collection: string;
  readonly dimensions?: readonly string[];
  readonly measures: readonly DashboardMeasurePayload[];
  readonly filters?: readonly FilterCondition[];
  readonly timeBucket?: DashboardTimeBucketPayload | null;
  readonly limit?: number;
  readonly topN?: number | null;
}

export type DashboardPanelQueryPayload =
  | DashboardRecordQueryPayload
  | DashboardAggregateQueryPayload;

export interface DashboardFilterVariablePayload {
  readonly key: string;
  readonly label: string;
  readonly type: "date-range" | "enum" | "user" | "relation" | "number-range";
  readonly defaultValue?: unknown;
  readonly allowedFields: readonly string[];
  readonly targetPanels: readonly string[];
  /** Explicit target-panel to collection field mapping. */
  readonly fieldBindings?: Readonly<Record<string, string>>;
}

export interface DashboardInteractionPayload {
  readonly sourcePanelId: string;
  readonly sourceField?: string | null;
  readonly targetPanelIds: readonly string[];
  readonly targetField: string;
}

export interface DashboardManagedConfigPayload {
  readonly configVersion?: number;
  readonly globalFilters?: readonly DashboardFilterVariablePayload[];
  readonly interactions?: readonly DashboardInteractionPayload[];
  readonly refreshInterval?: 0 | 30 | 60 | 300 | 900;
}

export interface DashboardPanelEntryPayload {
  readonly id: string;
  readonly dashboardId: string;
  readonly name: string;
  readonly note?: string | null;
  readonly icon?: string | null;
  readonly color?: string | null;
  readonly showHeader: boolean;
  readonly type: string;
  readonly position: DashboardPanelPositionPayload;
  readonly options: Readonly<Record<string, unknown>>;
  readonly query: Readonly<Record<string, unknown>>;
}

export interface DashboardEntryPayload {
  readonly id: string;
  readonly name: string;
  readonly note: string;
  readonly icon?: string | null;
  readonly color?: string | null;
  readonly panels: readonly DashboardPanelEntryPayload[];
}

export interface DashboardQueryLimitsPayload {
  readonly maxConcurrentRequests: number;
  readonly maxSeriesPoints: number;
  readonly maxPanelPoints: number;
  readonly maxCategoryPoints: number;
  readonly defaultTopN: number;
  readonly maxPieSlices: number;
  readonly maxListRows: number;
}

export interface DashboardWorkspacePayload {
  readonly dashboard: DashboardEntryPayload;
  readonly config: DashboardManagedConfigPayload;
  readonly revision: string;
  readonly atomicSaveEndpoint: string;
  readonly queryLimits: DashboardQueryLimitsPayload;
}

/** Native save request for one dashboard output file (CSV or PNG). */
export interface DashboardExportTargetRequestedPayload {
  readonly fileName: string;
  readonly format: "csv" | "png";
  /** Exact one-shot app-origin blob URL the host must admit for the download. */
  readonly blobUrl: string;
  readonly byteLength: number;
}

export interface DashboardExportTargetGrantedPayload {
  /** Opaque one-shot download registration; never a native path. */
  readonly token: string;
  readonly displayName: string;
}

export interface DashboardExportSettledPayload {
  readonly token: string;
  readonly outcome: "saved" | "cancelled" | "failed";
  readonly reason?: string | null;
}

export interface DashboardPanelDraftPayload {
  readonly clientId: string;
  readonly panelId?: string | null;
  readonly name: string;
  readonly note?: string | null;
  readonly icon?: string | null;
  readonly color?: string | null;
  /** Omitted drafts inherit the backend's default visible header. */
  readonly showHeader?: boolean;
  readonly type: DashboardPanelType;
  readonly position: DashboardPanelPositionPayload;
  readonly options: Readonly<Record<string, unknown>>;
  readonly query?: DashboardPanelQueryPayload | null;
}

export interface DashboardSaveRequestedPayload {
  readonly dashboardId?: string | null;
  readonly expectedRevision?: string | null;
  readonly idempotencyKey: string;
  readonly name: string;
  readonly note: string;
  readonly icon?: string | null;
  readonly color?: string | null;
  readonly panels: readonly DashboardPanelDraftPayload[];
  readonly deletedPanelIds: readonly string[];
  readonly config: DashboardManagedConfigPayload;
}

export interface DashboardQueryRequestedPayload {
  readonly panelType: DashboardPanelType;
  readonly query: DashboardPanelQueryPayload;
  readonly requestId?: string | null;
}

export interface DashboardQueryResultPayload {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly truncated: boolean;
  readonly maxPoints: number;
}

export interface DashboardManifestEntryPayload {
  readonly type: DashboardPanelType;
  readonly minSize: DashboardPanelPositionPayload;
  readonly optionsSchema: Readonly<Record<string, unknown>>;
  readonly rendererVersion: string;
}

export interface DashboardManifestLoadedPayload {
  readonly manifest: {
    readonly manifestVersion: string;
    readonly queryContract: string;
    readonly panels: readonly DashboardManifestEntryPayload[];
  };
  readonly queryLimits: DashboardQueryLimitsPayload;
}

export interface DashboardSaveResultPayload {
  readonly workspace: DashboardWorkspacePayload;
  readonly clientPanelIds: Readonly<Record<string, string>>;
  readonly atomic: true;
}

// ---------------------------------------------------------------------------
// Local-worker plugin platform (host/WebView contract v1)
// ---------------------------------------------------------------------------

export type PluginRisk = "read" | "write" | "destructive";
export type PluginSourceType = "package" | "local-folder";
export type PluginStatus = "disabled" | "enabled" | "error";
export type PluginTaskState =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "aborted";

/** Manifest `compatibility.surfaceLifecycle` value: the plugin opts into Host background pre-warming. */
export const PLUGIN_SURFACE_LIFECYCLE_CONTRACT = "vibetable.plugin-surface-lifecycle.v1" as const;
/** One-way surface lifecycle: `background` (pre-warmed, read-only, hidden) → `foreground` (user opened it) → released. */
export type PluginSurfacePhase = "background" | "foreground";

export interface PluginAction {
  readonly actionId: string;
  readonly displayName: Readonly<Record<string, string>>;
  readonly description: Readonly<Record<string, string>>;
  readonly mode: "local";
  readonly risk: PluginRisk;
  readonly invocation: "manual" | "webhook";
  readonly placements: readonly string[];
  readonly requires: Readonly<Record<string, unknown>>;
  readonly workerEntry?: string | null;
  readonly formSchema: string | null;
  readonly inputSchema: string | null;
  readonly outputSchema: string | null;
  /** v2-only action presentation; absent means the legacy surface channel. */
  readonly presentation?: "surface" | "application" | "headless";
  /** Declared in-package entry for application (HTML) / headless (JS module). */
  readonly entry?: string | null;
  /** Host projection only: iframe src for application/headless actions. */
  readonly surfaceSrc?: string | null;
  /** Host projection only: live surface token for application/headless actions. */
  readonly surfaceToken?: string | null;
  /** Host projection only: localized entry title for application actions. */
  readonly surfaceTitle?: string | null;
  /** Host projection only: `"background"` while a lifecycle-declaring application surface is pre-warmed
   * and not yet opened by the user; `null`/absent once foreground or for undeclared plugins. */
  readonly surfacePhase?: PluginSurfacePhase | null;
}

export interface PluginManifest {
  readonly $schema: "vibetable.plugin-manifest.v1" | "vibetable.plugin-manifest.v2";
  readonly pluginId: string;
  readonly version: string;
  readonly displayName: Readonly<Record<string, string>>;
  readonly description: Readonly<Record<string, string>>;
  readonly compatibility: Readonly<Record<string, unknown>>;
  readonly permissions: Readonly<Record<string, unknown>>;
  readonly actions: readonly PluginAction[];
  readonly ui: Readonly<Record<string, unknown>>;
}

/** Canonical Python PluginSnapshot; WPF forwards it unchanged. */
export interface PluginSnapshot {
  readonly installationId?: string | null;
  readonly projectKey: string;
  readonly pluginId: string;
  readonly version: string;
  readonly packageHash: string;
  readonly sourceType: PluginSourceType;
  readonly sourceLocation: string;
  readonly sourceChanged?: boolean;
  readonly manifest: PluginManifest;
  readonly schemas: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly status: PluginStatus;
  readonly disabledReason: string | null;
  readonly blockingReasons?: readonly string[];
  readonly revision: number;
}

export interface PluginInstallPlan {
  readonly blockingReasons?: readonly string[];
  readonly targetInstallationId?: string | null;
  readonly targetRevision?: number | null;
  readonly planId: string;
  readonly projectKey: string;
  readonly projectRevision: string;
  readonly sourceType: PluginSourceType;
  readonly sourceLocation: string;
  readonly packageHash: string;
  readonly manifest: PluginManifest;
  readonly schemas: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface PluginUninstallResult {
  readonly uninstalled: boolean;
  readonly privateSettingsRetained: boolean;
  readonly cleanupPending: boolean;
}

export interface PluginAuditEvent {
  readonly eventId: string;
  readonly projectKey: string;
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly packageHash: string;
  readonly eventType: string;
  readonly outcome: string;
  readonly actionId: string | null;
  readonly runId: string | null;
  readonly actor: string;
  readonly risk: PluginRisk | null;
  readonly targetCollection: string | null;
  readonly targetCount: number | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly errorCode: string | null;
  readonly details: Readonly<Record<string, unknown>>;
}

/**
 * Bounded metadata projection of one plugin audit event for the plugin
 * center list. The details document never crosses this projection; the
 * full payload stays on the frozen full-history reads. metadataLimited is
 * true exactly when at least one displayed value is a bounded preview or an
 * old, write-accepted optional value the projection cannot represent.
 */
export interface PluginAuditSummaryEvent {
  readonly eventId: string;
  readonly startedAt: string | null;
  readonly eventType: string;
  readonly outcome: string;
  readonly runId: string | null;
  readonly packageHash: string;
  readonly durationMs: number | null;
  readonly metadataLimited: boolean;
}

/** One fixed-size page of plugin center audit summaries. */
export interface PluginAuditSummaryPage {
  readonly events: readonly PluginAuditSummaryEvent[];
  readonly nextCursor: string | null;
}

export interface PluginActionAvailability {
  readonly available: boolean;
  readonly reasons: readonly string[];
}

export interface PluginCommandContext {
  readonly contract: "vibetable.command-context.v1";
  readonly projectKey: string;
  readonly collection: string | null;
  readonly selectedKeys: readonly (string | number)[];
  readonly querySnapshot: Readonly<Record<string, unknown>> | null;
  readonly locale: string;
  readonly theme: "light" | "dark";
  readonly density: string;
  readonly user: Readonly<Record<string, unknown>>;
  readonly hostVersion: string;
}

/** Web-only standard/custom surface projection. It never crosses HostBridge. */
export interface WebPluginActionDescription {
  readonly pluginId: string;
  readonly actionId: string;
  readonly title: string;
  readonly description?: string | null;
  readonly risk: PluginRisk;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly uiSchema?: Readonly<Record<string, unknown>>;
  readonly presentation?: "standard" | "custom" | "application" | "headless";
  readonly surface?: {
    readonly src: string;
    readonly surfaceToken: string;
    readonly title: string;
  } | null;
}

export interface WebPluginConfirmationPreview {
  readonly runId: string;
  readonly interactionId: string;
  readonly pluginId: string;
  readonly actionId: string;
  readonly title: string;
  readonly summary: string;
  readonly risk: "write" | "destructive";
  readonly targetCount?: number | null;
  readonly sample?: readonly Readonly<Record<string, unknown>>[];
  readonly expiresAt: string;
}

export interface PluginMetric {
  readonly label: string;
  readonly value: string | number;
}

/** Python runtime result — this exact shape is shared through WPF unchanged. */
export interface PluginResult {
  readonly contract: "vibetable.plugin-result.v1";
  readonly status: "success" | "warning" | "error";
  readonly summary: string;
  readonly metrics: readonly PluginMetric[];
  readonly table: Readonly<Record<string, unknown>> | null;
  readonly artifacts: readonly Readonly<Record<string, unknown>>[];
  readonly refresh: Readonly<Record<string, unknown>> | null;
  readonly warnings: readonly string[];
}

/** Host-owned task snapshot — revision lives on PluginEventEnvelope, not the task. */
export interface PluginTaskSnapshot {
  /** Native Host surface at task creation; missing Worker source is never a current frame. */
  readonly surfaceToken?: string | null;
  readonly installationId?: string | null;
  /** Installation revision captured by the task creator, never inferred from the catalog. */
  readonly installationRevision?: number | null;
  readonly taskId: string;
  readonly runId: string;
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly actionId: string;
  readonly projectKey: string;
  readonly collection: string | null;
  readonly targetCount: number;
  readonly risk: PluginRisk;
  readonly state: PluginTaskState;
  readonly cancelRequested: boolean;
  readonly progress?: PluginRuntimeProgress | null;
  readonly result: PluginResult | null;
  readonly error: PluginSafeError | null;
}

export interface PluginRuntimeProgress {
  readonly current: number;
  readonly total: number;
  readonly message: string;
  readonly cancellable: boolean;
}

export interface PluginRuntimeConfirmationPreview {
  readonly summary: readonly Readonly<Record<string, unknown>>[];
  readonly sampleRows: readonly Readonly<Record<string, unknown>>[];
  readonly affectedCount: number;
  readonly warnings: readonly string[];
}

export interface PluginRuntimePendingConfirmation {
  readonly interactionId: string;
  readonly risk: PluginRisk;
  readonly title: string;
  readonly preview: PluginRuntimeConfirmationPreview;
  readonly expiresAt: number;
}

export interface PluginInteractionSnapshot {
  readonly runId: string;
  readonly projectKey: string;
  readonly pluginId: string;
  readonly actionId: string;
  readonly caller: string;
  readonly progress: PluginRuntimeProgress | null;
  readonly pendingConfirmation: PluginRuntimePendingConfirmation | null;
  readonly cancelRequested: boolean;
}

export interface PluginSafeError {
  readonly contract: "vibetable.plugin-error.v1";
  readonly code: string;
  readonly message: string;
  readonly recoverability: "retry" | "reconfigure" | "reinstall" | "none";
  readonly pluginId: string | null;
  readonly actionId: string | null;
  readonly runId: string | null;
  readonly details: Readonly<Record<string, unknown>>;
  readonly causeId: string | null;
}

export interface PluginInteractionResolveResult {
  readonly status: "resolved" | "already-resolved" | "expired";
  readonly decision: "approved" | "rejected" | null;
}

/** Web-only projection. It never crosses HostBridge. */
export interface PluginTaskViewSnapshot extends PluginTaskSnapshot {
  readonly revision: number;
  /** Local presentation ordering of accepted task reports; never an authority revision or frame field. */
  readonly observationOrder?: number;
  readonly progressPercent?: number | null;
  readonly progressMessage?: string | null;
  readonly confirmation?: WebPluginConfirmationPreview | null;
}

export interface PluginSurfaceThemeSnapshot {
  readonly contract: "vibetable.plugin-theme.v1";
  readonly mode: "light" | "dark";
  readonly locale: "zh-CN" | "en-US";
  readonly density: "comfortable" | "compact";
  readonly variables: Readonly<Record<
    | "--vt-plugin-bg"
    | "--vt-plugin-surface"
    | "--vt-plugin-text"
    | "--vt-plugin-text-muted"
    | "--vt-plugin-border"
    | "--vt-plugin-primary"
    | "--vt-plugin-danger"
    | "--vt-plugin-radius"
    | "--vt-plugin-space-unit",
    string
  >>;
}

export interface PluginSurfaceEventPayload {
  readonly contract: "vibetable.plugin-surface.v1";
  readonly surfaceToken: string;
  readonly event: "ready" | "close" | "action";
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface PluginSurfaceHostMessage {
  readonly contract: "vibetable.plugin-surface.v1";
  readonly surfaceToken: string;
  readonly event: "themeChanged";
  readonly payload: PluginSurfaceThemeSnapshot;
}

export interface PluginEventEnvelope {
  readonly contract: "vibetable.plugin-event.v1";
  readonly eventType: "plugin.catalog.changed" | "plugin.task.changed" | "plugin.interaction.requested" | "plugin.surface.message";
  readonly projectKey: string;
  readonly entityId: string;
  readonly revision: number;
  readonly snapshot: Readonly<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// Presets and content versions
// ---------------------------------------------------------------------------

export interface PresetView {
  readonly filters: readonly FilterExpression[];
  readonly sorts: readonly SortCondition[];
  readonly groups?: readonly GroupCondition[];
  readonly summaries?: readonly SummaryCondition[];
	readonly collapsedGroupKeys?: readonly string[];
  readonly search: string;
  readonly visibleFields: readonly string[];
  readonly layout: string;
  readonly kind?: "table" | "calendar" | "timeline" | "kanban" | "gallery";
  readonly dateField?: string | null;
  readonly endDateField?: string | null;
  readonly titleField?: string | null;
  readonly groupField?: string | null;
  readonly coverField?: string | null;
  readonly columns?: readonly ColumnState[];
  readonly density?: "compact" | "comfortable" | "cozy";
  readonly isDefault?: boolean;
}

export interface PresetEntry {
  readonly id: string;
  readonly collection: string;
  readonly name: string;
  readonly scope: "personal" | "system" | "role";
  readonly view: PresetView;
  readonly userId?: string | null;
  readonly revision: string;
  readonly changeSetId?: string | null;
  readonly emittedEvents: readonly string[];
}

export interface PresetsResult {
  readonly collection: string;
  readonly presets: readonly PresetEntry[];
}

export interface ContentVersionEntry {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly outdated: boolean;
  readonly mainHash: string;
  readonly revision: string;
  readonly changeSetId?: string | null;
  readonly emittedEvents: readonly string[];
}

export interface VersionsResult {
  readonly collection: string;
  readonly itemId: string;
  readonly versions: readonly ContentVersionEntry[];
}

export interface VersionCompareResult {
  readonly collection: string;
  readonly itemId: string;
  readonly versionId: string;
  readonly outdated: boolean;
  readonly mainHash: string;
  readonly versionRevision: string;
  readonly differences: Readonly<Record<string, {
    readonly main: unknown;
    readonly version: unknown;
  }>>;
}

export interface VersionSaveResult {
  readonly saved: string;
  readonly changeSetId: string;
  readonly revisionId: string;
  readonly metadataRevision: string;
  readonly status: "applied";
  readonly emittedEvents: readonly string[];
}

export interface VersionPromoteResult {
  readonly promoted: string;
  readonly restoredToRevision: string;
  readonly result: Readonly<Record<string, unknown>>;
}

export interface DeletePresetVersionResult {
  readonly deleted: string;
}

// ---------------------------------------------------------------------------
// Host bridge envelope
// ---------------------------------------------------------------------------

export type DailyQuoteProvider = "hitokoto" | "jinrishici" | "quotable";
export type DailyQuoteRequestStyle =
  | "mixed"
  | "inspiring"
  | "literary"
  | "philosophy"
  | "poetry"
  | "lighthearted";

export interface DailyQuoteFetchRequest {
  readonly provider: DailyQuoteProvider;
  readonly style: DailyQuoteRequestStyle;
  readonly locale: "zh-CN" | "en-US";
}

export interface DailyQuoteFetchResult {
  readonly text: string;
  readonly attribution: string;
  readonly url: string;
}

/**
 * Outbound (web -> host) message types produced by this layer.
 * The bridge never forwards arbitrary types; this is a closed whitelist.
 */
export type WebMessageType =
  | "app.ready"
  | "host.startupRetryRequested"
  | "host.startupCancelRequested"
  | "database.openRequested"
  | "table.selected"
  | "table.updateCellRequested"
  | "table.insertRowRequested"
  | "table.deleteRowsRequested"
  | "field.settings.describe"
  | "field.change.plan"
  | "field.change.apply"
  | "field.change.status"
  | "field.change.cancel"
  | "field.recycleBin.list"
  | "schema.getTable"
  | "contentProfile.load"
  | "contentProfile.commit"
  | "contentProfile.delete"
  | "recordDocumentLink.list"
  | "recordDocumentLink.listByDocument"
  | "recordDocumentLink.previewMatches"
  | "recordDocumentLink.applyMatches"
  | "recordDocumentLink.commit"
  | "recordDocumentLink.repair"
  | "recordDocumentLink.delete"
  | "materialGroup.listByDocument"
  | "materialGroup.commit"
  | "materialGroup.delete"
  | "query.page"
  | "query.cursorOpen"
  | "query.cursorFetch"
  | "mutation.preview"
  | "mutation.apply"
  | "formula.validate"
  | "formula.draft.validate"
  | "formula.preview"
  | "file.list"
  | "file.uploadRequested"
  | "file.replaceRequested"
  | "file.removeRequested"
  | "file.previewRequested"
  | "file.downloadRequested"
  | "events.reconcile"
  | "schema.describe"
  | "relation.inspectPair"
  | "relation.searchTargets"
  | "relation.createTarget"
  | "relation.updateSingle"
  | "relation.previewDelta"
  | "relation.applyDelta"
  | "lookup.draft.preview"
  | "lookup.list"
  | "lookup.query"
	| "lookup.valuePage"
  | "settings.readWorkCalendar"
  | "settings.commitWorkCalendar"
  | "preset.list"
  | "preset.save"
  | "preset.delete"
  | "command.list"
  | "sourceImport.open"
  | "command.run"
  | "shortcut.list"
  | "shortcut.save"
  | "shortcut.delete"
  | "shortcut.launch"
  | "version.list"
  | "version.create"
  | "version.save"
  | "version.compare"
  | "version.promote"
  | "version.delete"
  // B3 query + state requests.
  | "table.queryRequested"
  | "table.cursorRequested"
  | "gridState.get"
  | "gridState.save"
  // B2 paste preview + apply requests.
  | "table.previewPasteRequested"
  | "table.applyPasteRequested"
  | "data.importSourceRequested"
  | "data.exportTargetRequested"
  | "data.importHistory"
  | "data.previewImport"
  | "data.applyImport"
  | "data.export"
  | "task.create"
  | "task.cancel"
  | "task.status"
  | "dailyQuote.fetch"
  // Revision audit + two-phase safe restore requests.
  | "history.queryRequested"
  | "history.previewRestoreRequested"
  | "history.applyRestoreRequested"
  // Web-first document workspace requests. Every local action uses an opaque handle.
  | "document.listRequested"
  | "document.unlinkedRecordsRequested"
  | "document.recordPinsRequested"
  | "document.recordSelectionVersionRequested"
  | "document.importRequested"
  | "document.externalDropRequested"
  | "document.dragOutRequested"
  | "document.transferRequested"
  | "document.openRequested"
  | "document.previewRequested"
  | "document.diffRequested"
  | "document.diffCancelRequested"
  | "document.diffPageRequested"
  | "document.diffCloseRequested"
  | "document.diffExportRequested"
  | "document.revealRequested"
  | "document.relinkRequested"
  // Table-admin requests.
  | "tableAdmin.createRequested"
  | "tableAdmin.createFromDocumentsRequested"
  | "tableAdmin.duplicateRequested"
  | "tableAdmin.verifyCreateRequested"
  | "tableAdmin.deleteRequested"
  | "plugin.catalog.list"
  | "plugin.audit.list"
  | "plugin.audit.page"
  | "plugin.protection.list"
  | "plugin.protection.describe"
  | "plugin.protection.enable"
  | "plugin.protection.release"
  | "plugin.cleanup.listPending"
  | "plugin.install.inspect"
  | "plugin.install.github.inspect"
  | "plugin.install.commit"
  | "plugin.install.cancel"
  | "plugin.lifecycle.setEnabled"
  | "plugin.lifecycle.upgrade"
  | "plugin.lifecycle.rollback"
  | "plugin.lifecycle.uninstall"
  | "plugin.action.describe"
  | "plugin.action.start"
  | "plugin.interaction.resolve"
  | "plugin.task.cancel"
  | "plugin.task.get"
  | "plugin.surface.event"
  // Open the embedded data administration surface in this webview.
  | "admin.openRequested"
  | "query.view";

/**
 * Inbound (host -> web) message types consumed by this layer.
 * Unknown inbound types are dropped after a diagnostic callback.
 */
export type HostMessageType =
  | "gridState.get"
  | "gridState.save"
  | "host.startupStateChanged"
  | "host.pluginChrome"
  | "database.opened"
  | "database.openCancelled"
  | "plugin.projectContext.unavailable"
  | "table.pageLoaded"
  | "table.datasetReady"
  | "table.windowLoaded"
  | "operation.failed"
  | "table.editSchemaLoaded"
  | "table.editCommitted"
  | "table.editRejected"
  | "table.rowsInserted"
  | "table.rowsDeleted"
  | "data.changed"
  | "task.changed"
  | "realtime.recovered"
  | "data.importSourceRequested"
  | "data.importHistory"
  | "data.exportTargetRequested"
  | "data.previewImport"
  | "data.applyImport"
  | "data.export"
  | "task.create"
  | "task.cancel"
  | "task.status"
  | "dailyQuote.fetch"
  | "field.settings.describe"
  | "field.change.plan"
  | "field.change.apply"
  | "field.change.status"
  | "field.change.cancel"
  | "field.recycleBin.list"
  | "schema.getTable"
  | "contentProfile.load"
  | "contentProfile.commit"
  | "contentProfile.delete"
  | "recordDocumentLink.list"
  | "recordDocumentLink.listByDocument"
  | "recordDocumentLink.previewMatches"
  | "recordDocumentLink.applyMatches"
  | "recordDocumentLink.commit"
  | "recordDocumentLink.repair"
  | "recordDocumentLink.delete"
  | "materialGroup.listByDocument"
  | "materialGroup.commit"
  | "materialGroup.delete"
  | "query.page"
  | "query.cursorOpen"
  | "query.view"
  | "query.cursorFetch"
  | "mutation.preview"
  | "mutation.apply"
  | "formula.validate"
  | "formula.draft.validate"
  | "formula.preview"
  | "file.list"
  | "file.uploadRequested"
  | "file.replaceRequested"
  | "file.removeRequested"
  | "file.previewRequested"
  | "file.downloadRequested"
  | "events.reconcile"
  | "schema.describe"
  | "relation.inspectPair"
  | "relation.searchTargets"
  | "relation.createTarget"
  | "relation.updateSingle"
  | "relation.previewDelta"
  | "relation.applyDelta"
  | "lookup.draft.preview"
  | "lookup.list"
  | "lookup.query"
	| "lookup.valuePage"
  | "settings.readWorkCalendar"
  | "settings.commitWorkCalendar"
  | "preset.list"
  | "preset.save"
  | "preset.delete"
  | "command.list"
  | "sourceImport.open"
  | "command.run"
  | "shortcut.list"
  | "shortcut.save"
  | "shortcut.delete"
  | "shortcut.launch"
  | "version.list"
  | "version.create"
  | "version.save"
  | "version.compare"
  | "version.promote"
  | "version.delete"
  // B2 paste preview + apply outcomes.
  | "table.pastePreviewReady"
  | "table.pasteApplied"
  // Revision audit + two-phase safe restore outcomes.
  | "history.pageLoaded"
  | "history.restorePreviewReady"
  | "history.restoreApplied"
  // Web-first document workspace outcomes.
  | "document.listLoaded"
  | "document.unlinkedRecordsLoaded"
  | "document.recordPinsLoaded"
  | "document.recordSelectionVersionLoaded"
  | "document.actionCompleted"
  | "document.diffCompleted"
  | "document.diffCancelCompleted"
  | "document.diffPageCompleted"
  | "document.diffCloseCompleted"
  | "document.diffExportCompleted"
  | "document.operationFailed"
  | "document.workspaceChanged"
  // Collections-changed notifications.
  | "database.collectionsChanged"
  | "plugin.catalog.changed"
  | "plugin.task.changed"
  | "plugin.interaction.requested"
  | "plugin.surface.message"
  // Fixed request replies echo their use-case type and requestId.
  | "plugin.catalog.list"
  | "plugin.audit.list"
  | "plugin.audit.page"
  | "plugin.protection.list"
  | "plugin.protection.describe"
  | "plugin.protection.enable"
  | "plugin.protection.release"
  | "plugin.cleanup.listPending"
  | "plugin.install.inspect"
  | "plugin.install.github.inspect"
  | "plugin.install.commit"
  | "plugin.install.cancel"
  | "plugin.lifecycle.setEnabled"
  | "plugin.lifecycle.upgrade"
  | "plugin.lifecycle.rollback"
  | "plugin.lifecycle.uninstall"
  | "plugin.action.describe"
  | "plugin.action.start"
  | "plugin.interaction.resolve"
  | "plugin.task.cancel"
  | "plugin.task.get"
  | "plugin.surface.event";

/** Frozen v1 provider-neutral realtime envelope from the local data service. */
export interface DataChangedEvent {
  readonly contractVersion: "2.0";
  readonly topic: "data.changed";
  readonly eventId: string;
  readonly sequence: number;
  readonly occurredAt: string;
  readonly schemaRevision: string;
  readonly dataRevision: string;
  readonly changeSetId: string;
  readonly tableId: string;
  readonly recordIds: readonly string[];
  readonly operation: "create" | "update" | "archive" | "restore" | "delete";
}

export interface TaskChangedEvent {
  readonly contractVersion: "2.0";
  readonly topic: "task.changed";
  readonly eventId: string;
  readonly sequence: number;
  readonly occurredAt: string;
  readonly taskId: string;
  readonly taskType: "formulaBackfill" | "import" | "export" | "reconcile";
  readonly state: "pending" | "running" | "succeeded" | "failed" | "cancelled";
  readonly progress: number;
  readonly cursor: string | null;
  readonly error: ProductContractError | null;
}

/** Exact `ProductError` shape carried by product realtime task payloads. */
export interface ProductContractError {
  readonly contractVersion: "2.0";
  readonly code: string;
  readonly path: string | null;
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly retryable: boolean;
}

/** Current Go-owned formula state, intentionally not a synthetic task event. */
export interface FormulaTaskState {
  readonly taskId: string;
  readonly state: "pending" | "running";
  readonly progress: number;
  readonly cursor: string | null;
  readonly error: ProductContractError | null;
}

/** Original retained Go terminal notification, separate from current activity. */
export interface FormulaTaskTerminalEvent extends TaskChangedEvent {
  readonly taskType: "formulaBackfill";
  readonly state: "succeeded" | "failed" | "cancelled";
}

/** Complete Go recovery payload for an unknown or expired realtime cursor. */
export interface RealtimeRecoverySnapshot {
  readonly contractVersion: "2.0";
  readonly topic: "realtime.recovered";
  readonly activeFormulaTasks: readonly FormulaTaskState[];
  readonly terminalNotifications: readonly FormulaTaskTerminalEvent[];
}

export interface SessionPathGrant {
  readonly grantId: string;
  readonly purpose: "import_source" | "export_target";
  readonly direction: "read" | "write";
  readonly displayName: string;
  readonly sizeBytes: number | null;
  readonly mimeType: string | null;
  readonly expiresAt: number;
}

export interface ImportPlan {
  readonly collection: string;
  readonly schemaRevision: string;
  readonly capabilityHash: string;
  readonly sourceHash: string;
  readonly summary: {
    readonly totalRows: number;
    readonly validRows: number;
    readonly errorRows: number;
    readonly warningRows: number;
    readonly errorCount: number;
    readonly warningCount: number;
  };
  readonly rows: readonly ImportPlanRow[];
  /** Raw file header as read for this preview; basis for explicit mappings. */
  readonly sourceColumns: readonly string[];
  readonly unmatchedColumns: readonly string[];
  readonly diagnostics: readonly ImportCellDiagnostic[];
  readonly token: { readonly token: string; readonly expiresAt: number; readonly consumed: boolean };
}

export interface ImportCellDiagnostic {
  readonly sheet: string;
  readonly row: number;
  readonly column: number;
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly originalValue: string;
}

export interface ImportRelationResolution {
  readonly targetField: string;
  readonly relationId: string;
  readonly matchField: string;
  readonly sourceValue: unknown;
  readonly state: "matched";
  readonly matchedPrimaryKey: unknown;
}

export interface ImportPlanRow {
  readonly sourceRow: number;
  readonly values: Readonly<Record<string, unknown>>;
  readonly diagnostics: readonly ImportCellDiagnostic[];
  readonly relationResolutions: readonly ImportRelationResolution[];
}

export interface ApplyImportResult {
  readonly collection: string;
  readonly createdCount: number;
  readonly updatedCount: number;
  readonly failedRows: readonly number[];
  readonly chunks: readonly ImportChunkResult[];
  readonly requestIds: readonly string[];
}

export interface ImportChunkResult {
  readonly chunkIndex: number;
  readonly createdRowKeys: readonly string[];
  readonly updatedRowKeys: readonly string[];
  readonly failedRows: readonly number[];
  readonly idempotencyKey: string;
}

export type ExportFormat = "csv" | "xlsx";

export interface ExportResult {
  readonly collection: string;
  readonly format: ExportFormat;
  readonly rowsWritten: number;
  readonly schemaRevision: string;
  readonly capabilityHash: string;
  readonly outputDisplayName: string;
}

export interface MutationAffectedRow {
  readonly recordId: string;
  readonly operation:
    | "insert"
    | "update"
    | "archive"
    | "restore"
    | "delete"
    | "setAttachments";
  readonly revision: string;
  readonly digest: string;
}

/** Authoritative result returned by every committed MutationKernel write. */
export interface MutationReceipt {
  readonly contractVersion: "2.0";
  readonly status: "applied" | "replayed" | "pending" | "rejected";
  readonly changeSetId: string | null;
  readonly affectedRows: readonly MutationAffectedRow[];
  readonly computedFields: Readonly<
    Record<string, Readonly<Record<string, unknown>>>
  >;
  readonly newRevision: string | null;
  readonly emittedEvents: readonly string[];
  readonly warnings: readonly ProductErrorPayload[];
}

export interface DataTaskStatus {
  readonly taskId: string;
  readonly kind: "data.import" | "data.export" | "data.previewImport";
  readonly state: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "aborted";
  readonly progress: { readonly done: number; readonly total: number; readonly message: string };
  readonly result: unknown;
  readonly error: string | null;
}

/** Envelope posted to / received from the host. */
export interface BridgeMessage<P = unknown> {
  readonly type: string;
  readonly requestId?: string;
  /** Active workspace authority for non-v2 product requests. */
  readonly scope?: unknown;
  /**
   * Workspace v2 requests duplicate their closed RPC wire at the bridge
   * envelope boundary so the desktop router can validate scope before
   * dispatching the payload.
   */
  readonly wire?: unknown;
  /** True only when sent through WebView2's native AdditionalObjects channel. */
  readonly nativeObjects?: true;
  readonly payload?: P;
}

/** Map of (inbound) message type -> resolved payload type, for typed handlers. */
export interface HostPayloadMap {
  "gridState.get": GridStateResult;
  "gridState.save": GridStateResult;
  "host.startupStateChanged": StartupStatePayload;
  "host.pluginChrome": HostPluginChromePayload;
  "database.opened": DatabaseOpenedPayload;
  "database.openCancelled": { readonly openId: string; readonly reason: string };
  "plugin.projectContext.unavailable": { readonly reason: string };
  "table.pageLoaded": TablePageLoadedPayload;
  "table.datasetReady": DatasetReadyPayload;
  "table.windowLoaded": TablePage;
  "operation.failed": OperationFailedPayload;
  "table.editSchemaLoaded": EditSchemaResult;
  "table.editCommitted": UpdateCellResult;
  "table.editRejected": MutationErrorPayload;
  "table.rowsInserted": InsertRowResult;
  "table.rowsDeleted": DeleteRowsResult;
  "data.changed": DataChangedEvent;
  "task.changed": TaskChangedEvent;
  "realtime.recovered": RealtimeRecoverySnapshot;
  "data.importSourceRequested": SessionPathGrant;
  "data.exportTargetRequested": SessionPathGrant;
  "data.previewImport": ImportPlan;
  "data.importHistory": ImportHistoryResult;
  "data.applyImport": ApplyImportResult;
  "data.export": ExportResult;
  "task.create": DataTaskStatus;
  "task.cancel": DataTaskStatus;
  "task.status": DataTaskStatus;
  "dailyQuote.fetch": DailyQuoteFetchResult;
  "field.settings.describe": FieldSettingsDescribeResultV2;
  "field.change.plan": FieldChangePlanV2;
  "field.change.apply": FieldApplyReceiptV2;
  "field.change.status": FieldMigrationStatusV2;
  "field.change.cancel": FieldMigrationStatusV2;
  "field.recycleBin.list": FieldRecycleBinResultV2;
  "schema.getTable": SchemaSnapshotV2;
  "contentProfile.load": ContentProfileSnapshot;
  "contentProfile.commit": ContentProfileSnapshot;
  "contentProfile.delete": ContentProfileDeleteResult;
  "recordDocumentLink.list": RecordDocumentLinkListResult;
  "recordDocumentLink.listByDocument": RecordDocumentLinkByDocumentResult;
  "recordDocumentLink.previewMatches": DocumentMatchPreview;
  "recordDocumentLink.applyMatches": DocumentMatchReceipt;
  "recordDocumentLink.commit": RecordDocumentLinkSnapshot;
  "recordDocumentLink.repair": RecordDocumentLinkSnapshot;
  "recordDocumentLink.delete": RecordDocumentLinkDeleteResult;
  "materialGroup.listByDocument": MaterialGroupByDocumentResult;
  "materialGroup.commit": MaterialGroupSnapshot;
  "materialGroup.delete": MaterialGroupDeleteResult;
  "query.page": Readonly<Record<string, unknown>>;
  "query.view": QueryViewResult;
  "query.cursorOpen": QueryCursorWindow;
  "query.cursorFetch": QueryCursorWindow;
  "mutation.preview": Readonly<Record<string, unknown>>;
  "mutation.apply": MutationReceipt;
  "formula.validate": Readonly<Record<string, unknown>>;
  "formula.draft.validate": FormulaDraftValidationResult;
  "formula.preview": { readonly values: Readonly<Record<string, unknown>> };
  "file.list": AttachmentListResult;
  "file.uploadRequested": MutationReceipt;
  "file.replaceRequested": MutationReceipt;
  "file.removeRequested": MutationReceipt;
  "file.previewRequested": AttachmentPreviewResult;
  "file.downloadRequested": AttachmentDownloadResult;
  "events.reconcile": Readonly<Record<string, unknown>>;
  "schema.describe": SchemaDescribeResult;
  "relation.inspectPair": RelationInspectionReport;
  "relation.searchTargets": RelationSearchResult;
  "relation.createTarget": RelationCreateTargetResult;
  "relation.updateSingle": RelationSingleUpdateResult;
  "relation.previewDelta": RelationDeltaPreview;
  "relation.applyDelta": RelationDeltaResult;
  "lookup.draft.preview": { readonly cell: LookupCellValue | null };
  "lookup.list": LookupListResult;
  "lookup.query": LookupQueryResult;
	"lookup.valuePage": LookupCellValue;
  "settings.readWorkCalendar": SharedWorkCalendarResult;
  "settings.commitWorkCalendar": SharedWorkCalendarResult;
  "preset.list": PresetsResult;
  "preset.save": PresetEntry;
  "preset.delete": DeletePresetVersionResult;
  "command.list": { readonly commands: readonly HostCommandEntry[] };
  "sourceImport.open": { readonly cancelled: boolean; readonly taskId: string | null };
  "command.run": { readonly commandId: string; readonly success: boolean; readonly output: ExportResult; readonly error: string | null };
  "shortcut.list": { readonly shortcuts: readonly HostShortcut[] };
  "shortcut.save": HostShortcut;
  "shortcut.delete": { readonly deleted: string };
  "shortcut.launch": { readonly shortcutId: string; readonly launched: boolean; readonly blockedReason: string | null; readonly output: ExportResult | null };
  "version.list": VersionsResult;
  "version.create": ContentVersionEntry;
  "version.save": VersionSaveResult;
  "version.compare": VersionCompareResult;
  "version.promote": VersionPromoteResult;
  "version.delete": DeletePresetVersionResult;
  "table.pastePreviewReady": PastePlan;
  "table.pasteApplied": ApplyPasteResult;
  "history.pageLoaded": HistoryPage;
  "history.restorePreviewReady": RestorePreview;
  "history.restoreApplied": RestoreResult;
  "document.listLoaded": DocumentListLoadedPayload;
  "document.unlinkedRecordsLoaded": UnlinkedRecordPage;
  "document.recordPinsLoaded": RecordPinPage;
  "document.recordSelectionVersionLoaded": Pick<UnlinkedRecordPage, "tableId" | "version">;
  "document.actionCompleted": DocumentActionCompletedPayload;
  "document.diffCompleted": DocumentDiffCompletedPayload;
  "document.diffCancelCompleted": DocumentDiffCancelCompletedPayload;
  "document.diffPageCompleted": DocumentDiffChangePageResult;
  "document.diffCloseCompleted": { readonly sessionId: string };
  "document.diffExportCompleted": DocumentDiffExportResult;
  "document.operationFailed": DocumentOperationFailedPayload;
  "document.workspaceChanged": DocumentWorkspaceChangedPayload;
  // Collections-changed notifications.
  "database.collectionsChanged": CollectionsChangedPayload;
  "plugin.catalog.changed": PluginEventEnvelope;
  "plugin.task.changed": PluginEventEnvelope;
  "plugin.interaction.requested": PluginEventEnvelope;
  "plugin.surface.message": PluginSurfaceHostMessage;
  "plugin.catalog.list": readonly PluginSnapshot[];
  "plugin.audit.list": readonly PluginAuditEvent[];
  "plugin.audit.page": PluginAuditSummaryPage;
  "plugin.protection.list": readonly PluginFieldProtectionListItem[];
  "plugin.protection.describe": PluginFieldProtectionDetails;
  "plugin.protection.enable": PluginFieldProtectionDetails;
  "plugin.protection.release": PluginFieldProtectionDetails;
  "plugin.cleanup.listPending": readonly PluginAuditEvent[];
  "plugin.install.inspect": PluginInstallPlan;
  "plugin.install.github.inspect": PluginInstallPlan;
  "plugin.install.commit": PluginSnapshot;
  "plugin.install.cancel": { readonly cancelled: boolean };
  "plugin.lifecycle.setEnabled": PluginSnapshot;
  "plugin.lifecycle.upgrade": PluginSnapshot;
  "plugin.lifecycle.rollback": PluginSnapshot;
  "plugin.lifecycle.uninstall": PluginUninstallResult;
  "plugin.action.describe": PluginActionAvailability;
  "plugin.action.start": PluginTaskSnapshot;
  "plugin.interaction.resolve": PluginInteractionResolveResult;
  "plugin.task.cancel": PluginTaskSnapshot;
  "plugin.task.get": PluginTaskSnapshot;
  "plugin.surface.event": { readonly accepted: boolean };
}

/** Map of (outbound) message type -> payload type, for typed requests. */
export interface WebPayloadMap {
  "app.ready": { readonly phase?: "shell" | "business" };
  "host.startupRetryRequested": Record<string, never>;
  "host.startupCancelRequested": Record<string, never>;
  "database.openRequested": DatabaseOpenRequestedPayload;
  "table.selected": TableSelectedPayload;
  "table.updateCellRequested": UpdateCellRequestedPayload;
  "table.insertRowRequested": InsertRowRequestedPayload;
  "table.deleteRowsRequested": DeleteRowsRequestedPayload;
  "field.settings.describe": {
    readonly tableId: string;
    readonly fieldId?: string;
  };
  "field.change.plan": FieldChangeIntentV2;
  "field.change.apply": FieldApplyRequestV2;
  "field.change.status": { readonly jobId: string };
  "field.change.cancel": { readonly jobId: string };
  "field.recycleBin.list": { readonly tableId: string };
  "schema.getTable": { readonly tableId: string };
  "contentProfile.load": ContentProfileLoadRequest;
  "contentProfile.commit": ContentProfileCommitRequest;
  "contentProfile.delete": ContentProfileDeleteRequest;
  "recordDocumentLink.list": RecordDocumentLinkListRequest;
  "recordDocumentLink.listByDocument": RecordDocumentLinkByDocumentRequest;
  "recordDocumentLink.previewMatches": DocumentMatchRequest;
  "recordDocumentLink.applyMatches": ApplyDocumentMatchesRequest;
  "recordDocumentLink.commit": RecordDocumentLinkCommitRequest;
  "recordDocumentLink.repair": RecordDocumentLinkRepairRequest;
  "recordDocumentLink.delete": RecordDocumentLinkDeleteRequest;
  "materialGroup.listByDocument": MaterialGroupByDocumentRequest;
  "materialGroup.commit": MaterialGroupCommitRequest;
  "materialGroup.delete": MaterialGroupDeleteRequest;
  "query.page": Readonly<Record<string, unknown>>;
  "query.view": QueryViewRequestPayload;
  "query.cursorOpen": {
    readonly tableId: string;
    readonly query: Readonly<Record<string, unknown>>;
  };
  "query.cursorFetch": { readonly cursor: string };
  "mutation.preview": Readonly<Record<string, unknown>>;
  "mutation.apply": Readonly<Record<string, unknown>>;
  "formula.validate": {
    readonly tableId: string;
    readonly field: import("./schemaV2").FieldDefinitionV2;
  };
  "formula.draft.validate": FormulaDraftValidateParams;
  "formula.preview": FormulaPreviewRpcPayload;
  "file.list": {
    readonly tableId: string;
    readonly recordId: string;
    readonly fieldId: string;
  };
  "file.uploadRequested": AttachmentCellActionPayload;
  "file.replaceRequested": AttachmentReplacePayload;
  "file.removeRequested": AttachmentRemovePayload;
  "file.previewRequested": AttachmentDownloadPayload;
  "file.downloadRequested": AttachmentDownloadPayload;
  "events.reconcile": {
    readonly tableId: string;
    readonly schemaRevision: string;
    readonly dataRevision: string;
  };
  "schema.describe": SchemaDescribeParams;
  "relation.inspectPair": RelationInspectionRequest;
  "relation.searchTargets": RelationSearchParams;
  "relation.createTarget": RelationCreateTargetParams;
  "relation.updateSingle": RelationUpdateSingleParams;
  "relation.previewDelta": RelationDelta;
  "relation.applyDelta": RelationDelta;
  "lookup.draft.preview": {
    readonly tableId: string;
    readonly schemaRevision: string;
    readonly sourceSchemaRevision: string;
    readonly lookup: NonNullable<import("./schemaV2").FieldDraftV2["lookup"]>;
  };
  "lookup.list": { readonly collection: string };
  "lookup.query": LookupQueryParams;
	"lookup.valuePage": LookupValuePageParams;
  "settings.readWorkCalendar": Record<string, never>;
  "settings.commitWorkCalendar": SharedWorkCalendarCommit;
  "preset.list": { readonly collection: string };
  "preset.save": {
    readonly collection: string;
    readonly name: string;
    readonly view: PresetView;
    readonly presetId: string | null;
    readonly expectedRevision: string | null;
    readonly operationId: string;
  };
  "preset.delete": {
    readonly presetId: string;
    readonly expectedRevision: string;
    readonly operationId: string;
  };
  "command.list": Record<string, never>;
  "sourceImport.open":
    | { readonly provider: "feishuBase" }
    | { readonly provider: "localSheet"; readonly grantId: string };
  "command.run": { readonly commandId: "export.query"; readonly params: HostExportParameters };
  "shortcut.list": Record<string, never>;
  "shortcut.save": { readonly shortcut: HostShortcut };
  "shortcut.delete": { readonly shortcutId: string };
  "shortcut.launch": { readonly shortcutId: string; readonly params?: HostExportParameters };
  "version.list": { readonly collection: string; readonly itemId: string };
  "version.create": {
    readonly collection: string;
    readonly itemId: string;
    readonly key: string;
    readonly name: string;
    readonly operationId: string;
  };
  "version.save": {
    readonly collection: string;
    readonly itemId: string;
    readonly versionId: string;
    readonly values: Readonly<Record<string, unknown>>;
    readonly expectedRevision: string;
    readonly operationId: string;
  };
  "version.compare": {
    readonly collection: string;
    readonly itemId: string;
    readonly versionId: string;
  };
  "version.promote": {
    readonly collection: string;
    readonly itemId: string;
    readonly versionId: string;
    readonly mainHash: string;
    readonly expectedRevision: string;
    readonly operationId: string;
  };
  "version.delete": {
    readonly collection: string;
    readonly itemId: string;
    readonly versionId: string;
    readonly expectedRevision: string;
    readonly operationId: string;
  };
  // B3 query + state requests.
  "table.queryRequested": TableQueryRequestedPayload;
  "table.cursorRequested": TableCursorRequestedPayload;
  "gridState.get": { readonly table: string };
  "gridState.save": { readonly table: string; readonly state: GridState; readonly revision: string };
  // B2 paste preview + apply requests.
  "table.previewPasteRequested": PreviewPasteRequestedPayload;
  "table.applyPasteRequested": ApplyPasteRequestedPayload;
  "data.importSourceRequested": { readonly accept: readonly string[] };
  "data.exportTargetRequested": {
    readonly defaultName: string;
    readonly format: ExportFormat;
  };
  "data.previewImport": {
    readonly grantId: string;
    readonly collection: string;
    readonly schemaRevision: string;
    readonly mode: "create_only" | "upsert";
    readonly columnMapping: readonly Readonly<Record<string, unknown>>[];
  };
  "data.applyImport": {
    readonly grantId: string;
    readonly collection: string;
    readonly token: string;
    readonly mode: "create_only" | "upsert";
    readonly idempotencyPrefix: string;
  };
  "data.export": {
    readonly grantId: string;
    readonly collection: string;
    readonly query: Readonly<Record<string, unknown>>;
    readonly format: ExportFormat;
    readonly includeRelations: boolean;
    readonly lookupIds: readonly string[];
  };
  "task.create": {
    readonly kind: "data.import" | "data.export" | "data.previewImport";
    readonly params: Readonly<Record<string, unknown>>;
  };
  "task.cancel": { readonly taskId: string };
  "task.status": { readonly taskId: string };
  "data.importHistory": Readonly<Record<string, never>>;
  "dailyQuote.fetch": DailyQuoteFetchRequest;
  // Revision audit + two-phase safe restore requests.
  "history.queryRequested": HistoryQueryPayload;
  "history.previewRestoreRequested": HistoryPreviewRestorePayload;
  "history.applyRestoreRequested": HistoryApplyRestorePayload;
  "document.listRequested": DocumentListRequestedPayload;
  "document.unlinkedRecordsRequested": RecordPageQuery;
  "document.recordPinsRequested": RecordPageQuery;
  "document.recordSelectionVersionRequested": RecordDocumentScope;
  "document.importRequested": DocumentImportRequestedPayload;
  "document.externalDropRequested": DocumentImportRequestedPayload;
  "document.dragOutRequested": DocumentOpaqueHandlePayload;
  "document.transferRequested":
    | { readonly action: "copy" | "export" | "exportFolders" | "paste" | "cut" | "checkCut"; readonly handles: readonly string[]; readonly folder?: string }
    | { readonly action: "exportRevision"; readonly entryHandle: string; readonly documentId: string; readonly revisionId: string }
    | RecordPinExportRequest;
  "document.openRequested": DocumentHandlePayload & (
    | { readonly mode?: "chooseApplication"; readonly documentId?: never; readonly revisionId?: never }
    | { readonly mode: "revision" | "effective"; readonly documentId: string; readonly revisionId: string }
  );
  "document.previewRequested": DocumentHandlePayload & (
    | { readonly mode?: "inline" | "text" }
    | { readonly mode: "pane"; readonly paneId: string; readonly bounds: {
      readonly left: number; readonly top: number; readonly right: number; readonly bottom: number;
    } }
    | { readonly mode: "paneClose"; readonly paneId: string }
  );
  "document.diffRequested": DocumentDiffRequestedPayload;
  "document.diffCancelRequested": DocumentDiffCancelRequestedPayload;
  "document.diffPageRequested": DocumentDiffChangePageRequest;
  "document.diffCloseRequested": { readonly sessionId: string };
  "document.diffExportRequested": DocumentDiffExportRequest;
  "document.revealRequested": DocumentHandlePayload;
  "document.relinkRequested": DocumentOpaqueHandlePayload;
  // Table-admin requests.
  "tableAdmin.createRequested": TableAdminCreatePayload;
  "tableAdmin.createFromDocumentsRequested": DocumentTablePayload;
  "tableAdmin.duplicateRequested": TableAdminDuplicatePayload;
  "tableAdmin.verifyCreateRequested": { readonly createRequestId: string };
  "tableAdmin.deleteRequested": TableAdminDeletePayload;
  "plugin.catalog.list": { readonly projectKey: string };
  "plugin.audit.list": { readonly projectKey: string; readonly pluginId: string };
  "plugin.audit.page": { readonly projectKey: string; readonly pluginId: string; readonly cursor: string | null };
  "plugin.protection.list": PluginFieldProtectionProject;
  "plugin.protection.describe": PluginFieldProtectionIdentity;
  "plugin.protection.enable": PluginFieldProtectionEnable;
  "plugin.protection.release": PluginFieldProtectionRelease;
  "plugin.cleanup.listPending": { readonly projectKey: string };
  "plugin.install.inspect": {
    readonly projectKey: string;
    readonly projectRevision: string;
    readonly sourceLocation: string;
  };
  "plugin.install.github.inspect": {
    readonly projectKey: string;
    readonly projectRevision: string;
    readonly repository: string;
  };
  "plugin.install.commit": { readonly planId: string; readonly projectRevision: string };
  "plugin.install.cancel": { readonly planId: string };
  "plugin.lifecycle.setEnabled": {
    readonly projectKey: string;
    readonly pluginId: string;
    readonly enabled: boolean;
    readonly installationId: string;
    readonly expectedRevision: number;
  };
  "plugin.lifecycle.upgrade": {
    readonly projectKey: string;
    readonly pluginId: string;
    readonly planId: string;
    readonly projectRevision: string;
  };
  "plugin.lifecycle.rollback": { readonly projectKey: string; readonly pluginId: string };
  "plugin.lifecycle.uninstall": {
    readonly projectKey: string;
    readonly pluginId: string;
    readonly installationId: string;
    readonly expectedRevision: number;
    readonly cleanupPrivateSettings: boolean;
  };
  "plugin.action.describe": {
    readonly projectKey: string;
    readonly pluginId: string;
    readonly actionId: string;
    readonly context: PluginCommandContext;
    /** The confirmed surface session for token-specific promotion or binding. Without a token, the Host binds foreground sessions by key. */
    readonly surfaceToken?: string;
  };
  "plugin.action.start": {
    readonly projectKey: string;
    readonly pluginId: string;
    readonly actionId: string;
    readonly context: PluginCommandContext;
    readonly input: Readonly<Record<string, unknown>>;
  };
  "plugin.interaction.resolve": {
    readonly runId: string;
    readonly interactionId: string;
    readonly decision: "approved" | "rejected";
  };
  "plugin.task.cancel": { readonly taskId: string };
  "plugin.task.get": { readonly taskId: string };
  "plugin.surface.event": PluginSurfaceEventPayload;
  "admin.openRequested": {
    readonly floatingButtonEnabled: boolean;
    readonly confirmClose: boolean;
    readonly releaseWhenIdle: boolean;
  };
}

// ---------------------------------------------------------------------------
// Web-first startup lifecycle contracts
// ---------------------------------------------------------------------------

export type StartupPhase = "starting" | "ready" | "faulted";

export interface StartupLogEntry {
  readonly time: string;
  readonly source: string;
  readonly message: string;
}

export interface StartupStatePayload {
  readonly phase: StartupPhase;
  readonly stage?: string | null;
  readonly detail?: string | null;
  readonly canRetry?: boolean;
  readonly canCancel?: boolean;
  readonly logs?: readonly StartupLogEntry[];
}

/** #482 native host chrome intent (stop plugins / return to platform / manage). */
export interface HostPluginChromePayload {
  readonly action: "stopped" | "returnPlatform" | "manage";
}

/** Payload produced by the web layer for `table.queryRequested`. */
export interface TableQueryRequestedPayload {
  readonly windowRequestId?: string;
  readonly table: string;
  readonly includeEditSchema?: boolean;
  readonly query: TableQuery;
}

/**
 * `query.view` 请求（Product RPC）：权威 QueryPort 视图。行分页与分组
 * 分页独立，表头勾选值面板用 `limit:1` + 单字段 value 分组分页枚举
 * 去重值，不下载全部行。
 */
export interface QueryViewRequestPayload {
  readonly tableId: string;
  readonly view: {
    readonly query?: TableQuery;
    readonly groups?: readonly GroupCondition[];
    readonly summaries?: readonly SummaryCondition[];
    readonly groupOffset?: number;
    readonly groupLimit?: number;
  };
}

/** `query.view` 响应中的行分页（分组枚举场景仅需计数与快照）。 */
export interface QueryViewPage {
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly filteredRows?: number | null;
  readonly totalRows?: number | null;
  readonly snapshot?: QuerySnapshot | null;
}

/** `query.view` 响应：`groupRows[].key` 为原始值数组（null/0/false 保持原类型）。 */
export interface QueryViewResult {
  readonly page: QueryViewPage;
  readonly groupRows?: readonly ViewGroupRow[] | null;
  readonly groupOffset?: number | null;
  readonly groupLimit?: number | null;
  readonly hasMoreGroups?: boolean | null;
}

export interface TableCursorRequestedPayload {
  readonly windowRequestId?: string;
  readonly cursor: string;
}

/** Payload produced by the web layer for `table.previewPasteRequested`. */
export interface PreviewPasteRequestedPayload {
  readonly collection: string;
  readonly schemaRevision: string;
  readonly selection: SelectionSnapshot;
  readonly startCell: PasteStartCellPayload;
  readonly cells: readonly (readonly PasteCellPayload[])[];
}

/** Payload produced by the web layer for `table.applyPasteRequested`. */
export interface ApplyPasteRequestedPayload {
  readonly collection: string;
  readonly token: string;
  readonly idempotencyKey: string;
}

// ---------------------------------------------------------------------------
// G1 full-field history contracts
// ---------------------------------------------------------------------------

/** The user who triggered a ChangeSet. */
export interface HistoryActor {
  readonly userId: string | null;
  readonly displayName: string | null;
}

/** A scalar field change (text, number, date, boolean, enum, JSON). */
export interface ScalarFieldChange {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

/** A direct relation or file field change. */
export interface RelationFieldChange {
  readonly field: string;
  readonly kind: "m2o" | "o2m" | "m2m" | "file";
  readonly relatedCollection: string | null;
  readonly relatedItemId: string | null;
  readonly displayValue: string | null;
  readonly beforeItemId: string | null;
  readonly afterItemId: string | null;
  readonly beforeDisplayValue?: string | null;
  readonly afterDisplayValue?: string | null;
  readonly targetAvailable?: boolean;
}

/** One record inside an Activity-grouped change set. */
export interface HistoryRecordChange {
  readonly revisionId: string;
  readonly itemId: string;
  readonly recordLabel: string | null;
  readonly action: string;
  readonly scalarChanges: readonly ScalarFieldChange[];
  readonly relationChanges: readonly RelationFieldChange[];
}

/** One logical business change aggregating scalar + relation field changes. */
export interface HistoryChangeSet {
  readonly rootRevisionId: string;
  readonly changeSetId: string;
  readonly activityId: string | null;
  readonly itemId?: string | null;
  readonly recordLabel?: string | null;
  readonly revisionIds?: readonly string[];
  readonly affectedRecords?: number;
  readonly action: string;
  readonly timestamp: string;
  readonly actor: HistoryActor;
  readonly scalarChanges: readonly ScalarFieldChange[];
  readonly relationChanges: readonly RelationFieldChange[];
  readonly recordChanges?: readonly HistoryRecordChange[];
}

/** Paged result of reading ChangeSets. */
export interface HistoryPage {
  readonly collection: string;
  readonly scope?: RevisionHistoryScope;
  readonly itemId?: string | null;
  readonly field?: string | null;
  readonly changeSets: readonly HistoryChangeSet[];
  readonly total: number;
  readonly hasMore?: boolean;
  readonly capabilityHash: string;
  readonly schemaRevision: string;
  readonly archivedDefaultRevisionIds?: Readonly<Record<string, string>>;
}

/** A diagnostic for a single field in a restore preview. */
export interface RestoreDiagnostic {
  readonly field: string;
  readonly classification: "recoverable" | "readonly_system" | "derived" | "sensitive" | "schema_retired" | "permission_denied" | "incompatible" | "relation_unsafe";
  readonly severity: "warning" | "error";
  readonly code: string;
  readonly message: string;
}

/** Result of a restore preview (two-phase safe restore). */
export interface RestorePreview {
  readonly collection: string;
  readonly itemId: string;
  readonly scope?: Exclude<RevisionHistoryScope, "table">;
  readonly field?: string | null;
  readonly targetRevision: string;
  readonly currentHash: string;
  readonly schemaRevision: string;
  readonly scalarChanges: readonly ScalarFieldChange[];
  readonly relationChanges: readonly RelationFieldChange[];
  readonly diagnostics: readonly RestoreDiagnostic[];
  readonly canApply?: boolean;
  readonly restorableFields?: readonly string[];
  readonly token: string;
  readonly expiresAt: string;
}

/** Result of applying a restore. */
export interface RestoreResult {
  readonly collection: string;
  readonly itemId: string;
  readonly restoredToRevision: string;
  readonly newRevisionId: string | null;
  readonly item: Record<string, unknown>;
}

export type RevisionHistoryScope = "table" | "row" | "cell" | "archived";

/** Payload for `history.queryRequested`. Search is always evaluated by the host. */
export interface HistoryQueryPayload {
  readonly collection: string;
  readonly scope: RevisionHistoryScope;
  readonly itemId?: string;
  readonly field?: string;
  readonly search?: string;
  readonly dateFrom?: string;
  readonly dateTo?: string;
  readonly actorId?: string;
  readonly actions?: readonly string[];
  readonly recordId?: string;
  readonly limit: number;
  readonly offset: number;
}

/** Payload for `history.previewRestoreRequested`. */
export interface HistoryPreviewRestorePayload {
  readonly collection: string;
  readonly itemId: string;
  readonly scope: Exclude<RevisionHistoryScope, "table">;
  readonly field?: string;
  readonly targetRevision: string;
}

/** Payload for `history.applyRestoreRequested`. */
export interface HistoryApplyRestorePayload {
  readonly collection: string;
  readonly itemId: string;
  readonly token: string;
}

// ---------------------------------------------------------------------------
// G3 document workspace contracts
// ---------------------------------------------------------------------------

export type DocumentBridgeScope =
  | { readonly kind: "global" }
  | {
      readonly kind: "record";
      readonly collection: string;
      readonly itemId: string | number;
    };

export interface RecordDocumentScope {
  readonly tableId: string;
  readonly keyword: string;
  readonly filters: readonly FilterExpression[];
}

export interface RecordPageQuery {
  readonly recordScope: RecordDocumentScope;
  readonly labelFields: readonly string[];
  readonly offset: number;
  readonly limit: number;
}

export interface UnlinkedRecord {
  readonly recordId: string;
  readonly title: string | null;
  readonly summary: string | null;
}

export interface UnlinkedRecordPage {
  readonly tableId: string;
  readonly matchedRecords: number;
  readonly linkedRecords: number;
  readonly offset: number;
  readonly version: string;
  readonly items: readonly UnlinkedRecord[];
}

export type PinVersion = Pick<FileRevisionV2, "revisionId" | "kind" | "revisionOrdinal" | "localSequence" | "formalVersion">;

export interface RecordPin {
  readonly linkId: string;
  readonly recordId: string;
  readonly title: string | null;
  readonly summary: string | null;
  readonly role: RecordDocumentLinkSnapshot["link"]["role"];
  readonly documentId: string;
  readonly revisionId: string;
  readonly versions: {
    readonly relativePath: string | null;
    readonly pinned: PinVersion | null;
    readonly effective: PinVersion | null;
  };
}

export interface RecordPinPage {
  readonly tableId: string;
  readonly offset: number;
  readonly total: number;
  readonly version: string;
  readonly topologyRevision: number;
  readonly items: readonly RecordPin[];
}

export interface RecordPinExportRequest {
  readonly action: "exportRevisions";
  readonly query: RecordPageQuery;
  readonly version: string;
  readonly topologyRevision: number;
  readonly selections: readonly { readonly entryHandle: string; readonly pin: RecordPin }[];
}

export interface RecordPinExportReceipt {
  readonly action: "exportRevisions";
  readonly count: number;
  readonly cancelled: boolean;
  readonly failure: string | null;
  readonly items: readonly {
    readonly documentId: string;
    readonly revisionId: string;
    readonly status: "delivered" | "notDelivered" | "unknown";
    readonly fileName: string | null;
  }[];
}

export interface RecordDocumentSummary {
  readonly matchedRecords: number;
  readonly linkedRecords: number;
  readonly documentCount: number;
  readonly version: string;
}

// The host selects the dedicated read method for scoped requests. The
// renderer-public fileHistory.queryDocuments contract remains unchanged.
export interface DocumentListQuery extends FileDocumentQuery {
  readonly recordScope?: RecordDocumentScope;
}

export interface DocumentListRequestedPayload {
  readonly scope: DocumentBridgeScope;
  readonly authority: "workspace";
  readonly query: DocumentListQuery;
}


interface NativeDocumentOperationOrigin {
  /** Opaque renderer service/epoch marker echoed by the host on native document notices. */
  readonly originId?: string;
}

export interface DocumentImportRequestedPayload extends NativeDocumentOperationOrigin {
  readonly mode?: "folder";
  readonly folder?: string;
  readonly scope: DocumentBridgeScope;
}

export interface DocumentOpaqueHandlePayload extends NativeDocumentOperationOrigin {
  readonly handle: string;
}

export interface DocumentHandlePayload {
  readonly entryHandle: string;
}

export interface DocumentDiffRequestedPayload {
  readonly entryHandle: string;
  readonly operationId: string;
  readonly historicalRevisionId: string;
  readonly expectedEffectiveRevisionId: string;
}

export interface DocumentDiffCancelRequestedPayload {
  readonly entryHandle: string;
  readonly operationId: string;
}

export interface DocumentDiffCancelCompletedPayload {
  readonly entryHandle: string;
  readonly cancelled: boolean;
}

export type DocumentDiffCompletedPayload = DocumentDiffSessionResult;

export interface DocumentBridgeEntry {
  readonly documentId: string;
  readonly entryHandle: string;
  readonly relativePath: string;
  readonly displayName: string;
  readonly extension: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly effectiveRevisionCreatedAt: string;
  readonly formalVersion: number | null;
  readonly status: "active" | "deleted";
  readonly availability: "available" | "missing" | "unmounted" | "unmanaged" | "unsafe" | "remote";
  readonly previewKind: "web" | "system" | "none";
  readonly currentRevision: string | null;
  readonly effectiveRevisionId: string | null;
  readonly linkType: string;
  readonly capabilities: readonly string[];
}

export interface DocumentListLoadedPayload {
  readonly recordSummary?: RecordDocumentSummary;
  readonly collection: string | null;
  readonly itemId: string | null;
  readonly entries: readonly DocumentBridgeEntry[];
  readonly nextCursor: string | null;
  readonly topologyRevision: number;
}

export type DocumentActionCompletedPayload = RecordPinExportReceipt | {
  readonly action: Exclude<WebPayloadMap["document.transferRequested"]["action"], "exportRevision" | "exportRevisions">;
  readonly count: number;
} | {
  readonly action: "exportRevision";
  readonly entryHandle: string;
  readonly revisionId: string;
  readonly count: 0 | 1;
  readonly fileName: string | null;
} | {
  readonly entryHandle: string;
  readonly action: "open" | "preview" | "reveal";
  readonly paneId?: string;
  readonly paneExited?: boolean;
};

export interface DocumentOperationFailedPayload extends NativeDocumentOperationOrigin {
  readonly retryImport?: boolean;
  /** Workspace-relative request destination. Empty means root, omitted means unknown. */
  readonly importFolder?: string;
  readonly message: string;
  readonly code?: string | null;
}

export interface DocumentWorkspaceChangedPayload extends NativeDocumentOperationOrigin {
  readonly reason:
    | "import"
    | "relink"
    | "unlink"
    | "restore"
    | "upgrade"
    | "activate"
    | "organize"
    | "pendingChange";
  readonly affectedCount: number;
}
export * from "./schemaV2";
export * from "./fileDocumentQuery";
export * from "./documentDiffV2";

/** Device-local definitions; grants and execution query are deliberately separate. */
export interface HostShortcut {
  readonly shortcutId: string;
  readonly target: "built-in-command" | "url";
  readonly label: string;
  readonly commandId: string | null;
  readonly url: string | null;
}
export interface HostCommandEntry { readonly commandId: string; readonly description: string }
export interface HostExportParameters { readonly collection: string; readonly query: TableQuery; readonly format: ExportFormat }
