import { getCurrentScope, onScopeDispose, watch } from "vue";
import type { DocumentAuthority } from "@/stores/documentWorkspaceStore";
import { parseDocumentDiffSessionResult, parseDocumentDiffChangePageResult, parseDocumentDiffExportResult } from "@/contracts/documentDiffV2";
import type { DocumentDiffReportFormat } from "@/contracts/documentDiffV2";
import { BridgeOperationError, BridgeTimeoutError } from "@/bridge/hostBridge";
import type { DocumentCapability, DocumentEntry } from "@/stores/documentWorkspaceStore";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { registerWorkspaceEpochReset } from "@/stores/workspaceSessionStore";
import type {
  DocumentListLoadedPayload,
  FileDocumentQuery,
} from "@/contracts";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import { useHostBridge } from "./bridgeContext";

export type DocumentWorkspaceScope =
  | { readonly kind: "global" }
  | {
      readonly kind: "record";
      readonly collection: string;
      readonly itemId: string | number;
    };

export type DocumentWorkspaceIntent =
  | { readonly type: "document.diffPageRequested"; readonly sessionId: string; readonly cursor: string | null; readonly limit: number }
  | { readonly type: "document.diffCloseRequested"; readonly sessionId: string }
  | { readonly type: "document.diffExportRequested"; readonly sessionId: string; readonly format: DocumentDiffReportFormat }
  | { readonly type: "document.listRequested"; readonly scope: DocumentWorkspaceScope; readonly authority: DocumentAuthority; readonly query: FileDocumentQuery }
  | { readonly type: "document.importRequested"; readonly scope: DocumentWorkspaceScope; readonly mode?: "folder"; readonly folder?: string }
  | { readonly type: "document.externalDropRequested"; readonly scope: DocumentWorkspaceScope; readonly files: readonly File[]; readonly folder?: string }
  | { readonly type: "document.dragOutRequested"; readonly handle: string }
  | { readonly type: "document.openRequested"; readonly entryHandle: string }
  | { readonly type: "document.previewRequested"; readonly entryHandle: string }
  | {
      readonly type: "document.diffRequested";
      readonly entryHandle: string;
      readonly operationId: string;
      readonly historicalRevisionId: string;
      readonly expectedEffectiveRevisionId: string;
    }
  | {
      readonly type: "document.diffCancelRequested";
      readonly entryHandle: string;
      readonly operationId: string;
    }
  | { readonly type: "document.revealRequested"; readonly entryHandle: string }
  | { readonly type: "document.relinkRequested"; readonly handle: string };

export interface DocumentWorkspaceService {
  list(scope: DocumentWorkspaceScope, authority: DocumentAuthority, query?: FileDocumentQuery): void;
  importFiles(scope: DocumentWorkspaceScope, mode?: "folder", folder?: string): void;
  externalDrop(scope: DocumentWorkspaceScope, files: readonly File[], folder?: string): void;
  dragOut(handle: string): void;
  open(entryHandle: string): void;
  preview(entryHandle: string): void;
  compare(
    entryHandle: string,
    historicalRevisionId: string,
    expectedEffectiveRevisionId: string,
  ): void;
  cancelDiff(entryHandle: string, operationId?: string): void;
  diffPage(sessionId: string, cursor: string | null): void;
  closeDiff(sessionId: string): void;
  exportDiff(sessionId: string, format: DocumentDiffReportFormat): void;
  reveal(entryHandle: string): void;
  relink(handle: string): void;
}

/**
 * Intent-only adapter for the future typed host bridge integration.
 * The caller owns dispatch, so this layer cannot imply that a host operation succeeded.
 */
export function createDocumentWorkspaceService(
  dispatch: (intent: DocumentWorkspaceIntent) => void,
): DocumentWorkspaceService {
  const diffOperations = new Map<string, string>();
  return {
    diffPage: (sessionId, cursor) => dispatch({ type: "document.diffPageRequested", sessionId, cursor, limit: 50 }),
    closeDiff: (sessionId) => dispatch({ type: "document.diffCloseRequested", sessionId }),
    exportDiff: (sessionId, format) => dispatch({ type: "document.diffExportRequested", sessionId, format }),
    list: (scope, authority, query = defaultDocumentQuery()) => dispatch({
      type: "document.listRequested", scope, authority, query,
    }),
    importFiles: (scope, mode, folder) => dispatch({ type: "document.importRequested", scope, ...(mode ? { mode } : {}), ...(folder ? { folder } : {}) }),
    externalDrop: (scope, files, folder) => dispatch({ type: "document.externalDropRequested", scope, files, ...(folder ? { folder } : {}) }),
    dragOut: (handle) => dispatch({ type: "document.dragOutRequested", handle }),
    open: (entryHandle) => dispatch({ type: "document.openRequested", entryHandle }),
    preview: (entryHandle) => dispatch({ type: "document.previewRequested", entryHandle }),
    compare: (entryHandle, historicalRevisionId, expectedEffectiveRevisionId) => {
      const operationId = crypto.randomUUID();
      diffOperations.set(entryHandle, operationId);
      dispatch({
        type: "document.diffRequested",
        entryHandle,
        operationId,
        historicalRevisionId,
        expectedEffectiveRevisionId,
      });
    },
    cancelDiff: (entryHandle, requestedOperationId) => {
      const operationId = requestedOperationId ?? diffOperations.get(entryHandle);
      if (!operationId) return;
      dispatch({
        type: "document.diffCancelRequested",
        entryHandle,
        operationId,
      });
    },
    reveal: (entryHandle) => dispatch({ type: "document.revealRequested", entryHandle }),
    relink: (handle) => dispatch({ type: "document.relinkRequested", handle }),
  };
}

/** Bridge-backed integration used by WorkspaceView. */
export function useDocumentWorkspaceService(): {
  dispatch: (intent: DocumentWorkspaceIntent) => void;
  refreshChangedDocuments: () => void;
} {
  const bridge = useHostBridge();
  const store = useDocumentWorkspaceStore();
  let lastScope: DocumentWorkspaceScope = { kind: "global" };
  let lastListQuery: FileDocumentQuery | null = null;
  let listGeneration = 0;
  let previewGeneration = 0;
  const instanceId = crypto.randomUUID();
  // Advanced only when this instance stops owning the shared store: a
  // workspace epoch rotation or scope disposal. Ordinary list refreshes do
  // not advance it, so a same-workspace preview failure still surfaces.
  let ownerEpoch = 0;
  let disposed = false;
  let ownedDiffGeneration: number | undefined;
  let ownedDiffSessionId: string | undefined;
  function currentOriginId(): string {
    return `${instanceId}:${ownerEpoch}`;
  }
  function ownsNotification(originId: string | undefined): boolean {
    return !disposed && (originId === undefined || originId === currentOriginId());
  }
  function retire(): void {
    ownerEpoch += 1;
    listGeneration += 1;
  }
  const unregisterEpochReset = registerWorkspaceEpochReset("document-workspace-service", () => {
    retire();
    lastScope = { kind: "global" };
    lastListQuery = null;
  });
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
    const epoch = ownerEpoch;
    const generation = store.currentDiffGeneration();
    store.diffPageBusy = true;
    const request = { sessionId, cursor, limit };
    try {
      const raw = await bridge.request("document.diffPageRequested", request);
      if (epoch !== ownerEpoch) return;
      store.completeDiffPage(generation, parseDocumentDiffChangePageResult(raw, request));
    } catch (error) {
      if (epoch === ownerEpoch && store.failDiff(generation, error instanceof Error ? error.message : String(error))) {
        store.diffPageBusy = false;
      }
    }
  }

  async function execute(intent: DocumentWorkspaceIntent, preserveSelection = false): Promise<void> {
    // A disposed instance never starts host work again.
    if (disposed) return;
    // Store side effects belong to the epoch that issued the intent: a rotated
    // epoch keeps awaiting its host request but loses the right to write the
    // shared store, so only the current owner updates the page.
    const epoch = ownerEpoch;
    let cancelGeneration: number | null | undefined;
    try {
      switch (intent.type) {
        case "document.listRequested": {
          const generation = ++listGeneration;
          lastScope = intent.scope;
          lastListQuery = intent.query;
          store.beginLoad();
          let payload: DocumentListLoadedPayload;
          try {
            payload = await bridge.request(intent.type, {
              scope: intent.scope,
              authority: intent.authority,
              query: intent.query,
            }) as DocumentListLoadedPayload;
          } catch (error) {
            if (generation === listGeneration) {
              store.setFailed(error instanceof Error ? error.message : String(error));
            }
            return;
          }
          if (generation !== listGeneration) return;
          const operationError = store.lastErrorCode ? { code: store.lastErrorCode, message: store.lastError, retryImport: store.retryImport } : null;
          store.setPage(
            payload.entries.map((entry) => toStoreEntry(entry, intent.authority)),
            payload.nextCursor,
            payload.topologyRevision,
            intent.query.cursor !== null,
            preserveSelection,
          );
          if (operationError?.message) store.setFailed(operationError.message, operationError.code, operationError.retryImport);
          return;
        }
        case "document.importRequested":
          bridge.notify(intent.type, { scope: intent.scope, ...(intent.mode ? { mode: intent.mode } : {}), ...(intent.folder ? { folder: intent.folder } : {}), originId: currentOriginId() });
          return;
        case "document.externalDropRequested": {
          const payload = { scope: intent.scope, ...(intent.folder ? { folder: intent.folder } : {}), originId: currentOriginId() };
          const sentWithFiles = intent.files.length > 0 &&
            bridge.notifyWithAdditionalObjects(intent.type, payload, intent.files);
          if (!sentWithFiles) bridge.notify(intent.type, payload);
          return;
        }
        case "document.dragOutRequested":
        case "document.relinkRequested":
          bridge.notify(intent.type, { handle: intent.handle, originId: currentOriginId() });
          return;
        case "document.previewRequested": {
          const generation = ++previewGeneration;
          try {
            await bridge.request(intent.type, { entryHandle: intent.entryHandle });
          } catch (error) {
            if (disposed || epoch !== ownerEpoch) throw error;
            if (generation !== previewGeneration) return;
            const handlerFailed = error instanceof BridgeOperationError &&
              ["PREVIEW_HANDLER_UNAVAILABLE", "PREVIEW_HOST_CREATE_FAILED", "PREVIEW_HANDLER_FAILED"].includes(error.code ?? "");
            if (!handlerFailed || !store.entries.some(entry =>
              entry.entryHandle === intent.entryHandle && entry.capabilities.includes("inlinePreview"))) throw error;
            store.previewFallback = intent.entryHandle;
          }
          return;
        }
        case "document.openRequested":
        case "document.revealRequested":
          await bridge.request(intent.type, { entryHandle: intent.entryHandle });
          return;
        case "document.diffRequested": {
          const generation = store.beginDiff(
            intent.entryHandle,
            intent.historicalRevisionId,
            intent.expectedEffectiveRevisionId,
            intent.operationId,
          );
          ownedDiffGeneration = generation;
          try {
            const raw = await bridge.request(intent.type, {
              entryHandle: intent.entryHandle,
              operationId: intent.operationId,
              historicalRevisionId: intent.historicalRevisionId,
              expectedEffectiveRevisionId: intent.expectedEffectiveRevisionId,
            });
            const result = parseDocumentDiffSessionResult(raw);
            if (epoch !== ownerEpoch || !store.completeDiff(generation, result)) {
              if (result.outcome === "ready") await releaseDiffSession(result.session.sessionId);
            } else if (result.outcome === "ready") {
              ownedDiffSessionId = result.session.sessionId;
              await readPage(result.session.sessionId, null, 50);
            }
          } catch (error) {
            if (epoch !== ownerEpoch) return;
            store.failDiff(
              generation,
              error instanceof Error ? error.message : String(error),
            );
          }
          return;
        }
        case "document.diffCancelRequested": {
          const target = store.diffTarget;
          cancelGeneration = null;
          if (target?.entryHandle === intent.entryHandle && target.operationId === intent.operationId) {
            store.cancelDiff();
            cancelGeneration = store.currentDiffGeneration();
          }
          await bridge.request(intent.type, {
            entryHandle: intent.entryHandle,
            operationId: intent.operationId,
          });
          return;
        }
        case "document.diffPageRequested":
          await readPage(intent.sessionId, intent.cursor, intent.limit);
          return;
        case "document.diffCloseRequested":
          if (store.diffResult?.session?.sessionId === intent.sessionId) store.cancelDiff();
          return;
        case "document.diffExportRequested": {
          const generation = store.beginDiffExport(intent.sessionId);
          if (generation === null) return;
          const request = { sessionId: intent.sessionId, format: intent.format };
          try {
            const result = parseDocumentDiffExportResult(
              await bridge.request(intent.type, request), request);
            if (epoch === ownerEpoch) store.completeDiffExport(generation, result);
          } catch (error) {
            if (epoch !== ownerEpoch) return;
            const code = error instanceof BridgeOperationError ? error.code ?? "DOCUMENT_DIFF_EXPORT_FAILED"
              : error instanceof BridgeTimeoutError ? "timeout" : "DOCUMENT_DIFF_EXPORT_FAILED";
            if (code === "DOCUMENT_DIFF_EXPORT_STALE" || code === "DOCUMENT_SESSION_STALE") {
              // The host retired the comparison while exporting; mirror that
              // instead of keeping a session that can no longer be paged.
              if (ownedDiffSessionId === intent.sessionId) ownedDiffSessionId = undefined;
              store.failDiff(generation, "exportStale");
            } else {
              // A conflict, an unavailable picker, or an I/O failure leaves the
              // comparison itself intact and only the export unsuccessful.
              store.failDiffExport(generation, code);
            }
          }
          return;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!disposed && epoch === ownerEpoch && (cancelGeneration === undefined || cancelGeneration === store.currentDiffGeneration())) {
        store.setFailed(message);
      } else {
        console.warn(`[document-workspace-service] retired ${intent.type} failed: ${message}`);
      }
    }
  }

  function refreshChangedDocuments(): void {
    void execute({
      type: "document.listRequested",
      scope: lastScope,
      authority: store.authorityFilter,
      // A change notice only resets pagination to the first page. It reuses
      // the last real list intent's complete query so a successful change
      // never silently drops the user's active filters, and it creates no
      // second query authority of its own.
      query: lastListQuery === null
        ? defaultDocumentQuery(store.query)
        : { ...lastListQuery, cursor: null },
    }, true);
  }
  const protection = useWorkspaceProtectionStore();
  const stopWatchingTrees = watch(() => protection.fileTrees, (next, previous) => {
    if (lastListQuery && store.entries.some(entry => {
      const tree = next[entry.documentId];
      return tree && tree !== previous[entry.documentId]
        && tree.effectiveRevisionId !== entry.effectiveRevisionId;
    })) refreshChangedDocuments();
  });
  const unsubscribeChanged = bridge.on("document.workspaceChanged", (payload) => {
    if (ownsNotification(payload?.originId)) refreshChangedDocuments();
  });
  const unsubscribeFailed = bridge.on("document.operationFailed", (payload) => {
    if (!ownsNotification(payload.originId)) return;
    store.setFailed(payload.message, payload.code ?? null, payload.retryImport);
  });

  if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true;
      retire();
      stopWatchingDiff();
      stopWatchingTrees();
      if (ownedDiffGeneration === store.currentDiffGeneration()) {
        store.cancelDiff();
        if (ownedDiffSessionId) void releaseDiffSession(ownedDiffSessionId);
      }
      unregisterEpochReset();
      unsubscribeChanged();
      unsubscribeFailed();
    });
  }

  return {
    dispatch: (intent) => { void execute(intent); },
    refreshChangedDocuments,
  };
}

function toStoreEntry(
  entry: DocumentListLoadedPayload["entries"][number],
  authority: DocumentAuthority,
): DocumentEntry {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(entry.documentId)) {
    throw new Error("document.listLoaded returned a non-canonical documentId");
  }
  return {
    documentId: entry.documentId,
    entryHandle: entry.entryHandle,
    displayName: entry.displayName,
    authority,
    availability: entry.availability,
    relativePath: entry.relativePath,
    extension: entry.extension,
    mimeType: entry.mimeType,
    sizeBytes: entry.sizeBytes,
    effectiveRevisionCreatedAt: entry.effectiveRevisionCreatedAt,
    formalVersion: entry.formalVersion,
    status: entry.status,
    versionLabel: entry.currentRevision ?? undefined,
    effectiveRevisionId: entry.effectiveRevisionId ?? undefined,
    capabilities: normalizeCapabilities(entry.capabilities),
  };
}

export function defaultDocumentQuery(search = "", cursor: string | null = null): FileDocumentQuery {
  const needle = search.trim();
  return {
    logic: "and",
    filters: [
      { field: "status", operator: "eq", value: "active" },
      ...(needle ? [{ field: "displayName" as const, operator: "contains" as const, value: needle }] : []),
    ],
    sort: [{ field: "effectiveRevisionCreatedAt", direction: "desc" }],
    limit: 100,
    cursor,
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
