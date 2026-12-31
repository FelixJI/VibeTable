import type { PinVersion, RecordPageQuery, RecordPin, RecordPinPage } from "@/contracts";

function key(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validVersion(value: PinVersion): boolean {
  return key(value?.revisionId) && ["formal", "restore", "autosave"].includes(value.kind)
    && Number.isSafeInteger(value.revisionOrdinal) && value.revisionOrdinal >= 0
    && (value.formalVersion === null || (Number.isSafeInteger(value.formalVersion) && value.formalVersion > 0))
    && (value.localSequence === null || (Number.isSafeInteger(value.localSequence) && value.localSequence > 0))
    && (!!value.revisionOrdinal || !!value.localSequence)
    && (!!value.formalVersion === (!!value.revisionOrdinal && value.kind !== "autosave"));
}

function validPin(row: RecordPin, labels: number): boolean {
  if (!key(row?.recordId) || !key(row.linkId) || !key(row.documentId) || !key(row.revisionId)
    || !["reference", "source", "supporting", "output"].includes(row.role)
    || !(row.title === null || (labels > 0 && typeof row.title === "string"))
    || !(row.summary === null || (labels > 1 && typeof row.summary === "string")) || !row.versions) return false;
  const { pinned, effective, relativePath } = row.versions;
  if (effective === null) return relativePath === null && pinned === null;
  return key(relativePath) && validVersion(effective) && effective.revisionId !== row.revisionId
    && (pinned === null || (validVersion(pinned) && pinned.revisionId === row.revisionId));
}

// A failed or short response must not masquerade as a complete, empty review.
export function validPinPage(value: unknown, query: RecordPageQuery): value is RecordPinPage {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<RecordPinPage>;
  return data.tableId === query.recordScope.tableId && data.offset === query.offset
    && key(data.version) && typeof data.topologyRevision === "number"
    && Number.isSafeInteger(data.topologyRevision) && data.topologyRevision >= 0
    && typeof data.total === "number" && Number.isSafeInteger(data.total) && data.total >= 0
    && Array.isArray(data.items) && data.items.length === Math.max(0, Math.min(query.limit, data.total - query.offset))
    && data.items.every(row => validPin(row, query.labelFields.length))
    && new Set(data.items.map(row => row.linkId)).size === data.items.length;
}

function sameVersion(a: PinVersion | null, b: PinVersion | null): boolean {
  return a?.revisionId === b?.revisionId && a?.kind === b?.kind && a?.revisionOrdinal === b?.revisionOrdinal
    && a?.formalVersion === b?.formalVersion && a?.localSequence === b?.localSequence;
}

export function sameRecordPin(expected: RecordPin, fresh: RecordPin | undefined): boolean {
  return !!fresh && expected.linkId === fresh.linkId && expected.recordId === fresh.recordId
    && expected.role === fresh.role && expected.title === fresh.title && expected.summary === fresh.summary
    && expected.documentId === fresh.documentId && expected.revisionId === fresh.revisionId
    && expected.versions.relativePath === fresh.versions.relativePath
    && sameVersion(expected.versions.pinned, fresh.versions.pinned)
    && sameVersion(expected.versions.effective, fresh.versions.effective);
}
