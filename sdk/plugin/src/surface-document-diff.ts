import { PluginCapabilityError } from "./capabilities.js";

/**
 * `documentDiff.*` (#657): read-only access to the Host's authoritative document comparison
 * (V2 contract) between one stored historical revision and the current effective revision of a
 * formal workspace document. The Host binds every comparison to the plugin surface that opened
 * it, the workspace/session epoch and the file-history authority, re-checks the read
 * authorization before and after every reply and ends the comparison on expiry, cancellation or
 * retirement. No entry handle or path ever crosses the wire: a plugin only names revisions by id.
 * Old Hosts answer `plugin_api_unsupported`; nothing is emulated locally.
 */
export const DOCUMENT_DIFF_LIMITS = Object.freeze({
  /** SDK deadline of one open. The Host's own 45s request deadline (a 30s comparison budget
   * plus slack) answers first with a definitive code; the SDK only times out when no reply ever
   * comes, then cancels the request so the Host releases a comparison that finished late. */
  openTimeoutMs: 60_000,
  /** Change page size: default and maximum per page. */
  defaultPageSize: 50,
  maxPageSize: 200,
  /** Original-text budget of one context read in UTF-16 code units: default and maximum. The
   * Host cuts on text-element boundaries, so a surrogate pair or combining sequence never splits. */
  defaultContextCharacters: 4096,
  maxContextCharacters: 8192,
});

export type DocumentDiffFormat = "docx" | "xlsx" | "text" | "binary";
export type DocumentDiffProvider = "builtIn" | "wordNative" | "xlsxBuiltIn";
export type DocumentDiffFidelity = "structural" | "officeNative";
export type DocumentDiffCoverageArea = "visibleText" | "structure" | "formatting" | "tables" | "headersFooters" | "notes"
  | "textBoxes" | "comments" | "images" | "fields" | "pagination" | "worksheetValues" | "worksheetFormulas" | "worksheetStyles"
  | "worksheetMerges" | "worksheetVisibility";
export type DocumentDiffCoverageStatus = "covered" | "partial" | "notCovered";
export type DocumentDiffWarning = "resultTruncated" | "partialCoverage" | "existingRevisionsNormalized" | "cachedValuesNotRecalculated";
export type DocumentDiffChangeKind = "insert" | "delete" | "replace" | "move" | "format" | "table" | "comment" | "other";
export type DocumentDiffConfidence = "exact" | "normalized" | "heuristic";
export type DocumentDiffPart = "body" | "header" | "footer" | "footnote" | "endnote" | "textBox" | "worksheet";
export type DocumentDiffRichRunRole = "context" | "inserted" | "deleted" | "changed";
/** Which revision's original text a context read asks for: the historical or the effective side. */
export type DocumentDiffSide = "before" | "after";
export type DocumentDiffContextStatus = "available" | "unsupported" | "unavailable";

/** Counts of one comparison; the classified counts always sum to `totalChangeGroups`. */
export interface DocumentDiffSummary {
  readonly totalChangeGroups: number;
  readonly rawRevisionCount: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly replacements: number;
  readonly moves: number;
  readonly formattingChanges: number;
  readonly tableChanges: number;
  readonly commentChanges: number;
  readonly otherChanges: number;
}
export interface DocumentDiffCoverageEntry { readonly area: DocumentDiffCoverageArea; readonly status: DocumentDiffCoverageStatus }
/** What the comparison actually examined; `truncated` agrees with the `resultTruncated` warning and
 * any non-`covered` area with the `partialCoverage` warning. */
export interface DocumentDiffCoverage { readonly areas: readonly DocumentDiffCoverageEntry[]; readonly truncated: boolean }
/** One styled text run inside a snippet; style members the provider did not examine are null. */
export interface DocumentDiffRichRun {
  readonly text: string;
  readonly role: DocumentDiffRichRunRole;
  readonly bold: boolean | null;
  readonly italic: boolean | null;
  readonly underline: boolean | null;
  readonly strike: boolean | null;
  readonly fontSizePt: number | null;
  readonly fontFamily: string | null;
  readonly foreground: string | null;
  readonly background: string | null;
  readonly styleName: string | null;
}
export interface DocumentDiffRichSnippet { readonly runs: readonly DocumentDiffRichRun[] }
/** Where a change sits. A `worksheet` location carries `sheetName`/`cellAddress` only; every other
 * part never does, `header`/`footer` name their `sectionIndex` and rows/columns belong to a table. */
export interface DocumentDiffLocation {
  readonly part: DocumentDiffPart;
  readonly sectionIndex: number | null;
  readonly paragraphIndex: number | null;
  readonly nearestHeading: string | null;
  readonly tableIndex: number | null;
  readonly rowIndex: number | null;
  readonly columnIndex: number | null;
  readonly sheetName: string | null;
  readonly cellAddress: string | null;
}
/** One change group. `insert` has only `after`, `delete` only `before`; every other kind has at
 * least the side it applies to and `replace`/`move`/`format` have both. */
export interface DocumentDiffChange {
  readonly changeId: string;
  readonly kind: DocumentDiffChangeKind;
  readonly location: DocumentDiffLocation;
  readonly before: DocumentDiffRichSnippet | null;
  readonly after: DocumentDiffRichSnippet | null;
  readonly confidence: DocumentDiffConfidence;
}
/** Revision references of one comparison; the Host resolves the document and both revisions. */
export interface DocumentDiffOpenRequest {
  readonly documentId: string;
  readonly historicalRevisionId: string;
  readonly effectiveRevisionId: string;
}
export interface DocumentDiffSession extends DocumentDiffOpenRequest {
  readonly sessionId: string;
  readonly format: DocumentDiffFormat;
  readonly provider: DocumentDiffProvider;
  readonly fidelity: DocumentDiffFidelity;
  readonly summary: DocumentDiffSummary;
  readonly coverage: DocumentDiffCoverage;
  readonly warnings: readonly DocumentDiffWarning[];
}
export interface DocumentDiffPageRequest {
  readonly sessionId: string;
  /** Opaque position returned by the previous page; null or omitted starts from the first change. */
  readonly cursor?: string | null;
  /** 1-200, default 50. */
  readonly limit?: number;
}
export interface DocumentDiffChangePage {
  readonly sessionId: string;
  /** At most `limit` changes with unique ids; a page that is not the last one is never empty. */
  readonly changes: readonly DocumentDiffChange[];
  /** Position of the next page; null once every change was served. */
  readonly nextCursor: string | null;
}
export interface DocumentDiffContextRequest {
  readonly sessionId: string;
  readonly changeId: string;
  readonly side: DocumentDiffSide;
  /** 1-8192 UTF-16 code units, default 4096. */
  readonly maxCharacters?: number;
}
/** Original text around one change on the requested side. `available` carries `text` (at most
 * `maxCharacters` code units, cut on a text-element boundary) and `reason` null; `unsupported` and
 * `unavailable` carry no text and name the cause. `revisionId` is the revision of `side`. */
export interface DocumentDiffContext {
  readonly sessionId: string;
  readonly changeId: string;
  readonly side: DocumentDiffSide;
  readonly documentId: string;
  readonly revisionId: string;
  readonly location: DocumentDiffLocation;
  /** Full line span on this revision, including any text omitted by the character budget. */
  readonly sourceRange: { readonly startLine: number; readonly lineCount: number } | null;
  readonly status: DocumentDiffContextStatus;
  readonly text: string | null;
  readonly truncated: boolean;
  readonly reason: string | null;
}
/** Every method takes the caller's cancellation; the Host ends the comparison with a cancelled read. */
export interface DocumentDiffOptions { readonly signal?: AbortSignal }
export interface SurfaceDocumentDiff {
  /** Old Hosts answer `plugin_api_unsupported`; nothing is emulated locally. */
  open(request: DocumentDiffOpenRequest, options?: DocumentDiffOptions): Promise<DocumentDiffSession>;
  /** One authorized page; an invalid cursor fails with `plugin_capability_invalid` and keeps the comparison. */
  page(request: DocumentDiffPageRequest, options?: DocumentDiffOptions): Promise<DocumentDiffChangePage>;
  /** One authorized original-text read. A change the comparison does not know fails with
   * `plugin_capability_invalid` and keeps the comparison. */
  context(request: DocumentDiffContextRequest, options?: DocumentDiffOptions): Promise<DocumentDiffContext>;
  /** Idempotent: a comparison this surface no longer owns resolves at once. A failed release keeps it
   * for an explicit retry; a Host that already ended it answers `plugin_session_stale`. */
  close(request: { readonly sessionId: string }, options?: DocumentDiffOptions): Promise<{ readonly released: true }>;
}

type Call = <T>(method: string, params: unknown, signal?: AbortSignal) => Promise<T>;

const FORMATS = ["docx", "xlsx", "text", "binary"] as const;
const PROVIDERS = ["builtIn", "wordNative", "xlsxBuiltIn"] as const;
const FIDELITIES = ["structural", "officeNative"] as const;
const COVERAGE_AREAS: readonly DocumentDiffCoverageArea[] = ["visibleText", "structure", "formatting", "tables", "headersFooters", "notes",
  "textBoxes", "comments", "images", "fields", "pagination", "worksheetValues", "worksheetFormulas", "worksheetStyles", "worksheetMerges", "worksheetVisibility"];
const COVERAGE_STATUSES: readonly DocumentDiffCoverageStatus[] = ["covered", "partial", "notCovered"];
const WARNINGS: readonly DocumentDiffWarning[] = ["resultTruncated", "partialCoverage", "existingRevisionsNormalized", "cachedValuesNotRecalculated"];
const CHANGE_KINDS: readonly DocumentDiffChangeKind[] = ["insert", "delete", "replace", "move", "format", "table", "comment", "other"];
const CONFIDENCES: readonly DocumentDiffConfidence[] = ["exact", "normalized", "heuristic"];
const PARTS: readonly DocumentDiffPart[] = ["body", "header", "footer", "footnote", "endnote", "textBox", "worksheet"];
const RUN_ROLES: readonly DocumentDiffRichRunRole[] = ["context", "inserted", "deleted", "changed"];
const LOCATION_INDEXES = ["sectionIndex", "paragraphIndex", "tableIndex", "rowIndex", "columnIndex"] as const;
const LOCATION_TEXTS = ["nearestHeading", "sheetName", "cellAddress"] as const;
const RUN_FLAGS = ["bold", "italic", "underline", "strike"] as const;
const RUN_TEXTS = ["fontFamily", "foreground", "background", "styleName"] as const;
const SUMMARY_COUNTS = ["totalChangeGroups", "rawRevisionCount", "insertions", "deletions", "replacements", "moves", "formattingChanges", "tableChanges", "commentChanges", "otherChanges"] as const;

function object(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
/** Every present key is permitted and every required key is present. */
function keys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const names = Object.keys(value);
  const permitted = new Set<string>([...required, ...optional]);
  return names.every(name => permitted.has(name)) && required.every(name => Object.hasOwn(value, name));
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
/** Non-empty string. */
function identifier(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}
/** Absent, null or a non-empty string. */
function optionalText(value: unknown): value is string | null | undefined {
  return value == null || identifier(value);
}
/** Absent, null or any string (an empty context is a string too). */
function optionalString(value: unknown): value is string | null | undefined {
  return value == null || typeof value === "string";
}
/** Absent, null or a non-negative integer. */
function optionalIndex(value: unknown): value is number | null | undefined {
  return value == null || count(value);
}
/** Absent, null or a boolean. */
function optionalFlag(value: unknown): value is boolean | null | undefined {
  return value == null || typeof value === "boolean";
}
/** Absent, null or a finite positive size. */
function optionalSize(value: unknown): value is number | null | undefined {
  return value == null || (typeof value === "number" && Number.isFinite(value) && value > 0);
}
function oneOf<T extends string>(value: unknown, names: readonly T[]): value is T {
  return typeof value === "string" && (names as readonly string[]).includes(value);
}
function readLocation(value: unknown): DocumentDiffLocation | null {
  if (!object(value) || !keys(value, ["part"], [...LOCATION_INDEXES, ...LOCATION_TEXTS]) || !oneOf(value.part, PARTS)) return null;
  const { sectionIndex, paragraphIndex, nearestHeading, tableIndex, rowIndex, columnIndex, sheetName, cellAddress } = value;
  if (!optionalIndex(sectionIndex) || !optionalIndex(paragraphIndex) || !optionalIndex(tableIndex) || !optionalIndex(rowIndex)
    || !optionalIndex(columnIndex) || !optionalText(nearestHeading) || !optionalText(sheetName) || !optionalText(cellAddress)) return null;
  const has = (member: number | string | null | undefined): boolean => member != null;
  const worksheet = value.part === "worksheet";
  // V2: a worksheet location carries sheet coordinates only; a document location never does.
  if (worksheet ? !has(sheetName) || has(sectionIndex) || has(paragraphIndex) || has(nearestHeading) || has(tableIndex)
    : has(sheetName) || has(cellAddress)) return null;
  // Headers and footers name their section; rows and columns belong to a table.
  if ((value.part === "header" || value.part === "footer") && !has(sectionIndex)) return null;
  if (!worksheet && (has(rowIndex) || has(columnIndex)) && !has(tableIndex)) return null;
  return { part: value.part, sectionIndex: sectionIndex ?? null, paragraphIndex: paragraphIndex ?? null, nearestHeading: nearestHeading ?? null,
    tableIndex: tableIndex ?? null, rowIndex: rowIndex ?? null, columnIndex: columnIndex ?? null, sheetName: sheetName ?? null, cellAddress: cellAddress ?? null };
}
function readRun(value: unknown): DocumentDiffRichRun | null {
  if (!object(value) || !keys(value, ["text", "role"], [...RUN_FLAGS, "fontSizePt", ...RUN_TEXTS])) return null;
  const { text, role, bold, italic, underline, strike, fontSizePt, fontFamily, foreground, background, styleName } = value;
  if (typeof text !== "string" || text.length === 0 || !oneOf(role, RUN_ROLES) || !optionalFlag(bold) || !optionalFlag(italic) || !optionalFlag(underline) || !optionalFlag(strike)
    || !optionalSize(fontSizePt) || !optionalText(fontFamily) || !optionalText(foreground) || !optionalText(background) || !optionalText(styleName)) return null;
  return { text, role, bold: bold ?? null, italic: italic ?? null, underline: underline ?? null, strike: strike ?? null, fontSizePt: fontSizePt ?? null,
    fontFamily: fontFamily ?? null, foreground: foreground ?? null, background: background ?? null, styleName: styleName ?? null };
}
/** null = no snippet on this side; undefined = not a snippet. */
function readSnippet(value: unknown): DocumentDiffRichSnippet | null | undefined {
  if (value == null) return null;
  if (!object(value) || !keys(value, ["runs"]) || !Array.isArray(value.runs) || value.runs.length === 0) return undefined;
  const runs: DocumentDiffRichRun[] = [];
  for (const item of value.runs) {
    const run = readRun(item);
    if (!run) return undefined;
    runs.push(run);
  }
  return { runs };
}
function readChange(value: unknown): DocumentDiffChange | null {
  if (!object(value) || !keys(value, ["changeId", "kind", "location", "confidence"], ["before", "after"])) return null;
  if (!identifier(value.changeId) || !oneOf(value.kind, CHANGE_KINDS) || !oneOf(value.confidence, CONFIDENCES)) return null;
  const before = readSnippet(value.before), after = readSnippet(value.after);
  if (before === undefined || after === undefined) return null;
  const hasBefore = before !== null, hasAfter = after !== null;
  const compatible = value.kind === "insert" ? !hasBefore && hasAfter : value.kind === "delete" ? hasBefore && !hasAfter
    : value.kind === "replace" || value.kind === "move" || value.kind === "format" ? hasBefore && hasAfter : value.kind === "other" || hasBefore || hasAfter;
  const location = readLocation(value.location);
  if (!compatible || !location) return null;
  return { changeId: value.changeId, kind: value.kind, location, before, after, confidence: value.confidence };
}
function readCoverage(value: unknown): DocumentDiffCoverage | null {
  if (!object(value) || !keys(value, ["areas", "truncated"]) || !Array.isArray(value.areas) || value.areas.length === 0 || typeof value.truncated !== "boolean") return null;
  const areas: DocumentDiffCoverageEntry[] = [], seen = new Set<string>();
  for (const item of value.areas) {
    if (!object(item) || !keys(item, ["area", "status"]) || !oneOf(item.area, COVERAGE_AREAS) || !oneOf(item.status, COVERAGE_STATUSES) || seen.has(item.area)) return null;
    seen.add(item.area);
    areas.push({ area: item.area, status: item.status });
  }
  return { areas, truncated: value.truncated };
}
function readSession(value: unknown, request: DocumentDiffOpenRequest): DocumentDiffSession | null {
  if (!object(value) || !keys(value, ["sessionId", "documentId", "historicalRevisionId", "effectiveRevisionId", "format", "provider", "fidelity", "summary", "coverage", "warnings"])) return null;
  // The comparison must be the one asked for: same document and the same two revisions, exactly.
  if (!identifier(value.sessionId) || !identifier(value.documentId) || !identifier(value.historicalRevisionId) || !identifier(value.effectiveRevisionId)
    || value.documentId !== request.documentId || value.historicalRevisionId !== request.historicalRevisionId
    || value.effectiveRevisionId !== request.effectiveRevisionId) return null;
  if (!oneOf(value.format, FORMATS) || !oneOf(value.provider, PROVIDERS) || !oneOf(value.fidelity, FIDELITIES)) return null;
  const structural = value.provider === "builtIn" && value.fidelity === "structural";
  const provider = (value.format === "docx" && (structural || (value.provider === "wordNative" && value.fidelity === "officeNative")))
    || (value.format === "xlsx" && value.provider === "xlsxBuiltIn" && value.fidelity === "structural")
    || ((value.format === "text" || value.format === "binary") && structural);
  const counts = value.summary;
  if (!provider || !object(counts) || !keys(counts, SUMMARY_COUNTS) || !SUMMARY_COUNTS.every(key => count(counts[key]))) return null;
  const summary = counts as Record<(typeof SUMMARY_COUNTS)[number], number>;
  const classified = summary.insertions + summary.deletions + summary.replacements + summary.moves + summary.formattingChanges
    + summary.tableChanges + summary.commentChanges + summary.otherChanges;
  if (classified !== summary.totalChangeGroups || !Array.isArray(value.warnings)) return null;
  const warnings = new Set<DocumentDiffWarning>();
  for (const item of value.warnings) {
    if (!oneOf(item, WARNINGS) || warnings.has(item)) return null;
    warnings.add(item);
  }
  const coverage = readCoverage(value.coverage);
  if (!coverage || coverage.truncated !== warnings.has("resultTruncated")
    || coverage.areas.some(area => area.status !== "covered") !== warnings.has("partialCoverage")) return null;
  return { sessionId: value.sessionId, documentId: value.documentId, historicalRevisionId: value.historicalRevisionId,
    effectiveRevisionId: value.effectiveRevisionId, format: value.format, provider: value.provider, fidelity: value.fidelity,
    summary, coverage, warnings: [...warnings] };
}
function readChangePage(value: unknown, request: { readonly sessionId: string; readonly cursor: string | null; readonly limit: number }): DocumentDiffChangePage | null {
  if (!object(value) || !keys(value, ["sessionId", "changes"], ["nextCursor"]) || value.sessionId !== request.sessionId
    || !Array.isArray(value.changes) || value.changes.length > request.limit) return null;
  const changes: DocumentDiffChange[] = [], seen = new Set<string>();
  for (const item of value.changes) {
    const change = readChange(item);
    if (!change || seen.has(change.changeId)) return null;
    seen.add(change.changeId);
    changes.push(change);
  }
  const nextCursor = value.nextCursor;
  // The cursor always advances and only a final page may be empty.
  if (!optionalText(nextCursor)) return null;
  if (nextCursor != null && (nextCursor === request.cursor || changes.length === 0)) return null;
  return { sessionId: request.sessionId, changes, nextCursor: nextCursor ?? null };
}
function readContext(value: unknown, session: DocumentDiffSession, request: DocumentDiffContextRequest & { readonly maxCharacters: number }): DocumentDiffContext | null {
  if (!object(value) || !keys(value, ["sessionId", "changeId", "side", "documentId", "revisionId", "location", "status", "truncated"], ["text", "reason", "sourceRange"])) return null;
  // The text must come from the revision of the side that was asked for, never the other one.
  const revisionId = request.side === "before" ? session.historicalRevisionId : session.effectiveRevisionId;
  if (value.sessionId !== request.sessionId || value.changeId !== request.changeId || value.side !== request.side
    || value.documentId !== session.documentId || value.revisionId !== revisionId) return null;
  const location = readLocation(value.location);
  const { text, reason } = value;
  if (!location || typeof value.truncated !== "boolean" || !optionalString(text) || !optionalText(reason)) return null;
  const range = value.sourceRange;
  let sourceRange: DocumentDiffContext["sourceRange"] = null;
  if (range != null) {
    if (session.format !== "text" || !object(range) || !keys(range, ["startLine", "lineCount"]) || !count(range.startLine)
      || !count(range.lineCount) || range.lineCount < 1 || range.startLine !== location.paragraphIndex) return null;
    sourceRange = { startLine: range.startLine, lineCount: range.lineCount };
  }
  const content = text ?? null, cause = reason ?? null;
  if (value.status === "available") {
    if (content === null || content.length > request.maxCharacters || cause !== null) return null;
  } else if (value.status === "unsupported" || value.status === "unavailable") {
    if (content !== null || value.truncated !== false || cause === null) return null;
  } else return null;
  return { sessionId: request.sessionId, changeId: request.changeId, side: request.side, documentId: session.documentId, revisionId,
    location, sourceRange, status: value.status, text: content, truncated: value.truncated, reason: cause };
}

/** Host replies that ended the comparison itself (expiry, retirement, a timed-out or cancelled read):
 * nothing is ever read from it again. */
const Ended = new Set(["plugin_session_stale", "plugin_timeout", "plugin_cancel_requested", "plugin_surface_closed"]);

export function createSurfaceDocumentDiff(call: Call, release: (method: string, params: unknown) => void): SurfaceDocumentDiff & { dispose(): void } {
  const owned = new Map<string, DocumentDiffSession>();
  let closed = false;
  const stale = () => new PluginCapabilityError("plugin_session_stale", "Document diff is unknown, closed or released.");
  const invalid = (message: string) => new PluginCapabilityError("plugin_capability_invalid", message);
  const protocol = () => new PluginCapabilityError("plugin_transport_failed", "Incomplete or inconsistent document diff reply.");
  const surfaceClosed = () => new PluginCapabilityError("plugin_surface_closed", "Plugin surface closed.");
  const require = (sessionId: unknown): DocumentDiffSession => {
    if (closed) throw surfaceClosed();
    if (typeof sessionId !== "string") throw stale();
    const session = owned.get(sessionId);
    if (!session) throw stale();
    return session;
  };
  const use = async <T>(method: string, params: unknown, sessionId: string, token?: AbortSignal): Promise<T> => {
    if (!owned.has(sessionId)) throw stale();
    if (token?.aborted) throw new PluginCapabilityError("plugin_cancel_requested", "Document diff read cancelled.");
    try { return await call<T>(method, params, token); }
    catch (error) {
      if (error instanceof PluginCapabilityError && Ended.has(error.code) && owned.delete(sessionId)) {
        // A local deadline may fire after the Host retired the request but before its reply arrived.
        if (error.code === "plugin_timeout") release("documentDiff.close", { sessionId });
      }
      throw error;
    }
  };
  // Nothing lands after the caller stopped waiting or the surface closed, and the comparison it came
  // from ends right there: the Host cancels and releases an abandoned read the same way. Checked
  // synchronously in the turn the reply resolves, never a microtask later.
  const deliver = <T>(result: T, sessionId: string, token?: AbortSignal): T => {
    if (!closed && !token?.aborted) {
      require(sessionId);
      return result;
    }
    owned.delete(sessionId);
    if (!closed) release("documentDiff.close", { sessionId });
    throw closed ? surfaceClosed() : new PluginCapabilityError("plugin_cancel_requested", "Document diff read cancelled.");
  };
  const closeHandle = (sessionId: string, token?: AbortSignal): Promise<{ readonly released: true }> => {
    const session = owned.get(sessionId);
    if (!session) return Promise.resolve<{ readonly released: true }>({ released: true });
    if (closed) return Promise.reject(surfaceClosed());
    return call<{ released?: unknown }>("documentDiff.close", { sessionId }, token).then(receipt => {
      if (!object(receipt) || receipt.released !== true) throw protocol();
      // Only the ownership this request was issued for is dropped.
      if (owned.get(sessionId) === session) owned.delete(sessionId);
      return { released: true as const };
    }, (error: unknown) => {
      // The Host no longer knows this comparison (expired, retired): retrying is pointless.
      if (error instanceof PluginCapabilityError && error.code === "plugin_session_stale" && owned.get(sessionId) === session) owned.delete(sessionId);
      throw error;
    });
  };
  return {
    async open(request, options) {
      if (closed) throw surfaceClosed();
      const token = options?.signal;
      if (!object(request) || !identifier(request.documentId) || !identifier(request.historicalRevisionId) || !identifier(request.effectiveRevisionId)) {
        throw invalid("Document diff request is invalid.");
      }
      // Exactly the three revision references travel; the caller's object itself is never sent.
      const stable: DocumentDiffOpenRequest = { documentId: request.documentId.toLowerCase(), historicalRevisionId: request.historicalRevisionId.toLowerCase(), effectiveRevisionId: request.effectiveRevisionId.toLowerCase() };
      const result: unknown = await call("documentDiff.open", stable, token);
      // A comparison the Host created for an open this surface will not keep is released only once
      // its id is confirmable and not one this surface already owns (a malformed or colliding reply
      // never releases somebody else's comparison).
      const discard = (): void => {
        if (!object(result) || !identifier(result.sessionId) || owned.has(result.sessionId)) return;
        release("documentDiff.close", { sessionId: result.sessionId });
      };
      if (closed || token?.aborted) {
        discard();
        throw closed ? surfaceClosed() : new PluginCapabilityError("plugin_cancel_requested", "Document diff open cancelled.");
      }
      const session = readSession(result, stable);
      if (!session) { discard(); throw protocol(); }
      owned.set(session.sessionId, session);
      return session;
    },
    async page(request, options) {
      const session = require(request?.sessionId);
      const token = options?.signal;
      const limit = request.limit ?? DOCUMENT_DIFF_LIMITS.defaultPageSize;
      const cursor = request.cursor ?? null;
      if (!count(limit) || limit < 1 || limit > DOCUMENT_DIFF_LIMITS.maxPageSize) throw invalid("Document diff page limit is invalid.");
      if (cursor !== null && !identifier(cursor)) throw invalid("Document diff page cursor is invalid.");
      const asked = { sessionId: session.sessionId, cursor, limit };
      const result: unknown = deliver(await use("documentDiff.page", asked, session.sessionId, token), session.sessionId, token);
      const page = readChangePage(result, asked);
      if (!page) throw protocol();
      return page;
    },
    async context(request, options) {
      const session = require(request?.sessionId);
      const token = options?.signal;
      const maxCharacters = request.maxCharacters ?? DOCUMENT_DIFF_LIMITS.defaultContextCharacters;
      if (request.side !== "before" && request.side !== "after") throw invalid("Document diff side is invalid.");
      if (!identifier(request.changeId)) throw invalid("Document diff change is invalid.");
      if (!count(maxCharacters) || maxCharacters < 1 || maxCharacters > DOCUMENT_DIFF_LIMITS.maxContextCharacters) throw invalid("Document diff context budget is invalid.");
      const asked = { sessionId: session.sessionId, changeId: request.changeId, side: request.side, maxCharacters };
      const result: unknown = deliver(await use("documentDiff.context", asked, session.sessionId, token), session.sessionId, token);
      const context = readContext(result, session, asked);
      if (!context) throw protocol();
      return context;
    },
    close(request, options) {
      if (!object(request) || !identifier(request.sessionId)) return Promise.reject(invalid("Document diff close is invalid."));
      return closeHandle(request.sessionId, options?.signal);
    },
    dispose() {
      if (closed) return;
      closed = true;
      // Every comparison this surface still owns is released, including one whose close is in
      // flight and unconfirmed: release is idempotent on the Host and a handle whose release was
      // acknowledged is no longer owned.
      for (const sessionId of owned.keys()) release("documentDiff.close", { sessionId });
      owned.clear();
    },
  };
}
