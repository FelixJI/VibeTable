import { BridgeOperationError, BridgeRequestNotSentError } from "@/bridge/hostBridge";
import type { RecordDocumentSummary } from "@/contracts";
import type {
  DocumentMatchItem, DocumentMatchPreview, DocumentMatchReceipt, DocumentMatchRequest,
} from "@/contracts/documentMatches";
import { parseSchemaSnapshotV2 } from "@/contracts/schemaV2";
import { ContentModelClientError } from "./contentModelService";

export const maxMatchRecords = 500;
export const maxMatchBatch = 100;

// Grid "text" also renders editor and select values. Resolve the logical
// type before sending any column values to the preview.
export function matchFields(raw: unknown, tableId: string, visible: readonly string[]) {
  const schema = parseSchemaSnapshotV2(raw);
  if (schema.tableId !== tableId) throw new Error("Unexpected table");
  const fields = new Map(schema.fields.filter(field =>
    field.lifecycle.state === "active" && field.logicalType === "text",
  ).map(field => [field.identity.fieldId, field.displayName]));
  return visible.flatMap(value => {
    const label = fields.get(value);
    return label ? [{ value, label }] : [];
  });
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

function positive(value: number | null): boolean {
  return value !== null && Number.isSafeInteger(value) && value > 0;
}

function validItem(item: DocumentMatchItem): boolean {
  if (!item || !nonempty(item.recordId) || typeof item.key !== "string") return false;
  const doc = item.document;
  if (item.state === "ready") {
    return nonempty(item.key) && !!doc && nonempty(doc.documentId) && nonempty(doc.revisionId)
      && nonempty(doc.relativePath) && typeof doc.pinnable === "boolean"
      && (positive(doc.revisionOrdinal) || (doc.revisionOrdinal === 0 && positive(doc.localSequence)))
      && (doc.formalVersion === null || positive(doc.formalVersion));
  }
  if (doc != null) return false;
  if (item.state === "multipleFiles") {
    return Number.isSafeInteger(item.fileCount) && (item.fileCount ?? 0) >= 2
      && Array.isArray(item.examplePaths) && item.examplePaths.length === 2 && item.examplePaths.every(nonempty);
  }
  return ["linked", "blank", "duplicateKey", "missing", "unavailable"].includes(item.state);
}

export function validMatchPreview(
  result: DocumentMatchPreview, request: DocumentMatchRequest, summary: RecordDocumentSummary,
): boolean {
  if (!result || result.fieldId !== request.fieldId || result.tableId !== request.recordScope.tableId
    || !nonempty(result.fileVersion) || result.recordVersion !== request.recordVersion
    || result.recordVersion !== summary.version || !Number.isSafeInteger(result.activeDocuments)
    || result.activeDocuments < 0 || !Array.isArray(result.items)
    || result.items.length !== summary.matchedRecords || !result.items.every(validItem)) return false;
  const ready = result.items.filter(item => item.state === "ready");
  return ready.length <= result.activeDocuments
    && new Set(ready.map(item => item.document?.documentId)).size === ready.length
    && new Set(result.items.map(item => item.recordId)).size === result.items.length
    && result.items.filter(item => item.state === "linked").length === summary.linkedRecords;
}

export function confirmedMatches(receipt: DocumentMatchReceipt, count: number): boolean {
  return !!receipt && count > 0 && (receipt.status === "applied" || receipt.status === "replayed")
    && nonempty(receipt.changeSetId) && receipt.applied === count;
}

export function matchFailure(error: unknown, applying: boolean) {
  if (applying && error instanceof BridgeOperationError) {
    // Only explicit rejections can rule out a write. Losing the session or
    // connection can also happen after dispatch.
    switch (error.code) {
      case "WORKSPACE_READ_ONLY": return "readOnly";
      case "MATCH_PROTECTION_FAILED":
      case "workspace.protection_not_writable":
      case "workspace.protection_unavailable":
      case "workspace.protection_identity_mismatch":
      case "workspace.protection_response_invalid": return "protection";
      case "BAD_WORKSPACE_SCOPE":
      case "BAD_PAYLOAD":
      case "UNKNOWN_TYPE": return "rejected";
    }
  }
  if (error instanceof ContentModelClientError) {
    switch (error.code) {
      case "record_document_link.match_limit": return "limit";
      case "record_document_link.match_field": return "noField";
      case "content_model.idempotency_conflict": return applying ? "previous" : "readError";
      case "content_model.edit_conflict":
      case "record_document_link.match_stale":
      case "record_document_link.edit_conflict":
      case "record_document_link.duplicate":
      case "record_document_link.record_missing":
      case "record_document_link.document_missing": return "stale";
      case "record_document_link.document_lookup_failed": return applying ? "unreadable" : "readError";
      case "record_document_link.read_failed":
      case "record_document_link.record_lookup_failed":
      case "content_model.persistence_failed": return applying ? "failed" : "readError";
    }
  }
  if (!applying) return "readError";
  return error instanceof BridgeRequestNotSentError ? "notSent" : "unknown";
}
