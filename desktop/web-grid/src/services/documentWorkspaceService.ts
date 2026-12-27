import { getCurrentScope, onScopeDispose, watch } from "vue";
import { parseDocumentDiffSessionResult, parseDocumentDiffChangePageResult, parseDocumentDiffExportResult } from "@/contracts/documentDiffV2";
import type { DocumentDiffReportFormat } from "@/contracts/documentDiffV2";
import { BridgeOperationError, BridgeTimeoutError } from "@/bridge/hostBridge";
import { cloneGridQuery } from "@/contracts/gridStateJson";
import { parseDocumentPage, type DocumentEntry } from "@/contracts/documentListPage";
import { t } from "@/i18n";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { useRelationLookupStore } from "@/stores/relationLookupStore";
import { registerWorkspaceEpochReset, useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import type {
  DocumentBridgeScope as DocumentWorkspaceScope,
  DocumentListQuery,
  DocumentListRequestedPayload,
  FilterExpression,
  RecordDocumentScope,
  SchemaSnapshot,
} from "@/contracts";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import { useHostBridge } from "./bridgeContext";

export type { DocumentWorkspaceScope };

export type DocumentWorkspaceIntent =
  | { readonly type: "document.diffPageRequested"; readonly sessionId: string; readonly cursor: string | null; readonly limit: number }
  | { readonly type: "document.diffCloseRequested"; readonly sessionId: string }
  | { readonly type: "document.diffExportRequested"; readonly sessionId: string; readonly format: DocumentDiffReportFormat }
  | ({ readonly type: "document.listRequested" } & DocumentListRequestedPayload)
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
  list(scope: DocumentWorkspaceScope, query?: DocumentListQuery): void;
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
 * Translate view actions into host bridge intents.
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
    list: (scope, query = defaultDocumentQuery()) => dispatch({
      type: "document.listRequested", scope, authority: "workspace", query,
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

export function affectsRecordScope(scope: RecordDocumentScope, tableId: string, schema: SchemaSnapshot | null): boolean {
  // Link notifications carry link IDs, not the source table or the affected rows.
  if (tableId === scope.tableId || tableId === "metadata:record_document_links") return true;
  if (tableId.startsWith("metadata:")) return false;

  function readsTarget(filter: FilterExpression): boolean {
    if ("filters" in filter) return filter.filters.some(readsTarget);
    const dot = filter.field.indexOf(".");
    if (dot < 1) return false;
    // A cross-table round trip can leave only the other table's schema in
    // memory. Without the source descriptor a dotted path may read this target.
    if (schema?.collection !== scope.tableId) return true;
    const column = schema.columns.find(item => item.name === filter.field.slice(0, dot));
    if (column?.kind !== "relation" && column?.dataType === "json") return false;
    const target = schema.normalizedRelations.find(item => item.relationId === column?.relationId);
    return !target?.relatedCollection || target.relatedCollection === tableId;
  }
  return scope.filters.some(readsTarget);
}

/** Bridge-backed integration used by WorkspaceView. */
export function useDocumentWorkspaceService(): {
  dispatch: (intent: DocumentWorkspaceIntent) => void;
  refreshChangedDocuments: () => void;
} {
  const bridge = useHostBridge();
  const store = useDocumentWorkspaceStore();
  const relations = useRelationLookupStore();
  const session = useWorkspaceSessionStore();
  let recordRefresh: ReturnType<typeof setTimeout> | null = null;
  let lastScope: DocumentWorkspaceScope = { kind: "global" };
  let lastListQuery: DocumentListQuery | null = null;
  let listGeneration = 0;
  let lastListTerm = "";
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
  function recordListInactive(): boolean {
    return store.listPhase === "idle" || session.isTransitioning;
  }
  function cancelRecordRefresh(): void {
    if (recordRefresh !== null) clearTimeout(recordRefresh);
    recordRefresh = null;
  }
  function retire(): void {
    cancelRecordRefresh();
    ownerEpoch += 1;
    listGeneration += 1;
    store.listPending = false;
  }
  const unregisterEpochReset = registerWorkspaceEpochReset("document-workspace-service", () => {
    retire();
    lastScope = { kind: "global" };
    lastListQuery = null;
    lastListTerm = "";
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

  // A fresh first page retires every old handle. Reacquire the previously
  // loaded pages with fresh cursors, then rebind the selection once, by UUID.
  async function readList(
    intent: Extract<DocumentWorkspaceIntent, { type: "document.listRequested" }>,
    pages: number,
    isCurrent: () => boolean,
  ) {
    let query = intent.query;
    const scoped = query.recordScope !== undefined;
    const appending = scoped && query.cursor !== null;
    const previous = appending ? store.entries : [];
    let revision = appending ? store.topologyRevision : null;
    let summary = appending ? store.recordSummary : null;
    const entries: DocumentEntry[] = [];
    for (let page = 1; ; page++) {
      const raw = await bridge.request(intent.type, { scope: intent.scope, authority: "workspace", query });
      if (!isCurrent()) return null;
      const payload = parseDocumentPage(raw, scoped);
      if (!payload || (revision !== null && revision !== payload.topologyRevision)) {
        throw new Error(t("files.list.invalid"));
      }
      if (payload.recordSummary) {
        // Counts cover the table scope before file filters, so a filtered
        // last page can legitimately stop short of the document count.
        const count = previous.length + entries.length + payload.entries.length;
        const current = payload.recordSummary;
        if ((summary && (summary.version !== current.version || summary.matchedRecords !== current.matchedRecords
          || summary.linkedRecords !== current.linkedRecords || summary.documentCount !== current.documentCount))
          || count > current.documentCount
          || (payload.nextCursor && (count === current.documentCount || payload.nextCursor === query.cursor))
          || (!payload.entries.length && (query.cursor || payload.nextCursor))) {
          throw new Error(t("files.list.invalid"));
        }
        summary = current;
      }
      if (pages === 1 && !appending) return payload;
      revision = payload.topologyRevision;
      entries.push(...payload.entries);
      if (!payload.nextCursor || page >= pages) {
        const combined = appending ? [...previous, ...entries] : entries;
        if (new Set(combined.map(item => item.documentId)).size !== combined.length
          || new Set(combined.map(item => item.entryHandle)).size !== combined.length) {
          throw new Error(t("files.list.invalid"));
        }
        return { ...payload, entries };
      }
      query = { ...query, cursor: payload.nextCursor };
    }
  }

  async function execute(intent: DocumentWorkspaceIntent, preserveSelection = false): Promise<void> {
    // A disposed instance never starts host work again.
    if (disposed) return;
    // Store side effects belong to the epoch that issued the intent: a rotated
    // epoch keeps awaiting its host request but loses the right to write the
    // shared store, so only the current owner updates the page.
    const epoch = ownerEpoch;
    const listAtRequest = listGeneration;
    if (intent.type !== "document.diffCancelRequested" && ("entryHandle" in intent || "handle" in intent)) {
      const handle = "entryHandle" in intent ? intent.entryHandle : intent.handle;
      if (store.renewingGrants || (lastListQuery?.recordScope &&
        !store.entries.some(entry => entry.entryHandle === handle))) return;
    }
    let cancelGeneration: number | null | undefined;
    try {
      switch (intent.type) {
        case "document.listRequested": {
          cancelRecordRefresh();
          const generation = ++listGeneration;
          // Keep the applied predicate independent of subsequent edits to
          // nested table filters, including values held in reactive arrays.
          const query = intent.query.recordScope === undefined ? intent.query
            : cloneGridQuery(intent.query);
          const scopeChanged = (lastListQuery?.referenceState ?? null) !== (query.referenceState ?? null)
            || JSON.stringify(lastListQuery?.recordScope) !== JSON.stringify(query.recordScope);
          const invalidContinuation = query.cursor !== null && (lastListQuery?.recordScope || query.recordScope)
            && (!store.recordSummary || store.nextCursor !== query.cursor || intent.scope.kind !== "global"
              || lastScope.kind !== "global" || JSON.stringify({ ...lastListQuery, cursor: query.cursor }) !== JSON.stringify(query));
          const term = store.query.trim();
          // A mismatched continuation must not turn a retry into a global list.
          if (!invalidContinuation || !lastListQuery?.recordScope) {
            lastScope = intent.scope;
            lastListQuery = query;
            lastListTerm = term;
          }
          const isCurrent = () => generation === listGeneration && term === store.query.trim()
            && (!query.recordScope || !recordListInactive());
          const continuingLoad = store.listPhase === "loading";
          if (scopeChanged || !continuingLoad) {
            // A filtered return can continue by document ID. Clear stale grants
            // without undoing the view's decision to keep a partial import.
            store.beginLoad({ clearPage: scopeChanged, continueLookup: continuingLoad });
          }
          if (query.cursor === null) {
            store.nextCursor = null;
            if (intent.scope.kind === "global" && store.entries.length > 0) store.renewingGrants = true;
          }
          const pages = preserveSelection && intent.scope.kind === "global" && store.selectedHandles.length
            && query.limit > 0 ? Math.max(1, Math.ceil(store.entries.length / query.limit)) : 1;
          let payload;
          store.listPending = true;
          try {
            if (invalidContinuation) throw new Error(t("files.list.invalid"));
            payload = await readList({ ...intent, query }, pages, isCurrent);
          } catch (error) {
            if (isCurrent()) {
              if (pages > 1 || query.referenceState || query.recordScope || invalidContinuation) {
                // Discard the invalid page without losing an import error reported during this read.
                store.beginLoad({ clearPage: true, continueLookup: true });
              }
              store.setFailed(error instanceof Error ? error.message : String(error));
            }
            return;
          } finally {
            if (generation === listGeneration) store.listPending = false;
          }
          if (!payload || !isCurrent()) return;
          store.setPage(
            payload.entries,
            payload.nextCursor,
            payload.topologyRevision,
            query.cursor !== null,
            preserveSelection,
            payload.recordSummary,
          );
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
        // A request sent before the refresh can lose its grant while awaiting
        // the host. Only that retired handle's expiry belongs to the old page.
        if (listAtRequest !== listGeneration && "entryHandle" in intent &&
          error instanceof BridgeOperationError && error.code === "DOCUMENT_HANDLE_INVALID" &&
          (store.renewingGrants || !store.entries.some(entry => entry.entryHandle === intent.entryHandle))) return;
        if (intent.type === "document.listRequested") store.setFailed(message);
        else store.setOperationFailed(message);
      } else {
        console.warn(`[document-workspace-service] retired ${intent.type} failed: ${message}`);
      }
    }
  }

  function refreshChangedDocuments(): void {
    if (lastListQuery?.recordScope && recordListInactive()) return;
    // During the debounce the view owns the next complete query. A host
    // notification must not resubmit the previous name with its old filters.
    if (lastListQuery && lastListTerm !== store.query.trim()) return;
    void execute({
      type: "document.listRequested",
      scope: lastScope,
      authority: "workspace",
      // Restart with the same filters; cursors from the old topology are stale.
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
  function invalidateRecordList(): void {
    if (disposed || !lastListQuery?.recordScope || recordListInactive()) return;
    // Retire the old response and grants synchronously. Only the reread is
    // debounced. Keep the inert rows for UUID rebinding across loaded pages.
    if (recordRefresh === null) {
      listGeneration += 1;
      previewGeneration += 1;
      store.renewingGrants = true;
      store.listPending = true;
      store.recordSummary = null;
      store.nextCursor = null;
      store.beginLoad({ continueLookup: true });
    } else clearTimeout(recordRefresh);
    recordRefresh = setTimeout(() => {
      recordRefresh = null;
      store.listPending = false;
      refreshChangedDocuments();
    }, 100);
  }
  const unsubscribeData = bridge.on("data.changed", change => {
    const scope = lastListQuery?.recordScope;
    if (scope && affectsRecordScope(scope, change.tableId, relations.schema)) invalidateRecordList();
  });
  const unsubscribeRecovery = bridge.on("realtime.recovered", invalidateRecordList);
  const unsubscribeChanged = bridge.on("document.workspaceChanged", (payload) => {
    if (ownsNotification(payload?.originId)) refreshChangedDocuments();
  });
  const unsubscribeFailed = bridge.on("document.operationFailed", (payload) => {
    if (!ownsNotification(payload.originId)) return;
    store.setOperationFailed(payload.message, payload.code ?? null, payload.retryImport, payload.importFolder);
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
      unsubscribeData();
      unsubscribeRecovery();
      unsubscribeChanged();
      unsubscribeFailed();
    });
  }

  return {
    dispatch: (intent) => { void execute(intent); },
    refreshChangedDocuments,
  };
}

export function defaultDocumentQuery(
  search = "",
  cursor: string | null = null,
  options?: Partial<Pick<DocumentListQuery, "logic" | "filters" | "folder" | "referenceState" | "recordScope">>,
): DocumentListQuery {
  const needle = search.trim();
  const filters: DocumentListQuery["filters"] = [
    ...(needle ? [{ field: "displayName" as const, operator: "contains" as const, value: needle }] : []),
    ...(options?.filters ?? []),
  ];
  return {
    ...(options?.folder != null ? { folder: options.folder } : {}),
    ...(options?.referenceState != null ? { referenceState: options.referenceState } : {}),
    ...(options?.recordScope !== undefined ? { recordScope: options.recordScope } : {}),
    logic: options?.logic ?? "and",
    filters: filters.length ? filters : [{ field: "status", operator: "eq", value: "active" }],
    sort: [{ field: "effectiveRevisionCreatedAt", direction: "desc" }],
    limit: 100,
    cursor,
  };
}
