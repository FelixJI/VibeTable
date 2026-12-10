import type {
  DocumentDiffChangeKind, DocumentDiffConfidence, DocumentDiffContext, DocumentDiffLocation,
  DocumentDiffOpenRequest, DocumentDiffSession,
} from "@vibetable/plugin-sdk";

export const REVIEW_LIMITS = {
  sources: 24, batchSize: 4, contextCharacters: 512, snippetCharacters: 256,
  suggestionsPerBatch: 12, inputBytes: 64 * 1024, reportBytes: 1024 * 1024,
} as const;

export type ReviewSide = Pick<DocumentDiffContext,
  "revisionId" | "location" | "sourceRange" | "status" | "text" | "truncated" | "reason"
> & { snippet: string | null; snippetTruncated: boolean };
export interface ReviewSource {
  sourceId: string;
  kind: DocumentDiffChangeKind;
  confidence: DocumentDiffConfidence;
  location: DocumentDiffLocation;
  before: ReviewSide;
  after: ReviewSide;
}
export interface Suggestion { sourceId: string; title: string; detail: string }
export type ReviewOutcome = "ready" | "complete" | "partial" | "failed" | "cancelled";
export type RemoteStop = "none" | "unsupported" | "unconfirmed" | "pending" | "confirmed" | "failed";
export interface ReviewReport extends Pick<DocumentDiffSession,
  "format" | "provider" | "fidelity" | "summary" | "coverage" | "warnings"
> {
  schema: "vibetable.document-review.v1";
  createdAt: string;
  workspaceId: string;
  pair: DocumentDiffOpenRequest;
  sources: ReviewSource[];
  diffExhausted: boolean;
  totalBatches: number;
  completedBatches: number;
  suggestions: Suggestion[];
  outcome: ReviewOutcome;
  remoteStop: RemoteStop;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("审查报告或建议的结构、来源或范围无效。");
}
function record(value: unknown, keys: string): asserts value is Record<string, unknown> {
  check(typeof value === "object" && value !== null && !Array.isArray(value));
  const names = keys.split(" ");
  check(Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)));
}
function listed(value: unknown, options: string): boolean {
  return typeof value === "string" && options.split(" ").includes(value);
}
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

export function readSuggestions(value: unknown, sources: readonly ReviewSource[]): Suggestion[] {
  record(value, "suggestions");
  check(Array.isArray(value.suggestions) && value.suggestions.length <= REVIEW_LIMITS.suggestionsPerBatch);
  const ids = new Set(sources.map(s => s.sourceId));
  return value.suggestions.map((item: unknown) => {
    record(item, "sourceId title detail");
    check(typeof item.sourceId === "string" && ids.has(item.sourceId)
      && text(item.title, 200) && text(item.detail, 1200));
    return { sourceId: item.sourceId, title: item.title, detail: item.detail };
  });
}

const kindCounts = {
  insert: "insertions", delete: "deletions", replace: "replacements", move: "moves",
  format: "formattingChanges", table: "tableChanges", comment: "commentChanges", other: "otherChanges",
} as const;
const areas = "visibleText structure formatting tables headersFooters notes textBoxes comments images fields pagination worksheetValues worksheetFormulas worksheetStyles worksheetMerges worksheetVisibility";
const locationIndices = ["sectionIndex", "paragraphIndex", "tableIndex", "rowIndex", "columnIndex"];
function location(value: unknown): asserts value is DocumentDiffLocation {
  record(value, "part sectionIndex paragraphIndex nearestHeading tableIndex rowIndex columnIndex sheetName cellAddress");
  check(listed(value.part, "body header footer footnote endnote textBox worksheet"));
  check(locationIndices.every(k => value[k] === null || count(value[k])));
  check(["nearestHeading", "sheetName", "cellAddress"].every(k => value[k] === null || text(value[k], 4096)));
  if (value.part === "worksheet") {
    check(value.sheetName !== null && value.sectionIndex === null && value.paragraphIndex === null
      && value.nearestHeading === null && value.tableIndex === null);
  } else {
    check(value.sheetName === null && value.cellAddress === null);
    if (value.part === "header" || value.part === "footer") check(value.sectionIndex !== null);
    if (value.rowIndex !== null || value.columnIndex !== null) check(value.tableIndex !== null);
  }
}
function side(value: unknown, revisionId: unknown, format: unknown): asserts value is ReviewSide {
  record(value, "revisionId location sourceRange status text truncated reason snippet snippetTruncated");
  check(value.revisionId === revisionId && typeof value.truncated === "boolean"
    && typeof value.snippetTruncated === "boolean");
  check(value.snippet === null ? !value.snippetTruncated
    : typeof value.snippet === "string" && value.snippet.length <= REVIEW_LIMITS.snippetCharacters);
  location(value.location);
  if (value.sourceRange !== null) {
    record(value.sourceRange, "startLine lineCount");
    check(format === "text" && count(value.sourceRange.startLine)
      && value.sourceRange.startLine === value.location.paragraphIndex
      && count(value.sourceRange.lineCount) && value.sourceRange.lineCount > 0);
  }
  if (value.status === "available") {
    check(typeof value.text === "string" && value.text.length <= REVIEW_LIMITS.contextCharacters && value.reason === null);
  } else {
    check(listed(value.status, "unavailable unsupported") && value.text === null && !value.truncated && text(value.reason, 4096));
  }
}
function validateReport(value: unknown): asserts value is ReviewReport {
  record(value, "schema createdAt workspaceId pair format provider fidelity summary coverage warnings sources diffExhausted totalBatches completedBatches suggestions outcome remoteStop");
  check(value.schema === "vibetable.document-review.v1" && text(value.workspaceId, 128) && /^local:[0-9a-f]{32}$/i.test(value.workspaceId));
  check(text(value.createdAt, 32) && Number.isFinite(Date.parse(value.createdAt))
    && new Date(value.createdAt).toISOString() === value.createdAt);
  const pair = value.pair;
  record(pair, "documentId historicalRevisionId effectiveRevisionId");
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  check(Object.values(pair).every(id => typeof id === "string" && guid.test(id)
    && id !== "00000000-0000-0000-0000-000000000000") && pair.historicalRevisionId !== pair.effectiveRevisionId);
  check(value.provider === "builtIn" ? listed(value.format, "text binary docx") && value.fidelity === "structural"
    : value.provider === "wordNative" ? value.format === "docx" && value.fidelity === "officeNative"
    : value.provider === "xlsxBuiltIn" && value.format === "xlsx" && value.fidelity === "structural");
  const summary = value.summary;
  record(summary, "totalChangeGroups rawRevisionCount " + Object.values(kindCounts).join(" "));
  check(Object.values(summary).every(count) && count(summary.totalChangeGroups));
  check(Object.values(kindCounts).reduce((n, k) => n + Number(summary[k]), 0) === summary.totalChangeGroups);
  const coverage = value.coverage;
  record(coverage, "areas truncated");
  check(typeof coverage.truncated === "boolean" && Array.isArray(coverage.areas)
    && coverage.areas.length > 0 && coverage.areas.length <= areas.split(" ").length);
  const seenAreas = new Set<unknown>();
  let partialCoverage = false;
  for (const entry of coverage.areas) {
    record(entry, "area status");
    check(listed(entry.area, areas) && !seenAreas.has(entry.area) && listed(entry.status, "covered partial notCovered"));
    seenAreas.add(entry.area);
    partialCoverage ||= entry.status !== "covered";
  }
  check(Array.isArray(value.warnings) && value.warnings.every(w => listed(w, "resultTruncated partialCoverage existingRevisionsNormalized cachedValuesNotRecalculated"))
    && new Set(value.warnings).size === value.warnings.length
    && value.warnings.includes("resultTruncated") === coverage.truncated
    && value.warnings.includes("partialCoverage") === partialCoverage);
  check(Array.isArray(value.sources) && value.sources.length <= Math.min(REVIEW_LIMITS.sources, summary.totalChangeGroups));
  check(typeof value.diffExhausted === "boolean");
  if (value.diffExhausted) check(value.sources.length === summary.totalChangeGroups);
  else check(value.sources.length === REVIEW_LIMITS.sources && value.sources.length < summary.totalChangeGroups);
  const seenKinds: Record<string, number> = {};
  value.sources.forEach((source: unknown, index: number) => {
    record(source, "sourceId kind confidence location before after");
    check(source.sourceId === "S" + (index + 1) && typeof source.kind === "string" && Object.hasOwn(kindCounts, source.kind)
      && listed(source.confidence, "exact normalized heuristic"));
    const key = kindCounts[source.kind as DocumentDiffChangeKind];
    seenKinds[key] = (seenKinds[key] ?? 0) + 1;
    check(seenKinds[key] <= Number(summary[key]));
    location(source.location);
    side(source.before, pair.historicalRevisionId, value.format);
    side(source.after, pair.effectiveRevisionId, value.format);
    const before = source.before.snippet !== null, after = source.after.snippet !== null;
    if (source.kind === "insert") check(!before && after);
    else if (source.kind === "delete") check(before && !after);
    else if (listed(source.kind, "replace move format")) check(before && after);
    else if (source.kind !== "other") check(before || after);
  });
  check(count(value.completedBatches) && count(value.totalBatches) && value.totalBatches === Math.ceil(value.sources.length / REVIEW_LIMITS.batchSize)
    && value.completedBatches <= value.totalBatches && listed(value.outcome, "ready complete partial failed cancelled"));
  check(listed(value.remoteStop, "none unsupported unconfirmed pending confirmed failed")
    && (value.outcome === "cancelled" || value.remoteStop === "none"));
  if (value.outcome === "ready" || value.outcome === "failed") check(value.completedBatches === 0);
  if (value.outcome === "complete") check(value.completedBatches === value.totalBatches);
  if (value.outcome === "partial") check(value.completedBatches > 0 && value.completedBatches < value.totalBatches);
  const sources = value.sources as ReviewSource[];
  check(Array.isArray(value.suggestions) && value.suggestions.length <= value.completedBatches * REVIEW_LIMITS.suggestionsPerBatch);
  const counts = new Map<number, number>();
  const completed = sources.slice(0, value.completedBatches * REVIEW_LIMITS.batchSize);
  for (const item of value.suggestions) {
    const [suggestion] = readSuggestions({ suggestions: [item] }, completed);
    const batch = Math.floor(completed.findIndex(s => s.sourceId === suggestion.sourceId) / REVIEW_LIMITS.batchSize);
    const size = (counts.get(batch) ?? 0) + 1;
    check(size <= REVIEW_LIMITS.suggestionsPerBatch);
    counts.set(batch, size);
  }
}
export function parseReport(text: string): ReviewReport {
  check(text.length <= REVIEW_LIMITS.reportBytes && new TextEncoder().encode(text).length <= REVIEW_LIMITS.reportBytes);
  const parsed: unknown = JSON.parse(text);
  validateReport(parsed);
  return parsed;
}
export function serializeReport(report: ReviewReport): string {
  validateReport(report);
  const serialized = JSON.stringify(report);
  check(new TextEncoder().encode(serialized).length <= REVIEW_LIMITS.reportBytes);
  return serialized;
}
