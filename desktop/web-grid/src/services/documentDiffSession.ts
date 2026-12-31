import { watch, type UnwrapNestedRefs } from "vue";
import { BridgeOperationError, BridgeTimeoutError, type HostBridge } from "@/bridge/hostBridge";
import type { DocumentDiffRequestedPayload, DocumentDiffReportFormat } from "@/contracts";
import {
  parseDocumentDiffSessionResult, parseDocumentDiffChangePageResult, parseDocumentDiffExportResult,
} from "@/contracts/documentDiffV2";
import type { createDocumentDiffState } from "@/stores/documentDiffState";

type DiffState = UnwrapNestedRefs<ReturnType<typeof createDocumentDiffState>>;

// A response belongs both to the workspace that requested it and to the
// particular comparison. A late ready response still owns a host session.
export function createDocumentDiffSession(bridge: HostBridge, store: DiffState, epochOf: () => number) {
  let disposed = false;
  const live = (epoch: number) => !disposed && epoch === epochOf();
  let ownedDiffGeneration: number | undefined;
  let ownedDiffSessionId: string | undefined;
  const stopWatchingDiff = watch(() => store.diffResult?.session?.sessionId, (next, old) => {
    if (old && old !== next && old === ownedDiffSessionId) {
      ownedDiffSessionId = undefined;
      void releaseDiffSession(old);
    }
  }, { flush: "sync" });

  async function releaseDiffSession(sessionId: string): Promise<void> {
    try {
      await bridge.request("document.diffCloseRequested", { sessionId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[document-workspace-service] retired diff session release failed:`
        + ` ${message} (${sessionId})`);
    }
  }

  async function readPage(sessionId: string, cursor: string | null, limit: number): Promise<void> {
    if (store.diffPageBusy || store.diffResult?.session?.sessionId !== sessionId) return;
    const epoch = epochOf();
    const generation = store.currentDiffGeneration();
    store.diffPageBusy = true;
    const request = { sessionId, cursor, limit };
    try {
      const raw = await bridge.request("document.diffPageRequested", request);
      if (!live(epoch)) return;
      store.completeDiffPage(generation, parseDocumentDiffChangePageResult(raw, request));
    } catch (error) {
      if (live(epoch) && store.failDiff(generation, error instanceof Error ? error.message : String(error))) {
        store.diffPageBusy = false;
      }
    }
  }

  async function compare({
    entryHandle, historicalRevisionId, expectedEffectiveRevisionId, operationId,
  }: DocumentDiffRequestedPayload, onRequestFailure?: (error: unknown) => void): Promise<void> {
    const epoch = epochOf();
    const generation = store.beginDiff(entryHandle, historicalRevisionId, expectedEffectiveRevisionId, operationId);
    ownedDiffGeneration = generation;
    try {
      const raw = await bridge.request("document.diffRequested", {
        entryHandle, operationId, historicalRevisionId, expectedEffectiveRevisionId,
      });
      const result = parseDocumentDiffSessionResult(raw);
      if (!live(epoch) || !store.completeDiff(generation, result)) {
        if (live(epoch)) store.failDiff(generation, "stale");
        if (result.outcome === "ready") await releaseDiffSession(result.session.sessionId);
      } else if (result.outcome === "ready") {
        ownedDiffSessionId = result.session.sessionId;
        await readPage(result.session.sessionId, null, 50);
      }
    } catch (error) {
      if (live(epoch) && store.failDiff(generation, error instanceof Error ? error.message : String(error))) {
        onRequestFailure?.(error);
      }
    }
  }

  async function exportDiff(sessionId: string, format: DocumentDiffReportFormat): Promise<void> {
    const epoch = epochOf();
    const generation = store.beginDiffExport(sessionId);
    if (generation === null) return;
    const request = { sessionId, format };
    try {
      const result = parseDocumentDiffExportResult(
        await bridge.request("document.diffExportRequested", request), request);
      if (live(epoch)) store.completeDiffExport(generation, result);
    } catch (error) {
      if (!live(epoch)) return;
      const code = error instanceof BridgeOperationError ? error.code ?? "DOCUMENT_DIFF_EXPORT_FAILED"
        : error instanceof BridgeTimeoutError ? "timeout" : "DOCUMENT_DIFF_EXPORT_FAILED";
      if (code === "DOCUMENT_DIFF_EXPORT_STALE" || code === "DOCUMENT_SESSION_STALE") {
        // The host retired the comparison while exporting; mirror that
        // instead of keeping a session that can no longer be paged.
        if (ownedDiffSessionId === sessionId) ownedDiffSessionId = undefined;
        store.failDiff(generation, "exportStale");
      } else {
        // A conflict, an unavailable picker, or an I/O failure leaves the
        // comparison itself intact and only the export unsuccessful.
        store.failDiffExport(generation, code);
      }
    }
  }

  function dispose(): void {
    disposed = true;
    stopWatchingDiff();
    if (ownedDiffGeneration === store.currentDiffGeneration()) {
      store.cancelDiff();
      if (ownedDiffSessionId) void releaseDiffSession(ownedDiffSessionId);
    }
  }

  return { compare, readPage, exportDiff, dispose };
}
