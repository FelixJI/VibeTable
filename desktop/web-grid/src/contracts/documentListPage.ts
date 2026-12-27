import type { DocumentBridgeEntry, DocumentListLoadedPayload, RecordDocumentSummary } from "./index";

export type DocumentCapability =
  | "open"
  | "preview"
  | "inlinePreview"
  | "reveal"
  | "history"
  | "relink"
  | "dragOut"
  | "unlink"
  | "diff";

// Keep only the validated subset consumed by the file browser. Session-bound
// handles are opaque. The stable workspace document UUID is a separate field.
export type DocumentEntry = Pick<DocumentBridgeEntry,
  | "documentId" | "entryHandle" | "displayName" | "relativePath" | "extension"
  | "availability" | "mimeType" | "sizeBytes" | "effectiveRevisionCreatedAt"
  | "formalVersion" | "status"
> & {
  readonly versionLabel?: string;
  readonly effectiveRevisionId?: string;
  readonly capabilities: readonly DocumentCapability[];
};

type DocumentPage = Pick<DocumentListLoadedPayload, "nextCursor" | "topologyRevision" | "recordSummary"> & {
  readonly entries: readonly DocumentEntry[];
};

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function optionalString(value: unknown): value is string | null | undefined {
  return value == null || typeof value === "string";
}

export function parseRecordSelectionVersion(value: unknown, tableId: string): string | null {
  if (!object(value) || Object.keys(value).length !== 2 || value.tableId !== tableId) return null;
  return typeof value.version === "string" && value.version.trim() ? value.version : null;
}

function parseRecordSummary(value: unknown, count: number): RecordDocumentSummary | null {
  if (!object(value) || Object.keys(value).length !== 4) return null;
  const { matchedRecords, linkedRecords, documentCount, version } = value;
  if (typeof version !== "string" || !version.trim()
    || !nonNegativeInteger(matchedRecords) || !nonNegativeInteger(linkedRecords)
    || !nonNegativeInteger(documentCount) || linkedRecords > matchedRecords
    || (linkedRecords === 0) !== (documentCount === 0) || count > documentCount) return null;
  return { matchedRecords, linkedRecords, documentCount, version };
}

// Validate the whole page before publishing any session-bound handles.
// Neither the host nor the view can choose a different data authority.
export function parseDocumentPage(value: unknown, scoped = false): DocumentPage | null {
  if (!object(value) || !Array.isArray(value.entries) || !nonNegativeInteger(value.topologyRevision)
    || !(value.nextCursor === null || (typeof value.nextCursor === "string" && value.nextCursor.trim()))) {
    return null;
  }
  const handles = new Set<string>();
  const ids = new Set<string>();
  const entries: DocumentEntry[] = [];
  for (const raw of value.entries) {
    const entry = parseEntry(raw);
    if (!entry || handles.has(entry.entryHandle) || ids.has(entry.documentId)) return null;
    handles.add(entry.entryHandle);
    ids.add(entry.documentId);
    entries.push(entry);
  }
  const page = { entries, nextCursor: value.nextCursor, topologyRevision: value.topologyRevision };
  if (!scoped) return "recordSummary" in value ? null : page;
  const recordSummary = parseRecordSummary(value.recordSummary, entries.length);
  return recordSummary ? { ...page, recordSummary } : null;
}

function parseEntry(entry: unknown): DocumentEntry | null {
  if (!object(entry) || typeof entry.documentId !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(entry.documentId)) {
    return null;
  }
  const { availability, capabilities } = entry;
  if (typeof entry.entryHandle !== "string" || !entry.entryHandle.trim()
    || typeof entry.displayName !== "string" || typeof entry.relativePath !== "string"
    || typeof entry.extension !== "string" || typeof entry.mimeType !== "string"
    || typeof entry.effectiveRevisionCreatedAt !== "string" || !Number.isFinite(Date.parse(entry.effectiveRevisionCreatedAt))
    || !nonNegativeInteger(entry.sizeBytes) || !(entry.formalVersion === null || nonNegativeInteger(entry.formalVersion))
    || !optionalString(entry.effectiveRevisionId) || !optionalString(entry.currentRevision)
    || (entry.status !== "active" && entry.status !== "deleted")
    || (availability !== "available" && availability !== "missing" && availability !== "unmounted"
      && availability !== "unmanaged" && availability !== "unsafe" && availability !== "remote")
    || !Array.isArray(capabilities) || !capabilities.every(value => typeof value === "string")) {
    return null;
  }
  return {
    documentId: entry.documentId,
    entryHandle: entry.entryHandle,
    displayName: entry.displayName,
    availability,
    relativePath: entry.relativePath,
    extension: entry.extension,
    mimeType: entry.mimeType,
    sizeBytes: entry.sizeBytes,
    effectiveRevisionCreatedAt: entry.effectiveRevisionCreatedAt,
    formalVersion: entry.formalVersion,
    status: entry.status,
    versionLabel: entry.currentRevision ?? undefined,
    effectiveRevisionId: entry.effectiveRevisionId ?? undefined,
    capabilities: normalizeCapabilities(capabilities),
  };
}

function normalizeCapabilities(values: readonly string[]): readonly DocumentCapability[] {
  const result = new Set<DocumentCapability>();
  for (const value of values) {
    if (
      value === "open" || value === "preview" || value === "inlinePreview" || value === "reveal" ||
      value === "history" || value === "relink" || value === "dragOut" ||
      value === "unlink" || value === "diff"
    ) {
      result.add(value);
    } else if (value === "relocate") {
      result.add("relink");
    }
  }
  return [...result];
}
