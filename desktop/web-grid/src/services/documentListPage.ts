import { t } from "@/i18n";
import type { DocumentCapability, DocumentEntry } from "@/stores/documentWorkspaceStore";

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function optionalString(value: unknown): value is string | null | undefined {
  return value == null || typeof value === "string";
}

// Validate the whole page before publishing any session-bound handles.
// Neither the host nor the view can choose a different data authority.
export function parseDocumentPage(value: unknown): {
  entries: readonly DocumentEntry[];
  nextCursor: string | null;
  topologyRevision: number;
} {
  if (!object(value) || !Array.isArray(value.entries) || !nonNegativeInteger(value.topologyRevision)
    || !(value.nextCursor === null || (typeof value.nextCursor === "string" && value.nextCursor.trim()))) {
    throw new Error(t("files.list.invalid"));
  }
  const handles = new Set<string>();
  const ids = new Set<string>();
  const entries = value.entries.map((raw: unknown) => {
    const entry = toStoreEntry(raw);
    if (handles.has(entry.entryHandle) || ids.has(entry.documentId)) {
      throw new Error(t("files.list.invalid"));
    }
    handles.add(entry.entryHandle);
    ids.add(entry.documentId);
    return entry;
  });
  return { entries, nextCursor: value.nextCursor, topologyRevision: value.topologyRevision };
}

function toStoreEntry(entry: unknown): DocumentEntry {
  if (!object(entry) || typeof entry.documentId !== "string"
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(entry.documentId)) {
    throw new Error(t("files.list.invalid"));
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
    throw new Error(t("files.list.invalid"));
  }
  return {
    documentId: entry.documentId,
    entryHandle: entry.entryHandle,
    displayName: entry.displayName,
    authority: "workspace",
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
