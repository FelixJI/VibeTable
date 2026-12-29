import { t } from "@/i18n";
import { BridgeOperationError } from "@/bridge/hostBridge";
import { useHostBridge } from "./bridgeContext";
import { isSelectionReadFailure } from "./errorRouter";
import { nextTick, shallowRef, watch } from "vue";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import {
  registerWorkspaceEpochReset,
  useWorkspaceSessionStore,
} from "@/stores/workspaceSessionStore";
import { useTableStore } from "@/stores/tableStore";
import { useHistoryStore } from "@/stores/historyStore";
import { useRealtimeStore } from "@/stores/realtimeStore";
import { useViewQueryStore } from "@/stores/viewQueryStore";
import type {
  DatabaseOpenedPayload,
  DataChangedEvent,
  DatasetReadyPayload,
  EditSchemaResult,
  TablePage,
  TablePageLoadedPayload,
  TableQuery,
  TableSelectedPayload,
  TaskChangedEvent,
} from "@/contracts";
import {
  createBridgeRealtimeReconcilePort,
  RealtimeReconciler,
  RealtimeTaskTracker,
} from "./realtimeReconciler";

interface PendingReload {
  readonly generation: number;
  readonly settlesQuery: boolean;
  readonly ordinaryView: boolean;
}

interface TableQueryOverride {
  readonly query: TableQuery;
  readonly isCurrent: () => boolean;
  readonly beforeApply?: (page: TablePageLoadedPayload) => Promise<boolean>;
}

/**
 * tableService — wires inbound host events to `tableStore` and exposes the
 * outbound table selection and view refresh operations.
 *
 * Inbound flow (host -> web):
 *   - `table.pageLoaded` carries one completed bounded query window.
 *   - `table.datasetReady` carries the initial revision-bound window.
 *   - `table.windowLoaded` appends a bounded cursor window after an explicit
 *     scroll-boundary request.
 *
 * Outbound flow (web -> host):
 *   - `table.selected` (notify, fire-and-forget): for selection or a default view.
 *   - `table.queryRequested` (correlated): reloadCurrentQuery waits until its
 *     complete revision-bound page has actually reached tableStore.
 *
 * Call `init()` once at app boot to subscribe to inbound events.
 */
export function useTableService(refreshProjection?: (reason: ProjectionRefresh) => boolean): {
  init: (onRealtimeRecovered?: TableRealtimeRecoveredHandler) => void;
  dispose: () => void;
  selectTable: (name: string) => void;
  refresh: (options?: TableRefreshOptions) => void;
  requestViewQuery: (table: string, query: TableQuery) => void;
  isQueryPending: () => boolean;
  loadNextWindow: () => void;
  reloadCurrentQuery: (override?: TableQueryOverride) => Promise<TableQueryReloadResult>;
} {
  const bridge = useHostBridge();
  const tableStore = useTableStore();
  const workspaceStore = useWorkspaceStore();
  const history = useHistoryStore();
  const realtimeStore = useRealtimeStore();
  const viewQueryStore = useViewQueryStore();
  const workspaceSessionStore = useWorkspaceSessionStore();
  const taskTracker = new RealtimeTaskTracker();
  const unsubscribe: Array<() => void> = [];
  let initialized = false;
  let disposed = false;
  let queryReloadGeneration = 0;
  const pendingReload = shallowRef<PendingReload | null>(null);
  // The first page from this selection or one of its watchdog retries wins.
  // Keep the ID after that page for the separately delivered edit schema.
  let selectionRequestId: string | undefined;
  let selectionPhase: "idle" | "initial" | "refresh" | "reloading" | "closed" = "idle";
  type WindowOperation = "query" | "query.cursor";
  const pendingWindow = shallowRef<{ id: string; operation: WindowOperation } | null>(null);
  let writeRecoveryLoad: number | null = null;
  let stopQueryReloadWatcher: (() => void) | null = null;
  let realtimeGeneration = 0;
  let pendingDataChange: DataChangedEvent | null = null;
  let refreshAfterLoad: TableRefreshOptions | null = null;
  let terminalDelivery: Promise<void> = Promise.resolve();
  let staleSnapshotRetries = 0;
  const maxStaleSnapshotRetries = 3;
  // `table.selected` is a fire-and-forget notify whose failure path posts
  // `operation.failed` without a request ID. Only a pending selection owns
  // its read failure. Also supervise loads lost during a session recycle.
  // A sidecar-crash session recycle rotates the renderer session epoch: all
  // stores are cleared while the host rebuilds the runtime. Realtime backlog
  // replayed before the host re-attaches the notification gateway is lost, so
  // the last user-selected table must be restored from the rebuilt catalog.
  let lastSelectedTable: string | null = null;
  let loadWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let loadWatchdogRetries = 0;
  const loadWatchdogTimeoutMs = 3_000;
  const maxLoadWatchdogRetries = 5;
  const realtime = new RealtimeReconciler(
    createBridgeRealtimeReconcilePort(bridge),
    {
      refreshData: () => invalidateAndRefresh("refresh-data"),
      reloadSchema: () => invalidateAndRefresh("reload-schema"),
    },
  );

  // Notifications retain host debounce and transient recovery. A window can
  // be enqueued before a newer request but arrive after it, even for A→B→A.
  function startWindow(operation: WindowOperation): string {
    const id = crypto.randomUUID();
    pendingWindow.value = { id, operation };
    return id;
  }

  function takeWindow(id: string, operation: WindowOperation): boolean {
    if (pendingWindow.value?.id !== id || pendingWindow.value.operation !== operation) return false;
    pendingWindow.value = null;
    return true;
  }

  function retireQueryReloads(): void {
    queryReloadGeneration += 1;
    pendingWindow.value = null;
    pendingReload.value = null;
    refreshAfterLoad = null;
    selectionPhase = "idle";
    selectionRequestId = undefined;
  }

  function ownsSelection(id?: string): boolean {
    // Standalone schema reads and older hosts do not carry selection IDs.
    return id == null || id === selectionRequestId;
  }

  function acceptsSelectionPage(): boolean {
    return selectionPhase !== "closed" && selectionPhase !== "reloading";
  }

  function needsRefreshSchema(): boolean {
    return selectionPhase === "refresh" || selectionPhase === "reloading";
  }

  function observeCurrentQuery(): void {
    if (stopQueryReloadWatcher) return;
    stopQueryReloadWatcher = watch(
      [() => workspaceStore.currentTable, () => queryFingerprint(viewQueryStore.toQuery())],
      ([table], [previous]) => {
        if (table !== previous) retireQueryReloads();
        else queryReloadGeneration += 1;
      },
      { flush: "sync" },
    );
  }

  function disarmLoadWatchdog(): void {
    if (loadWatchdogTimer !== null) {
      clearTimeout(loadWatchdogTimer);
      loadWatchdogTimer = null;
    }
    loadWatchdogRetries = 0;
  }

  function startLoadWatchdogCycle(table: string, origin: "initial" | "refresh"): void {
    selectionPhase = origin;
    selectionRequestId = crypto.randomUUID();
    const request = { table, selectionRequestId };
    loadWatchdogRetries = 0;
    rearmLoadWatchdog(request);
    bridge.notify("table.selected", request);
  }

  function rearmLoadWatchdog(request: TableSelectedPayload): void {
    if (loadWatchdogTimer !== null) clearTimeout(loadWatchdogTimer);
    loadWatchdogTimer = setTimeout(() => {
      loadWatchdogTimer = null;
      if (
        request.selectionRequestId !== selectionRequestId
        || !tableStore.loading
        || workspaceStore.currentTable !== request.table
        || loadWatchdogRetries >= maxLoadWatchdogRetries
      ) {
        return;
      }
      loadWatchdogRetries += 1;
      rearmLoadWatchdog(request);
      bridge.notify("table.selected", request);
    }, loadWatchdogTimeoutMs);
  }

  function pendingViewRead(): PendingReload | null {
    const read = pendingReload.value;
    return read?.generation === queryReloadGeneration && read.ordinaryView ? read : null;
  }

  function runDeferredRefresh(): boolean {
    if (!refreshAfterLoad) return false;
    const options = refreshAfterLoad;
    refreshAfterLoad = null;
    refresh(options);
    return true;
  }

  function completeLoad(completed?: PendingReload): void {
    selectionPhase = "closed";
    disarmLoadWatchdog();
    // An initial selection can arrive after reconnect started its own read.
    // Only the newer read can release a queued refresh without cancelling it.
    const current = pendingViewRead();
    if (current && current !== completed && refreshAfterLoad) return;
    if (runDeferredRefresh()) return;
    const pending = pendingDataChange;
    pendingDataChange = null;
    if (pending) reconcileDataChange(pending);
    if (writeRecoveryLoad === tableStore.loadGeneration && history.writeUncertain) {
      writeRecoveryLoad = null;
      // A notify page has no request identity. Confirm it with a new correlated
      // query rather than treating an old broadcast as proof of recovery.
      void reloadCurrentQuery();
    }
  }

  function retryStaleSnapshot(): void {
    if (staleSnapshotRetries >= maxStaleSnapshotRetries) {
      tableStore.setError(
        "The data source kept returning an older snapshot. Refresh and try again.",
      );
      return;
    }
    staleSnapshotRetries += 1;
    refresh({ preserveHistory: true });
  }

  function init(onRealtimeRecovered?: TableRealtimeRecoveredHandler): void {
    if (initialized) return;
    disposed = false;
    initialized = true;
    observeCurrentQuery();
    unsubscribe.push(registerWorkspaceEpochReset(
      "table-service-realtime",
      ({ previousWorkspaceId, nextWorkspaceId }) => {
        retireRealtime();
        if (previousWorkspaceId !== nextWorkspaceId) lastSelectedTable = null;
      },
    ));
    unsubscribe.push(bridge.on("database.opened", (payload: DatabaseOpenedPayload) => {
      // After a sidecar-crash session recycle the host rebuilds the catalog
      // and re-posts it; the previously selected table must be re-driven
      // whenever its dataset never completed (lost replay, failed load).
      const current = workspaceStore.currentTable;
      const remembered = current ?? lastSelectedTable;
      if (!remembered) return;
      if (
        !payload.tables.includes(remembered)
        && !payload.views.includes(remembered)
      ) {
        return;
      }
      if (current && !tableStore.revision && hasViewQuery(viewQueryStore.toQuery())) {
        refresh();
      } else if (!current || !tableStore.revision) {
        selectTable(remembered);
      }
    }));
    unsubscribe.push(bridge.on("table.pageLoaded", (payload: TablePageLoadedPayload) => {
      // A late page from a superseded table selection must not replace the
      // current table's schema or raise its revision floor.
      if (!ownsSelection(payload.selectionRequestId) || !acceptsSelectionPage()
        || payload.table !== workspaceStore.currentTable) return;
      const accepted = tableStore.appendPage(payload);
      if (!accepted) {
        retryStaleSnapshot();
        return;
      }
      staleSnapshotRetries = 0;
      completeLoad();
    }));
    unsubscribe.push(bridge.on("table.datasetReady", (payload: DatasetReadyPayload) => {
      // DatasetReadyPayload extends TablePage — it IS the authoritative page.
      // A late datasetReady for another table would adopt its revision into
      // this table's floor and permanently reject the current table's pages
      // when the other table's data revision happens to be higher.
      if (payload.table !== workspaceStore.currentTable) return;
      if (payload.windowRequestId != null) {
        if (!takeWindow(payload.windowRequestId, "query")) return;
      } else if (!ownsSelection(payload.selectionRequestId) || !acceptsSelectionPage()) return;
      if (!acceptWindow(payload, false)) return;
      completeLoad();
    }));
    unsubscribe.push(bridge.on("table.windowLoaded", (payload: TablePage) => {
      if (!tableStore.windowLoading || payload.table !== workspaceStore.currentTable) return;
      // FetchCursor echoes the original selection snapshot. A different
      // query can have the same revisions and its own pending next window.
      const current = tableStore.pages[0]?.querySnapshot;
      if (current && payload.querySnapshot && current.snapshotId !== payload.querySnapshot.snapshotId) return;
      if (payload.windowRequestId != null && !takeWindow(payload.windowRequestId, "query.cursor")) return;
      if (!tableStore.appendWindow(payload)) {
        retryStaleSnapshot();
      }
    }));
    unsubscribe.push(bridge.on("operation.failed", (payload) => {
      if (isSelectionReadFailure(payload)) {
        if (ownsSelection(payload.operationId) && (selectionPhase === "initial" || selectionPhase === "refresh")) {
          tableStore.setError(payload.message, "query");
        }
        return;
      }
      if (payload.operation === "query" && payload.windowRequestId != null) {
        if (takeWindow(payload.windowRequestId, "query")) tableStore.setError(payload.message, "query");
        return;
      }
      if (payload.operation !== "query.cursor" || !tableStore.windowLoading) return;
      if (payload.windowRequestId != null && !takeWindow(payload.windowRequestId, "query.cursor")) return;
      tableStore.cancelNextWindow();
      if (payload.code !== "query.cursor_stale") {
        if (payload.windowRequestId != null) tableStore.setError(payload.message, "query.cursor");
        return;
      }
      const table = workspaceStore.currentTable;
      if (!table) return;
      tableStore.beginCursorReopen();
      requestViewQuery(table, viewQueryStore.toQuery());
    }));
    unsubscribe.push(bridge.on("table.editSchemaLoaded", (payload: EditSchemaResult) => {
      // EditSchemaResult only carries schemaRevision; the full MutationRevision
      // (with real databaseSessionId/dataRevision) arrives later via
      // datasetReady, whose handler overrides this placeholder revision.
      if (payload.table !== workspaceStore.currentTable || !ownsSelection(payload.selectionRequestId)) return;
      // The first selection posts its schema separately. It can still fill
      // a missing, matching schema after a query has taken over the rows.
      if (!acceptsSelectionPage() && (tableStore.editSchema !== null
        || tableStore.revision?.schemaRevision !== payload.schemaRevision)) return;
      tableStore.setEditSchema(payload.columns, {
        databaseSessionId: "",
        schemaRevision: payload.schemaRevision,
        dataRevision: 0,
      });
    }));
    unsubscribe.push(bridge.on("data.changed", (payload) => {
      if (payload.tableId !== workspaceStore.currentTable) return;
      if (tableStore.loading || !tableStore.revision) {
        if (
          !pendingDataChange
          || payload.occurredAt > pendingDataChange.occurredAt
          || (payload.occurredAt === pendingDataChange.occurredAt
            && payload.sequence > pendingDataChange.sequence)
        ) {
          pendingDataChange = payload;
        }
        return;
      }
      reconcileDataChange(payload);
    }));
    unsubscribe.push(bridge.on("task.changed", applyTaskChange));
    unsubscribe.push(bridge.on("realtime.recovered", (payload) => {
      let delivery;
      try {
        delivery = taskTracker.acceptRecovery(payload);
      } catch {
        // Keep malformed recovery frames visible through the existing stable
        // reconcile diagnostic, without treating their unvalidated payload as
        // an ordinary task event.
        realtimeStore.failReconcile(new Error("Realtime recovery snapshot was rejected."));
        return;
      }
      realtimeStore.clearReconcileError();
      realtimeStore.replaceFormulaTaskProjection(delivery.activeFormulaTasks);
      queueRecoveredTerminals(
        delivery.terminalNotifications,
        realtimeGeneration,
      );
      onRealtimeRecovered?.();
    }));
  }

  function dispose(): void {
    for (const stop of unsubscribe.splice(0)) stop();
    stopQueryReloadWatcher?.();
    stopQueryReloadWatcher = null;
    initialized = false;
    disposed = true;
    retireRealtime();
    lastSelectedTable = null;
  }

  function retireRealtime(): void {
    retireQueryReloads();
    realtimeGeneration += 1;
    realtime.reset();
    taskTracker.reset();
    pendingDataChange = null;
    staleSnapshotRetries = 0;
    disarmLoadWatchdog();
  }

  function queueRecoveredTerminals(
    terminals: readonly TaskChangedEvent[],
    deliveryGeneration: number,
  ): void {
    terminalDelivery = terminalDelivery.catch(() => undefined).then(async () => {
      for (const terminal of terminals) {
        if (deliveryGeneration !== realtimeGeneration || disposed) return;
        // Do not use applyTaskChange: recovery terminals are retained UI
        // receipts, never a second signal to reload the table.
        realtimeStore.applyRecoveredTerminal(terminal);
        await nextTick();
      }
    });
  }

  function selectTable(name: string): void {
    if (!name) return;
    lastSelectedTable = name;
    // Re-selecting the active table does not re-run preset initialization.
    // Keep its current predicates, including while a link write is pending.
    if (name === workspaceStore.currentTable) {
      workspaceStore.selectTable(name);
      refresh();
      return;
    }
    retireQueryReloads();
    pendingDataChange = null;
    staleSnapshotRetries = 0;
    workspaceStore.selectTable(name);
    tableStore.reset();
    // A table switch invalidates the undo stack: history entries reference
    // rowKeys / columns / schemaRevision that no longer apply. Spec §7.3.
    // Clearing here (not just in WorkspaceView.onSelect) covers every code
    // path that resets the table context — including any future caller.
    history.clear();
    tableStore.beginLoad();
    writeRecoveryLoad = history.writeUncertain ? tableStore.loadGeneration : null;
    startLoadWatchdogCycle(name, "initial");
  }

  function refresh(options: TableRefreshOptions = {}): void {
    if (refreshAfterLoad) options = mergeDeferredRefreshOptions(refreshAfterLoad, options);
    if (refreshProjection?.(options.preserveHistory === true ? "refresh-data" : "reload-schema")) return;
    retireQueryReloads();
    const current = workspaceStore.currentTable;
    if (!current) return;
    if (!options.preserveHistory) staleSnapshotRetries = 0;
    tableStore.reset({
      // `preserveHistory` is reserved for data-only reconciliation where the
      // schema revision is known not to have changed. Keeping the matching
      // edit schema prevents an SSE event that races its own mutation result
      // from temporarily (or, after a superseded host fetch, permanently)
      // rebuilding the grid as read-only.
      preserveEditSchema: options.preserveHistory === true,
    });
    // Explicit refreshes and schema reloads invalidate data history. A
    // same-schema background refresh (realtime/Lookup) preserves it: every
    // inverse write remains protected by schemaRevision and row digest, so an
    // external conflicting change will be rejected rather than overwritten.
    // Without this distinction, the data.changed event emitted for the user's
    // own edit clears that edit before Ctrl+Z can act on it.
    if (!options.preserveHistory) history.clear();
    tableStore.beginLoad();
    if (hasViewQuery(viewQueryStore.toQuery())) {
      // A selection always opens the unfiltered first page.
      void reloadCurrentQuery(undefined, viewQueryStore.toQuery());
      return;
    }
    writeRecoveryLoad = history.writeUncertain ? tableStore.loadGeneration : null;
    startLoadWatchdogCycle(current, "refresh");
  }

  function requestViewQuery(table: string, query: TableQuery): void {
    if (table !== workspaceStore.currentTable) return;
    if (selectionPhase === "initial" || needsRefreshSchema()
      || (!tableStore.datasetReady && tableStore.loading && hasViewQuery(query))) {
      void reloadCurrentQuery(undefined, query);
      return;
    }
    queryReloadGeneration += 1;
    selectionPhase = "closed";
    tableStore.cancelNextWindow();
    bridge.notify("table.queryRequested", { table, query, windowRequestId: startWindow("query") });
  }

  function isQueryPending(): boolean {
    return pendingReload.value?.generation === queryReloadGeneration || pendingWindow.value?.operation === "query";
  }

  function loadNextWindow(): void {
    if (isQueryPending()) return;
    const cursor = tableStore.beginNextWindow();
    if (!cursor) return;
    bridge.notify("table.cursorRequested", { cursor, windowRequestId: startWindow("query.cursor") });
  }

  function acceptWindow(page: TablePage, requireSchema: boolean): boolean {
    const schema = page.editSchema;
    if ((requireSchema && !schema)
      || (schema && (schema.table !== page.table || schema.schemaRevision !== page.revision?.schemaRevision))) {
      tableStore.setError(t("status.viewRefreshFailed"), "query");
      return false;
    }
    if (!tableStore.setDatasetReady(page)) {
      retryStaleSnapshot();
      return false;
    }
    if (schema && page.revision) tableStore.setEditSchema(schema.columns, page.revision);
    staleSnapshotRetries = 0;
    return true;
  }

  async function reloadCurrentQuery(
    override?: TableQueryOverride,
    refreshQuery?: TableQuery,
  ): Promise<TableQueryReloadResult> {
    if (!initialized || disposed) return "retired";
    observeCurrentQuery();
    const table = workspaceStore.currentTable;
    if (!table) return "retired";

    const viewQuery = viewQueryStore.toQuery();
    // A one-record navigation read does not replace the user's saved view query.
    const query = override?.query ?? refreshQuery ?? viewQuery;
    // A reconnect can supersede a refresh after the edit schema was cleared.
    // The replacement read inherits both the schema and load completion.
    // A first selection can still supply its edit schema separately when a
    // reconnect drains queued events. Replacing a refresh must restore both.
    const refreshView = !!refreshQuery || (!override && needsRefreshSchema());
    // A recovery may take over a pending search or a stale-cursor reopen
    // while its old rows are still present. Its terminal reply must settle
    // that read, even if another recovery takes over before it replies.
    const settlesQuery = !override && (pendingWindow.value?.operation === "query"
      || pendingViewRead()?.settlesQuery === true);
    const queryKey = queryFingerprint(viewQuery);
    const requestGeneration = ++queryReloadGeneration;
    // Scheduling a replacement cancels any prior cursor without a reply.
    // Keep the old page scrollable again if the replacement is rejected.
    tableStore.cancelNextWindow();
    pendingWindow.value = null;
    const read = { generation: requestGeneration, settlesQuery, ordinaryView: !override };
    pendingReload.value = read;
    if (refreshView) {
      // A correlated read has its own timeout and confirms pending writes.
      disarmLoadWatchdog();
      writeRecoveryLoad = null;
      selectionPhase = "reloading";
      // Later keyword changes reuse the confirmed page until their own reply.
      if (!tableStore.loading && (!tableStore.datasetReady || tableStore.error)) tableStore.beginLoad();
    }
    const loadGeneration = tableStore.loadGeneration;
    const confirmWriteRefresh = history.captureWriteRefresh();
    const writeHistoryIsCurrent = history.captureGeneration();
    const workspaceId = workspaceSessionStore.activeWorkspaceId;
    const sessionEpoch = workspaceSessionStore.sessionEpoch;
    const stillCurrent = (): boolean =>
      requestGeneration === queryReloadGeneration
      && loadGeneration === tableStore.loadGeneration
      && workspaceId === workspaceSessionStore.activeWorkspaceId
      && sessionEpoch === workspaceSessionStore.sessionEpoch
      && table === workspaceStore.currentTable
      && queryKey === queryFingerprint(viewQueryStore.toQuery())
      && (override?.isCurrent() ?? true);
    const failRead = () => {
      if (refreshView || settlesQuery) tableStore.setError(t("status.viewRefreshFailed"), "query");
      if (!override && stillCurrent()) runDeferredRefresh();
      return "failed" as const;
    };

    try {
      const page = (await bridge.request(
        "table.queryRequested",
        { table, query, ...(refreshView ? { includeEditSchema: true } : {}) },
      )) as TablePageLoadedPayload;
      if (!stillCurrent()) return "retired";
      // `table.pageLoaded` is optional about revisions at the broad transport
      // contract, but this recovery acknowledgement is only meaningful for a
      // complete revision-bound window. setDatasetReady also installs groups,
      // cursor state, and datasetReady atomically rather than only replacing
      // the visible page.
      if (page.table !== table || !page.revision) return failRead();
      if (override?.beforeApply) {
        const accepted = await override.beforeApply(page);
        if (!stillCurrent()) return "retired";
        if (!accepted) return failRead();
      }
      if (refreshView) {
        if (!acceptWindow(page, true)) return "failed";
      } else if (!tableStore.setDatasetReady(page)) return failRead();
      // A correlated page may complete an earlier notify-based table load.
      // Preserve its queued data reconciliation/deferred refresh semantics;
      // the latter can synchronously retire this acknowledgement by starting
      // a newer load, so only report applied after revalidating the store.
      completeLoad(read);
      if (!stillCurrent() || !tableStore.datasetReady) return "retired";
      // A failed or superseded recovery leaves the located page visible and export guarded.
      if (!override) refreshProjection?.("page-applied");
      if (!override && page.revision.databaseSessionId) confirmWriteRefresh();
      return "applied";
    } catch (error) {
      if (!stillCurrent()) return "retired";
      if (writeHistoryIsCurrent() && error instanceof BridgeOperationError
        && error.code === "WRITE_TERMINAL_UNCONFIRMED") {
        history.markWriteUncertain();
        tableStore.setError(error.message);
        return "failed";
      }
      return failRead();
    } finally {
      if (pendingReload.value?.generation === requestGeneration) pendingReload.value = null;
    }
  }

  function reconcileDataChange(event: DataChangedEvent): void {
    const revision = tableStore.revision;
    if (!revision || event.tableId !== workspaceStore.currentTable) return;
    const generation = realtimeGeneration;
    void realtime.handle(
      event,
      revision.schemaRevision,
      formatProductDataRevision(revision.dataRevision),
    ).catch((error: unknown) => {
      // The epoch can retire after handle rejects but before this consumer runs.
      if (generation === realtimeGeneration) realtimeStore.failReconcile(error);
    });
  }

  function invalidateAndRefresh(action: "refresh-data" | "reload-schema"): void {
    realtimeStore.markInvalidated(action);
    requestBackgroundRefresh({ preserveHistory: action === "refresh-data" });
  }

  function requestBackgroundRefresh(options: TableRefreshOptions): void {
    // Recovery keeps the previous page visible while waiting for its reply.
    if (tableStore.loading || pendingViewRead()) {
      refreshAfterLoad = mergeDeferredRefreshOptions(refreshAfterLoad, options);
    } else {
      refresh(options);
    }
  }

  function applyTaskChange(event: TaskChangedEvent): void {
    if (!taskTracker.accept(event)) return;
    realtimeStore.applyTask(event);
    if (
      event.taskType !== "formulaBackfill"
      || (event.state !== "succeeded"
        && event.state !== "failed"
        && event.state !== "cancelled")
    ) return;
    requestBackgroundRefresh({ preserveHistory: true });
  }

  return { init, dispose, selectTable, refresh, requestViewQuery, isQueryPending, loadNextWindow, reloadCurrentQuery };
}

/** Only the first two can be deferred. A correlated page is already in the store. */
export type ProjectionRefresh = "refresh-data" | "reload-schema" | "page-applied";

/** Outcome of a correlated reload of the currently active table query. */
export type TableQueryReloadResult = "applied" | "retired" | "failed";

/** Called after tableService has validated and atomically projected recovery tasks. */
export type TableRealtimeRecoveredHandler = () => void;

export interface TableRefreshOptions {
  readonly preserveHistory?: boolean;
}

/** The initial table selection already represents an empty view query. */
export function hasViewQuery(query: TableQuery): boolean {
  return !!(query.keyword || query.filters?.length || query.sorts?.length
    || query.groups?.length || query.summaries?.length);
}

/** Stable transport-semantic identity for the query built by viewQueryStore. */
function queryFingerprint(query: TableQuery): string {
  return JSON.stringify(query);
}

/**
 * Merge refreshes queued during one load. Clearing history is the stricter
 * policy and is therefore monotonic: a later data-only refresh must never
 * weaken an already queued schema reload.
 */
export function mergeDeferredRefreshOptions(
  current: TableRefreshOptions | null,
  next: TableRefreshOptions,
): TableRefreshOptions {
  if (!current) return { preserveHistory: next.preserveHistory === true };
  return {
    preserveHistory:
      current.preserveHistory === true && next.preserveHistory === true,
  };
}

/** Convert the desktop mutation revision to the frozen PocketBase revision ID. */
export function formatProductDataRevision(revision: number): string {
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new Error("Invalid product data revision.");
  }
  return `data_${String(revision).padStart(4, "0")}`;
}
