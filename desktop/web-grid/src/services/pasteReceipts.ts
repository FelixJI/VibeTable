import type { ApplyPasteResult, PastePlan } from "@/contracts";

type RowKey = number | string;

function rowKeys(value: unknown): value is readonly RowKey[] {
  return Array.isArray(value) && value.every(key =>
    (typeof key === "string" && key.length > 0) || Number.isSafeInteger(key));
}

export function isPasteReceipt(value: unknown): value is ApplyPasteResult {
  if (!value || typeof value !== "object") return false;
  const r = value as Partial<ApplyPasteResult>;
  return typeof r.collection === "string" && typeof r.requestId === "string"
    && (r.outcome === "committed" || r.outcome === "pending" || r.outcome === "conflict")
    && rowKeys(r.updatedRowKeys) && rowKeys(r.createdRowKeys) && rowKeys(r.skippedRowKeys)
    && Array.isArray(r.conflicts);
}

export function sameRows(expected: readonly RowKey[], actual: readonly RowKey[]): boolean {
  if (actual.length !== expected.length) return false;
  const remaining = new Set(expected);
  return remaining.size === expected.length && actual.every(key => remaining.delete(key));
}

export function confirmedPasteConflict(r: ApplyPasteResult, idempotencyKey: string): boolean {
  return r.outcome === "conflict" && r.requestId === idempotencyKey
    && !r.updatedRowKeys.length && !r.createdRowKeys.length && r.conflicts.length > 0
    && !r.undo && r.dataRevision == null;
}

// The bridge matches request envelopes. The paste receipt additionally identifies
// the logical write and the exact records covered by the workspace's undo plan.
export function matchesPaste(
  r: ApplyPasteResult, input: { collection: string; token: string; idempotencyKey: string },
  plan: PastePlan | null,
): boolean {
  if (r.collection !== input.collection) return false;
  if (r.outcome === "conflict") return confirmedPasteConflict(r, input.idempotencyKey);
  if (r.outcome !== "committed") return true;
  if (r.conflicts.length > 0 || (r.updatedRowKeys.length > 0 && r.createdRowKeys.length > 0)) return false;
  if (r.updatedRowKeys.length > 0 || r.dataRevision != null) {
    if (r.requestId !== input.idempotencyKey || r.undo?.token === input.token) return false;
  }
  if (!plan?.rows) return true;
  const updates = plan.rows.filter(row => row.kind === "update" && Object.keys(row.changes).length > 0);
  return plan.collection === r.collection && (!r.undo || r.undo.schemaRevision === plan.schemaRevision)
    && sameRows(updates.map(row => row.targetRowKey ?? ""), r.updatedRowKeys)
    && plan.summary.insertRows === r.createdRowKeys.length;
}

export function commitOrder(r: ApplyPasteResult): number | undefined {
  return r.dataRevision && r.dataRevision > 0 && Number.isSafeInteger(r.dataRevision) ? r.dataRevision : undefined;
}
