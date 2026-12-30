import { ref } from "vue";
import type {
  DocumentDiffChange, DocumentDiffChangePageResult, DocumentDiffCompletedPayload, DocumentDiffExportResult,
} from "@/contracts";

export type DocumentDiffPhase = "idle" | "busy" | "ready" | "failed";

/** Last settled host-side report export for the current comparison session. */
export type DocumentDiffExportOutcome = Exclude<DocumentDiffExportResult, { outcome: "failed" }>;

// History and a record's pinned revision may be inspected independently.
// Each surface owns its request generations, pages and export feedback.
export function createDocumentDiffState() {
  const diffPhase = ref<DocumentDiffPhase>("idle");
  const diffResult = ref<DocumentDiffCompletedPayload | null>(null);
  const diffChanges = ref<readonly DocumentDiffChange[]>([]);
  const diffNextCursor = ref<string | null>(null);
  const diffPageBusy = ref(false);
  const diffTarget = ref<{
    readonly entryHandle: string;
    readonly operationId: string;
    readonly historicalRevisionId: string;
    readonly effectiveRevisionId: string;
  } | null>(null);
  const diffError = ref<string | null>(null);
  const diffExportBusy = ref(false);
  const diffExportOutcome = ref<DocumentDiffExportOutcome | null>(null);
  const diffExportError = ref<string | null>(null);
  let diffGeneration = 0;

  function cancelDiff(): void {
    diffGeneration += 1;
    diffPhase.value = "idle";
    diffResult.value = null;
    diffChanges.value = [];
    diffNextCursor.value = null;
    diffPageBusy.value = false;
    diffTarget.value = null;
    diffError.value = null;
    diffExportBusy.value = false;
    diffExportOutcome.value = null;
    diffExportError.value = null;
  }

  function beginDiff(
    entryHandle: string,
    historicalRevisionId: string,
    effectiveRevisionId: string,
    operationId: string = crypto.randomUUID(),
  ): number {
    diffGeneration += 1;
    diffPhase.value = "busy";
    diffResult.value = null;
    diffChanges.value = [];
    diffNextCursor.value = null;
    diffPageBusy.value = false;
    diffError.value = null;
    diffExportBusy.value = false;
    diffExportOutcome.value = null;
    diffExportError.value = null;
    diffTarget.value = {
      entryHandle,
      operationId,
      historicalRevisionId,
      effectiveRevisionId,
    };
    return diffGeneration;
  }

  function completeDiff(
    generation: number,
    result: DocumentDiffCompletedPayload,
  ): boolean {
    const target = diffTarget.value;
    if (generation !== diffGeneration || !target || (result.outcome === "ready" && (
      target.entryHandle !== result.session.entryHandle ||
      target.historicalRevisionId !== result.session.historicalRevisionId ||
      target.effectiveRevisionId !== result.session.effectiveRevisionId))) {
      return false;
    }
    diffResult.value = result;
    diffPhase.value = result.outcome === "failure" ? "failed" : "ready";
    diffError.value = result.failure;
    return true;
  }

  function failDiff(generation: number, message: string): boolean {
    if (generation !== diffGeneration) return false;
    diffResult.value = null;
    diffChanges.value = [];
    diffNextCursor.value = null;
    diffPhase.value = "failed";
    diffError.value = message;
    // A retired comparison has nothing left to export; drop its export state too.
    diffExportBusy.value = false;
    diffExportOutcome.value = null;
    return true;
  }

  function completeDiffPage(generation: number, result: DocumentDiffChangePageResult): boolean {
    if (generation !== diffGeneration || diffResult.value?.outcome !== "ready") return false;
    diffPageBusy.value = false;
    if (result.outcome === "failure") {
      diffResult.value = null;
      diffChanges.value = [];
      diffNextCursor.value = null;
      diffPhase.value = "failed";
      diffError.value = result.failure;
      return true;
    }
    if (result.page.sessionId !== diffResult.value.session.sessionId) return false;
    const ids = new Set(diffChanges.value.map(change => change.changeId));
    if (result.page.changes.some(change => ids.has(change.changeId))) throw new Error("Duplicate diff change");
    const merged = [...diffChanges.value, ...result.page.changes];
    const expected = diffResult.value.session.summary.totalChangeGroups;
    if (merged.length > expected || (result.page.nextCursor === null && merged.length !== expected)) {
      throw new Error("Diff page count does not match summary");
    }
    diffChanges.value = merged;
    diffNextCursor.value = result.page.nextCursor;
    return true;
  }

  function currentDiffGeneration(): number { return diffGeneration; }

  /**
   * Starts a host-side report export for the ready session. Returns the diff
   * generation that owns the export, or null when the session is not the
   * current ready one or an export is already in flight.
   */
  function beginDiffExport(sessionId: string): number | null {
    const session = diffResult.value?.session;
    if (diffPhase.value !== "ready" || !session?.canExportComparisonArtifact || session.sessionId !== sessionId || diffExportBusy.value) {
      return null;
    }
    diffExportOutcome.value = null;
    diffExportError.value = null;
    diffExportBusy.value = true;
    return diffGeneration;
  }

  function completeDiffExport(generation: number, result: DocumentDiffExportResult): boolean {
    if (generation !== diffGeneration || !diffExportBusy.value) return false;
    if (result.sessionId !== diffResult.value?.session?.sessionId) return false;
    diffExportBusy.value = false;
    if (result.outcome === "failed") {
      diffExportError.value = result.failure;
    } else {
      diffExportOutcome.value = result;
    }
    return true;
  }

  function failDiffExport(generation: number, code: string): boolean {
    if (generation !== diffGeneration) return false;
    diffExportBusy.value = false;
    // Stable host error code (DOCUMENT_EXPORT_CONFLICT, timeout, …) so the UI can localize it.
    diffExportError.value = code;
    return true;
  }

  return {
    diffPhase,
    diffResult,
    diffChanges,
    diffNextCursor,
    diffPageBusy,
    diffTarget,
    diffError,
    diffExportBusy,
    diffExportOutcome,
    diffExportError,
    beginDiff,
    completeDiff,
    completeDiffPage,
    currentDiffGeneration,
    failDiff,
    cancelDiff,
    beginDiffExport,
    completeDiffExport,
    failDiffExport,
  };
}
