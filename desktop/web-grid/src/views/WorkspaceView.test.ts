import PluginHeadlessRunner from "@/components/plugins/PluginHeadlessRunner.vue";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises, type DOMWrapper } from "@vue/test-utils";
import { createPinia, getActivePinia, setActivePinia, type Pinia } from "pinia";
import { defineComponent, h, watch } from "vue";
import { NDropdown, NMessageProvider, NSelect } from "naive-ui";

import WorkspaceView from "./WorkspaceView.vue";
import GridHost from "@/components/grid/GridHost.vue";
import DataSourceViewBar from "@/components/grid/DataSourceViewBar.vue";
import RelationEditorPanel from "@/components/grid/RelationEditorPanel.vue";
import ContentRecordPanel from "@/content/ContentRecordPanel.vue";
import RecordDetailsDrawer from "@/components/grid/RecordDetailsDrawer.vue";
import InsertRowDialog from "@/components/grid/InsertRowDialog.vue";
import FileWorkspaceView from "./FileWorkspaceView.vue";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import ManagedAttachmentCell from "@/components/attachments/ManagedAttachmentCell.vue";
import AppToolbar from "@/components/layout/AppToolbar.vue";
import WorkspaceSwitcher from "@/components/workspace/WorkspaceSwitcher.vue";
import { createHostBridge, type HostBridge } from "@/bridge/hostBridge";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import { derivePresetId } from "@/services/uuidV5";
import { useUiStore } from "@/stores/uiStore";
import { useViewQueryStore } from "@/stores/viewQueryStore";
import { useTableAdminStore } from "@/stores/tableAdminStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { usePasteStore } from "@/stores/pasteStore";
import { useHistoryStore } from "@/stores/historyStore";
import { useKeyboardStore } from "@/stores/keyboardStore";
import { useTableStore } from "@/stores/tableStore";
import { useRelationLookupStore } from "@/stores/relationLookupStore";
import { useRevisionHistoryStore } from "@/stores/revisionHistoryStore";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { useRealtimeStore } from "@/stores/realtimeStore";
import { usePresetVersionStore } from "@/stores/presetVersionStore";
import { usePluginStore } from "@/stores/pluginStore";
import { setLocale } from "@/i18n";
import {
  setWorkspaceV2UiPort,
  type WorkspaceV2UiPort,
} from "@/services/workspaceV2UiPort";
import type {
  ColumnSchema,
  NormalizedRelationDescriptor,
  PastePlan,
  PasteSummary,
  PluginCommandContext,
  PluginSnapshot,
  PluginTaskSnapshot,
  PresetEntry,
  RelationTargetRef,
  TableQueryRequestedPayload,
  WebPayloadMap,
  WebPluginActionDescription,
} from "@/contracts";

/**
 * WorkspaceView integration tests. WorkspaceView is the CONTAINER that wires
 * child-component emits to service calls and runs service.init() on mount. We
 * verify the emit -> service wiring by inspecting the resulting store / UI
 * state changes (the services are the bridge between emits and stores).
 *
 * Tabulator (mounted by GridHost) does not run in jsdom, so we mock createGrid
 * to avoid layout-dependent failures (mirrors useTabulator.test.ts).
 */

interface Outbound {
  type: string;
  payload: unknown;
  requestId?: string;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function makeRecordingBridge(onPost?: (message: Outbound) => void): {
  bridge: HostBridge;
  posted: Outbound[];
  emit: (message: unknown) => void;
} {
  const posted: Outbound[] = [];
  const listeners: Array<(event: { data: unknown }) => void> = [];
  const shim = {
    addEventListener: (_type: "message", listener: (event: { data: unknown }) => void) => listeners.push(listener),
    removeEventListener: (_type: "message", listener: (event: { data: unknown }) => void) => {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    },
    postMessage: (msg: unknown) => {
      // The bridge posts a BridgeMessage envelope object (not a string) in
      // unit-test shims (the C# host in production posts via PostWebMessageAsString,
      // which would arrive as JSON at the host side; here we capture pre-string form).
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg) as { type: string; payload?: unknown; requestId?: string };
          posted.push({ type: parsed.type, payload: parsed.payload, requestId: parsed.requestId });
          onPost?.(posted[posted.length - 1]!);
          return;
        } catch {
          posted.push({ type: msg, payload: undefined });
          return;
        }
      }
      const env = msg as { type?: string; payload?: unknown; requestId?: string };
      posted.push({ type: env.type ?? "(unknown)", payload: env.payload, requestId: env.requestId });
      onPost?.(posted[posted.length - 1]!);
    },
  };
  const bridge = createHostBridge({ webview: shim });
  bridge.start();
  createdBridges.push(bridge);
  return {
    bridge,
    posted,
    emit: (message: unknown) => listeners.forEach((listener) => listener({ data: message })),
  };
}

/**
 * The Tabulator instance returned by the mocked createGrid. Tests can mutate
 * `mockTabulatorRef.current` (e.g. install a fresh `getRanges` stub) BEFORE
 * mounting WorkspaceView so the GridHost's provide/inject sees the new value.
 */
const mockTabulatorRef: {
  current: {
    setData: ReturnType<typeof vi.fn>;
    replaceData: ReturnType<typeof vi.fn>;
    setColumns: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    getRanges: () => unknown[];
    getRows?: () => unknown[];
  };
} = {
  current: {
    setData: vi.fn().mockResolvedValue(undefined),
    replaceData: vi.fn().mockResolvedValue(undefined),
    setColumns: vi.fn(),
    destroy: vi.fn(),
    getRanges: () => [],
  },
};

function exposeStructuredGridCell(
  rowKey: string | number,
  field: string,
  element: HTMLElement,
): void {
  mockTabulatorRef.current.getRows = () => [{
    getIndex: () => rowKey,
    getCell: (candidateField: string) => candidateField === field
      ? { getElement: () => element }
      : null,
  }];
}

function seedStructuredTablePage(column: ColumnSchema): void {
  const table = useTableStore();
  table.beginLoad();
  table.appendPage({
    table: "items",
    columns: [column],
    rows: [{ rowKey: "row-1", [column.name]: null }],
    offset: 0,
    limit: 1,
    totalRows: 1,
    mode: "remote",
  });
}

function configureWorkspaceEpochPair(openInitial = true): {
  readonly session: ReturnType<typeof useWorkspaceSessionStore>;
  readonly rotate: () => boolean;
} {
  const workspaceA = "11111111-1111-4111-8111-111111111111";
  const workspaceB = "22222222-2222-4222-8222-222222222222";
  const session = useWorkspaceSessionStore();
  session.configureCapabilities(["workspace.session.v2"]);
  session.setWorkspaces([workspaceA, workspaceB].map((workspaceId, index) => ({
    contractVersion: "2.0" as const,
    workspaceId,
    displayName: `Workspace ${index + 1}`,
    selectedRoot: `D:\\Workspace-${index + 1}`,
    activityRoot: null,
    storageKind: "fixed" as const,
    coordinationStrength: "strong" as const,
    lastOpenedAt: null,
    lastKnownHealth: "healthy" as const,
    lastSnapshotAt: null,
    lastSyncAt: null,
    pendingSync: false,
  })));
  const apply = (workspaceId: string, sessionEpoch: number) => session.applySession({
    contractVersion: "2.0",
    workspaceId,
    sessionEpoch,
    state: "openedWritable",
    openMode: "writable",
    writable: true,
    provisional: false,
    phase: "idle",
    errorCode: null,
  });
  if (openInitial) apply(workspaceA, 1);
  return { session, rotate: () => apply(workspaceB, 2) };
}

/**
 * Terminal unified-history reply (one file entry + one source-migration
 * receipt) used by the cloud-wizard regressions.
 */
function makeBaseImportHistoryPayload() {
  return {
    items: [{
      taskId: "task-file-1",
      collection: "orders",
      sourceType: "xlsx",
      sourceName: "orders.xlsx",
      state: "succeeded",
      commitState: "committed",
      createdCount: 3,
      updatedCount: 0,
      startedAt: "2026-10-04T08:00:00Z",
      finishedAt: "2026-10-04T08:00:05Z",
      sessionEpoch: 1,
      errorCode: null,
    }],
    migrations: [{
      contract: "vibetable.source-import.v1",
      jobId: "job-cloud-1",
      provider: "feishu",
      containerId: "qa-cloud-container",
      sourceName: "云端知识库",
      state: "succeeded",
      stage: "settled",
      created: 6,
      total: 6,
      notSubmitted: 0,
      unknownRecords: 0,
      unknownBatch: null,
      targets: [{
        sourceTableId: "a",
        tableId: "tbl_orders_9f2a",
        name: "QA 来源迁移 A",
        collection: "t_orders_9f2a",
      }],
      batches: [{
        jobId: "job-cloud-1",
        batchId: "b-schema",
        stage: "schema",
        tableId: "tbl_orders_9f2a",
        created: 6,
        relationWrites: 0,
        attachmentWrites: 0,
      }],
      diagnostics: [],
      fields: [],
      startedAt: "2026-10-04T08:00:00Z",
      finishedAt: "2026-10-04T08:00:05Z",
      sessionEpoch: 1,
      readWindow: null,
    }],
  };
}

/**
 * Mounts WorkspaceView with an open workspace-v2 session, opens the import
 * management page through the real in-table entry (view bar), and settles its
 * initial unified-history projection so the cloud-wizard regressions observe
 * only traffic they trigger themselves.
 */
async function mountImportsPage(record: {
  posted: Outbound[];
  emit: (message: unknown) => void;
}): Promise<{ wrapper: ReturnType<typeof mountView>; rotate: () => boolean }> {
  const { rotate } = configureWorkspaceEpochPair();
  const workspace = useWorkspaceStore();
  workspace.setOpened([{ collection: "orders" }], { orders: "订单" });
  workspace.selectTable("orders");
  useUiStore().navigate("tables");
  const wrapper = mountView();
  await flushPromises();
  await wrapper.get('[data-testid="table-import-management"]').trigger("click");
  await flushPromises();
  const initialHistory = record.posted.find((item) => item.type === "data.importHistory")!;
  record.emit({
    type: "data.importHistory",
    requestId: initialHistory.requestId,
    payload: { items: [] },
  });
  await flushPromises();
  record.posted.length = 0;
  return { wrapper, rotate };
}

vi.mock("@/grid/createGrid", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/grid/createGrid")>(),
  createGrid: () => mockTabulatorRef.current,
  buildTabulatorColumns: () => [],
}));

let testPinia: Pinia;

function mountView({ realTransitions = false }: { realTransitions?: boolean } = {}) {
  // WorkspaceView.setup() calls useMessage() (to surface history.lastError),
  // which requires an ancestor NMessageProvider. Mirror App.vue's wrapper here.
  // We mount the wrapper with attachTo so queries against document.body still
  // work (e.g. [data-testid="sidebar-table-name"]).
  const Host = defineComponent({
    components: { NMessageProvider, WorkspaceView },
    render() {
      return h(NMessageProvider, () => h(WorkspaceView));
    },
  });
  const wrapper = mount(Host, {
    attachTo: document.body,
    global: {
      plugins: [testPinia],
      stubs: realTransitions ? { transition: false } : {},
    },
  });
  mountedViews.push(wrapper);
  return wrapper;
}

const mountedViews: ReturnType<typeof mount>[] = [];
const createdBridges: HostBridge[] = [];

async function disposeViewsAndBridges(): Promise<void> {
  for (const wrapper of mountedViews.splice(0)) wrapper.unmount();
  // Pending request catches can still run Pinia actions after unmount. Settle
  // them before the next test installs a different active Pinia.
  for (const bridge of createdBridges.splice(0)) bridge.stop();
  await flushPromises();
  setHostBridgeForTesting(null);
  setWorkspaceV2UiPort(null);
  vi.restoreAllMocks();
}

/** Build a valid `PastePlan` carrying a non-consumed token for apply tests. */
function makePlan(token = "tok-xyz"): PastePlan {
  const summary: PasteSummary = {
    updateRows: 1,
    insertRows: 0,
    skipRows: 0,
    errorCount: 0,
    warningCount: 0,
  };
  return {
    collection: "users",
    schemaRevision: "schema-1",
    capabilityHash: "cap-1",
    summary,
    rows: [],
    diagnostics: [],
    token: { token, expiresAt: 0, consumed: false },
    overflow: false,
  };
}

describe("WorkspaceView", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    document.body.removeAttribute("tabindex");
    setLocale("zh-CN");
    testPinia = createPinia();
    setActivePinia(testPinia);
    // Reset the mocked Tabulator instance between tests (in particular,
    // restore getRanges to "no selection" so shortcut tests start clean).
    mockTabulatorRef.current = {
      setData: vi.fn().mockResolvedValue(undefined),
      replaceData: vi.fn().mockResolvedValue(undefined),
      setColumns: vi.fn(),
      destroy: vi.fn(),
      getRanges: () => [],
    };
  });

  afterEach(async () => {
    await disposeViewsAndBridges();
    document.body.innerHTML = "";
    document.body.removeAttribute("tabindex");
  });

  it("settles the retired view's bridge before a later view receives recovery and closes its draft", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let stopPageObserver: (() => void) | undefined;
    try {
      const old = makeRecordingBridge();
      setHostBridgeForTesting(old.bridge);
      const oldWorkspace = useWorkspaceStore();
      oldWorkspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
      oldWorkspace.selectTable("orders");
      mountView();
      await flushPromises();
      expect(old.posted.some((message) => message.type === "schema.describe")).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      await disposeViewsAndBridges();

      testPinia = createPinia();
      setActivePinia(testPinia);
      const current = makeRecordingBridge();
      setHostBridgeForTesting(current.bridge);
      const workspace = useWorkspaceStore();
      workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
      workspace.selectTable("orders");
      const ownedRealtime = useRealtimeStore();
      const ownedTable = useTableStore();
      const ownedRelations = useRelationLookupStore();
      mountView();
      await flushPromises();
      current.emit({ type: "realtime.recovered", payload: {
        contractVersion: "2.0", topic: "realtime.recovered",
        activeFormulaTasks: [{ taskId: "first-cold-task", state: "running", progress: 0.5,
          cursor: "0.5", error: null }], terminalNotifications: [],
      } });
      await flushPromises();
      await vi.advanceTimersByTimeAsync(5_001);
      const mountedPiniaSelected = getActivePinia() === testPinia;
      const observedTask = useRealtimeStore().activeFormulaBackfill?.taskId;
      const relations = useRelationLookupStore();
      relations.openDraft("orders.customer", "order-1", []);
      let appliedPages = 0;
      stopPageObserver = watch(() => useTableStore().datasetReady, (ready) => {
        if (ready) appliedPages += 1;
      }, { flush: "post" });
      const first = current.posted.find((message) => message.type === "table.queryRequested")!;
      current.emit({ type: "table.pageLoaded", requestId: first.requestId, payload: {
        table: "orders", columns: [], rows: [], offset: 0, limit: 100, totalRows: 0, mode: "remote",
        revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_7", dataRevision: 7 },
      } });
      await flushPromises();
      const mountedDraftOpened = ownedRelations.draft !== null;
      relations.closeDraft();
      await flushPromises();
      expect.soft(mountedPiniaSelected).toBe(true);
      expect.soft(observedTask).toBe("first-cold-task");
      expect.soft(ownedRealtime.activeFormulaBackfill?.taskId).toBe("first-cold-task");
      expect.soft(ownedTable.datasetReady).toBe(true);
      expect.soft(appliedPages).toBe(1);
      expect.soft(mountedDraftOpened).toBe(true);
      expect.soft(current.posted.filter((message) => message.type === "table.queryRequested")).toHaveLength(2);
    } finally {
      stopPageObserver?.();
      try {
        await disposeViewsAndBridges();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("polls a projected running import, cancels it through the host and stops polling on its terminal receipt", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const record = makeRecordingBridge();
      setHostBridgeForTesting(record.bridge);
      const { wrapper } = await mountImportsPage(record);
      const history = () => record.posted.filter(item => item.type === "data.importHistory");
      const row = {
        ...makeBaseImportHistoryPayload().items[0]!, state: "running", commitState: "unknown",
        createdCount: null, updatedCount: null, finishedAt: null,
      };
      const refresh = async (entry: typeof row | (Omit<typeof row, "finishedAt"> & { finishedAt: string })) => {
        record.emit({ type: "data.importHistory", requestId: history().at(-1)!.requestId, payload: { items: [entry] } });
        await flushPromises();
      };
      await wrapper.get('[data-testid="import-history-refresh"]').trigger("click");
      await refresh(row);
      const beforePoll = history().length;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(history()).toHaveLength(beforePoll + 1);
      await refresh(row);

      await wrapper.get('[data-testid="import-history-cancel"]').trigger("click");
      const cancel = record.posted.filter(item => item.type === "task.cancel");
      expect(cancel.map(item => item.payload)).toEqual([{ taskId: row.taskId }]);
      record.emit({ type: "task.cancel", requestId: cancel[0]!.requestId, payload: {} });
      await flushPromises();
      expect(history()).toHaveLength(beforePoll + 2);
      await refresh({ ...row, state: "cancelled", finishedAt: "2026-10-04T08:00:05Z" });
      expect(wrapper.find('[data-testid="import-history-cancel"]').exists()).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(history()).toHaveLength(beforePoll + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("mounts and calls service.init() for every service without errors", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const wrapper = mountView();
    await flushPromises();
    expect(wrapper.find(".workspace").exists()).toBe(true);
  });

  it.each(["center", "settings"])("shows one focused package inspection from %s after visiting versions", async place => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const { session } = configureWorkspaceEpochPair();
    session.configureCapabilities(["workspace.session.v2", "snapshot.timeline.v2", "snapshot.package.v2"]);
    const protection = useWorkspaceProtectionStore();
    let finish!: () => void;
    const inspection = new Promise<void>(resolve => { finish = resolve; });
    setWorkspaceV2UiPort({ request: vi.fn().mockImplementation(({ method }: { method: string }) =>
      method === "snapshot.inspectPackage" ? inspection : Promise.resolve({})) });
    const wrapper = mountView({ realTransitions: true });
    await flushPromises();
    useUiStore().openSettings("versions");
    await flushPromises();
    expect(wrapper.find('[data-testid="snapshot-import"]').exists()).toBe(true);
    if (place === "center") {
      wrapper.getComponent(WorkspaceSwitcher).vm.$emit("center");
      await flushPromises();
    }
    const id = place === "center" ? "workspace-import-package" : "snapshot-import";
    const trigger = wrapper.get(`[data-testid="${id}"]`);
    await trigger.trigger("click");
    expect(protection.busyOperation).toBe("snapshot.inspectPackage");
    protection.setSnapshotPackagePlan({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", trusted: false,
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sourceSnapshotId: "22222222-2222-4222-8222-222222222222",
      snapshotCount: 1, encrypted: false, verified: true, expiresAt: "2099-01-01T00:00:00Z",
    });
    await wrapper.vm.$nextTick();
    finish();
    await flushPromises();
    const buttons = document.querySelectorAll('[data-testid="workspace-import-apply"],[data-testid="snapshot-import-apply"]');
    expect(buttons).toHaveLength(1);
    const apply = buttons[0]!;
    expect(apply.getAttribute("data-testid")).toBe(place === "center" ? "workspace-import-apply" : "snapshot-import-apply");
    expect(apply.closest('[role="dialog"]')?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.closest('[aria-hidden="true"]')).toBeNull();
    const cancel = Array.from(apply.parentElement!.querySelectorAll("button")).find(item => item.textContent.includes("取消"))!;
    cancel.click();
    await flushPromises();
    expect(protection.snapshotPackagePlan).toBeNull();
    expect(document.activeElement).toBe(trigger.element);
  });

  it("lets navigation leave the workspace center before a workspace is open", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    useWorkspaceSessionStore().configureCapabilities(["workspace.session.v2"]);
    const wrapper = mountView();
    await flushPromises();

    expect(wrapper.find('[data-testid="workspace-center"]').exists()).toBe(true);

    await wrapper.get('[data-testid="nav-settings"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="workspace-center"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="settings-view"]').isVisible()).toBe(true);

    await wrapper.get('[data-testid="nav-files"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="workspace-center"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="file-workspace"]').exists()).toBe(true);

    await wrapper.get('[data-testid="nav-tables"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="workspace-center"]').exists()).toBe(false);
    expect(wrapper.get(".tables-view").isVisible()).toBe(true);
  });

  it("routes the managed import flow from the in-table entry to the original preview panel", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }, { collection: "invoices" }], { orders: "订单", invoices: "发票" });
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    const wrapper = mountView();
    await flushPromises();

    await wrapper.get('[data-testid="table-import-management"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="import-management"]').exists()).toBe(true);
    expect(posted.some((item) => item.type === "data.importHistory")).toBe(true);
    const historyRequest = [...posted].reverse().find((item) => item.type === "data.importHistory")!;
    emit({ type: "data.importHistory", requestId: historyRequest.requestId, payload: { items: [] } });
    await flushPromises();

    await wrapper.get('[data-testid="import-source-xlsx"]').trigger("click");
    await flushPromises();
    const pickerRequest = [...posted].reverse().find((item) => item.type === "data.importSourceRequested")!;
    emit({
      type: "data.importSourceRequested",
      requestId: pickerRequest.requestId,
      payload: {
        grantId: "grant-managed", purpose: "import_source", direction: "read",
        displayName: "batch.xlsx", sizeBytes: 48, mimeType: null, expiresAt: 1,
      },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="import-target"]').text()).toContain("batch.xlsx");

    const invoicesOption = wrapper.findAll('[data-testid="import-target-option"]')
      .find((option) => option.attributes("data-collection") === "invoices")!;
    await invoicesOption.trigger("click");
    await flushPromises();
    expect(posted.some((item) => item.type === "table.selected"
      && (item.payload as { table: string }).table === "invoices")).toBe(true);

    // Selection pushes an authoritative page; the schema wait must resolve
    // only from the invoices page, never the previously selected table.
    emit({
      type: "table.pageLoaded",
      payload: {
        table: "invoices", columns: [], rows: [], offset: 0, limit: 100, totalRows: 0, mode: "remote",
        revision: { databaseSessionId: "pocketbase", schemaRevision: "schema-9", dataRevision: 1 },
      },
    });
    await flushPromises();

    const previewRequest = [...posted].reverse().find((item) => item.type === "task.create")!;
    expect((previewRequest.payload as { params: { grantId: string } }).params.grantId).toBe("grant-managed");
    expect((previewRequest.payload as { params: { collection: string } }).params.collection).toBe("invoices");
    expect((previewRequest.payload as { params: { schemaRevision: string } }).params.schemaRevision).toBe("schema-9");
    emit({
      type: "task.create",
      requestId: previewRequest.requestId,
      payload: {
        taskId: "task-preview", kind: "data.previewImport", state: "succeeded",
        progress: { done: 0, total: 0, message: "" }, error: null,
        result: {
        collection: "invoices", schemaRevision: "schema-9",
        summary: { totalRows: 1, validRows: 1, errorRows: 0, warningRows: 0, errorCount: 0, warningCount: 0 },
        rows: [], sourceColumns: [], unmatchedColumns: [], diagnostics: [],
        token: { token: "preview-managed", expiresAt: 1, consumed: false },
        },
      },
    });
    await flushPromises();

    // The original preview panel opens on the tables view so the toolbar stays
    // available for the follow-up export in the extended desktop scenario.
    expect(useUiStore().activeView).toBe("tables");
    // The modal panel teleports to document.body.
    expect(document.body.querySelector('[data-testid="import-preview-panel"]')).toBeTruthy();
    expect(wrapper.find('[data-testid="import-target"]').exists()).toBe(false);
  });

  it.each(["cancel", "success", "retire"])("previews a file in an empty workspace and handles %s", async (outcome) => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const { wrapper, rotate } = await mountImportsPage({ posted, emit });
    useWorkspaceStore().setOpened([], {});
    await flushPromises();

    expect(wrapper.get('[data-testid="import-source-csv"]').attributes("disabled")).toBeUndefined();
    expect(wrapper.get('[data-testid="import-source-xlsx"]').attributes("disabled")).toBeUndefined();
    await wrapper.get('[data-testid="import-source-csv"]').trigger("click");
    await flushPromises();
    const picker = posted.find((item) => item.type === "data.importSourceRequested")!;
    emit({
      type: "data.importSourceRequested", requestId: picker.requestId,
      payload: {
        grantId: "grant-sheet", purpose: "import_source", direction: "read",
        displayName: "交接.csv", sizeBytes: 48, mimeType: null, expiresAt: 1,
      },
    });
    await flushPromises();
    expect(posted.some((item) => item.type === "sourceImport.open")).toBe(false);
    const create = wrapper.get('[data-testid="import-target-new"]');
    await Promise.all([create.trigger("click"), create.trigger("click")]);
    await flushPromises();
    const opened = posted.filter((item) => item.type === "sourceImport.open");
    expect(opened).toHaveLength(1);
    expect(opened[0]!.payload).toEqual({ provider: "localSheet", grantId: "grant-sheet" });
    expect(wrapper.get('[data-testid="import-source-csv"]').attributes("disabled")).toBeDefined();
    expect(posted.some((item) => item.type === "task.create" || item.type === "table.selected")).toBe(false);
    if (outcome === "retire") {
      rotate();
      await flushPromises();
    }
    posted.length = 0;
    emit({
      type: "sourceImport.open", requestId: opened[0]!.requestId,
      payload: outcome === "cancel" ? { cancelled: true, taskId: null } : { cancelled: false, taskId: "sheet-1" },
    });
    await flushPromises();
    const history = posted.filter((item) => item.type === "data.importHistory");
    expect(history).toHaveLength(outcome === "success" ? 1 : 0);
    if (outcome === "success") {
      emit({ type: "data.importHistory", requestId: history[0]!.requestId, payload: { items: [] } });
      await flushPromises();
    }
    expect(wrapper.find('[data-testid="import-target"]').exists()).toBe(false);
    if (outcome === "cancel") {
      expect(wrapper.get('[data-testid="import-source-csv"]').attributes("disabled")).toBeUndefined();
    }
  });

  it.each(["empty", "unavailable", "in-flight", "retired"])(
    "follows a confirmed source task when its first receipt read is %s", async firstRead => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const { wrapper, rotate } = await mountImportsPage({ posted, emit });
      await wrapper.get('[data-testid="import-source-feishuBase"]').trigger("click");
      await flushPromises();
      const wizard = posted.find(item => item.type === "sourceImport.open")!;
      const histories = () => posted.filter(item => item.type === "data.importHistory");
      const opened = makeBaseImportHistoryPayload();
      const jobId = opened.migrations[0]!.jobId;
      const finished = (taskId: string) => emit({ type: "task.changed", payload: {
        contractVersion: "2.0", topic: "task.changed", eventId: "terminal-" + taskId,
        occurredAt: "2026-10-04T08:00:05Z", sequence: 9, taskType: "import",
        taskId, state: "succeeded", progress: 1, cursor: null, error: null,
      } });
      emit({ type: "sourceImport.open", requestId: wizard.requestId, payload: { cancelled: false, taskId: jobId } });
      await flushPromises();
      expect(histories()).toHaveLength(1);
      const first = histories()[0]!.requestId;
      const empty = { type: "data.importHistory", requestId: first, payload: { items: [] } };
      if (firstRead === "unavailable") {
        emit({ type: "operation.failed", requestId: first, payload: {
          code: "BACKEND_UNAVAILABLE", message: "receipt unavailable", operation: "data.importHistory",
        } });
      } else if (firstRead !== "in-flight") emit(empty);
      await flushPromises();
      if (firstRead === "unavailable") {
        expect(wrapper.get('[data-testid="import-history-error"]').text()).toContain("BACKEND_UNAVAILABLE");
      }
      if (firstRead === "retired") {
        rotate();
        await flushPromises();
      }
      const before = histories().length;
      finished("unrelated");
      await flushPromises();
      expect(histories()).toHaveLength(before);
      finished(jobId);
      await flushPromises();
      if (firstRead === "retired") {
        expect(histories()).toHaveLength(before);
        return;
      }
      expect(histories()).toHaveLength(before + 1);
      emit({ type: "data.importHistory", requestId: histories().at(-1)!.requestId, payload: opened });
      if (firstRead === "in-flight") emit(empty);
      await flushPromises();
      expect(wrapper.get('[data-testid="source-import-row"]').attributes("data-state")).toBe("succeeded");
      expect(wrapper.find('[data-testid="import-history-error"]').exists()).toBe(false);
      finished(jobId);
      await flushPromises();
      expect(histories()).toHaveLength(before + 1);
      expect(posted.filter(item => item.type === "sourceImport.open")).toHaveLength(1);
    },
  );

  it("opens the .base wizard exclusively and refreshes the unified history on success", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const { wrapper } = await mountImportsPage({ posted, emit });

    const baseCard = wrapper.get('[data-testid="import-source-feishuBase"]');
    expect(baseCard.attributes("disabled")).toBeUndefined();
    await baseCard.trigger("click");
    await flushPromises();

    const wizard = posted.find((item) => item.type === "sourceImport.open")!;
    // The wizard opens with the provider only; no credential material travels.
    expect(wizard.payload).toEqual({ provider: "feishuBase" });

    // Rapid repeats and the local picker stay locked out while the wizard is up.
    await baseCard.trigger("click");
    await wrapper.get('[data-testid="import-source-xlsx"]').trigger("click");
    await flushPromises();
    expect(posted.filter((item) => item.type === "sourceImport.open")).toHaveLength(1);
    expect(posted.some((item) => item.type === "data.importSourceRequested")).toBe(false);
    expect(wrapper.get('[data-testid="import-source-xlsx"]').attributes("disabled")).toBeDefined();
    expect(wrapper.get('[data-testid="import-source-feishuBase"]').attributes("disabled")).toBeDefined();

    emit({
      type: "sourceImport.open",
      requestId: wizard.requestId,
      payload: { cancelled: false, taskId: "task-source-1" },
    });
    await flushPromises();

    // Success refreshes the unified projection (files + migrations) once.
    const refreshes = posted.filter((item) => item.type === "data.importHistory");
    expect(refreshes).toHaveLength(1);
    emit({
      type: "data.importHistory",
      requestId: refreshes[0]!.requestId,
      payload: makeBaseImportHistoryPayload(),
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="import-history-row"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="source-import-row"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="import-history-error"]').exists()).toBe(false);
    // Entry cards return once the wizard settles.
    expect(wrapper.get('[data-testid="import-source-feishuBase"]').attributes("disabled")).toBeUndefined();
  });

  it("does not refresh the unified history when the .base wizard is cancelled", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const { wrapper } = await mountImportsPage({ posted, emit });

    await wrapper.get('[data-testid="import-source-feishuBase"]').trigger("click");
    await flushPromises();
    const wizard = posted.find((item) => item.type === "sourceImport.open")!;
    expect(wizard.payload).toEqual({ provider: "feishuBase" });

    emit({
      type: "sourceImport.open",
      requestId: wizard.requestId,
      payload: { cancelled: true, taskId: null },
    });
    await flushPromises();

    // A cancelled wizard changes nothing: no projection reload, no error.
    expect(posted.some((item) => item.type === "data.importHistory")).toBe(false);
    expect(wrapper.find('[data-testid="import-history-error"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="import-source-feishuBase"]').attributes("disabled")).toBeUndefined();
  });

  it("keeps the .base wizard locked out while the local picker owns the entry", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const { wrapper } = await mountImportsPage({ posted, emit });

    await wrapper.get('[data-testid="import-source-xlsx"]').trigger("click");
    await flushPromises();
    expect(posted.filter((item) => item.type === "data.importSourceRequested")).toHaveLength(1);

    // The wizard entry stays locked out in the OTHER direction while the
    // native file picker is up (the disabled prop and the handler guard must
    // agree).
    await wrapper.get('[data-testid="import-source-feishuBase"]').trigger("click");
    await wrapper.get('[data-testid="import-source-xlsx"]').trigger("click");
    await flushPromises();
    expect(posted.some((item) => item.type === "sourceImport.open")).toBe(false);
    expect(posted.filter((item) => item.type === "data.importSourceRequested")).toHaveLength(1);
    expect(wrapper.get('[data-testid="import-source-feishuBase"]').attributes("disabled")).toBeDefined();

    const picker = posted.find((item) => item.type === "data.importSourceRequested")!;
    emit({
      type: "data.importSourceRequested",
      requestId: picker.requestId,
      payload: {
        grantId: "grant-base-test",
        purpose: "import_source",
        direction: "read",
        displayName: "本地来源.xlsx",
        sizeBytes: 48,
        mimeType: null,
        expiresAt: 1,
      },
    });
    await flushPromises();

    // A pending managed grant replaces the source grid, so the .base wizard
    // stays unreachable until the grant is dropped.
    expect(wrapper.find('[data-testid="import-source-feishuBase"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="import-target"]').exists()).toBe(true);

    await wrapper.get('[data-testid="import-cancel-source"]').trigger("click");
    await flushPromises();
    expect(posted.some((item) => item.type === "sourceImport.open")).toBe(false);
    expect(wrapper.get('[data-testid="import-source-feishuBase"]').attributes("disabled")).toBeUndefined();
  });

  it("drops a late .base wizard completion after the workspace session retires", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const { wrapper, rotate } = await mountImportsPage({ posted, emit });

    await wrapper.get('[data-testid="import-source-feishuBase"]').trigger("click");
    await flushPromises();
    const wizard = posted.find((item) => item.type === "sourceImport.open")!;
    posted.length = 0;

    rotate();
    await flushPromises();

    // The wizard settles only after the epoch already rotated: the late reply
    // must not reload the retired workspace's projection into the new one.
    emit({
      type: "sourceImport.open",
      requestId: wizard.requestId,
      payload: { cancelled: false, taskId: "task-source-1" },
    });
    await flushPromises();
    expect(posted.some((item) => item.type === "data.importHistory")).toBe(false);
    expect(wrapper.find('[data-testid="import-history-row"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="source-import-row"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="import-history-error"]').exists()).toBe(false);
  });

  it("opens a source-import target through the logical catalog identity, never the physical collection", async () => {
    // Canonical authority (schemacore/table_lifecycle.go): TableID is the
    // logical tbl_* id the schema catalog lists; Mapping.Collection is the
    // physical t_* name and the two never match. The button must emit the
    // logical id so the exact-match catalog guard resolves and the grid
    // navigates — the CI 35 timeout came from emitting the physical name.
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened(
      [{ collection: "tbl_orders_9f2a" }, { collection: "tbl_invoices_1" }],
      { tbl_orders_9f2a: "QA 来源迁移 A", tbl_invoices_1: "QA 来源迁移 B" });
    workspace.selectTable("tbl_orders_9f2a");
    const ui = useUiStore();
    ui.navigate("tables");
    const wrapper = mountView();
    await flushPromises();

    await wrapper.get('[data-testid="table-import-management"]').trigger("click");
    await flushPromises();
    expect(ui.activeView).toBe("imports");
    const historyRequest = [...posted].reverse().find((item) => item.type === "data.importHistory")!;
    emit({
      type: "data.importHistory",
      requestId: historyRequest.requestId,
      payload: {
        items: [],
        migrations: [
          {
            contract: "vibetable.source-import.v1",
            jobId: "job-src-1", provider: "synthetic", containerId: "qa-source-success",
            sourceName: "QA 三表合成来源", state: "succeeded", stage: "settled",
            created: 6, total: 6, notSubmitted: 0, unknownRecords: 0, unknownBatch: null,
            targets: [{ sourceTableId: "a", tableId: "tbl_orders_9f2a", name: "QA 来源迁移 A", collection: "t_orders_9f2a" }],
            batches: [{ jobId: "job-src-1", batchId: "b-schema", stage: "schema", tableId: "tbl_orders_9f2a", created: 6, relationWrites: 2, attachmentWrites: 1 }],
            diagnostics: [], fields: [],
            startedAt: "2026-10-04T08:00:00Z", finishedAt: "2026-10-04T08:00:05Z", sessionEpoch: 3,
            readWindow: { startedAt: "2026-10-04T08:00:00Z", finishedAt: "2026-10-04T08:00:01Z", consistency: "snapshot" },
          },
          {
            contract: "vibetable.source-import.v1",
            jobId: "job-src-2", provider: "synthetic", containerId: "qa-source-success",
            sourceName: "QA 三表合成来源", state: "succeeded", stage: "settled",
            created: 6, total: 6, notSubmitted: 0, unknownRecords: 0, unknownBatch: null,
            targets: [{ sourceTableId: "a", tableId: "tbl_missing_0", name: "外部目标", collection: "t_missing_0" }],
            batches: [{ jobId: "job-src-2", batchId: "b-schema-2", stage: "schema", tableId: "tbl_missing_0", created: 6, relationWrites: 0, attachmentWrites: 0 }],
            diagnostics: [], fields: [],
            startedAt: "2026-10-04T08:01:00Z", finishedAt: "2026-10-04T08:01:05Z", sessionEpoch: 3,
            readWindow: null,
          },
        ],
      },
    });
    await flushPromises();

    // Emitted target -> exact catalog guard -> selectTable + navigation.
    await wrapper.get('[data-testid="source-import-detail-job-src-1"]').trigger("click");
    const openButton = wrapper.get('[data-testid="source-target-open"][data-table-id="tbl_orders_9f2a"]');
    // The physical identity stays visible as metadata but never navigates.
    expect(openButton.attributes("data-collection")).toBe("t_orders_9f2a");
    await openButton.trigger("click");
    await flushPromises();
    expect(ui.activeView).toBe("tables");
    expect(workspace.currentTable).toBe("tbl_orders_9f2a");
    expect(posted.some((item) => item.type === "table.selected"
      && (item.payload as { table: string }).table === "tbl_orders_9f2a")).toBe(true);
    expect(posted.some((item) => item.type === "table.selected"
      && (item.payload as { table: string }).table === "t_orders_9f2a")).toBe(false);

    // The exact-match guard stays: a receipt target outside the catalog is
    // reported but never navigates or fabricates a selection.
    await wrapper.get('[data-testid="table-import-management"]').trigger("click");
    await flushPromises();
    expect(ui.activeView).toBe("imports");
    await wrapper.get('[data-testid="source-import-detail-job-src-2"]').trigger("click");
    const foreignButton = wrapper.get('[data-testid="source-target-open"][data-table-id="tbl_missing_0"]');
    await foreignButton.trigger("click");
    await flushPromises();
    expect(posted.some((item) => item.type === "table.selected"
      && (item.payload as { table: string }).table === "tbl_missing_0")).toBe(false);
    expect(ui.activeView).toBe("imports");
    expect(workspace.currentTable).toBe("tbl_orders_9f2a");
  });

  describe("native plugin view consumers", () => {
    async function prepare(withWorkspaceCenter = false, intercept?: (message: Outbound) => boolean) {
      if (withWorkspaceCenter) configureWorkspaceEpochPair();
      const plugins = usePluginStore();
      const workspace = useWorkspaceStore();
      workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
      workspace.selectTable("orders");
      useUiStore().navigate("tables");
      const plugin: PluginSnapshot = {
        installationId: "native-installation", projectKey: withWorkspaceCenter ? "local:11111111111141118111111111111111" : "local:default", pluginId: "com.acme.native", version: "1.0.0",
        packageHash: "sha256:fixture", sourceType: "package", sourceLocation: "host-managed", schemas: {},
        status: "enabled", disabledReason: null, revision: 2,
        manifest: { $schema: "vibetable.plugin-manifest.v2", pluginId: "com.acme.native", version: "1.0.0",
          displayName: { "zh-CN": "原生应用" }, description: {}, compatibility: { pluginApi: "3.x" }, permissions: {}, ui: {},
          actions: (["application", "headless", "surface"] as const).map(presentation => ({
            actionId: presentation, displayName: { "zh-CN": presentation }, description: {}, mode: "local", risk: "write",
            invocation: "manual", placements: [], requires: {}, workerEntry: null, entry: "ui/index.html",
            formSchema: null, inputSchema: null, outputSchema: null,
            presentation, surfaceSrc: "https://native.plugins.vibetable.local/ui/index.html",
            surfaceToken: `${presentation}-token`, surfaceTitle: presentation,
          })) },
      };
      plugins.setProjectContext(plugin.projectKey, "r1");
      plugins.replaceCatalog(plugin.projectKey, [plugin]);
      const task = (actionId: string, taskId = actionId): PluginTaskSnapshot => ({
        taskId, runId: `${taskId}-run`, pluginId: plugin.pluginId, pluginVersion: plugin.version,
        installationId: plugin.installationId, installationRevision: plugin.revision,
        actionId, surfaceToken: `${actionId}-token`, projectKey: plugin.projectKey, collection: "orders",
        targetCount: 1, risk: "write", state: "running", cancelRequested: false, result: null, error: null,
      });
      let catalog = plugin;
      const record = makeRecordingBridge(message => {
        if (intercept?.(message)) return;
        if (message.type === "plugin.catalog.list") queueMicrotask(() => record.emit({ ...message, payload: [catalog] }));
        if (message.type === "plugin.action.describe") queueMicrotask(() => record.emit({ ...message, payload: { available: true, reasons: [] } }));
        if (message.type === "plugin.task.cancel") {
          const taskId = (message.payload as { taskId: string }).taskId;
          const current = plugins.taskForId(taskId)!;
          queueMicrotask(() => record.emit({ ...message, payload: { ...current, cancelRequested: true } }));
        }
        if (message.type === "plugin.interaction.resolve") queueMicrotask(() => record.emit({ ...message, payload: { status: "resolved", decision: "rejected" } }));
      });
      setHostBridgeForTesting(record.bridge);
      const wrapper = mountView(); await flushPromises();
      const context: PluginCommandContext = { contract: "vibetable.command-context.v1", projectKey: plugin.projectKey,
        collection: "orders", selectedKeys: [], querySnapshot: null, locale: "zh-CN", theme: "light", density: "comfortable", user: {}, hostVersion: "1.0.0" };
      function openPanel(presentation: "headless" | "custom") {
        const actionId = presentation === "custom" ? "surface" : "headless";
        plugins.beginAction({ pluginId: plugin.pluginId, actionId, title: actionId, risk: "write", inputSchema: {}, presentation,
          surface: { src: "https://native.plugins.vibetable.local/ui/index.html", surfaceToken: `${actionId}-token`, title: actionId } }, context);
      }
      return { wrapper, plugins, plugin, record, task, openPanel, setCatalog: (snapshot: PluginSnapshot) => { catalog = snapshot; plugins.applyPlugin(snapshot); } };
    }
    /** A lifecycle-declaring application; `phase` is the Host projection for its token (`background` = granted). */
    function declaredApplication(plugin: PluginSnapshot, token: string, revision: number, phase: "background" | null = "background",
      status: "enabled" | "disabled" = "enabled"): PluginSnapshot {
      const source = `https://${"a".repeat(32)}.${"b".repeat(32)}.plugins.vibetable.local/index.html`;
      return { ...plugin, status, revision, manifest: { ...plugin.manifest,
        compatibility: { pluginApi: "3.x", surfaceLifecycle: "vibetable.plugin-surface-lifecycle.v1" },
        actions: plugin.manifest.actions.map(action => action.actionId === "application" ? { ...action, surfaceToken: token, surfacePhase: phase, surfaceSrc: source } : action) } };
    }
    it.each(["recovery", "opening", "manual refresh"] as const)(
      "keeps the returning workspace's application after leaving the plugin center during %s",
      async source => {
        const reads: Outbound[] = [];
        let hold = false;
        const { wrapper, plugin, plugins, record } = await prepare(false, message => {
          if (!hold || message.type !== "plugin.catalog.list") return false;
          reads.push(message);
          return true;
        });
        const nav = '[data-testid="nav-plugin-app-com.acme.native/application"]';
        const openCenter = async () => {
          await wrapper.get('[data-testid="nav-plugins"]').trigger("click");
          await flushPromises();
          expect(wrapper.find(".plugin-center").exists()).toBe(true);
        };
        if (source !== "opening") await openCenter();
        hold = true;
        const otherKey = "local:22222222222242228222222222222222";
        const database = { tables: ["orders"], views: [], displayNames: { orders: "Orders" }, projectRevision: "r2" };
        record.emit({ type: "database.opened", payload: { ...database, projectKey: otherKey } });
        await flushPromises();
        expect(plugins.projectKey).toBe(otherKey);
        expect(wrapper.find(nav).exists()).toBe(false);
        const otherReads = reads.splice(0);

        const returned = { ...database, projectKey: plugin.projectKey, projectRevision: "r3" };
        record.emit({ type: "database.opened", payload: returned });
        record.emit({ type: "database.collectionsChanged", payload: returned });
        record.emit({ type: "realtime.recovered", payload: {
          contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
        } });
        await flushPromises();
        if (source === "opening") await openCenter();
        if (source === "manual refresh") await wrapper.get('[data-testid="plugin-refresh"]').trigger("click");
        expect(plugins.projectKey).toBe(plugin.projectKey);
        expect(wrapper.find(nav).exists()).toBe(false);
        await wrapper.get('[data-testid="nav-tables"]').trigger("click");
        await flushPromises();
        expect(wrapper.find(".plugin-center").exists()).toBe(false);

        // Only the latest read in the returning workspace may supply the surface.
        const current = declaredApplication(plugin, "returned-token", 3, null);
        const afterLeave = record.posted.length;
        expect(reads.length).toBeGreaterThan(0);
        record.emit({ ...reads.pop()!, payload: [current] });
        await flushPromises();
        expect(wrapper.find(nav).exists()).toBe(true);
        for (const read of reads.splice(0)) record.emit({ ...read, payload: [] });
        for (const read of otherReads) record.emit({ ...read, payload: [{ ...plugin, projectKey: otherKey }] });
        await flushPromises();
        expect(record.posted.slice(afterLeave).some(message => message.type === "plugin.cleanup.listPending")).toBe(false);
        expect(plugins.plugins).toEqual([current]);

        // Opening a 3.x application revalidates the catalog before describing it.
        await wrapper.get(nav).trigger("click");
        await flushPromises();
        expect(reads).toHaveLength(1);
        record.emit({ ...reads[0]!, payload: [current] });
        await flushPromises();
        expect(wrapper.get('[data-testid="plugin-app-viewport"] iframe').attributes("name")).toBe("returned-token");
      },
    );

    const prewarmSlots = (wrapper: ReturnType<typeof mountView>, phase: string) =>
      wrapper.findAll('[data-testid="plugin-app-prewarm-slot"]').filter(slot => slot.attributes("data-phase") === phase);
    const surfaceCloses = (record: ReturnType<typeof makeRecordingBridge>) => record.posted
      .filter(item => item.type === "plugin.surface.event" && (item.payload as { event?: string }).event === "close")
      .map(item => (item.payload as { surfaceToken: string }).surfaceToken);
    const describeCount = (record: ReturnType<typeof makeRecordingBridge>) => record.posted.filter(item => item.type === "plugin.action.describe").length;
    /** The application-ready handshake from the frame (SDK `api.lifecycle.readyToActivate()`): the pre-warmed surface
     * finished preparing and is reusable. The transport `ready` alone does not make a frame reusable. */
    function signalReady(slot: DOMWrapper<Element>, token: string) {
      const frame = slot.get("iframe");
      window.dispatchEvent(new MessageEvent("message", { origin: new URL(frame.attributes("src")!).origin, source: frame.element.contentWindow,
        data: { contract: "vibetable.plugin-surface.v1", surfaceToken: token, event: "readyToActivate", payload: {} } }));
    }
    /** The transport `ready` of a frame (channel in place, not application readiness): the shell announces the current phase. */
    function signalTransportReady(slot: DOMWrapper<Element>, token: string) {
      const frame = slot.get("iframe");
      window.dispatchEvent(new MessageEvent("message", { origin: new URL(frame.attributes("src")!).origin, source: frame.element.contentWindow,
        data: { contract: "vibetable.plugin-surface.v1", surfaceToken: token, event: "ready", payload: {} } }));
    }
    /** Captures what the shell posts into a frame (lifecycle, theme, tasks). */
    function captureFramePosts(slot: DOMWrapper<Element>) {
      const iframe = slot.get("iframe").element;
      const post = vi.fn();
      Object.defineProperty(iframe, "contentWindow", { configurable: true, value: { postMessage: post } });
      return post;
    }

    it("retires the trusted print path synchronously for a platform overlay or application navigation", async () => {
      const { wrapper, plugin, setCatalog } = await prepare();
      const src = `https://${"a".repeat(32)}.${"b".repeat(32)}.plugins.vibetable.local/ui/index.html`;
      setCatalog({ ...plugin, manifest: { ...plugin.manifest,
        actions: plugin.manifest.actions.map(action => ({ ...action, surfaceSrc: src })) } });
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click");
      await flushPromises();
      const frame = wrapper.get('[data-testid="plugin-app-viewport"] iframe').element;
      vi.spyOn(frame, "getBoundingClientRect").mockReturnValue({ width: 800, height: 600 } as DOMRect);
      const scope = window.__vibetablePluginPrint!;
      expect(scope.prepare("application-token", "overlay-print", 2400)).toBe(true);
      useUiStore().openShortcuts();
      expect(document.querySelector("[data-vt-plugin-print-path]")).toBeNull();
      expect(document.documentElement.hasAttribute("data-vt-plugin-print")).toBe(true);
      scope.release("overlay-print");
      useUiStore().shortcutsOpen = false;
      expect(scope.prepare("application-token", "navigation-print", 2400)).toBe(true);
      useUiStore().closePluginApp();
      expect(document.querySelector("[data-vt-plugin-print-path]")).toBeNull();
      window.dispatchEvent(new Event("beforeprint"));
      expect(document.querySelector("[data-vt-plugin-print-path]")).toBeNull();
      window.dispatchEvent(new Event("afterprint"));
    });

    it("consumes SDK back through the real application with direct surface retirement", async () => {
      const { wrapper, plugin, record, setCatalog } = await prepare();
      const source = `https://${"a".repeat(32)}.${"b".repeat(32)}.plugins.vibetable.local/ui/index.html`;
      setCatalog({ ...plugin, revision: 3, manifest: { ...plugin.manifest,
        actions: plugin.manifest.actions.map(action => ({ ...action, surfaceSrc: source })) } });
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      const frame = wrapper.get('[data-testid="plugin-app-viewport"] iframe').element as HTMLIFrameElement;
      const post = vi.fn();
      Object.defineProperty(frame, "contentWindow", { configurable: true, value: { postMessage: post } });
      const send = (token = "application-token") => window.dispatchEvent(new MessageEvent("message", {
        origin: new URL(source).origin, source: frame.contentWindow,
        data: { contract: "vibetable.plugin-surface.v1", surfaceToken: token, event: "action",
          payload: { service: "ui", requestId: "back-request", method: "navigation.back", params: {} } },
      }));
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      send(); await flushPromises();
      // #485: the dirty-guard departure gate retired with the layout builders;
      // plugin navigation.back closes the app surface directly.
      expect(confirm).not.toHaveBeenCalled();
      expect(useUiStore().activePluginApp).toBeNull();
      expect(post.mock.calls.at(-1)?.[0].payload.result).toEqual({ navigated: true });
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
      const closes = () => record.posted.filter(message => message.type === "plugin.surface.event"
        && (message.payload as { event?: string }).event === "close");
      expect(closes()).toHaveLength(1);
      useUiStore().navigate("settings");
      send(); await flushPromises(); // Detached old frame cannot override the new user's intent.
      expect(useUiStore().activeView).toBe("settings");
      expect(closes()).toHaveLength(1);
    });

    it("opens an application through real navigation and returns or retires to the platform", async () => {
      const { wrapper, plugins, plugin, record } = await prepare();
      const open = async () => { await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises(); };
      await open();
      expect(useUiStore().activePluginApp).toMatchObject({ pluginId: plugin.pluginId, actionId: "application" });
      expect(wrapper.get('[data-testid="plugin-app-viewport"]').isVisible()).toBe(true);
      expect(wrapper.get(".tables-view").isVisible()).toBe(false);
      expect(record.posted.find(item => item.type === "plugin.action.describe")?.payload).toMatchObject({ context: { collection: "orders" } });
      await wrapper.get('[data-testid="plugin-app-return"]').trigger("click"); await flushPromises();
      expect(useUiStore().activePluginApp).toBeNull(); expect(wrapper.find(".tables-view").exists()).toBe(true);
      await open(); await wrapper.get('[data-testid="plugin-app-manage"]').trigger("click"); await flushPromises();
      expect(useUiStore().activeView).toBe("plugins"); expect(useUiStore().activePluginApp).toBeNull();
      await open();
      plugins.applyPlugin({ ...plugin, status: "disabled", revision: 3 }); await flushPromises();
      expect(useUiStore().activePluginApp).toBeNull(); expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
      expect(document.body.textContent).toContain("插件入口已失效或被移除，已返回平台");
    });

    it("closes the application and its token when clicking the already selected platform view", async () => {
      const { wrapper, record } = await prepare();
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      expect(useUiStore().activeView).toBe("tables");
      await wrapper.get('[data-testid="nav-tables"]').trigger("click"); await flushPromises();
      expect(useUiStore().activePluginApp).toBeNull();
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
      expect(record.posted.filter(item => item.type === "plugin.surface.event" && (item.payload as { event: string }).event === "close")
        .map(item => (item.payload as { surfaceToken: string }).surfaceToken)).toEqual(["application-token"]);
    });

    it("retires A on direct application B navigation and leaves B on token replacement without dropping old receipts", async () => {
      const { wrapper, plugins, plugin, record, task, setCatalog } = await prepare();
      const application = plugin.manifest.actions[0]!;
      const catalog: PluginSnapshot = { ...plugin, revision: 3, manifest: { ...plugin.manifest,
        actions: [...plugin.manifest.actions, { ...application, actionId: "second", surfaceToken: "second-token" }].map(action => ({ ...action, surfaceSrc: `https://${"a".repeat(32)}.${"b".repeat(32)}.plugins.vibetable.local/index.html` })) } };
      setCatalog(catalog); await flushPromises();
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      plugins.applyTask({ ...task("application", "old-write"), installationRevision: 3 });
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/second"]').trigger("click"); await flushPromises();
      const closes = () => record.posted.filter(item => item.type === "plugin.surface.event"
        && (item.payload as { event: string }).event === "close").map(item => (item.payload as { surfaceToken: string }).surfaceToken);
      expect(closes()).toEqual(["application-token"]);
      expect(useUiStore().activePluginApp?.actionId).toBe("second");
      expect(wrapper.get('[data-testid="closed-plugin-task-receipts"]').find('[data-task-id="old-write"]').exists()).toBe(true);
      setCatalog({ ...catalog, revision: 4, manifest: { ...catalog.manifest,
        actions: catalog.manifest.actions.map(action => action.actionId === "second" ? { ...action, surfaceToken: "second-reopened" } : action) } });
      await flushPromises();
      expect(closes()).toEqual(["application-token", "second-token"]);
      expect(useUiStore().activePluginApp).toBeNull();
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
      expect(describeCount(record)).toBe(2);
      plugins.applyTask({ ...task("application", "old-write"), installationRevision: 3, state: "aborted",
        error: { contract: "vibetable.plugin-error.v1", code: "plugin_commit_unknown", message: "请核对原写入", recoverability: "none", pluginId: plugin.pluginId, actionId: "application", runId: "old-write-run", details: {}, causeId: null } }, 5);
      await flushPromises();
      expect(wrapper.get('[data-testid="closed-plugin-task-receipts"]').text()).toContain("请勿重复执行");
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/second"]').trigger("click"); await flushPromises();
      expect(describeCount(record)).toBe(3);
      expect(wrapper.get('[data-testid="plugin-app-viewport"] iframe').attributes("name")).toBe("second-reopened");
      wrapper.unmount();
      expect(closes()).toEqual(["application-token", "second-token", "second-reopened"]);
    });

    it.each([
      { outcome: "succeeded", lateFirst: false }, { outcome: "unknown", lateFirst: false },
      { outcome: "succeeded", lateFirst: true }, { outcome: "unknown", lateFirst: true },
    ])("keeps closed application receipts outside a reopened surface: $outcome late=$lateFirst", async ({ outcome, lateFirst }) => {
      const { wrapper, plugins, plugin, record, task, setCatalog } = await prepare();
      const open = async () => { await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises(); };
      await open();
      const old = task("application", "old-write");
      if (!lateFirst) { plugins.applyTask(old); await flushPromises(); }
      await wrapper.get('[data-testid="plugin-app-return"]').trigger("click"); await flushPromises();
      expect(useUiStore().activePluginApp).toBeNull();
      if (!lateFirst) {
        const receipt = wrapper.get('[data-testid="closed-plugin-task-receipts"]');
        expect(receipt.text()).toContain(`${plugin.pluginId} / application`);
        expect(receipt.get('[data-task-id="old-write"] b').attributes("data-state")).toBe("running");
        await receipt.get('[data-task-id="old-write"] button').trigger("click"); await flushPromises();
        expect(record.posted.filter(item => item.type === "plugin.task.cancel").map(item => item.payload)).toEqual([{ taskId: "old-write" }]);
      }
      setCatalog({ ...plugin, revision: 3, manifest: { ...plugin.manifest,
        actions: plugin.manifest.actions.map(action => action.actionId === "application" ? { ...action, surfaceToken: "new-application-token" } : action) } });
      await open();
      const active = wrapper.get('[data-testid="plugin-app-viewport"]');
      expect(active.find('[data-task-id="old-write"]').exists()).toBe(false);
      const completed: PluginTaskSnapshot = outcome === "succeeded"
        ? { ...old, state: "succeeded", result: { contract: "vibetable.plugin-result.v1", status: "success", summary: "原写入已经成功", metrics: [], table: null, refresh: null, artifacts: [], warnings: [] } }
        : { ...old, state: "aborted", error: { contract: "vibetable.plugin-error.v1", code: "plugin_commit_unknown", message: "原写入需核对",
          recoverability: "none", pluginId: plugin.pluginId, actionId: "application", runId: old.runId, details: {}, causeId: null } };
      plugins.applyTask(completed, 10); await flushPromises();
      const receipts = wrapper.get('[data-testid="closed-plugin-task-receipts"]');
      expect(receipts.text()).toContain(`${plugin.pluginId} / application`);
      expect(receipts.text()).toContain(outcome === "succeeded" ? "原写入已经成功" : "写入结果未知，请核对实际数据；请勿重复执行");
      expect(receipts.find('.confirmation-actions').exists()).toBe(false);
      expect(active.find('[data-task-id="old-write"]').exists()).toBe(false);
      plugins.applyTask({ ...old, taskId: "new-write", runId: "new-run", surfaceToken: "new-application-token", installationRevision: 3 });
      await flushPromises();
      expect(active.get('[data-task-id="new-write"] b').attributes("data-state")).toBe("running");
      expect(receipts.find('[data-task-id="new-write"]').exists()).toBe(false);
      plugins.applyTask({ ...old, state: "running" }, 11); await flushPromises();
      expect(receipts.get('[data-task-id="old-write"] b').attributes("data-state")).toBe(outcome === "succeeded" ? "succeeded" : "aborted");
      expect(record.posted.filter(item => item.type === "plugin.surface.event" && (item.payload as { event: string }).event === "close")).toHaveLength(1);
      expect(record.posted.some(item => item.type === "plugin.action.start")).toBe(false);
      await receipts.get('[data-testid="dismiss-receipts"]').trigger("click");
      expect(wrapper.find('[data-testid="closed-plugin-task-receipts"]').exists()).toBe(false);
      plugins.setProjectContext(plugin.projectKey, "reopened-session"); await flushPromises();
      expect(wrapper.find('[data-testid="closed-plugin-task-receipts"]').exists()).toBe(false);
    });

    it("retires an application when the actual workspace center opens and does not remount its dead token on active navigation", async () => {
      const { wrapper, record } = await prepare(true);
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(true);
      const center = wrapper.getComponent(WorkspaceSwitcher).getComponent(NDropdown).props("onSelect") as (key: string) => void;
      center("__center__"); await flushPromises();
      expect(wrapper.get('[data-testid="workspace-center"]').isVisible()).toBe(true);
      expect(useUiStore().activePluginApp).toBeNull();
      const closes = () => record.posted.filter(item => item.type === "plugin.surface.event" && (item.payload as { event: string }).event === "close");
      expect(closes().map(item => item.payload)).toEqual([{ contract: "vibetable.plugin-surface.v1", surfaceToken: "application-token", event: "close", payload: {} }]);
      await wrapper.get('[data-testid="nav-tables"]').trigger("click"); await flushPromises();
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
      expect(wrapper.get(".tables-view").isVisible()).toBe(true);
      expect(closes()).toHaveLength(1);
    });

    it("keeps a headless run across native navigation and retires it on explicit stop", async () => {
      const { wrapper, plugins, plugin, record, openPanel } = await prepare();
      const ui = useUiStore();
      for (const action of ["returnPlatform", "manage", "stopped"] as const) {
        ui.openPluginApp({ pluginId: plugin.pluginId, actionId: "application", installationId: plugin.installationId ?? null,
          revision: plugin.revision, surfaceToken: "application-token" });
        openPanel("headless"); await flushPromises();
        const reads = record.posted.filter(item => item.type === "plugin.catalog.list").length;
        record.emit({ type: "host.pluginChrome", payload: { action } }); await flushPromises();
        expect(ui.activePluginApp).toBeNull();
        expect(plugins.actionOpen).toBe(action !== "stopped");
        expect(wrapper.find('[data-testid="plugin-headless-runner"]').exists()).toBe(action !== "stopped");
        if (action === "manage") expect(ui.activeView).toBe("plugins");
        if (action === "stopped") expect(record.posted.filter(item => item.type === "plugin.catalog.list").length).toBeGreaterThan(reads);
      }
    });

    it("keeps a stopped application manual when the native stop signal refreshes its catalog", async () => {
      const { wrapper, plugin, record, setCatalog } = await prepare();
      setCatalog(declaredApplication(plugin, "prepared-token", 3));
      await flushPromises();
      signalReady(prewarmSlots(wrapper, "background")[0]!, "prepared-token");
      const open = async () => {
        await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click");
        await flushPromises();
      };
      await open();
      expect(prewarmSlots(wrapper, "foreground")[0]!.get("iframe").attributes("name")).toBe("prepared-token");

      setCatalog(declaredApplication(plugin, "manual-after-stop", 3, null));
      record.emit({ type: "host.pluginChrome", payload: { action: "stopped" } });
      await flushPromises();
      expect(useUiStore().activePluginApp).toBeNull();
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="plugin-app-prewarm-slot"]').exists()).toBe(false);
      expect(surfaceCloses(record)).toEqual(["prepared-token"]);
      expect(describeCount(record)).toBe(1);

      await open();
      expect(wrapper.get('[data-testid="plugin-app-viewport"] iframe').attributes("name")).toBe("manual-after-stop");
      expect(describeCount(record)).toBe(2);
      expect(wrapper.find('[data-testid="plugin-app-prewarm-slot"]').exists()).toBe(false);
    });


    it("pre-warms a lifecycle-declaring application hidden and read-only, promotes the same frame on click and retires it on leave", async () => {
      const { wrapper, plugins, plugin, record, setCatalog } = await prepare();
      const declared = (token: string, revision: number, status: "enabled" | "disabled" = "enabled") => declaredApplication(plugin, token, revision, "background", status);
      const slots = (phase: string) => prewarmSlots(wrapper, phase);
      const closes = () => surfaceCloses(record);
      const describes = () => describeCount(record);
      setCatalog(declared("application-token", 3)); await flushPromises();
      // Background: loaded once, hidden, unfocusable, no legacy viewport, no describe.
      const slot = slots("background")[0]!;
      expect(slot.classes()).toContain("plugin-app-viewport--background");
      expect(slot.attributes("aria-hidden")).toBe("true");
      const frame = slot.get("iframe");
      expect(frame.attributes("name")).toBe("application-token");
      expect(frame.attributes("tabindex")).toBe("-1");
      expect(frame.attributes("data-surface-phase")).toBe("background");
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
      expect(useUiStore().activePluginApp).toBeNull();
      expect(describes()).toBe(0);
      const post = vi.fn();
      Object.defineProperty(frame.element, "contentWindow", { configurable: true, value: { postMessage: post } });
      signalReady(slot, "application-token");
      // Click: the pre-warmed element itself becomes foreground; no reload, no second describe.
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      expect(useUiStore().activePluginApp).toMatchObject({ pluginId: plugin.pluginId, actionId: "application" });
      expect(slots("background")).toHaveLength(0);
      const active = slots("foreground")[0]!;
      expect(active.element).toBe(slot.element);
      expect(active.classes()).not.toContain("plugin-app-viewport--background");
      expect(active.get("iframe").element).toBe(frame.element);
      expect(frame.attributes("tabindex")).toBeUndefined();
      expect(wrapper.get(".tables-view").isVisible()).toBe(false);
      expect(describes()).toBe(1);
      expect(closes()).toEqual([]);
      expect(post.mock.calls.map(([message]) => message).filter(message => message.event === "lifecycleChanged").map(message => message.payload.phase))
        // The application-ready signal is consumed by the shell (no phase replay); the promotion announced the foreground once.
        .toEqual(["foreground"]);
      // 返回平台: the host-side foreground session is retired, the catalog is re-read and a fresh
      // background surface takes over on the replacement token.
      const lists = record.posted.filter(item => item.type === "plugin.catalog.list").length;
      await active.get('[data-testid="plugin-app-return"]').trigger("click"); await flushPromises();
      expect(useUiStore().activePluginApp).toBeNull();
      expect(slots("foreground")).toHaveLength(0);
      expect(closes()).toEqual(["application-token"]);
      expect(record.posted.filter(item => item.type === "plugin.catalog.list").length).toBeGreaterThan(lists);
      setCatalog(declared("application-token-2", 4)); await flushPromises();
      expect(slots("background").map(item => item.get("iframe").attributes("name"))).toEqual(["application-token-2"]);
      expect(wrapper.get(".tables-view").isVisible()).toBe(true);
      // Disable while pre-warmed: the frame is gone immediately.
      plugins.applyPlugin(declared("application-token-2", 5, "disabled")); await flushPromises();
      expect(wrapper.find('[data-testid="plugin-app-prewarm-slot"]').exists()).toBe(false);
      expect(closes()).toEqual(["application-token", "application-token-2"]);
    });

    it("opens host field protection from the same pre-warmed frame only after foreground activation", async () => {
      const { wrapper, plugin, setCatalog } = await prepare();
      const token = "application-token";
      setCatalog(declaredApplication(plugin, token, 3));
      await flushPromises();
      const slot = prewarmSlots(wrapper, "background")[0]!;
      const frame = slot.get("iframe");
      const post = captureFramePosts(slot);
      const navigate = () => window.dispatchEvent(new MessageEvent("message", {
        origin: new URL(frame.attributes("src")!).origin, source: frame.element.contentWindow,
        data: { contract: "vibetable.plugin-surface.v1", surfaceToken: token, event: "action",
          payload: { service: "ui", requestId: "open-protection", method: "navigation.openFieldProtection", params: {} } },
      }));
      const reply = () => post.mock.calls.filter(([message]) => message.event === "uiResponse").at(-1)?.[0].payload;

      expect(slot.find('[data-testid="plugin-app-field-protection"]').exists()).toBe(false);
      navigate();
      expect(reply()?.error?.code).toBe("plugin_surface_background");
      expect(useUiStore().activeView).not.toBe("settings");

      signalReady(slot, token);
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click");
      await flushPromises();
      const foreground = prewarmSlots(wrapper, "foreground")[0]!;
      expect(foreground.get("iframe").element).toBe(frame.element);
      expect(foreground.find('[data-testid="plugin-app-field-protection"]').exists()).toBe(true);
      navigate();
      await flushPromises();
      expect(reply()?.result).toEqual({ navigated: true });
      expect(useUiStore().activeView).toBe("settings");
      expect(wrapper.get('[data-testid="settings-nav-fieldProtection"]').classes()).toContain("active");
      expect(prewarmSlots(wrapper, "foreground")).toHaveLength(0);
    });

    it("never revives a self-closed background frame on a catalog refresh", async () => {
      const { wrapper, plugin, record, setCatalog } = await prepare();
      const declared = (token: string, revision: number) => declaredApplication(plugin, token, revision);
      setCatalog(declared("application-token", 3)); await flushPromises();
      const cold = prewarmSlots(wrapper, "background")[0]!;
      const coldOrigin = new URL(cold.get("iframe").attributes("src")!).origin;
      window.dispatchEvent(new MessageEvent("message", { origin: coldOrigin, source: cold.get("iframe").element.contentWindow,
        data: { contract: "vibetable.plugin-surface.v1", surfaceToken: "application-token", event: "close", payload: {} } }));
      await flushPromises();
      const lists = record.posted.filter(item => item.type === "plugin.catalog.list").length;
      setCatalog(declared("application-token", 4)); await flushPromises();
      expect(wrapper.find('[data-testid="plugin-app-prewarm-slot"]').exists()).toBe(false);
      expect(record.posted.filter(item => item.type === "plugin.catalog.list").length).toBe(lists);
    });

    it("keeps the normal manual path for a declared application the Host did not grant in background", async () => {
      const { wrapper, plugin, record, setCatalog } = await prepare();
      // Beyond the background cap, or on a Host that projects no phase: nothing is mounted hidden.
      setCatalog(declaredApplication(plugin, "manual-token", 3, null)); await flushPromises();
      expect(wrapper.find('[data-testid="plugin-app-prewarm-slot"]').exists()).toBe(false);
      expect(describeCount(record)).toBe(0);
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      const viewport = wrapper.get('[data-testid="plugin-app-viewport"]');
      expect(viewport.classes()).not.toContain("plugin-app-viewport--background");
      expect(viewport.get("iframe").attributes("name")).toBe("manual-token");
      expect(viewport.get("iframe").attributes("data-surface-phase")).toBe("foreground");
      expect(useUiStore().activePluginApp).toMatchObject({ pluginId: plugin.pluginId, actionId: "application" });
      expect(wrapper.find('[data-testid="plugin-app-prewarm-slot"]').exists()).toBe(false);
      expect(describeCount(record)).toBe(1);
      expect(surfaceCloses(record)).toEqual([]);
      await viewport.get('[data-testid="plugin-app-return"]').trigger("click"); await flushPromises();
      expect(useUiStore().activePluginApp).toBeNull();
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
      expect(surfaceCloses(record)).toEqual(["manual-token"]);
    });

    it("closes a pre-warmed frame that never signalled ready once and re-opens the application through the visible path", async () => {
      const { wrapper, plugin, record, setCatalog } = await prepare(false, message => {
        // The Host retires the closed session before the click's catalog read and issues a replacement.
        if (message.type === "plugin.surface.event" && (message.payload as { event?: string }).event === "close") {
          setCatalog(declaredApplication(plugin, "warm-token", 3));
          return true;
        }
        return false;
      });
      setCatalog(declaredApplication(plugin, "cold-token", 3)); await flushPromises();
      const cold = prewarmSlots(wrapper, "background")[0]!;
      expect(cold.get("iframe").attributes("name")).toBe("cold-token");
      const lists = record.posted.filter(item => item.type === "plugin.catalog.list").length;
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      // One close, one re-open: only the click's own catalog read, no extra refresh and no second describe.
      expect(surfaceCloses(record)).toEqual(["cold-token"]);
      expect(record.posted.filter(item => item.type === "plugin.catalog.list").length).toBe(lists + 1);
      expect(describeCount(record)).toBe(1);
      const warm = prewarmSlots(wrapper, "foreground")[0]!;
      expect(warm.get("iframe").attributes("name")).toBe("warm-token");
      expect(warm.element).not.toBe(cold.element);
      expect(prewarmSlots(wrapper, "background")).toHaveLength(0);
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
      expect(useUiStore().activePluginApp).toMatchObject({ pluginId: plugin.pluginId, actionId: "application" });
      expect(wrapper.get(".tables-view").isVisible()).toBe(false);
      // The first sidebar click on a frame that never signalled readiness (still loading, failed to start, or a
      // plugin waiting for an unmapped model) leaves an operable foreground: visible, focusable, promoted once.
      expect(warm.get("iframe").attributes("tabindex")).toBeUndefined();
      expect(warm.attributes("aria-hidden")).toBeUndefined();
      // The frame's transport announces the phase it was promoted under: foreground, never a stale background.
      const posts = captureFramePosts(warm);
      signalTransportReady(warm, "warm-token");
      expect(posts.mock.calls.map(([message]) => message.event)).toEqual(["lifecycleChanged", "themeChanged", "tasksChanged"]);
      expect(posts.mock.calls[0]![0].payload).toEqual({ phase: "foreground" });
      expect(record.posted.filter(item => item.type === "plugin.surface.event").map(item => (item.payload as { event?: string }).event))
        .toEqual(["close", "ready"]);
    });

    it("opens an operable cold foreground on the first sidebar click while the model is not mapped yet, and lets the user leave for settings", async () => {
      // The pre-warmed frame prepared in background (context.read, model.read → unmapped) but never signalled
      // readyToActivate: a plugin waiting for its model mapping is not reusable in place.
      let issued = 0;
      const { wrapper, plugin, record, setCatalog } = await prepare(false, message => {
        // Every close retires the session before the next catalog read, which issues a fresh background token.
        if (message.type === "plugin.surface.event" && (message.payload as { event?: string }).event === "close") {
          issued++; setCatalog(declaredApplication(plugin, `fresh-${issued}`, 3)); return true;
        }
        return false;
      });
      setCatalog(declaredApplication(plugin, "unmapped-token", 3)); await flushPromises();
      expect(prewarmSlots(wrapper, "background")[0]!.get("iframe").attributes("name")).toBe("unmapped-token");
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      // The cold frame is closed once and the fresh token becomes a visible, focusable foreground: the
      // application can now show its own guidance and the user can act.
      expect(describeCount(record)).toBe(1);
      expect(surfaceCloses(record)).toEqual(["unmapped-token"]);
      const active = prewarmSlots(wrapper, "foreground")[0]!;
      expect(active.get("iframe").attributes("name")).toBe("fresh-1");
      expect(active.get("iframe").attributes("tabindex")).toBeUndefined();
      expect(active.classes()).not.toContain("plugin-app-viewport--background");
      expect(useUiStore().activePluginApp).toMatchObject({ pluginId: plugin.pluginId, actionId: "application" });
      const posts = captureFramePosts(active);
      signalTransportReady(active, "fresh-1");
      expect(posts.mock.calls[0]![0]).toMatchObject({ surfaceToken: "fresh-1", event: "lifecycleChanged", payload: { phase: "foreground" } });
      // 返回平台: the foreground token is retired and closed before the catalog read, the entry pre-warms
      // again on a new token, and the user can reach the plugin center (settings) from the platform.
      await active.get('[data-testid="plugin-app-return"]').trigger("click"); await flushPromises();
      expect(useUiStore().activePluginApp).toBeNull();
      expect(surfaceCloses(record)).toEqual(["unmapped-token", "fresh-1"]);
      expect(prewarmSlots(wrapper, "background").map(slot => slot.get("iframe").attributes("name"))).toEqual(["fresh-2"]);
      useUiStore().navigate("plugins"); await flushPromises();
      expect(useUiStore().activeView).toBe("plugins");
      expect(wrapper.find(".run-button").exists()).toBe(true);
    });

    it.each([
      ["recovery", "open"], ["recovery", "leave"], ["recovery", "fail"], ["catalog event", "open"],
    ] as const)(
      "uses the current catalog after the cold frame closes: %s / %s",
      async (source, outcome) => {
        const reads: Outbound[] = [];
        let armed = false;
        const { wrapper, plugin, record, setCatalog } = await prepare(false, message => {
          if (!armed || message.type !== "plugin.catalog.list") return false;
          reads.push(message);
          return true;
        });
        setCatalog(declaredApplication(plugin, "closed-token", 3));
        await flushPromises();
        expect(prewarmSlots(wrapper, "background")[0]!.get("iframe").attributes("name")).toBe("closed-token");

        armed = true;
        await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click");
        await flushPromises();
        expect(surfaceCloses(record)).toEqual(["closed-token"]);
        expect(reads).toHaveLength(1);
        const replacement = declaredApplication(plugin, "replacement-token", 3);
        if (source === "recovery") {
          record.emit({ type: "realtime.recovered", payload: {
            contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
          } });
        } else {
          record.emit({ type: "plugin.catalog.changed", payload: {
            contract: "vibetable.plugin-event.v1", eventType: "plugin.catalog.changed",
            projectKey: plugin.projectKey, entityId: plugin.pluginId, revision: replacement.revision, snapshot: replacement,
          } });
        }
        await flushPromises();
        expect(reads).toHaveLength(source === "recovery" ? 2 : 1);
        record.emit({ ...reads[0]!, payload: [replacement] });
        await flushPromises();
        expect(reads).toHaveLength(2);
        expect(describeCount(record)).toBe(0);
        expect(useUiStore().activePluginApp).toBeNull();

        if (outcome === "leave") {
          await wrapper.get('[data-testid="nav-tables"]').trigger("click");
        }
        if (outcome === "fail") {
          record.emit({ type: "operation.failed", requestId: reads[1]!.requestId,
            payload: { code: "PLUGIN_CATALOG_UNAVAILABLE", message: "恢复目录读取失败" } });
          await flushPromises();
          expect(document.body.textContent).toContain("恢复目录读取失败");
          expect(describeCount(record)).toBe(0);
          expect(useUiStore().activePluginApp).toBeNull();
        } else {
          record.emit({ ...reads[1]!, payload: [replacement] });
          await flushPromises();
          if (outcome === "open") {
            const descriptions = record.posted.filter(item => item.type === "plugin.action.describe");
            expect(descriptions.map(item => item.payload)).toEqual([expect.objectContaining({ surfaceToken: "replacement-token" })]);
            expect(prewarmSlots(wrapper, "foreground")[0]!.get("iframe").attributes("name")).toBe("replacement-token");
          } else {
            expect(describeCount(record)).toBe(0);
            expect(useUiStore().activePluginApp).toBeNull();
            expect(prewarmSlots(wrapper, "background")[0]!.get("iframe").attributes("name")).toBe("replacement-token");
          }
        }
        expect(surfaceCloses(record)).toEqual(["closed-token"]);
        expect(reads).toHaveLength(2);
      },
    );

    it("discards a click when its catalog read reveals a package upgrade and opens the new package on a fresh click", async () => {
      let armed = false; let upgraded = false;
      const { wrapper, plugin, record, setCatalog } = await prepare(false, message => {
        // The package was upgraded out of band (another window, the CLI): the click's own catalog read brings it.
        if (armed && !upgraded && message.type === "plugin.catalog.list") { upgraded = true; setCatalog(declaredApplication(plugin, "upgraded-token", 7)); }
        return false;
      });
      setCatalog(declaredApplication(plugin, "application-token", 3)); await flushPromises();
      signalReady(prewarmSlots(wrapper, "background")[0]!, "application-token");
      const lists = record.posted.filter(item => item.type === "plugin.catalog.list").length;
      armed = true;
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      expect(describeCount(record)).toBe(0);
      expect(record.posted.filter(item => item.type === "plugin.catalog.list").length).toBe(lists + 1);
      expect(useUiStore().activePluginApp).toBeNull();
      expect(document.body.textContent).toContain("插件版本已更新，请重新打开应用");
      expect(wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').attributes("aria-current")).toBeUndefined();
      expect(surfaceCloses(record)).toEqual(["application-token"]);
      const replacement = prewarmSlots(wrapper, "background")[0]!;
      expect(replacement.get("iframe").attributes("name")).toBe("upgraded-token");
      signalReady(replacement, "upgraded-token");
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      expect(describeCount(record)).toBe(1);
      expect(record.posted.filter(item => item.type === "plugin.catalog.list").length).toBe(lists + 2);
      expect(useUiStore().activePluginApp).toMatchObject({ pluginId: plugin.pluginId, actionId: "application" });
      expect(surfaceCloses(record)).toEqual(["application-token"]);
      expect(prewarmSlots(wrapper, "foreground").map(slot => slot.get("iframe").attributes("name"))).toEqual(["upgraded-token"]);
      expect(prewarmSlots(wrapper, "foreground")[0]!.get("iframe").element).toBe(replacement.get("iframe").element);
      expect(prewarmSlots(wrapper, "background")).toHaveLength(0);
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
      expect(wrapper.get(".tables-view").isVisible()).toBe(false);
      const posts = captureFramePosts(prewarmSlots(wrapper, "foreground")[0]!);
      signalTransportReady(prewarmSlots(wrapper, "foreground")[0]!, "upgraded-token");
      expect(posts.mock.calls[0]![0]).toMatchObject({ surfaceToken: "upgraded-token", event: "lifecycleChanged", payload: { phase: "foreground" } });
    });

    it("does not transfer a cold click to an installation upgraded while the old iframe is closing", async () => {
      const { wrapper, plugin, record, setCatalog } = await prepare(false, message => {
        if (message.type === "plugin.surface.event" && (message.payload as { event?: string; surfaceToken?: string }).event === "close"
          && (message.payload as { surfaceToken?: string }).surfaceToken === "cold-token") {
          setCatalog(declaredApplication(plugin, "upgraded-token", 4));
          return true;
        }
        return false;
      });
      setCatalog(declaredApplication(plugin, "cold-token", 3));
      await flushPromises();
      const open = async () => {
        await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click");
        await flushPromises();
      };
      await open();
      expect(surfaceCloses(record)).toEqual(["cold-token"]);
      expect(describeCount(record)).toBe(0);
      expect(useUiStore().activePluginApp).toBeNull();
      const replacement = prewarmSlots(wrapper, "background")[0]!;
      expect(replacement.get("iframe").attributes("name")).toBe("upgraded-token");
      signalReady(replacement, "upgraded-token");
      await open();
      expect(describeCount(record)).toBe(1);
      expect(prewarmSlots(wrapper, "foreground")[0]!.get("iframe").element).toBe(replacement.get("iframe").element);
    });

    it.each(["installation", "revision", "token"] as const)(
      "retires a visible pre-warmed application when its %s changes and opens the replacement only on a new click",
      async change => {
        const { wrapper, plugins, plugin, record, setCatalog } = await prepare();
        const original = declaredApplication(plugin, "application-token", 3);
        setCatalog(original); await flushPromises();
        const open = async () => {
          await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click");
          await flushPromises();
        };
        signalReady(prewarmSlots(wrapper, "background")[0]!, "application-token");
        await open();
        const originalFrame = prewarmSlots(wrapper, "foreground")[0]!.get("iframe").element;
        const reread = declaredApplication(plugin, "application-token", 3, null);
        setCatalog(reread);
        plugins.replaceCatalog(plugin.projectKey, [reread]);
        await flushPromises();
        expect(prewarmSlots(wrapper, "foreground")[0]!.get("iframe").element).toBe(originalFrame);
        expect(describeCount(record)).toBe(1);
        expect(surfaceCloses(record)).toEqual([]);

        const replacement = {
          ...declaredApplication(plugin, "replacement-token", change === "revision" ? 4 : 3),
          installationId: change === "installation" ? "replacement-installation" : original.installationId,
        };
        setCatalog(replacement);
        plugins.replaceCatalog(plugin.projectKey, [replacement]);
        await flushPromises();
        expect(useUiStore().activePluginApp).toBeNull();
        expect(wrapper.get(".tables-view").isVisible()).toBe(true);
        expect(describeCount(record)).toBe(1);
        expect(surfaceCloses(record)).toEqual(["application-token"]);
        expect(prewarmSlots(wrapper, "foreground")).toHaveLength(0);
        const background = prewarmSlots(wrapper, "background")[0]!;
        expect(background.get("iframe").attributes("name")).toBe("replacement-token");
        const replacementFrame = background.get("iframe").element;
        signalReady(background, "replacement-token");
        await open();
        expect(describeCount(record)).toBe(2);
        expect(prewarmSlots(wrapper, "foreground")[0]!.get("iframe").element).toBe(replacementFrame);
        expect(surfaceCloses(record)).toEqual(["application-token"]);
      },
    );

    it("promotes the pre-warmed frame in place from a table toolbar action: the same funnel, one describe, no reload", async () => {
      const { wrapper, plugin, record, setCatalog } = await prepare();
      const declared = declaredApplication(plugin, "application-token", 3);
      setCatalog({ ...declared, manifest: { ...declared.manifest, actions: declared.manifest.actions.map(action =>
        action.actionId === "application" ? { ...action, placements: ["table.toolbar"] } : action) } });
      await flushPromises();
      const hidden = prewarmSlots(wrapper, "background")[0]!;
      signalReady(hidden, "application-token");
      await wrapper.get('[data-testid="plugin-toolbar-com.acme.native/application"]').trigger("click"); await flushPromises();
      expect(describeCount(record)).toBe(1);
      expect(surfaceCloses(record)).toEqual([]);
      expect(useUiStore().activePluginApp).toMatchObject({ pluginId: plugin.pluginId, actionId: "application" });
      const active = prewarmSlots(wrapper, "foreground")[0]!;
      expect(active.get("iframe").element).toBe(hidden.get("iframe").element);
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
    });

    it("reclaims the hidden session when the user leaves while the click's describe is still in flight", async () => {
      let held: Outbound | undefined; let armed = false; let reads = 0;
      const { wrapper, plugin, record, setCatalog } = await prepare(false, message => {
        if (!armed) return false;
        if (message.type === "plugin.action.describe") { held = message; return true; }
        // The click's own read still reports the granted token; later reads project the promoted session.
        if (message.type === "plugin.catalog.list" && ++reads > 1) setCatalog(declaredApplication(plugin, "application-token", 3, null));
        return false;
      });
      setCatalog(declaredApplication(plugin, "application-token", 3)); await flushPromises();
      signalReady(prewarmSlots(wrapper, "background")[0]!, "application-token");
      armed = true;
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      expect(held).toBeDefined();
      // The user returns to the platform before the Host answers; the describe still promoted the session.
      useUiStore().closePluginApp(); await flushPromises();
      expect(surfaceCloses(record)).toEqual(["application-token"]);
      record.emit({ ...held!, payload: { available: true, reasons: [] } }); await flushPromises();
      expect(useUiStore().activePluginApp).toBeNull();
      // The click path settled without opening: the token the intent captured is retired at once, its frame closed
      // before any catalog read, and the replacement token is pre-warmed again.
      expect(wrapper.find('[data-testid="plugin-app-prewarm-slot"]').exists()).toBe(false);
      expect(surfaceCloses(record)).toEqual(["application-token"]);
      const closeAt = record.posted.findIndex(item => item.type === "plugin.surface.event" && (item.payload as { event?: string }).event === "close");
      const lists = record.posted.map((item, index) => [item.type, index] as const).filter(([type]) => type === "plugin.catalog.list");
      expect(lists.length).toBeGreaterThan(1);
      expect(closeAt).toBeLessThan(lists.at(-1)![1]);
      setCatalog(declaredApplication(plugin, "application-token-2", 4)); await flushPromises();
      expect(prewarmSlots(wrapper, "background").map(slot => slot.get("iframe").attributes("name"))).toEqual(["application-token-2"]);
      expect(useUiStore().activePluginApp).toBeNull();
      expect(describeCount(record)).toBe(1);
    });

    it("ignores a successful reply for a replaced token without describing or closing its successor", async () => {
      let held: Outbound | undefined;
      let armed = false;
      const { wrapper, plugins, plugin, record, setCatalog } = await prepare(false, message => {
        if (armed && message.type === "plugin.action.describe") { held = message; return true; }
        return false;
      });
      setCatalog(declaredApplication(plugin, "application-token", 3)); await flushPromises();
      signalReady(prewarmSlots(wrapper, "background")[0]!, "application-token");
      armed = true;
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      expect(held?.payload).toMatchObject({ surfaceToken: "application-token" });
      const replacementCatalog = declaredApplication(plugin, "replacement-token", 3);
      setCatalog(replacementCatalog);
      plugins.replaceCatalog(plugin.projectKey, [replacementCatalog]);
      await flushPromises();
      const replacement = prewarmSlots(wrapper, "background")[0]!;
      expect(replacement.get("iframe").attributes("name")).toBe("replacement-token");
      record.emit({ ...held!, payload: { available: true, reasons: [] } }); await flushPromises();
      expect(useUiStore().activePluginApp).toBeNull();
      expect(describeCount(record)).toBe(1);
      expect(surfaceCloses(record)).toEqual(["application-token"]);
      expect(prewarmSlots(wrapper, "background")[0]!.get("iframe").element).toBe(replacement.get("iframe").element);
    });

    it("opens an application once per click: a duplicate click never closes the application and the plugin center joins the same funnel", async () => {
      let held: Outbound | undefined; let armed = false;
      const { wrapper, plugin, record, setCatalog } = await prepare(false, message => {
        if (armed && message.type === "plugin.action.describe") { held = message; return true; }
        return false;
      });
      const declared = (token: string, revision: number) => declaredApplication(plugin, token, revision);
      const describes = () => describeCount(record);
      setCatalog(declared("application-token", 3)); await flushPromises();
      signalReady(prewarmSlots(wrapper, "background")[0]!, "application-token");
      // The first click's describe is held; a second click supersedes it and its intent is a no-op.
      armed = true;
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      const first = held!;
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      record.emit({ ...first, payload: { available: true, reasons: [] } }); await flushPromises();
      expect(useUiStore().activePluginApp).toBeNull();
      expect(surfaceCloses(record)).toEqual([]);
      expect(prewarmSlots(wrapper, "background").map(slot => slot.get("iframe").attributes("name"))).toEqual(["application-token"]);
      record.emit({ ...held!, payload: { available: true, reasons: [] } }); await flushPromises();
      expect(useUiStore().activePluginApp).toMatchObject({ pluginId: plugin.pluginId, actionId: "application" });
      expect(prewarmSlots(wrapper, "foreground")[0]?.get("iframe").attributes("name")).toBe("application-token");
      expect(describes()).toBe(2);
      expect(surfaceCloses(record)).toEqual([]);
      // 返回平台, then the plugin center's 运行 button: the same funnel, the same single describe, no reload.
      await prewarmSlots(wrapper, "foreground")[0]!.get('[data-testid="plugin-app-return"]').trigger("click"); await flushPromises();
      setCatalog(declared("application-token-2", 4)); await flushPromises();
      signalReady(prewarmSlots(wrapper, "background")[0]!, "application-token-2");
      useUiStore().navigate("plugins"); await flushPromises();
      armed = false;
      const before = describes(); const closesBefore = surfaceCloses(record).length;
      await wrapper.get(".run-button").trigger("click"); await flushPromises();
      expect(useUiStore().activePluginApp).toMatchObject({ pluginId: plugin.pluginId, actionId: "application" });
      expect(describes()).toBe(before + 1);
      expect(surfaceCloses(record).length).toBe(closesBefore);
      expect(prewarmSlots(wrapper, "foreground")[0]?.get("iframe").attributes("name")).toBe("application-token-2");
      expect(wrapper.find('[data-testid="plugin-app-viewport"]').exists()).toBe(false);
    });

    it("preserves the running frame and its command context across plugin actions and app navigation", async () => {
      const { wrapper, plugins, openPanel, record } = await prepare();
      openPanel("headless");
      const src = `https://${"a".repeat(32)}.${"b".repeat(32)}.plugins.vibetable.local/run.html`;
      plugins.beginAction({ ...plugins.describedAction!, surface: { src, surfaceToken: "headless-token", title: "headless" } }, plugins.activeContext!);
      await flushPromises();
      const frame = wrapper.get('[data-testid="plugin-headless-runner"] iframe').element;
      const context = plugins.activeContext!;
      const { usePluginService } = await import("@/services/pluginService");
      const describes = () => record.posted.filter(item => item.type === "plugin.action.describe").length;
      const before = describes();
      for (const actionId of ["surface", "headless"]) {
        await expect(usePluginService().describeAction("com.acme.native", actionId, context))
          .rejects.toThrow("当前后台插件动作");
        expect(describes()).toBe(before);
        expect(wrapper.get('[data-testid="plugin-headless-runner"] iframe').element).toBe(frame);
      }
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click");
      await flushPromises();
      expect(useUiStore().activePluginApp?.actionId).toBe("application");
      expect(wrapper.get('[data-testid="plugin-headless-runner"] iframe').element).toBe(frame);
      expect(plugins.activeContext).toBe(context);
      wrapper.unmount();
    });

    it("keys a reopened headless run by its surface token without reusing stopped state or old receipts", async () => {
      const { wrapper, plugins, task, openPanel } = await prepare();
      openPanel("headless");
      const src = `https://${"a".repeat(32)}.${"b".repeat(32)}.plugins.vibetable.local/run.html`;
      plugins.beginAction({ ...plugins.describedAction!, surface: { ...plugins.describedAction!.surface!, src } }, plugins.activeContext!);
      plugins.applyTask({ ...task("headless", "old-receipt"), state: "aborted", error: {
        contract: "vibetable.plugin-error.v1", code: "plugin_commit_unknown", message: "old receipt needs checking",
        recoverability: "none", pluginId: null, actionId: null, runId: null, details: {}, causeId: null } });
      await flushPromises();
      const first = wrapper.getComponent(PluginHeadlessRunner).vm;
      await wrapper.get('[data-testid="plugin-headless-cancel"]').trigger("click"); await flushPromises();
      expect(wrapper.find('[data-testid="plugin-headless-runner"] iframe').exists()).toBe(false);
      expect(wrapper.text()).toContain("old receipt needs checking");
      plugins.beginAction({ ...plugins.describedAction!, surface: { src, surfaceToken: "headless-reopened", title: "headless" } }, plugins.activeContext!);
      await flushPromises();
      expect(wrapper.getComponent(PluginHeadlessRunner).vm).not.toBe(first);
      expect(wrapper.get('[data-testid="plugin-headless-runner"] iframe').attributes("name")).toBe("headless-reopened");
      expect(wrapper.find('[data-testid="plugin-headless-cancel"]').exists()).toBe(true);
      expect(wrapper.find('[data-testid="plugin-headless-runner"] [data-task-id="old-receipt"]').exists()).toBe(false);
      expect(wrapper.get('[data-testid="closed-plugin-task-receipts"]').text()).toContain("old receipt needs checking");
      expect(plugins.taskForId("old-receipt")?.error?.code).toBe("plugin_commit_unknown");
    });

    it("application and custom footer controls use their associated task despite a foreign last event", async () => {
      const { wrapper, plugins, plugin, record, task, openPanel } = await prepare();
      await wrapper.get('[data-testid="nav-plugin-app-com.acme.native/application"]').trigger("click"); await flushPromises();
      plugins.applyTask(task("application")); plugins.applyTask({ ...task("headless", "foreign"), pluginId: "com.acme.other" }); await flushPromises();
      await wrapper.get('[data-testid="plugin-app-viewport"] .task-status button').trigger("click"); await flushPromises();
      expect(record.posted.filter(item => item.type === "plugin.task.cancel").map(item => item.payload)).toEqual([{ taskId: "application" }]);
      await wrapper.get('[data-testid="plugin-app-return"]').trigger("click");
      openPanel("custom"); plugins.applyTask(task("surface"));
      plugins.applyInteraction({ runId: "surface-run", pluginId: plugin.pluginId, actionId: "surface", projectKey: plugin.projectKey,
        caller: "manual", progress: null, cancelRequested: false,
        pendingConfirmation: { interactionId: "confirmation", title: "Actual confirmation", risk: "write", expiresAt: Math.floor(Date.now() / 1000) + 60,
          preview: { summary: [], sampleRows: [], affectedCount: 1, warnings: [] } } }, 3);
      plugins.applyTask({ ...task("headless", "other"), pluginId: "com.acme.other" }); await flushPromises();
      await wrapper.get('.confirmation-actions button').trigger("click"); await flushPromises();
      expect(record.posted.filter(item => item.type === "plugin.interaction.resolve").map(item => item.payload)).toEqual([
        { runId: "surface-run", interactionId: "confirmation", decision: "rejected" },
      ]);
    });

    it("headless cancel forwards the current source task and waits for its authoritative terminal", async () => {
      const { wrapper, plugins, record, task, openPanel } = await prepare();
      openPanel("headless");
      plugins.applyTask({ ...task("headless", "old-run"), surfaceToken: "retired-token" }); await flushPromises();
      expect(wrapper.find('[data-testid="plugin-headless-runner"] .host-runtime').exists()).toBe(false);
      plugins.applyTask(task("headless")); await flushPromises();
      await wrapper.get('[data-testid="plugin-headless-cancel"]').trigger("click"); await flushPromises();
      expect(record.posted.filter(item => item.type === "plugin.task.cancel").map(item => item.payload)).toEqual([{ taskId: "headless" }]);
      expect(wrapper.find('[data-testid="plugin-headless-runner"] iframe').exists()).toBe(false);
      expect(wrapper.find('[data-testid="plugin-headless-runner"] b[data-state="cancelled"]').exists()).toBe(false);
      plugins.applyTask({ ...task("headless"), state: "succeeded" }); await flushPromises();
      expect(wrapper.get('[data-testid="plugin-headless-runner"] b').attributes("data-state")).toBe("succeeded");
      await wrapper.get('[data-testid="plugin-headless-close"]').trigger("click"); await flushPromises();
      expect(plugins.actionOpen).toBe(false);
    });
  });

  it("renders every top-level product workspace from the shared navigation state", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    useWorkspaceSessionStore().configureCapabilities(["conflict.center.v2"]);
    const ui = useUiStore();
    const wrapper = mountView();
    await flushPromises();

    const cases = [
      ["home", ".home-view"],
      ["tables", ".tables-view"],
      ["files", "[data-testid='file-workspace']"],
      ["search", "[data-testid='workspace-search-view']"],
      ["conflicts", "[data-testid='conflict-center']"],
      ["plugins", ".plugin-center"],
      ["settings", "[data-testid='settings-view']"],
    ] as const;
    for (const [view, selector] of cases) {
      await wrapper.get(`[data-testid="nav-${view}"]`).trigger("click");
      await flushPromises();
      expect(ui.activeView).toBe(view);
      await vi.waitFor(() => {
        expect(wrapper.find(selector).exists(), `${view} should render`).toBe(true);
      });
    }
    // #485: the retired dashboard/interfaces workspaces have no navigation
    // entry and no workspace view left to render.
    expect(wrapper.find('[data-testid="nav-dashboard"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="nav-interfaces"]').exists()).toBe(false);
  });

  it("passes remembered document labels to a Content panel after WorkspaceView remounts", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const documents = useDocumentWorkspaceStore();
    const documentId = "11111111-1111-4111-8111-111111111111";
    documents.setPage([{
      documentId,
      entryHandle: "entry-1",
      displayName: "content-reference-a.md",
      relativePath: "content-reference-a.md",
      extension: "md",
      availability: "available",
      mimeType: "text/markdown",
      sizeBytes: 71,
      effectiveRevisionCreatedAt: "2026-08-13T00:00:00Z",
      formalVersion: 1,
      status: "active",
      capabilities: [],
    }], null, 14, false);
    documents.setPage([], null, 15, false);

    const firstView = mountView();
    await flushPromises();
    expect(firstView.findComponent(ContentRecordPanel).props("documentLabels")).toEqual({
      [documentId]: "content-reference-a.md",
    });
    firstView.unmount();

    const reopenedView = mountView();
    await flushPromises();
    expect(reopenedView.findComponent(ContentRecordPanel).props("documentLabels")).toEqual({
      [documentId]: "content-reference-a.md",
    });
  });

  it("rebinds retired file grants after the material dialog and locates the exact pinned member", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    useUiStore().navigate("files");
    const wrapper = mountView();
    await flushPromises();
    const documents = useDocumentWorkspaceStore();
    const first = "11111111-1111-4111-8111-111111111111";
    const target = "22222222-2222-4222-8222-222222222222";
    const file = (documentId: string, entryHandle: string) => ({
      documentId, entryHandle, displayName: "a.txt", relativePath: `${documentId}/a.txt`, extension: "txt",
      mimeType: "text/plain", sizeBytes: 1, status: "active", availability: "available", currentRevision: "V1",
      effectiveRevisionId: documentId === first ? "33333333-3333-4333-8333-333333333333" : "44444444-4444-4444-8444-444444444444",
      effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z", formalVersion: 1, capabilities: ["history", "diff"],
    });
    const lastList = () => posted.filter(item => item.type === "document.listRequested").at(-1)!;
    const deliver = async (...entries: ReturnType<typeof file>[]) => {
      emit({ type: "document.listLoaded", requestId: lastList().requestId, payload: { entries, nextCursor: null, topologyRevision: 3 } });
      await flushPromises();
    };
    const initial = lastList();
    await deliver(file(first, "original"));
    documents.selectAt(0);
    await flushPromises();
    const openDialog = async () => {
      await wrapper.get('[data-testid="material-groups-toggle"]').trigger("click");
      const read = posted.filter(item => item.type === "materialGroup.listByDocument").at(-1)!;
      const entries = [file(first, "lookup-a"), file(target, "lookup-b")];
      emit({ type: read.type, requestId: read.requestId, payload: { total: 1, items: [{ revision: "cas", group: {
        contractVersion: "1.0", groupId: "55555555-5555-4555-8555-555555555555", title: "Final", pairConfirmed: false,
        members: entries.map(item => ({ documentId: item.documentId, revisionId: item.effectiveRevisionId, purpose: "draft", representative: false })),
      } }] } });
      await flushPromises();
      await deliver(...entries);
    };
    await openDialog();
    expect(documents.primaryHandle).toBe("original");
    document.querySelector<HTMLButtonElement>('[data-testid="material-close"]')!.click();
    await flushPromises();
    expect(lastList().payload).toEqual(initial.payload);
    expect(wrapper.get(".file-body").attributes("inert")).toBeDefined();
    await deliver(file(first, "rebound"));
    expect(wrapper.get(".file-body").attributes("inert")).toBeUndefined();
    expect(documents.primaryHandle).toBe("rebound");
    await openDialog();
    document.querySelector<HTMLButtonElement>(`[data-document-id="${target}"] [data-testid="material-locate"]`)!.click();
    await flushPromises();
    expect(lastList().payload).toMatchObject({ query: { filters: [{ field: "documentId", operator: "eq", value: target }], limit: 1 } });
    const selected = file(target, "located");
    await deliver(selected);
    expect(documents.primaryHandle).toBe("located");
    expect(documents.inspectorTab).toBe("history");
    expect(wrapper.getComponent(FileWorkspaceView).props("requestedRevisionId")).toBe(selected.effectiveRevisionId);
    await wrapper.get('[data-testid="material-return"]').trigger("click");
    await flushPromises();
    expect(lastList().payload).toEqual(initial.payload);
    await deliver(file(first, "back"));
    await wrapper.get('[data-testid="document-import"]').trigger("click");
    const previousList = lastList();
    emit({ type: "document.workspaceChanged", payload: { reason: "import", affectedCount: 1 } });
    await flushPromises();
    expect(lastList().requestId).not.toBe(previousList.requestId);
    expect(lastList().payload).toEqual(initial.payload);
    await deliver(file(first, "after-import"), file(target, "imported"));
  });

  it.each([
    ["empty", "none"], ["cached", "none"], ["left", "none"], ["busy", "none"],
    ["empty", "before"], ["cached", "before"], ["empty", "after"], ["cached", "after"],
    ["switched", "before"],
  ])("reports a failed browser history read only for the active file (%s, renewal %s)", async (mode, renewal) => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    configureWorkspaceEpochPair();
    let fail!: (cause: Error) => void;
    const request = vi.fn(async (action: { method: string }): Promise<unknown> => action.method === "fileHistory.readTree"
      ? new Promise<never>((_, reject) => { fail = reject; }) : { folders: [] });
    setWorkspaceV2UiPort({ request } as unknown as WorkspaceV2UiPort);
    useUiStore().navigate("files");
    const wrapper = mountView();
    await flushPromises();
    const documents = useDocumentWorkspaceStore();
    const protection = useWorkspaceProtectionStore();
    const documentId = "11111111-1111-4111-8111-111111111111";
    const effectiveRevisionId = "33333333-3333-4333-8333-333333333333";
    documents.setEntries([{
      documentId, entryHandle: "source", displayName: "复核.txt", relativePath: "复核.txt", extension: "txt",
      mimeType: "text/plain", sizeBytes: 1, status: "active", availability: "available", effectiveRevisionId,
      effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z", formalVersion: 1, capabilities: ["history"],
    }]);
    documents.selectAt(0);
    if (mode === "cached") protection.setFileTree({ documentId, effectiveRevisionId, revisions: [] });
    if (mode === "busy") protection.beginOperation("fileHistory.listPendingChanges");
    documents.showInspector("history");
    await flushPromises();
    const view = wrapper.getComponent(FileWorkspaceView);
    const action = { method: "fileHistory.readTree" as const, params: { documentId } };
    view.vm.$emit("workspaceV2Action", action);
    await flushPromises();
    const renew = async () => {
      const active = documents.primaryEntry!;
      const other = { ...active, documentId: "22222222-2222-4222-8222-222222222222", entryHandle: "other" };
      emit({ type: "document.workspaceChanged", payload: { reason: "import", affectedCount: 1 } });
      await flushPromises();
      const list = posted.filter(item => item.type === "document.listRequested").at(-1)!;
      emit({ type: "document.listLoaded", requestId: list.requestId, payload: {
        entries: [other, { ...active, entryHandle: "renewed" }], nextCursor: null, topologyRevision: 2,
      } });
      await flushPromises();
      expect(documents.primaryHandle).toBe("renewed");
      expect(documents.inspectorTab).toBe("history");
    };
    if (renewal === "before") await renew();
    if (mode === "switched") {
      documents.selectAt(0);
      documents.showInspector("history");
      expect(documents.primaryHandle).toBe("other");
    }
    if (mode === "left") {
      documents.showInspector("preview");
      await flushPromises();
      documents.showInspector("history");
    }
    if (mode !== "busy") {
      expect(request).toHaveBeenCalledWith(action);
      fail(new Error("read.failed"));
    } else expect(request).not.toHaveBeenCalledWith(action);
    await flushPromises();
    const selector = '[data-testid="file-history-read-failed"]';
    if (renewal === "after") {
      expect(view.get(selector).text()).toContain("无法读取修订历史");
      await renew();
    }
    if (mode === "left" || mode === "switched") {
      expect(view.find(selector).exists()).toBe(false);
      return;
    }
    expect(view.get(selector).text()).toContain("无法读取修订历史");
    if (mode === "cached") {
      expect(view.get(selector).text()).toContain("上次读取");
      expect(view.getComponent({ name: "FileRevisionTree" }).props("busy")).toBe(true);
    } else expect(view.text()).not.toContain("暂无版本记录");
    if (mode !== "busy") {
      request.mockResolvedValueOnce({ documentId, effectiveRevisionId, revisions: [] });
      await view.get(selector + " button").trigger("click");
      await flushPromises();
      expect(request.mock.calls.filter(([item]) => item.method === "fileHistory.readTree")).toHaveLength(2);
      expect(view.find(selector).exists()).toBe(false);
    }
  });

  it("projects a successful unlink out of the active Content document set", async () => {
    const handlers = new Map<string, (payload: never) => void>();
    const documentId = "11111111-1111-4111-8111-111111111111";
    const activeDocument = {
      documentId,
      entryHandle: "entry-1",
      displayName: "content-reference-a.md",
      relativePath: "content-reference-a.md",
      extension: "md",
      availability: "available",
      mimeType: "text/markdown",
      sizeBytes: 71,
      effectiveRevisionCreatedAt: "2026-08-13T00:00:00Z",
      formalVersion: 1,
      status: "active",
      currentRevision: "revision-1",
      effectiveRevisionId: "22222222-2222-4222-8222-222222222222",
      capabilities: ["open", "unlink"],
    };
    setHostBridgeForTesting({
      request: vi.fn((type: string) => type === "document.listRequested"
        ? Promise.resolve({ entries: [activeDocument], nextCursor: null, topologyRevision: 14 })
        : new Promise(() => undefined)),
      notify: vi.fn(),
      on: vi.fn((type: string, handler: (payload: never) => void) => {
        handlers.set(type, handler);
        return () => handlers.delete(type);
      }),
    } as unknown as HostBridge);
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.setWorkspaces([{
      contractVersion: "2.0",
      workspaceId: "33333333-3333-4333-8333-333333333333",
      displayName: "测试工作区",
      selectedRoot: "D:\\Workspace",
      activityRoot: null,
      storageKind: "fixed",
      coordinationStrength: "strong",
      lastOpenedAt: "2026-08-13T00:00:00Z",
      lastKnownHealth: "healthy",
      lastSnapshotAt: null,
      lastSyncAt: null,
      pendingSync: false,
    }]);
    session.applySession({
      contractVersion: "2.0",
      workspaceId: "33333333-3333-4333-8333-333333333333",
      sessionEpoch: 1,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    });
    setWorkspaceV2UiPort({
      request: vi.fn(async (action: { method: string }) => action.method === "fileHistory.folders" ? { folders: [] } : ({
        ...activeDocument,
        contractVersion: "2.0",
        status: "deleted",
      })),
    } as unknown as WorkspaceV2UiPort);
    useUiStore().navigate("files");
    const wrapper = mountView();
    await flushPromises();

    wrapper.findComponent(FileWorkspaceView).vm.$emit("intent", {
      type: "document.listRequested",
      scope: { kind: "global" },
      authority: "workspace",
      query: {
        logic: "and",
        filters: [{ field: "status", operator: "eq", value: "active" }],
        sort: [],
        limit: 100,
        cursor: null,
      },
    });
    await flushPromises();
    const documents = useDocumentWorkspaceStore();
    expect(documents.entries[0]?.status).toBe("active");
    expect(documents.documentLabels[documentId]).toBe("content-reference-a.md");

    wrapper.findComponent(FileWorkspaceView).vm.$emit("workspaceV2Action", {
      method: "fileHistory.unlink",
      params: {
        documentId,
        expectedEffectiveRevisionId: activeDocument.effectiveRevisionId,
      },
    });
    await flushPromises();

    expect(documents.entries).toEqual([]);
    expect(documents.documentLabels[documentId]).toBe("content-reference-a.md");
    expect(wrapper.findComponent(ContentRecordPanel).props("documents")).toEqual([]);
  });

  it("switches the active data source through every supported record presentation", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "Orders" });
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    const table = useTableStore();
    table.setDatasetReady({
      table: "orders",
      columns: [
        { name: "title", title: "标题", dataType: "text", editable: true, nullable: true },
        { name: "status", title: "状态", dataType: "text", editable: true, nullable: true },
        { name: "start", title: "开始", dataType: "date", editable: true, nullable: true },
        { name: "end", title: "结束", dataType: "date", editable: true, nullable: true },
        { name: "cover", title: "封面", dataType: "text", editable: true, nullable: true },
      ],
      rows: [{ rowKey: "1", title: "任务", status: "进行中", start: "2026-08-12", end: "2026-08-13", cover: null }],
      offset: 0,
      limit: 100,
      totalRows: 1,
      mode: "remote",
      revision: { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 1 },
    });
    const presets = usePresetVersionStore();
    const entries = (["table", "calendar", "timeline", "kanban", "gallery"] as const)
      .map((kind, index): PresetEntry => ({
        id: `view-${kind}`,
        collection: "orders",
        name: kind,
        scope: "personal",
        revision: `revision-${index}`,
        emittedEvents: [],
        view: {
          kind,
          layout: kind,
          filters: [],
          sorts: [],
          search: "",
          visibleFields: ["title", "status", "start", "end", "cover"],
          dateField: "start",
          endDateField: "end",
          titleField: "title",
          groupField: "status",
          coverField: "cover",
        },
      }));
    presets.receivePresets({ collection: "orders", presets: entries });
    const wrapper = mountView();
    await flushPromises();
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    table.setDatasetReady({
      table: "orders",
      columns: table.schema ?? [],
      rows: [{ rowKey: "1", title: "任务", status: "进行中", start: "2026-08-12", end: "2026-08-13", cover: null }],
      offset: 0,
      limit: 100,
      totalRows: 1,
      mode: "remote",
      revision: { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 1 },
    });
    presets.receivePresets({ collection: "orders", presets: entries });
    await flushPromises();

    const selectors: Record<(typeof entries)[number]["view"]["kind"] & string, string> = {
      table: ".grid-host",
      calendar: "[data-testid='record-calendar-view']",
      timeline: "[data-testid='record-timeline-view']",
      kanban: "[data-testid='record-kanban-view']",
      gallery: "[data-testid='record-gallery-view']",
    };
    for (const entry of entries) {
      presets.activatePreset(entry.id);
      await flushPromises();
      expect(
        wrapper.find(selectors[entry.view.kind!]).exists(),
        `${entry.view.kind} should render`,
      ).toBe(true);
      expect(wrapper.find('[data-testid="grid-menu-copy"]').exists()).toBe(entry.view.kind === "table");
      expect(wrapper.find('[data-testid="grid-menu-paste"]').exists()).toBe(entry.view.kind === "table");
      if (entry.view.kind === "table" || entry.view.kind === "gallery") {
        // The hidden grid may restore its range after a projection reload.
        wrapper.getComponent(GridHost).vm.$emit("selectionChange", {
          scope: "cell", rowKey: "1", field: "title",
        });
        await flushPromises();
        const panel = wrapper.getComponent(ContentRecordPanel);
        const toolbar = wrapper.getComponent(AppToolbar);
        if (entry.view.kind === "table") {
          expect(panel.props("row")?.rowKey).toBe("1");
        } else {
          toolbar.vm.$emit("openContent");
          await flushPromises();
          expect(panel.props("show")).toBe(true);
          expect(panel.props("row")).toBeNull();
          expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
        }
      }
    }
  });

  it("routes a Kanban option-id drop through updateCell and waits for host authority", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "Orders" });
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    const table = useTableStore();
    const revision = {
      databaseSessionId: "session-1",
      schemaRevision: "schema-1",
      dataRevision: 1,
    };
    const digest = `sha256:${"a".repeat(64)}`;
    const committedDigest = `sha256:${"b".repeat(64)}`;
    const columns: ColumnSchema[] = [
      { name: "title", title: "标题", dataType: "text", editable: true, nullable: false },
      {
        name: "status",
        title: "状态",
        dataType: "text",
        editable: true,
        nullable: true,
        filterInput: "select",
        filterOptions: [
          { value: "opt_todo", label: "待处理" },
          { value: "opt_done", label: "已完成" },
        ],
      },
    ];
    const seedTable = () => {
      table.setDatasetReady({
        table: "orders",
        columns,
        rows: [{
          rowKey: "row-1",
          title: "准备合同",
          status: "opt_todo",
          __vibetableDigest: digest,
        }],
        offset: 0,
        limit: 100,
        totalRows: 1,
        mode: "remote",
        revision,
      });
      table.setEditSchema([
        {
          name: "status",
          storageName: "status",
          dataType: "single_select",
          editable: true,
          nullable: true,
          primaryKey: false,
          editor: {
            kind: "single_select",
            options: ["opt_todo", "opt_done"],
            allowCustom: false,
          },
          validation: [{
            kind: "choice",
            options: ["opt_todo", "opt_done"],
            allowCustom: false,
          }],
        },
      ], revision);
    };
    seedTable();
    const presets = usePresetVersionStore();
    const kanban: PresetEntry = {
      id: "view-kanban",
      collection: "orders",
      name: "任务看板",
      scope: "personal",
      revision: "preset-1",
      emittedEvents: [],
      view: {
        kind: "kanban",
        layout: "kanban",
        filters: [],
        sorts: [],
        search: "",
        visibleFields: ["title", "status"],
        groupField: "status",
        titleField: "title",
      },
    };
    presets.receivePresets({ collection: "orders", presets: [kanban] });
    presets.activatePreset(kanban.id);

    const wrapper = mountView();
    await flushPromises();
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    seedTable();
    presets.receivePresets({ collection: "orders", presets: [kanban] });
    presets.activatePreset(kanban.id);
    await flushPromises();

    expect(wrapper.get('[data-option-id="opt_done"]').text()).toContain("已完成");
    await wrapper.get('[data-row-key="row-1"]').trigger("dragstart");
    await wrapper.get('[data-option-id="opt_done"]').trigger("drop");
    await flushPromises();

    const updates = posted.filter(message => message.type === "table.updateCellRequested");
    expect(updates).toHaveLength(1);
    const update = updates[0];
    expect(update?.payload).toEqual({
      table: "orders",
      rowKey: "row-1",
      column: "status",
      oldValue: "opt_todo",
      newValue: "opt_done",
      expectedDigest: digest,
      schemaRevision: "schema-1",
    });
    expect(table.allRows[0]?.status).toBe("opt_todo");
    expect(wrapper.get('[data-option-id="opt_todo"]').text()).toContain("准备合同");
    expect(wrapper.get('[data-option-id="opt_done"]').text()).not.toContain("准备合同");

    emit({
      type: "table.editCommitted",
      requestId: update?.requestId,
      payload: {
        rowKey: "row-1",
        column: "status",
        storedValue: "opt_done",
        currentRow: {
          rowKey: "row-1",
          title: "准备合同",
          status: "opt_done",
          __vibetableDigest: committedDigest,
        },
        revision: { ...revision, dataRevision: 2 },
      },
    });
    await flushPromises();

    expect(table.allRows[0]?.status).toBe("opt_done");
    expect(wrapper.get('[data-option-id="opt_done"]').text()).toContain("准备合同");
  });

  it("routes a Calendar date drop through updateCell and waits for host authority", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "Orders" });
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    const table = useTableStore();
    const revision = {
      databaseSessionId: "session-1",
      schemaRevision: "schema-1",
      dataRevision: 1,
    };
    const digest = `sha256:${"a".repeat(64)}`;
    const committedDigest = `sha256:${"b".repeat(64)}`;
    const columns: ColumnSchema[] = [
      { name: "title", title: "标题", dataType: "text", editable: true, nullable: false },
      { name: "due", title: "截止日期", dataType: "date", editable: true, nullable: true },
    ];
    const seedTable = () => {
      table.setDatasetReady({
        table: "orders",
        columns,
        rows: [{
          rowKey: "row-1",
          title: "准备合同",
          due: "2026-08-13 00:00:00.000Z",
          __vibetableDigest: digest,
        }],
        offset: 0,
        limit: 100,
        totalRows: 1,
        mode: "remote",
        revision,
      });
      table.setEditSchema([], revision);
    };
    seedTable();
    const presets = usePresetVersionStore();
    const calendar: PresetEntry = {
      id: "view-calendar",
      collection: "orders",
      name: "任务日历",
      scope: "personal",
      revision: "preset-1",
      emittedEvents: [],
      view: {
        kind: "calendar",
        layout: "calendar",
        filters: [],
        sorts: [],
        search: "",
        visibleFields: ["title", "due"],
        dateField: "due",
        titleField: "title",
      },
    };
    presets.receivePresets({ collection: "orders", presets: [calendar] });
    presets.activatePreset(calendar.id);

    const wrapper = mountView();
    await flushPromises();
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    seedTable();
    presets.receivePresets({ collection: "orders", presets: [calendar] });
    presets.activatePreset(calendar.id);
    await flushPromises();

    const record = wrapper.get('[data-testid="calendar-record"]');
    expect(record.attributes("draggable")).toBe("true");
    await record.trigger("click");
    expect(wrapper.findComponent(RecordDetailsDrawer).props("row")).toMatchObject({ rowKey: "row-1" });
    wrapper.findComponent(RecordDetailsDrawer).vm.$emit("close");
    await flushPromises();
    await record.trigger("dragstart");
    await wrapper.get('[data-testid="calendar-day"][data-date="2026-08-20"]').trigger("drop");
    await flushPromises();

    const update = posted.filter(message => message.type === "table.updateCellRequested").at(-1);
    expect(update?.payload).toEqual({
      table: "orders",
      rowKey: "row-1",
      column: "due",
      oldValue: "2026-08-13 00:00:00.000Z",
      newValue: "2026-08-20",
      expectedDigest: digest,
      schemaRevision: "schema-1",
    });
    expect(table.allRows[0]?.due).toBe("2026-08-13 00:00:00.000Z");
    expect(wrapper.get('[data-testid="calendar-day"][data-date="2026-08-13"]').text())
      .toContain("准备合同");
    expect(wrapper.get('[data-testid="calendar-day"][data-date="2026-08-20"]').text())
      .not.toContain("准备合同");

    emit({
      type: "table.editCommitted",
      requestId: update?.requestId,
      payload: {
        rowKey: "row-1",
        column: "due",
        storedValue: "2026-08-20",
        currentRow: {
          rowKey: "row-1",
          title: "准备合同",
          due: "2026-08-20 00:00:00.000Z",
          __vibetableDigest: committedDigest,
        },
        revision: { ...revision, dataRevision: 2 },
      },
    });
    await flushPromises();

    expect(table.allRows[0]?.due).toBe("2026-08-20");
    expect(wrapper.get('[data-testid="calendar-day"][data-date="2026-08-20"]').text())
      .toContain("准备合同");
  });

  it("routes a point Timeline date drop through updateCell and waits for host authority", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "Orders" });
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    const table = useTableStore();
    const revision = {
      databaseSessionId: "session-1",
      schemaRevision: "schema-1",
      dataRevision: 1,
    };
    const digest = `sha256:${"a".repeat(64)}`;
    const anchorDigest = `sha256:${"b".repeat(64)}`;
    const committedDigest = `sha256:${"c".repeat(64)}`;
    const columns: ColumnSchema[] = [
      { name: "title", title: "标题", dataType: "text", editable: true, nullable: false },
      { name: "start", title: "开始日期", dataType: "date", editable: true, nullable: true },
    ];
    const seedTable = () => {
      table.setDatasetReady({
        table: "orders",
        columns,
        rows: [
          {
            rowKey: "row-1",
            title: "准备合同",
            start: "2026-08-12 00:00:00.000Z",
            __vibetableDigest: digest,
          },
          {
            rowKey: "row-2",
            title: "范围锚点",
            start: "2026-08-20 00:00:00.000Z",
            __vibetableDigest: anchorDigest,
          },
        ],
        offset: 0,
        limit: 100,
        totalRows: 2,
        mode: "remote",
        revision,
      });
      table.setEditSchema([], revision);
    };
    seedTable();
    const presets = usePresetVersionStore();
    const timeline: PresetEntry = {
      id: "view-timeline",
      collection: "orders",
      name: "任务时间线",
      scope: "personal",
      revision: "preset-1",
      emittedEvents: [],
      view: {
        kind: "timeline",
        layout: "timeline",
        filters: [],
        sorts: [],
        search: "",
        visibleFields: ["title", "start"],
        dateField: "start",
        endDateField: null,
        titleField: "title",
      },
    };
    presets.receivePresets({ collection: "orders", presets: [timeline] });
    presets.activatePreset(timeline.id);

    const wrapper = mountView();
    await flushPromises();
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    seedTable();
    presets.receivePresets({ collection: "orders", presets: [timeline] });
    presets.activatePreset(timeline.id);
    await flushPromises();

    const record = wrapper.findAll('[data-testid="timeline-record"]')[0]!;
    const track = wrapper.findAll('[data-testid="timeline-track"]')[0]!;
    expect(record.attributes("draggable")).toBe("true");
    await record.trigger("click");
    expect(wrapper.findComponent(RecordDetailsDrawer).props("row")).toMatchObject({ rowKey: "row-1" });
    wrapper.findComponent(RecordDetailsDrawer).vm.$emit("close");
    await flushPromises();
    const initialStyle = record.attributes("style");
    vi.spyOn(track.element, "getBoundingClientRect").mockReturnValue({
      left: 100,
      right: 900,
      top: 0,
      bottom: 64,
      width: 800,
      height: 64,
      x: 100,
      y: 0,
      toJSON: () => ({}),
    });
    await record.trigger("dragstart");
    await track.trigger("drop", { clientX: 500 });
    await flushPromises();

    const updates = posted.filter(message => message.type === "table.updateCellRequested");
    expect(updates).toHaveLength(1);
    const update = updates[0];
    expect(update?.payload).toEqual({
      table: "orders",
      rowKey: "row-1",
      column: "start",
      oldValue: "2026-08-12 00:00:00.000Z",
      newValue: "2026-08-16",
      expectedDigest: digest,
      schemaRevision: "schema-1",
    });
    expect(table.allRows[0]?.start).toBe("2026-08-12 00:00:00.000Z");
    expect(record.attributes("style")).toBe(initialStyle);

    emit({
      type: "table.editCommitted",
      requestId: update?.requestId,
      payload: {
        rowKey: "row-1",
        column: "start",
        storedValue: "2026-08-16",
        currentRow: {
          rowKey: "row-1",
          title: "准备合同",
          start: "2026-08-16 00:00:00.000Z",
          __vibetableDigest: committedDigest,
        },
        revision: { ...revision, dataRevision: 2 },
      },
    });
    await flushPromises();

    expect(table.allRows[0]?.start).toBe("2026-08-16");
    expect(wrapper.findAll('[data-testid="timeline-record"]')[0]!.attributes("style"))
      .not.toBe(initialStyle);
    expect(wrapper.findAll('[data-testid="timeline-record"]')[0]!.attributes("data-date"))
      .toBe("2026-08-16");
    const updatedTrack = wrapper.findAll('[data-testid="timeline-track"]')[0]!;
    const updatedStartDate = updatedTrack.attributes("data-start-date");
    const updatedEndDate = updatedTrack.attributes("data-end-date");
    if (!updatedStartDate || !updatedEndDate) throw new Error("Timeline viewport is unavailable");
    expect(updatedStartDate <= "2026-08-16").toBe(true);
    expect("2026-08-16" <= updatedEndDate).toBe(true);
  });

  it("manages persisted views through create, duplicate, rename, default, switch, save, and delete", async () => {
    configureWorkspaceEpochPair();
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "Orders" });
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    const table = useTableStore();
    table.setDatasetReady({
      table: "orders",
      columns: [
        { name: "title", title: "标题", dataType: "text", editable: true, nullable: true },
        { name: "status", title: "状态", dataType: "text", editable: true, nullable: true },
        { name: "start", title: "开始", dataType: "date", editable: true, nullable: true },
      ],
      rows: [{ rowKey: "1", title: "任务", status: "进行中", start: "2026-08-12" }],
      offset: 0, limit: 100, totalRows: 1, mode: "remote",
      revision: { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 1 },
    });
    const entry = (id: string, name: string, isDefault = false): PresetEntry => ({
      id, collection: "orders", name, scope: "personal", revision: `revision-${id}`,
      changeSetId: `change-${id}`, emittedEvents: [],
      view: {
        kind: "table", layout: "table", filters: [], sorts: [], search: "",
        visibleFields: ["title", "status", "start"], isDefault,
      },
    });
    const wrapper = mountView();
    await flushPromises();
    workspace.selectTable("orders");
    table.setDatasetReady({
      table: "orders", columns: table.schema ?? [],
      rows: [{ rowKey: "1", title: "任务", status: "进行中", start: "2026-08-12" }],
      offset: 0, limit: 100, totalRows: 1, mode: "remote",
      revision: { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 1 },
    });
    await flushPromises();
    const listRequest = [...posted].reverse().find((item) => item.type === "preset.list")!;
    const layoutRequest = [...posted].reverse().find((item) => item.type === "gridState.get")!;
    emit({ type: "gridState.get", requestId: layoutRequest.requestId, payload: { state: {}, revision: "layout-1", conflict: false } });
    const first = entry("view-1", "默认", true);
    const second = entry("view-2", "备选");
    emit({ type: "preset.list", requestId: listRequest.requestId, payload: { collection: "orders", presets: [first, second] } });
    await flushPromises();

    const bar = wrapper.findComponent(DataSourceViewBar);
    const presets = usePresetVersionStore(testPinia);
    expect(bar.exists()).toBe(true);
    const answeredSaveRequestIds = new Set<string>();
    const answerSave = async (saved: PresetEntry, expectedPresetId: string | null) => {
      let request: Outbound | undefined;
      await vi.waitFor(() => {
        request = posted.find(item => (
          item.type === "preset.save"
          && typeof item.requestId === "string"
          && !answeredSaveRequestIds.has(item.requestId)
        ));
        expect(request).toBeDefined();
      });
      if (!request?.requestId) throw new Error("Expected a new preset.save request");
      const dispatched = request.payload as {
        presetId: string | null;
        operationId: string;
        view: PresetEntry["view"];
      };
      expect(dispatched.presetId).toBe(expectedPresetId);
      // 保存会补齐旧视图的列布局；其余语义逐阶段校验，完整列布局另行断言。
      const { columns: _columns, ...intended } = saved.view;
      expect(dispatched.view).toMatchObject(intended);
      answeredSaveRequestIds.add(request.requestId);
      // A fresh save is created with the UUIDv5 id derived from the operation.
      // The reply echoes the committed (dispatched) view exactly like the real
      // host producer, so the DTO snapshot comparison stays meaningful.
      const applied = expectedPresetId === null
        ? { ...saved, id: await derivePresetId(dispatched.operationId), view: dispatched.view }
        : { ...saved, view: dispatched.view };
      emit({ type: "preset.save", requestId: request.requestId, payload: applied });
      await flushPromises();
      return applied;
    };

    bar.vm.$emit("create", {
      name: "日历", kind: "calendar", dateField: "start", endDateField: null,
      titleField: "title", groupField: null, coverField: null,
    });
    const created = await answerSave({
      ...entry("view-3", "日历"),
      view: { ...entry("view-3", "日历").view, kind: "calendar" as const, layout: "calendar" as const, dateField: "start", titleField: "title" },
    }, null);
    await vi.waitFor(() => expect(presets.activePresetId).toBe(created.id));

    bar.vm.$emit("duplicate", created, "日历副本");
    const duplicated = await answerSave({ ...created, name: "日历副本", revision: "revision-view-4", view: { ...created.view, isDefault: false } }, null);
    bar.vm.$emit("rename", duplicated, "迭代日历");
    const renamed = await answerSave({ ...duplicated, name: "迭代日历", revision: "revision-renamed" }, duplicated.id);

    bar.vm.$emit("setDefault", renamed);
    const promoted = await answerSave({ ...renamed, view: { ...renamed.view, isDefault: true } }, renamed.id);
    // 保存默认视图时应补齐当前字段的完整布局。
    expect(promoted.view.columns).toEqual([
      { name: "title", order: 0, visible: true, frozen: false, width: null },
      { name: "status", order: 1, visible: true, frozen: false, width: null },
      { name: "start", order: 2, visible: true, frozen: false, width: null },
    ]);
    await answerSave({ ...first, view: { ...first.view, isDefault: false } }, "view-1");
    await vi.waitFor(() => expect(presets.activePresetId).toBe(promoted.id));

    presets.markDirty();
    bar.vm.$emit("switch", second);
    await answerSave(promoted, promoted.id);
    await vi.waitFor(() => expect(presets.activePresetId).toBe("view-2"));
    bar.vm.$emit("save", second);
    await answerSave({ ...second, revision: "revision-saved" }, "view-2");

    bar.vm.$emit("delete", second);
    await flushPromises();
    const deleteRequest = [...posted].reverse().find((item) => item.type === "preset.delete")!;
    emit({ type: "preset.delete", requestId: deleteRequest.requestId, payload: { deleted: second.id, status: "applied", changeSetId: "change-delete", emittedEvents: [] } });
    await flushPromises();
    await vi.waitFor(() => {
      expect(presets.presets.some((item) => item.id === second.id)).toBe(false);
    });
  });

  it("opens plugin management directly after layout-builder retirement without a dirty guard", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const ui = useUiStore(testPinia);
    const wrapper = mountView();
    await flushPromises();

    // #485: Interface/Dashboard builders are retired, so leaving a view is a
    // direct navigation — no confirm guard may intercept it.
    await wrapper.get('[data-testid="nav-plugins"]').trigger("click");
    await flushPromises();
    expect(confirm).not.toHaveBeenCalled();
    expect(ui.activeView).toBe("plugins");
    expect(posted.some((item) => item.type === "interface.listRequested")).toBe(false);
    expect(posted.some((item) => item.type === "dashboard.listRequested")).toBe(false);
  });

  it("keeps reconnect attempts independent of retired layout drafts", async () => {
    const { bridge, emit, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const wrapper = mountView();
    await flushPromises();

    // #485: with the Interface/Dashboard builders retired there is no dirty
    // aggregate guarding a reconnect; the retry posts immediately.
    await wrapper.get('[data-testid="connection-retry"]').trigger("click");
    const request = [...posted].reverse().find(
      item => item.type === "database.openRequested",
    );
    expect(request?.payload).toEqual(expect.objectContaining({
      openId: expect.stringMatching(/^database-open:/u),
    }));

    emit({
      type: "database.openCancelled",
      payload: {
        openId: (request!.payload as { openId: string }).openId,
        reason: "picker-cancelled",
      },
    });
    await flushPromises();
    expect(wrapper.exists()).toBe(true);
  });

  it("never blocks beforeunload after the layout builder retired", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    mountView();
    await flushPromises();

    // #485: the only beforeunload guard belonged to the retired builders.
    const event = new Event("beforeunload", { cancelable: true });
    expect(window.dispatchEvent(event)).toBe(true);
    expect(event.defaultPrevented).toBe(false);
  });

  it("review7 retains unknown recovery guidance through a failed reload and table return", async () => {
    const { bridge, emit, posted } = makeRecordingBridge(); setHostBridgeForTesting(bridge);
    const ws = useWorkspaceStore(); ws.setOpened([{ collection: "orders" }, { collection: "other" }], { orders: "Orders", other: "Other" }); ws.selectTable("orders");
    const table = useTableStore(); table.setEditSchema([], { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 1 });
    const wrapper = mountView(); await flushPromises();
    wrapper.findComponent(GridHost).props("onCellEdited")!("row-1", "name", "old", "new", null);
    const update = posted.filter(item => item.type === "table.updateCellRequested").at(-1)!;
    emit({ type: "table.editRejected", requestId: update.requestId, payload: { kind: "unknown", message: "readback unconfirmed" } }); await flushPromises();
    expect(wrapper.get('[data-testid="edit-rejection-notice"]').text()).toContain("核实");
    await wrapper.get('[data-testid="edit-rejection-reload"]').trigger("click");
    expect(wrapper.find('[data-testid="edit-rejection-notice"]').exists()).toBe(true);
    emit({ type: "table.datasetReady", payload: { table: "orders", columns: [], rows: [], offset: 0, limit: 1, totalRows: 0, mode: "remote", revision: { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 2 } } }); await flushPromises();
    const query = posted.filter(item => item.type === "table.queryRequested").at(-1)!;
    emit({ type: "operation.failed", requestId: query.requestId, payload: { code: "BACKEND_UNAVAILABLE", message: "read failed", operation: "query" } }); await flushPromises();
    expect(useHistoryStore().writeUncertain).toBe(true);
    expect(wrapper.get('[data-testid="edit-rejection-notice"]').text()).toContain("核实");
    ws.selectTable("other"); await flushPromises(); ws.selectTable("orders"); await flushPromises();
    expect(wrapper.get('[data-testid="edit-rejection-notice"]').text()).toContain("核实");
    await wrapper.get('[data-testid="edit-rejection-reload"]').trigger("click");
    emit({ type: "table.datasetReady", payload: { table: "orders", columns: [], rows: [], offset: 0, limit: 1, totalRows: 0, mode: "remote", revision: { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 3 } } }); await flushPromises();
    const confirmed = posted.filter(item => item.type === "table.queryRequested").at(-1)!;
    emit({ type: "table.pageLoaded", requestId: confirmed.requestId, payload: { table: "orders", columns: [], rows: [], offset: 0, limit: 1, totalRows: 0, mode: "remote", revision: { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 3 } } }); await flushPromises();
    expect(useHistoryStore().writeUncertain).toBe(false);
    expect(wrapper.find('[data-testid="edit-rejection-notice"]').exists()).toBe(false);
  });

  it("shows a localized non-blocking recovery path for stale edits", async () => {
    const { bridge, emit, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    const table = useTableStore();
    table.setEditSchema([], {
      databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 1,
    });
    const wrapper = mountView();
    await flushPromises();

    wrapper.findComponent(GridHost).props("onCellEdited")!("row-1", "name", "old", "new", null);
    const update = posted.filter(message => message.type === "table.updateCellRequested").at(-1);
    expect(update?.requestId).toEqual(expect.any(String));
    emit({
      type: "table.editRejected",
      requestId: update?.requestId,
      payload: {
        kind: "edit_conflict",
        message: "The row changed before the edit could be applied.",
        conflictingRowKeys: ["row-1"],
      },
    });
    await flushPromises();

    const notice = wrapper.get('[data-testid="edit-rejection-notice"]');
    expect(notice.text()).toContain("数据已在其他位置更新");
    expect(notice.text()).not.toContain("The row changed");
    expect(useTableStore().error).toBeNull();
    expect(wrapper.find('[data-testid="table-error-overlay"]').exists()).toBe(false);

    const refreshCount = posted.filter((item) => item.type === "table.selected").length;
    await wrapper.get('[data-testid="edit-rejection-reload"]').trigger("click");
    expect(
      posted.filter((item) => item.type === "table.selected"),
    ).toHaveLength(refreshCount + 1);
    expect(wrapper.find('[data-testid="edit-rejection-notice"]').exists()).toBe(false);
  });

  it.each([
    ["failed", "公式重算失败：不能写回"],
    ["cancelled", "公式重算已取消"],
    ["succeeded", "公式重算完成"],
  ] as const)("announces a %s formula backfill once despite duplicate delivery", async (state, message) => {
    const { bridge, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    mountView();
    await flushPromises();
    const terminal = { type: "task.changed", payload: { contractVersion: "2.0", topic: "task.changed",
      eventId: "backfill-terminal", sequence: 12, occurredAt: "2026-07-24T08:30:00Z", taskId: "formula-orders",
      taskType: "formulaBackfill", state, progress: 1, cursor: "100",
      error: state === "failed" ? { code: "write_failed", message: "不能写回", retryable: false, details: {} } : null } };
    emit(terminal);
    await flushPromises();
    emit(terminal);
    await flushPromises();
    const notifications = Array.from(document.querySelectorAll(".n-message__content"))
      .map(item => item.textContent.trim())
      .filter(text => text.includes(message));
    expect(notifications).toEqual([message]);
  });

  it("shows authoritative formula backfill progress from task.changed", async () => {
    const { bridge, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    const wrapper = mountView();
    await flushPromises();

    emit({
      type: "task.changed",
      payload: {
        contractVersion: "2.0",
        topic: "task.changed",
        eventId: "backfill-42",
        sequence: 42,
        occurredAt: "2026-07-24T08:30:00Z",
        taskId: "formula-orders",
        taskType: "formulaBackfill",
        state: "running",
        progress: 0.64,
        cursor: "6400",
        error: null,
      },
    });
    await flushPromises();

    const status = wrapper.get('[data-testid="realtime-task-progress"]');
    expect(status.text()).toContain("64%");
    expect(status.get('[role="progressbar"]').attributes("aria-valuenow")).toBe("64");
  });

  it("receives the first cold recovery only after a held first-open reply installs business subscriptions", async () => {
    let connections = 0;
    const { bridge, emit, posted } = makeRecordingBridge((message) => {
      if (message.type !== "app.ready"
        || (message.payload as { phase?: string }).phase !== "business") return;
      connections += 1;
      emit({ type: "realtime.recovered", payload: {
        contractVersion: "2.0", topic: "realtime.recovered",
        activeFormulaTasks: [{ taskId: "first-cold-task", state: "running", progress: 0.5,
          cursor: "0.5", error: null }], terminalNotifications: [],
      } });
    });
    setHostBridgeForTesting(bridge);
    const { session } = configureWorkspaceEpochPair(false);
    session.setWorkspaces(session.workspaces.map((entry, index) => ({
      ...entry, lastOpenedAt: index === 0 ? "2026-09-03T00:00:00Z" : null,
    })));
    useUiStore().setWorkspaceStartupPolicy("lastWorkspace");
    const reply = deferred<void>();
    const request = vi.fn(async () => {
      const opened = {
        contractVersion: "2.0" as const, workspaceId: session.workspaces[0]!.workspaceId,
        sessionEpoch: 1, state: "openedWritable" as const, openMode: "writable" as const,
        writable: true, provisional: false, phase: "idle" as const, errorCode: null,
      };
      session.applySession(opened);
      await reply.promise;
      return opened;
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    bridge.notify("app.ready", {}); // Legacy shell readiness is not business readiness.
    mountView();
    await flushPromises();
    expect(request).toHaveBeenCalledOnce();
    expect(session.hasOpenWorkspace).toBe(true);
    expect(connections).toBe(0);
    expect(useRealtimeStore().activeFormulaBackfill).toBeNull();
    reply.resolve();
    await flushPromises();
    expect(useRealtimeStore().activeFormulaBackfill?.taskId).toBe("first-cold-task");
    expect(connections).toBe(1);
    expect(posted).toContainEqual(expect.objectContaining({
      type: "app.ready", payload: { phase: "business" },
    }));
  });

  it.each(["draining", "closed"] as const)("does not restart recovery consumers after the workspace is %s", async (state) => {
    const { bridge, emit, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const { session, rotate } = configureWorkspaceEpochPair();
    mountView();
    await flushPromises();
    const recovered = {
      type: "realtime.recovered",
      payload: {
        contractVersion: "2.0", topic: "realtime.recovered",
        activeFormulaTasks: [{ taskId: "late-recovery", state: "running", progress: 0.5,
          cursor: "0.5", error: null }], terminalNotifications: [],
      },
    };
    if (state === "draining") {
      session.applySession({
        contractVersion: "2.0", workspaceId: session.activeWorkspaceId!, sessionEpoch: 1,
        state: "switching", openMode: "writable", writable: false, provisional: false,
        phase: "draining", errorCode: null,
      });
    } else {
      session.closeSession();
    }
    await flushPromises();
    const beforeLateRecovery = posted.length;
    // The host can post while Idle, then WebView delivers after local retirement.
    emit(recovered);
    await flushPromises();
    expect(posted.slice(beforeLateRecovery)).toEqual([]);
    // Reopen recovery can precede its session reply; preserve task delivery.
    expect(useRealtimeStore().activeFormulaBackfill?.taskId).toBe("late-recovery");

    expect(rotate()).toBe(true);
    await flushPromises();
    const beforeCurrentRecovery = posted.length;
    emit(recovered);
    await flushPromises();
    expect(posted.slice(beforeCurrentRecovery).map(message => message.type)).toEqual([]);
    expect(useRealtimeStore().activeFormulaBackfill?.taskId).toBe("late-recovery");
  });

  it("wires recovered realtime through the root consumer before app.ready and starts a correlated table reload", async () => {
    const { bridge, emit, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    mountView();
    await flushPromises();

    expect(posted.some((message) => message.type === "app.ready")).toBe(true);
    emit({
      type: "realtime.recovered",
      payload: {
        contractVersion: "2.0",
        topic: "realtime.recovered",
        activeFormulaTasks: [{
          taskId: "formula-recovered",
          state: "running",
          progress: 0.5,
          cursor: "0.5",
          error: null,
        }],
        terminalNotifications: [],
      },
    });
    await flushPromises();

    expect(useRealtimeStore().activeFormulaBackfill?.taskId).toBe("formula-recovered");
    expect(posted).toContainEqual(expect.objectContaining({
      type: "table.queryRequested",
      payload: expect.objectContaining({ table: "orders" }),
    }));
  });

  it("retires recovery before its post-page Relation read when the current table changes", async () => {
    const { bridge, emit, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened(
      [{ collection: "orders" }, { collection: "customers" }],
      { orders: "Orders", customers: "Customers" },
    );
    workspace.selectTable("orders");
    mountView();
    await flushPromises();
    // Isolate the root recovery call from the pre-existing datasetReady
    // watcher: its context already matches the page that will be delivered.
    const relations = useRelationLookupStore();
    relations.collection = "orders";
    relations.schema = {
      collection: "orders", primaryKey: "id", schemaRevision: "schema_7",
      permissionRevision: "permission_7", capabilityHash: "cap_7", lookupRevision: "lookup_7",
      normalizedRelations: [], columns: [],
    };
    relations.capabilities = {
      contract: "vibetable.relation-capabilities.v1",
      relationReadV1: true, relationEditV1: true, lookupQueryV1: true,
    };
    const beforeOrdersContexts = posted.filter((message) =>
      message.type === "schema.describe"
      && (message.payload as { collection?: string }).collection === "orders",
    ).length;

    emit({
      type: "realtime.recovered",
      payload: {
        contractVersion: "2.0", topic: "realtime.recovered",
        activeFormulaTasks: [], terminalNotifications: [],
      },
    });
    await flushPromises();
    const reload = [...posted].reverse().find((message) => message.type === "table.queryRequested")!;
    const stopSwitch = watch(
      () => useTableStore().datasetReady,
      (ready) => { if (ready) workspace.selectTable("customers"); },
      { flush: "post", once: true },
    );
    emit({
      type: "table.pageLoaded",
      requestId: reload.requestId,
      payload: {
        table: "orders", columns: [], rows: [], offset: 0, limit: 100, totalRows: 0, mode: "remote",
        revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_7", dataRevision: 7 },
      },
    });
    // This post-flush change runs after reloadCurrentQuery has resolved
    // applied, but before the root coordinator resumes its next await.
    await flushPromises();
    stopSwitch();

    expect(posted.filter((message) =>
      message.type === "schema.describe"
      && (message.payload as { collection?: string }).collection === "orders",
    )).toHaveLength(beforeOrdersContexts);
  });

  it("leaves a failed recovery dirty without scheduling an implicit retry", async () => {
    const { bridge, emit, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    mountView();
    await flushPromises();

    emit({
      type: "realtime.recovered",
      payload: { contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [] },
    });
    await flushPromises();
    const reload = [...posted].reverse().find((message) => message.type === "table.queryRequested")!;
    emit({
      type: "operation.failed",
      requestId: reload.requestId,
      payload: { message: "offline", operation: "table.queryRequested" },
    });
    await flushPromises();

    expect(posted.filter((message) => message.type === "table.queryRequested")).toHaveLength(1);
  });

  it("uses a relation draft close as an explicit finite retry trigger for retained recovery dirtiness", async () => {
    const { bridge, emit, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    mountView();
    await flushPromises();
    const relations = useRelationLookupStore();
    relations.openDraft("orders.customer", "order-1", []);

    emit({
      type: "realtime.recovered",
      payload: { contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [] },
    });
    await flushPromises();
    const first = [...posted].reverse().find((message) => message.type === "table.queryRequested")!;
    emit({
      type: "table.pageLoaded",
      requestId: first.requestId,
      payload: {
        table: "orders", columns: [], rows: [], offset: 0, limit: 100, totalRows: 0, mode: "remote",
        revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_7", dataRevision: 7 },
      },
    });
    await flushPromises();
    expect(posted.filter((message) => message.type === "table.queryRequested")).toHaveLength(1);

    relations.closeDraft();
    await flushPromises();
    expect(posted.filter((message) => message.type === "table.queryRequested")).toHaveLength(2);
  });

  it.each(["accepted", "rejected", "draft opened", "labels applied", "labels rejected", "labels keyless"] as const)(
    "keeps recovery state consistent when the Relation context is %s after page reload",
    async (outcome) => {
      const { bridge, emit, posted } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const labelsOnly = outcome.startsWith("labels ");
      const accepted = outcome === "accepted" || outcome === "labels applied";
      const workspace = useWorkspaceStore(testPinia);
      workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
      workspace.selectTable("orders");
      useUiStore(testPinia).navigate("tables");
      const wrapper = mountView();
      await flushPromises();
      const relations = useRelationLookupStore(testPinia);
      // Match the page revision so the ordinary schema watcher cannot stand
      // in for the correlated recovery consumer under test.
      const schema = {
        collection: "orders", primaryKey: "id", schemaRevision: "schema_7",
        permissionRevision: "permission_7", capabilityHash: "cap_7", lookupRevision: "lookup_7",
        normalizedRelations: [], columns: [],
      };
      const capabilities = {
        contract: "vibetable.relation-capabilities.v1" as const,
        relationReadV1: true, relationEditV1: true, lookupQueryV1: true,
      };
      relations.collection = "orders";
      relations.schema = schema;
      relations.capabilities = capabilities;
      await flushPromises();
      posted.length = 0;

      emit({ type: "realtime.recovered", payload: {
        contractVersion: "2.0", topic: "realtime.recovered",
        activeFormulaTasks: [], terminalNotifications: [],
      } });
      await flushPromises();
      const reload = posted.find((message) => message.type === "table.queryRequested")!;
      emit({ type: "table.pageLoaded", requestId: reload.requestId, payload: {
        table: "orders",
        columns: labelsOnly ? [{ name: "customer", title: "Customer", kind: "relation", dataType: "text", editable: true, nullable: true }] : [],
        rows: labelsOnly ? [{ rowKey: "order-1", customer: "customer-1", note: "Draft" }] : [],
        offset: 0, limit: 100, totalRows: labelsOnly ? 1 : 0, mode: "remote",
        revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_7", dataRevision: 7 },
      } });
      await flushPromises();
      const contexts = posted.filter((message) => message.type === "schema.describe");
      expect(contexts).toHaveLength(1);
      const described = contexts[0]!;
      const listed = posted.find((message) => message.type === "lookup.list")!;
      expect(relations.loading).toBe(true);
      if (outcome === "draft opened") {
        relations.openDraft("orders.customer", "order-1", []);
        relations.toggleDraftTarget({ collection: "customers", itemId: "customer-2", label: "Unsaved" });
      }
      if (outcome === "rejected") {
        emit({ type: "operation.failed", requestId: described.requestId, payload: {
          operation: "schema.describe", message: "context unavailable",
        } });
      } else {
        emit({ type: "schema.describe", requestId: described.requestId, payload: {
          contract: "vibetable.schema-describe.v1", collection: "orders",
          requestGeneration: (described.payload as { requestGeneration: number }).requestGeneration,
          schema, capabilities,
        } });
      }
      emit({ type: "lookup.list", requestId: listed.requestId, payload: {
        collection: "orders", definitions: [], lookupRevision: "lookup_7",
      } });
      await flushPromises();
      if (labelsOnly) {
        const queries = posted.filter(message => message.type === "lookup.query");
        expect(queries.length).toBeGreaterThan(0);
        for (const query of queries) {
          expect(query.payload).toMatchObject({ fieldRefs: [], query: { limit: 1 } });
          if (outcome === "labels rejected") {
            emit({ type: "operation.failed", requestId: query.requestId, payload: {
              operation: "lookup.query", message: "labels unavailable",
            } });
          } else {
            emit({ type: "lookup.query", requestId: query.requestId, payload: {
              contract: "vibetable.lookup-query.v1", collection: "orders", requestGeneration: relations.generation,
              schemaRevision: "schema_7", permissionRevision: "permission_7", lookupRevision: "lookup_7",
              columns: [], groups: [], offset: 0, limit: 1, totalRows: 1, filteredRows: 1,
              rows: [{ id: "order-1", note: "Stored", __vibetableRelationLabels: { customer: { "customer-1": "Fresh" } } }, ...(outcome === "labels keyless" ? [{ note: "keyless" }] : [])],
              snapshot: { snapshotId: "snapshot", digest: "digest", databaseId: "pocketbase", table: "orders",
                schemaRevision: "schema_7", dataRevision: 7, normalizedQuery: {} },
            } });
          }
        }
        await flushPromises();
        const row = useTableStore(testPinia).allRows[0];
        expect(row).toMatchObject({ rowKey: "order-1", customer: "customer-1", note: "Draft" });
        expect(row?.__vibetableRelationLabels).toEqual(outcome === "labels applied"
          ? { customer: { "customer-1": "Fresh" } } : undefined);
      }
      expect(relations.loading).toBe(false);
      expect(posted.filter((message) => message.type === "table.queryRequested")).toHaveLength(1);

      if (outcome === "draft opened") {
        expect(relations.draft?.selected).toEqual([
          { collection: "customers", itemId: "customer-2", label: "Unsaved" },
        ]);
        relations.closeDraft();
      } else {
        expect(relations.error).toBe(outcome === "rejected" ? "context unavailable" : null);
        wrapper.findComponent(AppToolbar).vm.$emit("refresh");
      }
      await flushPromises();
      // Successful reconciliation retires the recovery obligation. A failed
      // context or preserved draft needs exactly one explicit correlated retry.
      expect(posted.filter((message) => message.type === "table.queryRequested"))
        .toHaveLength(accepted ? 1 : 2);
      expect(posted.filter((message) => message.type === "table.selected"))
        .toHaveLength(accepted ? 1 : 0);
      wrapper.unmount();
      bridge.stop();
      await flushPromises();
    },
  );
  it("does not label unrelated background tasks as formula backfills", async () => {
    const { bridge, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    const wrapper = mountView();
    await flushPromises();

    emit({
      type: "task.changed",
      payload: {
        contractVersion: "2.0",
        topic: "task.changed",
        eventId: "export-7",
        sequence: 7,
        occurredAt: "2026-07-24T08:30:00Z",
        taskId: "export-orders",
        taskType: "export",
        state: "running",
        progress: 0.3,
        cursor: "3000",
        error: null,
      },
    });
    await flushPromises();

    expect(wrapper.find('[data-testid="realtime-task-progress"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("旧值将在重算完成后刷新");
  });

  it("separates accepted query matches from the whole table and a bounded grid window", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    const wrapper = mountView();
    await flushPromises();
    const store = useTableStore();
    const page = {
      table: "orders", mode: "remote" as const,
      columns: [{ name: "name", title: "名称", dataType: "text" as const, editable: true, nullable: false }],
      rows: [{ rowKey: "B", name: "乙" }], offset: 0, limit: 1, totalRows: 7,
    };
    const summary = () => wrapper.get('[data-testid="table-summary"]').text();
    const queries = () => posted.filter(item => item.type === "table.queryRequested").length;
    const before = queries();
    store.setDatasetReady({ ...page, filteredRows: 1 });
    await flushPromises();
    expect(summary()).toBe("命中 1 行 · 全表 7 行");
    store.appendPage({ ...page, filteredRows: 4 });
    await flushPromises();
    expect(summary()).toBe("命中 4 行 · 全表 7 行");
    store.appendPage({ ...page, filteredRows: 0, rows: [] });
    await flushPromises();
    expect(summary()).toBe("命中 0 行 · 全表 7 行");
    store.appendPage(page);
    await flushPromises();
    expect(summary()).toBe("全表 7 行");
    store.setDatasetReady({ ...page, totalRows: 1, filteredRows: 1 });
    await flushPromises();
    expect(summary()).toBe("1 行");
    expect(queries()).toBe(before);
    store.beginLoad();
    await flushPromises();
    expect(wrapper.find('[data-testid="table-summary"]').exists()).toBe(false);
  });

  it("loads a short cursor window without scrolling and retires the button with the query", async () => {
    const { wrapper, posted, emit, columns } = await mountOrdersForRefresh(false);
    const store = useTableStore();
    const controls = wrapper.getComponent({ name: "ViewQueryControls" });
    const queries = () => posted.filter(item => item.type === "table.queryRequested");
    controls.vm.$emit("keywordChange", "合同");
    await flushPromises();
    const query = queries().at(-1)!.payload as TableQueryRequestedPayload;
    const first = {
      table: "orders", mode: "remote" as const,
      columns, revision: store.revision!,
      rows: [{ rowKey: "A", name: "合同甲" }], offset: 0, limit: 500, totalRows: 2, filteredRows: 2,
      querySnapshot: { snapshotId: "q", digest: "d", table: "orders", databaseId: "pocketbase",
        schemaRevision: "schema_0001", dataRevision: 11, normalizedQuery: { keyword: "合同" } },
      nextCursor: "more", hasMore: true,
    };
    emit({ type: "table.datasetReady", payload: { ...first, windowRequestId: query.windowRequestId } });
    await flushPromises();
    const button = '[data-testid="table-load-more"]';
    const requests = () => posted.filter(item => item.type === "table.cursorRequested");
    const grid = wrapper.getComponent(GridHost);
    expect(wrapper.get(button).text()).toContain("加载更多");
    await wrapper.get(button).trigger("click");
    grid.vm.$emit("windowBoundary");
    await flushPromises();
    expect(requests().map(item => item.payload)).toEqual([
      { cursor: "more", windowRequestId: expect.stringMatching(/\S/) },
    ]);
    const { windowRequestId } = requests()[0]!.payload as { windowRequestId: string };
    emit({ type: "table.windowLoaded", payload: {
      ...first, windowRequestId, rows: [{ rowKey: "B", name: "合同乙" }], nextCursor: null, hasMore: false,
    } });
    await flushPromises();
    expect(store.allRows.map(row => row.rowKey)).toEqual(["A", "B"]);
    expect(wrapper.find(button).exists()).toBe(false);

    store.setDatasetReady(first);
    await flushPromises();
    expect(wrapper.find(button).exists()).toBe(true);
    controls.vm.$emit("keywordChange", "甲");
    await flushPromises();
    expect(queries().at(-1)?.payload).toMatchObject({ query: { keyword: "甲" } });
    expect(wrapper.find(button).exists()).toBe(false);
    grid.vm.$emit("windowBoundary");
    await flushPromises();
    expect(requests()).toHaveLength(1);
  });

  it("returns to the start of a filtered result after earlier rows leave the five-window cache", async () => {
    const { wrapper, posted, emit, columns } = await mountOrdersForRefresh(false);
    const store = useTableStore();
    const reads = () => posted.filter(item => item.type === "table.queryRequested");
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "合同");
    await flushPromises();
    const request = reads().at(-1)!.payload as TableQueryRequestedPayload;
    const first = {
      table: "orders", mode: "remote" as const, columns, revision: store.revision!,
      rows: [{ rowKey: 1, name: "合同一" }, { rowKey: 2, name: "合同二" }],
      offset: 0, limit: 500, totalRows: 23, filteredRows: 7,
      querySnapshot: { snapshotId: "q", digest: "d", table: "orders", databaseId: "pocketbase",
        schemaRevision: "schema_0001", dataRevision: 11, normalizedQuery: { keyword: "合同" } },
      nextCursor: "3", hasMore: true,
    };
    emit({ type: "table.datasetReady", payload: { ...first, windowRequestId: request.windowRequestId } });
    await flushPromises();
    const start = '[data-testid="table-first-window"]';
    for (let rowKey = 3; rowKey <= 7; rowKey++) {
      expect(wrapper.find(start).exists()).toBe(false);
      await wrapper.get('[data-testid="table-load-more"]').trigger("click");
      const cursor = posted.filter(item => item.type === "table.cursorRequested").at(-1)!;
      expect(cursor.payload).toMatchObject({ cursor: String(rowKey) });
      const { windowRequestId } = cursor.payload as { windowRequestId: string };
      emit({ type: "table.windowLoaded", payload: {
        ...first, windowRequestId, rows: [{ rowKey, name: "合同" + rowKey }],
        nextCursor: rowKey < 7 ? String(rowKey + 1) : null, hasMore: rowKey < 7,
      } });
      await flushPromises();
    }
    expect(store.allRows.map(row => row.rowKey)).toEqual([3, 4, 5, 6, 7]);
    expect(wrapper.get(start).text()).toContain("前 2 行未显示");
    expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 7 行 · 全表 23 行");
    const history = useHistoryStore();
    history.push({ id: "seed", kind: "updateCell", label: "seed", timestamp: 0,
      undo: async () => {}, redo: async () => {} });
    await wrapper.get(start).trigger("click");
    await flushPromises();
    const restart = reads().at(-1)!;
    expect(restart.requestId).toBeTruthy();
    expect(restart.payload).toMatchObject({ table: "orders", query: { keyword: "合同", offset: 0 } });
    emit({ type: "table.pageLoaded", requestId: restart.requestId, payload: {
      ...first, editSchema: { table: "orders", schemaRevision: "schema_0001", columns: [] },
    } });
    await flushPromises();
    expect(store.allRows).toEqual(first.rows);
    expect(wrapper.find(start).exists()).toBe(false);
    expect(wrapper.find('[data-testid="table-load-more"]').exists()).toBe(true);
    expect(history.canUndo).toBe(true);
  });

  it("opens the applied table predicate without selecting a row and returns without changing it", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "交接表" });
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    const wrapper = mountView();
    await flushPromises();
    const store = useTableStore();
    const view = useViewQueryStore();
    const page = {
      table: "orders", mode: "remote" as const,
      columns: [{ name: "owner", title: "经办人", dataType: "text" as const, editable: true, nullable: false }],
      rows: [], offset: 0, limit: 500, totalRows: 701, filteredRows: 0,
      querySnapshot: { snapshotId: "q", digest: "d", table: "orders", databaseId: "db",
        schemaRevision: "s", dataRevision: 7, normalizedQuery: { keyword: "旧" } },
    };
    store.setDatasetReady(page);
    await flushPromises();
    const open = () => wrapper.get('[data-testid="table-result-files"]');
    view.search = "项目";
    view.filters = [{ field: "owner", operator: "eq", value: "陈工" }];
    await flushPromises();
    expect(open().attributes("disabled")).toBeDefined();
    store.setDatasetReady({ ...page, querySnapshot: { ...page.querySnapshot, normalizedQuery: {
      keyword: "项目", filters: [{ ...view.filters[0], logic: "AND", groupLogic: "AND" }],
    } } });
    await flushPromises();
    expect(open().attributes("disabled")).toBeUndefined();
    const applied = view.toQuery();
    const reads = () => posted.filter(item => item.type === "table.queryRequested").length;
    const initialReads = reads();
    await open().trigger("click");
    await flushPromises();
    const lists = posted.filter(item => item.type === "document.listRequested");
    expect(lists).toHaveLength(1);
    expect(lists[0]?.payload).toMatchObject({ query: { recordScope: {
      tableId: "orders", keyword: "项目", filters: applied.filters,
    } } });
    expect(wrapper.get('[data-testid="file-record-source"]').text()).toContain("交接表");
    await wrapper.get('[data-testid="file-record-return"]').trigger("click");
    await flushPromises();
    expect(useUiStore().activeView).toBe("tables");
    expect(view.toQuery()).toEqual(applied);
    expect(reads()).toBe(initialReads);
    expect(store.pages[0]!.filteredRows).toBe(0);
    useUiStore().navigate("files");
    await flushPromises();
    expect(wrapper.find('[data-testid="file-record-source"]').exists()).toBe(false);
    expect(posted.filter(item => item.type === "document.listRequested").at(-1)?.payload).not.toHaveProperty("query.recordScope");
  });

  it("waits for the visible ID fields if the filtered source table reloads after its file summary", async () => {
    const { wrapper, posted } = await mountOrdersForRefresh(false);
    useWorkspaceSessionStore().configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    const table = useTableStore();
    const query = useViewQueryStore();
    const columns: ColumnSchema[] = [
      { name: "name", fieldId: "number", kind: "scalar", title: "合同编号", dataType: "text", editable: true, nullable: true },
    ];
    query.search = "东区";
    query.visibleFields = ["name"];
    const page = {
      table: "orders", mode: "remote" as const, offset: 0, limit: 100, totalRows: 5, filteredRows: 4,
      columns, rows: [{ rowKey: "A", name: "东区-001" }],
      revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 11 },
      querySnapshot: { snapshotId: "q", digest: "d", databaseId: "db", table: "orders",
        schemaRevision: "schema_0001", dataRevision: 11, normalizedQuery: { keyword: "东区" } },
    };
    table.setDatasetReady(page);
    await flushPromises();
    await wrapper.get('[data-testid="table-result-files"]').trigger("click");
    await flushPromises();
    // Realtime data-only reconciliation clears the table schema until the
    // correlated query answers. The refreshed file summary may arrive first.
    table.reset({ preserveEditSchema: true });
    table.beginLoad();
    setFilePageWithMissingRecord("doc-1");
    await flushPromises();
    const match = () => wrapper.get('[data-testid="file-record-match"]');
    expect(match().attributes("disabled")).toBeDefined();
    expect(wrapper.get('[data-testid="file-record-gaps"]').attributes("disabled")).toBeDefined();
    expect(document.querySelector('[data-testid="match-problem"]')).toBeNull();
    table.setDatasetReady({ ...page, revision: { ...page.revision, dataRevision: 12 },
      querySnapshot: { ...page.querySnapshot, dataRevision: 12 } });
    await flushPromises();
    expect(match().attributes("disabled")).toBeUndefined();
    expect(wrapper.get('[data-testid="file-record-gaps"]').attributes("disabled")).toBeUndefined();
    const before = posted.filter(item => item.type === "schema.getTable").length;
    await match().trigger("click");
    await flushPromises();
    expect(posted.filter(item => item.type === "schema.getTable")).toHaveLength(before + 1);
    expect(document.querySelector('[data-testid="match-problem"]')).toBeNull();
  });

  it.each(["edit", "relation path", "relation id", "unchanged"])(
    "only reuses a current result window on return from files (%s)", async scenario => {
      const { wrapper, posted, emit, columns } = await mountOrdersForRefresh(false);
      useWorkspaceSessionStore().configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
      const table = useTableStore();
      const query = useViewQueryStore();
      const through = scenario === "relation path";
      const direct = scenario === "relation id";
      const field = through ? "place.name" : direct ? "place" : "name";
      const value = direct ? "north-id" : "北馆";
      query.filters = [{ filters: [{ field, operator: "eq", value }] }];
      const revision = { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 11 };
      const page = {
        table: "orders", mode: "remote" as const, offset: 0, limit: 500, totalRows: 2, filteredRows: 1,
        columns: [...columns, { ...columns[0]!, name: "place", kind: "relation" as const }],
        rows: [{ rowKey: "A", name: "北馆", place: "north-id" }], revision,
        querySnapshot: { snapshotId: "q", digest: "d", databaseId: "db", table: "orders",
          schemaRevision: revision.schemaRevision, dataRevision: 11, normalizedQuery: { filters: query.filters } },
      };
      table.setDatasetReady(page);
      await flushPromises();
      if (scenario === "edit") {
        // The receipt can advance the store before realtime sees that same revision.
        table.applyCellEdit({ rowKey: "A", column: "name", storedValue: "南馆",
          currentRow: {}, revision: { ...revision, dataRevision: 12 } });
      }
      await wrapper.get('[data-testid="table-result-files"]').trigger("click");
      await flushPromises();
      const reads = () => posted.filter(item => item.type === "table.queryRequested");
      const before = reads().length;
      await wrapper.get('[data-testid="file-record-return"]').trigger("click");
      await flushPromises();
      const grid = wrapper.getComponent(GridHost);
      if (direct || scenario === "unchanged") {
        expect(reads()).toHaveLength(before);
        expect(grid.props("suspendRows")).toBe(false);
        return;
      }
      expect(reads()).toHaveLength(before + 1);
      expect(reads().at(-1)?.payload).toMatchObject({ table: "orders", query: query.toQuery() });
      expect(grid.props("suspendRows")).toBe(true);
      expect(wrapper.find('[data-testid="table-summary"]').exists()).toBe(false);
      const { windowRequestId } = reads().at(-1)!.payload as TableQueryRequestedPayload;
      const rows = through ? [{ rowKey: "B", name: "南馆", place: "south-id" }] : [];
      emit({ type: "table.datasetReady", payload: {
        ...page, windowRequestId, rows, filteredRows: rows.length, revision: table.revision!,
        querySnapshot: { ...page.querySnapshot, snapshotId: "new", dataRevision: table.revision!.dataRevision },
      } });
      await flushPromises();
      expect(grid.props("suspendRows")).toBe(false);
      expect(table.allRows).toEqual(rows);
    },
  );

  it("opens the field identified by a column menu and routes history to the clicked cell or row", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    const wrapper = mountView({ realTransitions: true });
    await flushPromises();
    useTableStore().setDatasetReady({
      table: "orders",
      columns: [{ name: "status", fieldId: "fld-status", title: "状态", dataType: "text", editable: true, nullable: true }],
      rows: [{ rowKey: "row-7", status: "draft" }], offset: 0, limit: 100, totalRows: 1, mode: "remote",
    });
    const grid = wrapper.getComponent(GridHost);
    const selectMenu = async (key: string) => {
      await flushPromises();
      const menu = wrapper.findAllComponents(NDropdown).find(
        item => item.props("trigger") === "manual" && item.props("show"),
      )!;
      expect(menu.props("options")).toContainEqual(expect.objectContaining({ key }));
      expect(grid.get(".grid-host").attributes("inert")).toBeDefined();
      menu.vm.$emit("select", key);
      await flushPromises();
      expect(menu.props("show")).toBe(false);
      if (key.startsWith("history:")) {
        expect(grid.get(".grid-host").attributes("inert")).toBeDefined();
      }
    };
    for (const scope of ["cell", "row"] as const) {
      grid.vm.$emit("rowContext", { rowKey: "row-7", field: "status", x: 24, y: 32 });
      await selectMenu(`history:${scope}`);
      expect(posted.filter(item => item.type === "history.queryRequested").at(-1)?.payload)
        .toMatchObject({ collection: "orders", scope, itemId: "row-7" });
      if (scope === "cell") expect(useRevisionHistoryStore().field).toBe("status");
      useRevisionHistoryStore().close();
      await flushPromises();
      expect(document.querySelector(".revision-history-drawer")).not.toBeNull();
      expect(grid.get(".grid-host").attributes("inert")).toBeDefined();
      await vi.waitFor(() => expect(document.querySelector(".revision-history-drawer")).toBeNull());
      expect(grid.get(".grid-host").attributes("inert")).toBeUndefined();
    }
    grid.vm.$emit("columnContext", { field: "status", x: 24, y: 0 });
    await selectMenu("settings");
    expect(posted.filter(item => item.type === "field.settings.describe").at(-1)?.payload)
      .toMatchObject({ tableId: "orders", fieldId: "fld-status" });
  });

  it("closes the controlled grid context menu when Esc requests show=false", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    const wrapper = mountView();
    await flushPromises();

    wrapper.findComponent(GridHost).vm.$emit("rowContext", {
      rowKey: "row-1",
      field: "status",
      x: 20,
      y: 30,
    });
    await flushPromises();
    const dropdown = wrapper.findAllComponents(NDropdown)
      .find((candidate) =>
        candidate.props("trigger") === "manual"
        && candidate.props("show") === true)!;
    expect(dropdown.props("show")).toBe(true);

    dropdown.vm.$emit("update:show", false);
    await flushPromises();
    expect(dropdown.props("show")).toBe(false);
  });

  it("runs export through the renderer-host task bridge", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const table = useTableStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    table.revision = {
      databaseSessionId: "session-1",
      schemaRevision: "schema-1",
      dataRevision: 1,
    };
    const wrapper = mountView();
    await flushPromises();
    posted.length = 0;

    wrapper.findComponent(DataSourceViewBar).vm.$emit("exportData", "xlsx");
    await flushPromises();
    let catalogRequest = posted.at(-2)!;
    expect(catalogRequest.type).toBe("schema.describe");
    emit({
      type: "schema.describe",
      requestId: catalogRequest.requestId,
      payload: {
        contract: "vibetable.schema-describe.v1",
        collection: "orders",
        requestGeneration: (catalogRequest.payload as { requestGeneration: number }).requestGeneration,
        schema: { collection: "orders", schemaRevision: "schema-1", columns: [], normalizedRelations: [] },
        capabilities: {},
      },
    });
    catalogRequest = posted.at(-1)!;
    expect(catalogRequest.type).toBe("lookup.list");
    emit({
      type: "lookup.list",
      requestId: catalogRequest.requestId,
      payload: { collection: "orders", lookupRevision: "lookup-1", definitions: [] },
    });
    await flushPromises();

    (document.body.querySelector('[data-testid="export-lookup-confirm"]') as HTMLElement).click();
    await flushPromises();
    const grantRequest = posted.at(-1)!;
    expect(grantRequest.type).toBe("data.exportTargetRequested");
    expect(grantRequest.payload).toEqual({
      defaultName: "orders-export.xlsx",
      format: "xlsx",
    });
    emit({
      type: "data.exportTargetRequested",
      requestId: grantRequest.requestId,
      payload: { grantId: "grant-export", displayName: "orders-export.xlsx" },
    });
    await flushPromises();

    const taskRequest = posted.at(-1)!;
    expect(taskRequest.type).toBe("task.create");
    expect(taskRequest.payload).toMatchObject({
      kind: "data.export",
      params: { format: "xlsx" },
    });
    emit({
      type: "task.create",
      requestId: taskRequest.requestId,
      payload: {
        taskId: "task-export",
        kind: "data.export",
        state: "succeeded",
        progress: 1,
        message: "done",
        result: {
          grantId: "grant-export",
          rowsWritten: 3,
          outputDisplayName: "orders-export.xlsx",
          format: "xlsx",
          lookupRevision: null,
        },
        error: null,
      },
    });
    await flushPromises();

    expect(posted.map((item) => item.type)).toEqual([
      "schema.describe",
      "lookup.list",
      "data.exportTargetRequested",
      "task.create",
    ]);
    expect(document.body.textContent).toContain("已导出 3 行至 orders-export.xlsx。");
  });

  it("starts import from the retained edit schema during a data-only refresh", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const table = useTableStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    table.setEditSchema([{
      name: "region",
      storageName: "region",
      dataType: "text",
      editable: true,
      nullable: true,
      primaryKey: false,
      editor: { kind: "text" },
      validation: [],
    }], {
      databaseSessionId: "session-1",
      schemaRevision: "schema-1",
      dataRevision: 1,
    });
    table.reset({ preserveEditSchema: true });
    const wrapper = mountView();
    await flushPromises();
    posted.length = 0;

    const viewBar = wrapper.findComponent(DataSourceViewBar);
    expect(viewBar.props("importDisabled")).toBe(false);
    viewBar.vm.$emit("importData");
    await flushPromises();

    expect(posted.filter((item) => item.type === "data.importSourceRequested")).toHaveLength(1);
  });

  it("disables import and export after a table switch clears the schema context", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const table = useTableStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    table.reset();
    const wrapper = mountView();
    await flushPromises();

    expect(wrapper.findComponent(DataSourceViewBar).props("exportDisabled")).toBe(true);
    // 导入入口已随表内视图栏提供；schema 上下文缺失时同样不可用。
    expect(wrapper.findComponent(DataSourceViewBar).props("importDisabled")).toBe(true);
  });

  it("无当前表（新工作区/删除最后一表）空状态保留导入管理入口，有表时不重复", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const ui = useUiStore();
    // 新工作区：没有任何数据表，飞书 .base 导入只需活动工作区且会自建表。
    workspace.setOpened([], {});
    ui.navigate("tables");
    const wrapper = mountView();
    await flushPromises();

    expect(wrapper.findComponent(DataSourceViewBar).exists()).toBe(false);
    await wrapper.get('[data-testid="table-empty-import"]').trigger("click");
    await flushPromises();
    expect(ui.activeView).toBe("imports");
    expect(wrapper.find('[data-testid="import-management"]').exists()).toBe(true);

    // 有表：保留既有表内入口，空状态入口消失（不恢复常驻多余入口）。
    ui.navigate("tables");
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    await flushPromises();
    expect(wrapper.findComponent(DataSourceViewBar).exists()).toBe(true);
    expect(wrapper.find('[data-testid="table-empty-import"]').exists()).toBe(false);

    // 删除最后一表：回到无表空状态，入口恢复可用。
    workspace.setCollections([], {});
    await flushPromises();
    expect(wrapper.find('[data-testid="table-empty"]').exists()).toBe(true);
    await wrapper.get('[data-testid="table-empty-import"]').trigger("click");
    await flushPromises();
    expect(ui.activeView).toBe("imports");
  });

  it("runs a validated import and refreshes the active table", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const table = useTableStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    table.revision = {
      databaseSessionId: "session-1",
      schemaRevision: "schema-1",
      dataRevision: 1,
    };
    // The toolbar import flow lives on the tables view; the preview modal is
    // gated by `visible` and only teleports once that view is active.
    useUiStore().navigate("tables");
    const wrapper = mountView();
    await flushPromises();
    posted.length = 0;

    wrapper.findComponent(DataSourceViewBar).vm.$emit("importData");
    await flushPromises();
    let request = posted.at(-1)!;
    emit({
      type: request.type,
      requestId: request.requestId,
      payload: { grantId: "grant-import", displayName: "orders.csv" },
    });
    await flushPromises();

    request = posted.at(-1)!;
    expect(request.type).toBe("task.create");
    expect(request.payload).toMatchObject({ kind: "data.previewImport" });
    emit({
      type: request.type,
      requestId: request.requestId,
      payload: {
        taskId: "task-preview", kind: "data.previewImport", state: "succeeded",
        progress: { done: 0, total: 0, message: "" }, error: null,
        result: {
        collection: "orders",
        schemaRevision: "schema-1",
        capabilityHash: "cap-1",
        sourceHash: "source-1",
        token: { token: "import-token", expiresAt: 9999999999, consumed: false },
        summary: {
          validRows: 2, errorRows: 0, warningRows: 0, totalRows: 2,
          errorCount: 0, warningCount: 0,
        },
        rows: [{
          sourceRow: 2,
          values: { number: "A-1" },
          diagnostics: [],
          relationResolutions: [],
        }],
        sourceColumns: ["number"],
        unmatchedColumns: [],
        diagnostics: [],
        },
      },
    });
    await flushPromises();

    expect(document.body.querySelector('[data-testid="import-preview-panel"]')).toBeTruthy();
    const describeRequest = posted.at(-1)!;
    expect(describeRequest.type).toBe("schema.describe");
    emit({
      type: "schema.describe",
      requestId: describeRequest.requestId,
      payload: {
        contract: "vibetable.schema-describe.v1",
        collection: "orders",
        requestGeneration: (describeRequest.payload as { requestGeneration: number }).requestGeneration,
        schema: { collection: "orders", schemaRevision: "schema-1", columns: [], normalizedRelations: [] },
        capabilities: {},
      },
    });
    await flushPromises();
    expect(document.body.querySelector('[data-testid="relation-mapping-empty"]')).toBeTruthy();
    (document.body.querySelector('[data-testid="import-confirm"]') as HTMLElement).click();
    await flushPromises();

    request = posted.at(-1)!;
    expect(request.type).toBe("task.create");
    emit({
      type: request.type,
      requestId: request.requestId,
      payload: {
        taskId: "task-import",
        kind: "data.import",
        state: "succeeded",
        progress: 1,
        message: "done",
        result: {
          collection: "orders",
          createdCount: 2,
          updatedCount: 0,
          failedRows: [],
          chunks: [],
          requestIds: [],
        },
        error: null,
      },
    });
    await flushPromises();

    expect(posted.map((item) => item.type)).toEqual(expect.arrayContaining([
      "data.importSourceRequested",
      "task.create",
      "task.create",
    ]));
    expect(document.body.querySelector('[data-testid="import-preview-panel"]')).toBeFalsy();
    expect(document.body.textContent).toContain("已导入 2 行。");
  });

  it("keeps an admitted running import cancellable while viewing it from the management page", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const table = useTableStore();
    const ui = useUiStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    table.revision = {
      databaseSessionId: "session-1",
      schemaRevision: "schema-1",
      dataRevision: 1,
    };
    ui.navigate("tables");
    const wrapper = mountView();
    await flushPromises();
    posted.length = 0;

    // Open the preview through the in-table view bar path (E2E36's flow).
    wrapper.findComponent(DataSourceViewBar).vm.$emit("importData");
    await flushPromises();
    let request = posted.at(-1)!;
    emit({ type: request.type, requestId: request.requestId, payload: { grantId: "grant-import", displayName: "orders.csv" } });
    await flushPromises();
    request = posted.at(-1)!;
    emit({
      type: request.type,
      requestId: request.requestId,
      payload: {
        taskId: "task-preview", kind: "data.previewImport", state: "succeeded",
        progress: { done: 0, total: 0, message: "" }, error: null,
        result: {
        collection: "orders", schemaRevision: "schema-1", capabilityHash: "cap-1", sourceHash: "source-1",
        token: { token: "import-token", expiresAt: 9999999999, consumed: false },
        summary: { validRows: 1, errorRows: 0, warningRows: 1, totalRows: 1, errorCount: 0, warningCount: 1 },
        rows: [], sourceColumns: ["number"], unmatchedColumns: [], diagnostics: [],
        },
      },
    });
    await flushPromises();
    const describeRequest = posted.at(-1)!;
    emit({
      type: "schema.describe",
      requestId: describeRequest.requestId,
      payload: {
        contract: "vibetable.schema-describe.v1",
        collection: "orders",
        requestGeneration: (describeRequest.payload as { requestGeneration: number }).requestGeneration,
        schema: { collection: "orders", schemaRevision: "schema-1", columns: [], normalizedRelations: [] },
        capabilities: {},
      },
    });
    await flushPromises();

    // The modal panel teleports to document.body; display-directive "show"
    // keeps the same element alive while the imports view hides it.
    const panelEl = () => document.body.querySelector<HTMLElement>('[data-testid="import-preview-panel"]');
    const bodyClick = (testId: string) => {
      const el = document.body.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      if (!el) throw new Error(`missing ${testId}`);
      el.click();
    };
    expect(panelEl()).toBeTruthy();
    const previewElement = panelEl()!;
    bodyClick("import-ack");
    await flushPromises();
    // Before admission there is no task to view in the background.
    expect(document.body.querySelector('[data-testid="import-view-task"]')).toBeNull();

    // Confirm: the task is admitted and then paused mid-run (mutation barrier).
    bodyClick("import-confirm");
    await flushPromises();
    request = posted.at(-1)!;
    expect(request.type).toBe("task.create");
    emit({
      type: request.type,
      requestId: request.requestId,
      payload: { taskId: "task-import", kind: "data.import", state: "running", progress: 0, result: null, error: null },
    });
    await vi.advanceTimersByTimeAsync(0);

    bodyClick("import-view-task");
    await flushPromises();

    // The management page opens without the modal shell intercepting it: the
    // panel stays mounted (same session/ack state) but is hidden by the modal.
    expect(ui.activeView).toBe("imports");
    expect(wrapper.find('[data-testid="import-management"]').exists()).toBe(true);
    expect(panelEl()).toBeTruthy();
    expect(panelEl()!.style.display).toBe("none");
    expect(wrapper.get('[data-testid="import-active-task"]').text()).toContain("task-import");
    expect(wrapper.get('[data-testid="import-cancel-active-task"]').attributes("disabled")).toBeUndefined();
    expect(posted.filter((item) => item.type === "task.create" && (item.payload as { kind: string }).kind === "data.import")).toHaveLength(1);

    // Returning to tables restores the SAME preview: still applying, still
    // cancellable, and no second task.create was issued.
    ui.navigate("tables");
    try {
      await flushPromises();
      expect(panelEl()!.style.display).not.toBe("none");
      expect(panelEl()).toBe(previewElement);
      const ack = document.body.querySelector<HTMLElement>('[data-testid="import-ack"]');
      expect(ack?.getAttribute("aria-checked")).toBe("true");
      const confirm = document.body.querySelector<HTMLButtonElement>('[data-testid="import-confirm"]');
      expect(confirm?.hasAttribute("disabled")).toBe(true);
      const cancel = document.body.querySelector<HTMLElement>('[data-testid="import-cancel"]');
      expect(cancel?.hasAttribute("disabled")).toBe(false);
      expect(cancel?.textContent).toContain("取消导入任务");
      expect(posted.filter((item) => item.type === "task.create" && (item.payload as { kind: string }).kind === "data.import")).toHaveLength(1);

      // Settle the paused run so the polling loop retires with real timers off.
      await vi.advanceTimersByTimeAsync(100);
      request = [...posted].reverse().find((item) => item.type === "task.status")!;
      emit({
        type: request.type,
        requestId: request.requestId,
        payload: {
          taskId: "task-import", kind: "data.import", state: "succeeded", progress: 1,
          result: { collection: "orders", createdCount: 1, updatedCount: 0, failedRows: [], chunks: [], requestIds: [] },
          error: null,
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(posted.filter((item) => item.type === "task.create" && (item.payload as { kind: string }).kind === "data.import")).toHaveLength(1);
      expect(document.body.querySelector('[data-testid="import-preview-panel"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens field management from the toolbar and creates a field through its drawer", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened(
      [{ collection: "orders" }, { collection: "contracts" }],
      { orders: "Orders", contracts: "Contracts" },
    );
    workspace.selectTable("orders");
    const wrapper = mountView();
    await flushPromises();

    const trigger = document.body.querySelector('[data-testid="toolbar-field-manager"]') as HTMLElement;
    expect(trigger).toBeTruthy();
    trigger.click();
    await flushPromises();

    expect(wrapper.find('[data-testid="field-management-view"]').exists()).toBe(true);
    expect(posted.some(item => item.type === "field.settings.describe")).toBe(false);
    await wrapper.get('[data-testid="field-management-view"] header button').trigger("click");
    await flushPromises();
    expect(document.body.textContent).toContain("字段设置");
    expect(document.body.textContent).toContain("正在读取字段能力与推荐设置");
    expect(posted).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: "field.settings.describe",
        payload: { tableId: "orders" },
      }),
    ]));
  });

  it("retains staged relation targets after a rejected preview and commits the retried selection", async () => {
    const descriptor: NormalizedRelationDescriptor = {
      relationId: "orders.tags", fieldRef: "tags", sourceCollection: "orders", kind: "m2m",
      relatedCollection: "tags", unique: false, nullable: true, onDelete: "nullify", preset: "standard",
      selfRelation: false, managed: true, state: "valid", diagnostics: [],
    };
    const target = { collection: "tags", itemId: "urgent", label: "加急" };
    const column = { name: "tags", title: "标签", fieldId: "orders.tags", kind: "relation" as const,
      relationId: descriptor.relationId, dataType: "text" as const, editable: true, nullable: true };
    const schema = { collection: "orders", primaryKey: "id", columns: [column], normalizedRelations: [descriptor],
      schemaRevision: "s", permissionRevision: "p", capabilityHash: "c", lookupRevision: "l" };
    let allowChange = false;
    const request = vi.fn(async (method: string, payload: { requestGeneration?: number; adds?: unknown[] }) => {
      switch (method) {
        case "schema.describe": return { contract: "vibetable.schema-describe.v1", collection: "orders", requestGeneration: payload.requestGeneration, schema,
          capabilities: { contract: "vibetable.relation-capabilities.v1", relationReadV1: true, relationEditV1: true, lookupQueryV1: true } };
        case "lookup.list": return { collection: "orders", definitions: [], lookupRevision: "l" };
        case "relation.searchTargets": return { items: [target], total: 1 };
        case "relation.previewDelta": return payload.adds?.length && !allowChange
          ? { canApply: false, diagnostics: [{ message: "标签已锁定" }] }
          : { canApply: true, current: [], diagnostics: [] };
        case "relation.applyDelta": return { outcome: "committed", current: [target] };
        default: throw new Error(method);
      }
    });
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(Object.assign(bridge, { request }));
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "订单" });
    workspace.selectTable("orders");
    const table = useTableStore();
    table.appendPage({ table: "orders", columns: [column], rows: [{ rowKey: "row-1", tags: [] }],
      offset: 0, limit: 1, totalRows: 1, mode: "remote" });
    const wrapper = mountView();
    await flushPromises();
    wrapper.getComponent(GridHost).vm.$emit("relationEdit", { rowKey: "row-1", field: "tags", descriptor, value: [] });
    await flushPromises();
    const candidate = document.querySelector<HTMLButtonElement>(".relation-editor__candidate")!;
    candidate.click();
    await flushPromises();
    expect(candidate.getAttribute("aria-pressed")).toBe("true");
    const editor = wrapper.getComponent(RelationEditorPanel);
    editor.vm.$emit("apply");
    await flushPromises();
    expect(editor.props("error")).toBe("标签已锁定");
    expect(table.allRows[0]?.tags).toEqual([]);
    expect(request.mock.calls.map(([method]) => method)).not.toContain("relation.applyDelta");
    allowChange = true;
    editor.vm.$emit("apply");
    await flushPromises();
    const previews = request.mock.calls.filter(([method]) => method === "relation.previewDelta");
    expect(request).toHaveBeenCalledWith("relation.applyDelta", previews.at(-1)![1]);
    expect(table.allRows[0]?.tags).toEqual([target]);
    expect(wrapper.findComponent(RelationEditorPanel).exists()).toBe(false);
  });

  it("creates a visual relation target and applies it as one target object", async () => {
    const descriptor: NormalizedRelationDescriptor = {
      relationId: "orders.contract", fieldRef: "contract", sourceCollection: "orders", kind: "m2o",
      relatedCollection: "contracts", unique: false, nullable: true,
      onDelete: "nullify", preset: "standard", selfRelation: false, managed: true, state: "valid",
      diagnostics: [],
    };
    const target: RelationTargetRef = {
      collection: "contracts", itemId: "contract-7", label: "CT-0007",
    };
    const request = vi.fn(async (method: string, payload: unknown) => {
      if (method === "schema.describe") {
        return {
          contract: "vibetable.schema-describe.v1",
          collection: "orders",
          requestGeneration: (payload as { requestGeneration: number }).requestGeneration,
          schema: {
            collection: "orders", primaryKey: "id",
            columns: [{
              name: "contract", title: "Contract", fieldId: "orders.contract", kind: "relation",
              relationId: "orders.contract", dataType: "text", editable: true, nullable: true,
            }],
            normalizedRelations: [descriptor], schemaRevision: "schema-1",
            permissionRevision: "permission-1", capabilityHash: "capability-1", lookupRevision: "lookup-1",
          },
          capabilities: {
            contract: "vibetable.relation-capabilities.v1",
            relationReadV1: true, relationEditV1: true, lookupQueryV1: true,
          },
        };
      }
      if (method === "lookup.list") {
        return { collection: "orders", definitions: [], lookupRevision: "lookup-1" };
      }
      if (method === "relation.searchTargets") return { items: [target], total: 1 };
      if (method === "relation.createTarget") {
        return { outcome: "committed", target, requestId: "create-1" };
      }
      if (method === "relation.updateSingle") {
        return { outcome: "committed", current: target, schemaRevision: "schema-1", requestId: "update-1" };
      }
      throw new Error(`unexpected request: ${method}`);
    });
    setHostBridgeForTesting({
      request,
      on: vi.fn(() => vi.fn()),
      notify: vi.fn(),
      notifyWithAdditionalObjects: vi.fn(() => false),
      start: vi.fn(),
      stop: vi.fn(),
    } as unknown as HostBridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    const table = useTableStore();
    table.appendPage({
      table: "orders",
      columns: [{
        name: "contract", title: "Contract", fieldId: "orders.contract", kind: "relation",
        relationId: "orders.contract", dataType: "text", editable: true, nullable: true,
      }],
      rows: [{ rowKey: "order-1", contract: null }], offset: 0, limit: 1, totalRows: 1, mode: "remote",
    });
    const wrapper = mountView();
    await flushPromises();

    wrapper.findComponent(GridHost).vm.$emit("relationEdit", {
      rowKey: "order-1", field: "contract", descriptor, value: null,
    });
    await flushPromises();
    const editor = wrapper.findComponent(RelationEditorPanel);
    expect(editor.exists()).toBe(true);
    editor.vm.$emit("create", "CT-0007");
    await flushPromises();

    expect(table.allRows[0]?.contract).toEqual(target);
    expect(Array.isArray(table.allRows[0]?.contract)).toBe(false);
    expect(request).toHaveBeenCalledWith("relation.createTarget", expect.objectContaining({
      relationId: "orders.contract", label: "CT-0007",
    }));
    wrapper.unmount();
  });

  it.each([false, true])("refreshes two label windows without replacing source values or drafts (Lookup definitions: %s)", async hasLookup => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore(testPinia);
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    useUiStore(testPinia).navigate("tables");
    const wrapper = mountView();
    await flushPromises();
    const relations = useRelationLookupStore(testPinia);
    const described = posted.find(message => message.type === "schema.describe")!;
    const listed = posted.find(message => message.type === "lookup.list")!;
    expect(described).toBeDefined();
    expect(listed).toBeDefined();
    const schema = {
      collection: "orders", primaryKey: "id", columns: [],
      schemaRevision: "s", permissionRevision: "p", capabilityHash: "c", lookupRevision: "l",
      normalizedRelations: [{
        relationId: "orders.contract", fieldRef: "contract", sourceCollection: "orders", relatedCollection: "contracts", kind: "m2o",
        unique: false, nullable: true, onDelete: "nullify", preset: "standard", selfRelation: false, managed: true, state: "valid", diagnostics: [],
      }],
    };
    schema.normalizedRelations.push({ ...schema.normalizedRelations[0]!, relationId: "orders.contractCode", fieldRef: "contractCode" });
    emit({ type: "schema.describe", requestId: described.requestId, payload: {
      contract: "vibetable.schema-describe.v1", collection: "orders",
      requestGeneration: (described.payload as { requestGeneration: number }).requestGeneration,
      schema,
      capabilities: { contract: "vibetable.relation-capabilities.v1", relationReadV1: true, relationEditV1: true, lookupQueryV1: true },
    } });
    emit({ type: "lookup.list", requestId: listed.requestId, payload: { collection: "orders", definitions: [], lookupRevision: "l" } });
    await flushPromises();
    expect(relations.loading).toBe(false);
    expect(relations.schema?.collection).toBe("orders");
    const table = useTableStore(testPinia);
    table.setDatasetReady({
      table: "orders", columns: [{ name: "contract", title: "Contract", kind: "relation", relationId: "orders.contract", dataType: "text", editable: true, nullable: true },
        { name: "contractCode", title: "Code", kind: "relation", relationId: "orders.contractCode", dataType: "text", editable: true, nullable: true }],
      rows: [{ rowKey: "order-1", contract: "target-1", note: "Draft", __vibetableRelationLabels: { contract: { "target-1": "Old" } } }],
      offset: 0, limit: 100, totalRows: 1, mode: "remote",
      revision: { databaseSessionId: "pocketbase", schemaRevision: "s", dataRevision: 7 },
      querySnapshot: { snapshotId: "loaded", digest: "loaded", databaseId: "db", table: "orders", schemaRevision: "s", dataRevision: 7, normalizedQuery: {} },
    });
    await flushPromises();
    const firstWindow = table.pages[0]!;
    expect(table.appendWindow({ ...firstWindow, offset: 100, rows: [{
      rowKey: "order-2", contract: "target-1", contractCode: "target-1", note: "Second draft",
      __vibetableRelationLabels: { contract: { "target-1": { value: "旧名", source: "display" } }, contractCode: { "target-1": { value: 1982, source: "display" } } },
    }] })).toBe(true);
    relations.openDraft("orders.contract", "order-1", []);
    relations.toggleDraftTarget({ collection: "contracts", itemId: "target-2", label: "Unsaved" });
    if (hasLookup) relations.lookups = [{
      lookupId: "orders.amount", collection: "orders", fieldKey: "amount", displayName: "Amount",
      path: [{ relationId: "orders.contract" }], source: { kind: "target_field", fieldRef: "contracts.amount" },
      outputType: "decimal", revision: 1, state: "valid", diagnostics: [], dependencies: [],
    }];
    posted.length = 0;
    const changed = {
      contractVersion: "2.0", topic: "data.changed", eventId: "target-label", sequence: 1,
      occurredAt: "2026-09-09T01:00:00Z", schemaRevision: "target-schema", dataRevision: "data_0008",
      changeSetId: "chg-label", tableId: "contracts", recordIds: ["target-1"], operation: "update",
    };
    emit({ type: "data.changed", payload: changed });
    await flushPromises();
    const displaySchema = posted.find(message => message.type === "schema.describe")!;
    expect(displaySchema.payload).toMatchObject({ collection: "orders" });
    emit({ type: "schema.describe", requestId: displaySchema.requestId, payload: {
      contract: "vibetable.schema-describe.v1", collection: "orders",
      requestGeneration: relations.generation, schema,
    } });
    await flushPromises();
    const request = posted.find(message => message.type === "lookup.query");
    expect(request).toBeDefined();
    expect(request!.payload).toMatchObject({ fieldRefs: [], query: { filters: [{ field: "id", operator: "in", value: ["order-1", "order-2"] }], limit: 2 } });
    emit({ type: "lookup.query", requestId: request!.requestId, payload: {
      contract: "vibetable.lookup-query.v1", collection: "orders", requestGeneration: relations.generation,
      schemaRevision: "s", permissionRevision: "p", lookupRevision: "l", columns: [], groups: [],
      rows: [
        { id: "order-1", contract: "target-1", note: "Stored", __vibetableRelationLabels: { contract: { "target-1": { value: "城轨一期", source: "display" } }, contractCode: { "target-1": { value: 1982, source: "display" } } } },
        { id: "order-2", contract: "target-1", contractCode: "target-1", note: "Stored second", __vibetableRelationLabels: { contract: { "target-1": { value: "城轨一期", source: "display" } }, contractCode: { "target-1": { value: 1982, source: "display" } } } },
      ],
      offset: 0, limit: 1, totalRows: 1, filteredRows: 1,
      snapshot: { snapshotId: "snapshot", digest: "digest", databaseId: "db", table: "orders", schemaRevision: "s", dataRevision: 7, normalizedQuery: {} },
    } });
    await flushPromises();
    expect(table.allRows[0]).toEqual({ rowKey: "order-1", contract: "target-1", note: "Draft", __vibetableRelationLabels: { contract: { "target-1": { value: "城轨一期", source: "display" } }, contractCode: { "target-1": { value: 1982, source: "display" } } } });
    expect(table.allRows[1]?.note).toBe("Second draft");
    expect(table.allRows[1]?.__vibetableRelationLabels).toEqual(table.allRows[0]?.__vibetableRelationLabels);
    expect(table.pages).toHaveLength(2);
    expect(table.revision?.dataRevision).toBe(7);
    expect(table.pages[0]?.limit).toBe(100);
    expect(relations.draft?.selected).toEqual([{ collection: "contracts", itemId: "target-2", label: "Unsaved" }]);
    expect(posted.some(message => ["table.selected", "table.queryRequested"].includes(message.type))).toBe(false);
    posted.length = 0;
    emit({ type: "data.changed", payload: { ...changed, eventId: "source-write", tableId: "orders", schemaRevision: "s" } });
    await flushPromises();
    expect(posted.some(message => message.type === "lookup.query")).toBe(false);
    wrapper.unmount();
    bridge.stop();
    await flushPromises();
  });
  it("ignores a nested relation search response from a previously closed editor", async () => {
    const mainRelation = (field: string, targetCollection: string): NormalizedRelationDescriptor => ({
      relationId: `orders.${field}`, fieldRef: field, sourceCollection: "orders", kind: "m2o",
      relatedCollection: targetCollection, unique: false, nullable: true,
      onDelete: "nullify", preset: "standard", selfRelation: false, managed: true,
      quickCreateEligible: false, state: "valid", diagnostics: [],
    });
    const nestedRelation = (collection: string): NormalizedRelationDescriptor => ({
      relationId: `${collection}.region`, fieldRef: "region", sourceCollection: collection,
      kind: "m2o", relatedCollection: "regions", unique: false,
      nullable: false, onDelete: "restrict", preset: "standard", selfRelation: false,
      managed: true, quickCreateEligible: true, state: "valid", diagnostics: [],
    });
    const relationA = mainRelation("customer", "customers");
    const relationB = mainRelation("vendor", "vendors");
    const stale = deferred<{ items: RelationTargetRef[]; total: number }>();
    const current = deferred<{ items: RelationTargetRef[]; total: number }>();
    const productTable = (collection: string) => ({
      contract: "vibetable.product-table.v1",
      tableId: collection,
      displayName: collection,
      primaryDisplayFieldId: "name_id",
      fields: [
        {
          fieldId: "name_id", physicalName: "name", displayName: "名称",
          kind: "scalar", dataType: "shortText", storageType: "text",
          nullable: false, defaultValue: null, constraints: [],
          editor: { kind: "text", config: {} }, readOnly: false,
          formula: null, relation: null, lookup: null, attachmentPolicy: null,
        },
        {
          fieldId: "region_id", physicalName: "region", displayName: "区域",
          kind: "relation", dataType: "relation", storageType: "relation",
          nullable: false, defaultValue: null, constraints: [],
          editor: { kind: "relation", config: {} }, readOnly: false,
          formula: null, relation: {}, lookup: null, attachmentPolicy: null,
        },
      ],
    });
    const request = vi.fn(async (method: string, payload: unknown) => {
      const params = payload as Record<string, unknown>;
      if (method === "schema.getTable") return productTable(String(params.tableId));
      if (method === "schema.describe") {
        const collection = String(params.collection);
        const relations = collection === "orders"
          ? [relationA, relationB]
          : [nestedRelation(collection)];
        return {
          contract: "vibetable.schema-describe.v1", collection,
          requestGeneration: params.requestGeneration,
          schema: {
            collection, primaryKey: "id", primaryDisplayFieldId: "name_id", columns: [],
            normalizedRelations: relations, schemaRevision: `schema-${collection}`,
            permissionRevision: "permission-1", capabilityHash: "capability-1",
            lookupRevision: "lookup-1",
          },
          capabilities: {
            contract: "vibetable.relation-capabilities.v1",
            relationReadV1: true, relationEditV1: true, lookupQueryV1: true,
          },
        };
      }
      if (method === "lookup.list") {
        return { collection: String(params.collection), definitions: [], lookupRevision: "lookup-1" };
      }
      if (method === "relation.searchTargets") {
        if (params.query === "旧区域") return stale.promise;
        if (params.query === "新区域") return current.promise;
        return { items: [], total: 0 };
      }
      throw new Error(`unexpected request: ${method}`);
    });
    setHostBridgeForTesting({
      request,
      on: vi.fn(() => vi.fn()),
      notify: vi.fn(),
      notifyWithAdditionalObjects: vi.fn(() => false),
      start: vi.fn(),
      stop: vi.fn(),
    } as unknown as HostBridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    const table = useTableStore();
    table.appendPage({
      table: "orders",
      columns: [
        { name: "customer", title: "客户", fieldId: "customer_id", kind: "relation",
          relationId: relationA.relationId, dataType: "text", editable: true, nullable: true },
        { name: "vendor", title: "供应商", fieldId: "vendor_id", kind: "relation",
          relationId: relationB.relationId, dataType: "text", editable: true, nullable: true },
      ],
      rows: [{ rowKey: "order-1", customer: null, vendor: null }],
      offset: 0, limit: 1, totalRows: 1, mode: "remote",
    });
    const wrapper = mountView();
    await flushPromises();

    wrapper.findComponent(GridHost).vm.$emit("relationEdit", {
      rowKey: "order-1", field: "customer", descriptor: relationA, value: null,
    });
    await flushPromises();
    let editor = wrapper.findComponent(RelationEditorPanel);
    editor.vm.$emit("searchCreateRelation", "region", "旧区域");
    await flushPromises();
    editor.vm.$emit("close");
    await flushPromises();

    wrapper.findComponent(GridHost).vm.$emit("relationEdit", {
      rowKey: "order-1", field: "vendor", descriptor: relationB, value: null,
    });
    await flushPromises();
    editor = wrapper.findComponent(RelationEditorPanel);
    editor.vm.$emit("searchCreateRelation", "region", "新区域");
    current.resolve({
      items: [{ collection: "regions", itemId: "same-id", label: "新区域" }],
      total: 1,
    });
    await flushPromises();
    expect(editor.props("targetRelationOptions")).toEqual({
      region: [{ collection: "regions", itemId: "same-id", label: "新区域" }],
    });

    stale.resolve({
      items: [{ collection: "regions", itemId: "same-id", label: "旧区域" }],
      total: 1,
    });
    await flushPromises();
    expect(editor.props("targetRelationOptions")).toEqual({
      region: [{ collection: "regions", itemId: "same-id", label: "新区域" }],
    });
  });

  it("defers cold recovery until the saved presentation query is queued", async () => {
    configureWorkspaceEpochPair();
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    enableGridPresentation();
    useUiStore().navigate("tables");
    mountView();
    await flushPromises();
    workspace.selectTable("orders");
    useTableStore().schema = [{ name: "status", title: "Status", dataType: "text", editable: false, nullable: true }];
    await flushPromises();
    const presets = [...posted].reverse().find(item => item.type === "preset.list")!;
    const layout = [...posted].reverse().find(item => item.type === "gridState.get")!;
    expect(presets).toBeDefined();
    expect(layout).toBeDefined();
    emit({ type: "realtime.recovered", payload: {
      contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
    } });
    await flushPromises();
    expect(posted.filter(item => item.type === "table.queryRequested")).toHaveLength(0);
    useTableStore().appendPage({
      table: "orders", columns: useTableStore().schema!, rows: [], offset: 0, limit: 100,
      totalRows: 0, mode: "remote",
      revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_7", dataRevision: 7 },
    });
    await flushPromises();
    emit({ type: "preset.list", requestId: presets.requestId, payload: { collection: "orders", presets: [] } });
    emit({ type: "gridState.get", requestId: layout.requestId, payload: {
      state: { keyword: "preserved", filters: [{ field: "status", operator: "eq", value: "signed" }] },
      revision: "layout-1", conflict: false,
    } });
    await flushPromises();
    const queries = posted.filter(item => item.type === "table.queryRequested");
    expect(queries).toHaveLength(2);
    expect(queries[0]!.requestId).toBeUndefined();
    expect(queries[1]!.requestId).toBeTruthy();
    expect(queries[0]!.payload).toEqual({
      ...queries[1]!.payload as TableQueryRequestedPayload, windowRequestId: expect.stringMatching(/\S/),
    });
    expect(queries[1]!.payload).toMatchObject({ table: "orders", query: {
      filters: [{ field: "status", operator: "eq", value: "signed" }],
    } });
    expect(JSON.stringify(queries[1]!.payload)).toContain("preserved");
    const contextsBefore = posted.filter(item => item.type === "schema.describe").length;
    emit({ type: "table.pageLoaded", requestId: queries[1]!.requestId, payload: {
      table: "orders", columns: useTableStore().schema!, rows: [], offset: 0, limit: 100,
      totalRows: 0, mode: "remote",
      revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_7", dataRevision: 7 },
    } });
    await flushPromises();
    expect(posted.filter(item => item.type === "schema.describe").length).toBeGreaterThan(contextsBefore);
  });

  it("routes grid sort/filter/group intent to the standard full-dataset table query", async () => {
    configureWorkspaceEpochPair();
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    const wrapper = mountView();
    await flushPromises();
    workspace.selectTable("orders");
    useTableStore().schema = ["status", "contract_price", "customer"].map(name => ({ name, title: name, dataType: "text", editable: false, nullable: true }));
    await flushPromises();
    const presetRequest = [...posted].reverse().find(item => item.type === "preset.list")!;
    const layoutRequest = [...posted].reverse().find(item => item.type === "gridState.get")!;
    emit({ type: "preset.list", requestId: presetRequest.requestId, payload: { collection: "orders", presets: [] } });
    emit({ type: "gridState.get", requestId: layoutRequest.requestId, payload: { state: {}, revision: "layout-1", conflict: false } });
    await flushPromises();
    posted.length = 0;

    wrapper.findComponent(GridHost).vm.$emit("viewQueryChange", {
      headerFilters: [{ field: "status", operator: "eq", value: "signed", logic: "AND" }],
      sorts: [{ field: "contract_price", direction: "desc", nullsLast: true }],
      groups: [{ field: "customer", direction: "asc", bucket: "value" }],
    });
    await flushPromises();

    expect(posted).toContainEqual({
      type: "table.queryRequested",
      payload: {
        table: "orders",
        windowRequestId: expect.stringMatching(/\S/),
        query: {
          filters: [{ field: "status", operator: "eq", value: "signed", logic: "AND" }],
          sorts: [{ field: "contract_price", direction: "desc", nullsLast: true }],
          groups: [{ field: "customer", direction: "asc", bucket: "value" }],
          offset: 0,
          limit: 500,
          groupOffset: 0,
          groupLimit: 100,
        },
      },
    });
  });

  it("collapses grouped rows and requests the next authoritative group page", async () => {
    configureWorkspaceEpochPair();
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    const wrapper = mountView();
    await flushPromises();
    const table = useTableStore();
    table.schema = ["region", "status"].map(name => ({
      name, title: name, dataType: "text", editable: false, nullable: true,
    }));
    await flushPromises();
    const presets = posted.filter(item => item.type === "preset.list").at(-1)!;
    const layout = posted.filter(item => item.type === "gridState.get").at(-1)!;
    emit({ type: "preset.list", requestId: presets.requestId, payload: { collection: "orders", presets: [] } });
    emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: {}, revision: "layout-1", conflict: false } });
    await flushPromises();
    const controls = wrapper.getComponent({ name: "ViewQueryControls" });
    controls.vm.$emit("change", { filters: [], summaries: [], visibleFields: ["region", "status"], groups: ["region", "status"].map(field => ({ field, direction: "asc", bucket: "value" })) });
    await flushPromises();
    const first = posted.filter(item => item.type === "table.queryRequested").at(-1)!.payload as TableQueryRequestedPayload;
    expect(first.windowRequestId).toBeTruthy();
    emit({ type: "table.datasetReady", payload: {
      table: "orders", columns: table.schema, offset: 0, limit: 500, mode: "remote", totalRows: 5, filteredRows: 5,
      windowRequestId: first.windowRequestId,
      rows: Array.from({ length: 5 }, (_, id) => ({ rowKey: id, region: "华北", status: id < 2 ? "草稿" : "已完成" })),
      groupRows: [
        { key: ["华北", "草稿"], count: 2, summaries: [] },
        { key: ["华北", "已完成"], count: 3, summaries: [] },
      ],
      hasMoreGroups: true,
    } });
    await flushPromises();
    const toggle = wrapper.get(".group-toggle");
    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    await wrapper.get('[data-testid="view-group-more"]').trigger("click");
    await flushPromises();
    const queries = posted.filter(item => item.type === "table.queryRequested");
    expect(queries.at(-1)?.payload).toMatchObject({ table: "orders", query: { groupOffset: 2 } });
  });

  it("opens whole-table history from the toolbar when there is no row or cell selection", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    useWorkspaceStore().selectTable("orders");
    const revisions = useRevisionHistoryStore(testPinia);
    const wrapper = mountView();
    await flushPromises();

    wrapper.findComponent(AppToolbar).vm.$emit("openHistory");
    await flushPromises();

    const request = posted.find((item) => item.type === "history.queryRequested");
    expect(request?.payload).toMatchObject({ collection: "orders", scope: "table", limit: 50, offset: 0 });
    expect(revisions.panelOpen).toBe(true);
  });

  it("uses the exact single-cell selection for the toolbar history scope", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    useWorkspaceStore().selectTable("orders");
    const revisions = useRevisionHistoryStore(testPinia);
    revisions.setSelection({ scope: "cell", itemId: "42", field: "status" });
    const wrapper = mountView();
    await flushPromises();

    wrapper.findComponent(AppToolbar).vm.$emit("openHistory");
    await flushPromises();

    const request = posted.find((item) => item.type === "history.queryRequested");
    expect(request?.payload).toMatchObject({
      collection: "orders",
      scope: "cell",
      itemId: "42",
      field: "status",
    });
  });

  it("falls back to table history when a restored dataset retires the selected field", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    useWorkspaceStore().selectTable("orders");
    useTableStore().appendPage({
      table: "orders",
      columns: [{
        name: "current_status",
        title: "Status",
        dataType: "text",
        editable: true,
        nullable: true,
      }],
      rows: [{ rowKey: "42", current_status: "open" }],
      offset: 0,
      limit: 1,
      totalRows: 1,
      mode: "remote",
    });
    const revisions = useRevisionHistoryStore(testPinia);
    revisions.setSelection({ scope: "cell", itemId: "42", field: "retired_status" });
    const wrapper = mountView();
    await flushPromises();

    wrapper.findComponent(AppToolbar).vm.$emit("openHistory");
    await flushPromises();

    const request = posted.find((item) => item.type === "history.queryRequested");
    expect(request?.payload).toMatchObject({ collection: "orders", scope: "table" });
    expect(revisions.selection).toEqual({ scope: "table" });
  });

  it("refreshes the table and audit timeline after restore without creating a Ctrl+Z entry", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    useWorkspaceStore().selectTable("orders");
    const undo = useHistoryStore();
    const revisions = useRevisionHistoryStore();
    revisions.open({ scope: "row", itemId: "42" });
    mountView();
    await flushPromises();
    posted.length = 0;

    // Correlated restore responses are consumed by the service, which commits
    // the validated result to the store. Exercise the container reaction from
    // that boundary instead of simulating an obsolete broadcast response.
    revisions.completeRestore({
      collection: "orders",
      itemId: "42",
      restoredToRevision: "r1",
      newRevisionId: "r3",
      item: { id: 42, status: "new" },
    });
    await flushPromises();

    expect(posted.some((item) => item.type === "table.selected")).toBe(true);
    expect(posted.some((item) => item.type === "history.queryRequested")).toBe(true);
    expect(undo.canUndo).toBe(false);
  });

  it("wires sidebar select -> tableService.selectTable (table.selected posted)", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "users", metadata: {} }], { users: "Users" });

    mountView();
    await flushPromises();

    const row = document.body.querySelector('[data-testid="sidebar-table-name"]');
    expect(row).toBeTruthy();
    (row as HTMLElement).click();
    await flushPromises();

    expect(workspace.currentTable).toBe("users");
    expect(posted.some((p) => p.type === "table.selected")).toBe(true);
  });

  it("wires the compact toolbar switcher through the same table selection service", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([
      { collection: "orders" },
      { collection: "users" },
    ], { orders: "Orders", users: "Users" });
    workspace.selectTable("orders");

    const wrapper = mountView();
    await flushPromises();
    posted.length = 0;

    wrapper.findComponent(AppToolbar).vm.$emit("selectTable", "users");
    await flushPromises();

    expect(workspace.currentTable).toBe("users");
    expect(posted).toContainEqual({
      type: "table.selected",
      payload: { table: "users", selectionRequestId: expect.any(String) },
      requestId: undefined,
    });
  });

  it("wires sidebar newTable -> admin.openCreate + ui.openCreate", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const ui = useUiStore();
    const admin = useTableAdminStore();

    mountView();
    await flushPromises();

    const btn = document.body.querySelector('[data-testid="sidebar-new-table"]');
    expect(btn).toBeTruthy();
    (btn as HTMLElement).click();
    await flushPromises();

    expect(admin.phase).toBe("creating");
    expect(ui.createModalOpen).toBe(true);
  });

  it.each(["text", "autoNumber"] as const)("routes zero-row and toolbar insertion for %s through the shared mutation", async (dataType) => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const table = useTableStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "Orders" });
    workspace.selectTable("orders");
    table.setEditSchema([{
      name: "name",
      storageName: "name",
      dataType,
      editable: dataType === "text",
      nullable: true,
      primaryKey: false,
      editor: { kind: "text" },
      validation: [],
    }], {
      databaseSessionId: "session-1",
      schemaRevision: "schema-1",
      dataRevision: 1,
    });
    table.setDatasetReady({
      table: "orders",
      columns: [{
        name: "name",
        title: "Name",
        dataType: "text",
        editable: dataType === "text",
        nullable: true,
      }],
      rows: [],
      offset: 0,
      limit: 100,
      totalRows: 0,
      mode: "remote",
      revision: {
        databaseSessionId: "session-1",
        schemaRevision: "schema-1",
        dataRevision: 1,
      },
    });

    const wrapper = mountView();
    await flushPromises();
    const firstRow = wrapper.get('[data-testid="grid-add-first-row"]');
    const toolbar = wrapper.get('[data-testid="toolbar-insert-row"]');
    expect(firstRow.attributes("disabled")).toBeUndefined();
    expect(toolbar.attributes("disabled")).toBeUndefined();
    await firstRow.trigger("click");
    await toolbar.trigger("click");
    expect(table.editSchema?.[0].editable).toBe(dataType === "text");
    expect(posted.filter(message => message.type === "table.insertRowRequested")).toHaveLength(2);

    expect(posted).toContainEqual({
      type: "table.insertRowRequested",
      payload: {
        table: "orders",
        values: {},
        schemaRevision: "schema-1",
      },
      requestId: expect.any(String),
    });
    expect(new Set(posted.filter(message => message.type === "table.insertRowRequested").map(message => message.requestId)).size).toBe(2);
    table.setEditSchema([{ ...table.editSchema![0]!, dataType: "text", editable: false }], table.revision!);
    await flushPromises();
    expect(firstRow.attributes("disabled")).toBeDefined();
    expect(toolbar.attributes("disabled")).toBeDefined();
    table.setEditSchema([{ ...table.editSchema![0]!, dataType: "autoNumber" }], table.revision!);
    workspace.setCollections([{ collection: "orders", metadata: { kind: "view" } }], { orders: "Orders" });
    await flushPromises();
    expect(toolbar.attributes("disabled")).toBeDefined();
    table.revision = null;
    await flushPromises();
    expect(firstRow.attributes("disabled")).toBeDefined();
  });

  it.each([
    ["validation", { kind: "mutation_validation", message: "名称已存在" }, "名称已存在"],
    ["field protection", { kind: "not_writable", code: "mutation.field_protected", message: "field is protected by a plugin" }, "有字段受插件保护，本次更改未保存。"],
  ])("collects required values before insertion and keeps the form after %s rejection", async (_scenario, rejection, message) => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const table = useTableStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "订单" });
    workspace.selectTable("orders");
    const revision = { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 1 };
    table.setEditSchema([{
      name: "name", storageName: "name", dataType: "text", editable: true, nullable: false,
      primaryKey: false, editor: { kind: "text" }, validation: [{ kind: "required" }],
    }, {
      name: "enabled", storageName: "enabled", dataType: "boolean", editable: true, nullable: false,
      primaryKey: false, editor: { kind: "boolean" }, validation: [], hasDefault: true,
    }], revision);
    table.setDatasetReady({ table: "orders", columns: [
      { name: "name", title: "名称", dataType: "text", editable: true, nullable: false },
      { name: "enabled", title: "启用（后端默认 true）", dataType: "boolean", editable: true, nullable: false },
    ], rows: [], offset: 0, limit: 100, totalRows: 0, mode: "remote", revision });
    const wrapper = mountView();
    await flushPromises();
    await wrapper.get('[data-testid="toolbar-insert-row"]').trigger("click");
    expect(posted.filter(message => message.type === "table.insertRowRequested")).toHaveLength(0);
    const dialog = wrapper.findComponent(InsertRowDialog);
    expect(dialog.props("columns").map(column => column.name)).toEqual(["name"]);
    dialog.vm.$emit("submit", { name: "新记录" });
    await flushPromises();
    const request = posted.find(message => message.type === "table.insertRowRequested")!;
    expect(request.payload).toEqual(expect.objectContaining({ values: { name: "新记录" } }));
    emit({ type: "table.editRejected", requestId: request.requestId,
      payload: rejection });
    await flushPromises();
    expect(dialog.props("show")).toBe(true);
    expect(dialog.props("error")).toBe(message);
    expect(table.allRows).toHaveLength(0);
    expect(useHistoryStore().writeUncertain).toBe(false);
    dialog.vm.$emit("submit", { name: "其他记录" });
    await flushPromises();
    const retry = posted.filter(message => message.type === "table.insertRowRequested").at(-1)!;
    emit({ type: "table.rowsInserted", requestId: retry.requestId, payload: {
      rowKey: "new-row", row: { rowKey: "new-row", name: "其他记录" },
      revision: { ...revision, dataRevision: 2 },
    } });
    await flushPromises();
    expect(wrapper.findComponent(InsertRowDialog).exists()).toBe(false);
  });

  it("wires sidebar requestDelete -> ui.openDelete(name)", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const ui = useUiStore();
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "Orders" });

    mountView();
    await flushPromises();

    const delBtn = document.body.querySelector('[data-testid="sidebar-request-delete"]');
    expect(delBtn).toBeTruthy();
    (delBtn as HTMLElement).click();
    await flushPromises();

    expect(ui.deleteModalOpen).toBe(true);
    expect(ui.deleteTarget).toBe("orders");
  });

  it("wires sidebar openAdmin -> tableAdminService.openAdmin (admin.openRequested posted)", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);

    mountView();
    await flushPromises();

    const adminBtn = document.body.querySelector('[data-testid="nav-admin"]');
    expect(adminBtn).toBeTruthy();
    (adminBtn as HTMLElement).click();
    await flushPromises();

    expect(posted.some((p) => p.type === "admin.openRequested")).toBe(true);
  });

  it("keeps delete confirmation visible until the host reports success", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const ui = useUiStore();
    ui.openDelete("orders");

    mountView();
    await flushPromises();

    const confirmBtn = document.body.querySelector('[data-testid="delete-confirm-ok"]');
    expect(confirmBtn).toBeTruthy();
    (confirmBtn as HTMLElement).click();
    await flushPromises();

    // The host was notified; the modal stays visible so an operation.failed
    // message has somewhere to render and the user can retry.
    expect(posted.some((p) => p.type === "tableAdmin.deleteRequested")).toBe(true);
    expect(ui.deleteModalOpen).toBe(true);
  });

  it("wires paste-confirm -> pasteService.apply (table.applyPasteRequested with token + idempotencyKey)", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const paste = usePasteStore();
    const workspace = useWorkspaceStore();
    const ui = useUiStore();

    // Stage the paste flow: a current collection + a previewed plan + open panel.
    workspace.setOpened([{ collection: "users", metadata: {} }], { users: "Users" });
    workspace.selectTable("users");
    paste.setPlan(makePlan("tok-xyz"));
    paste.toggleAck(); // canConfirm requires phase=previewing && acked
    ui.openPastePanel();

    mountView();
    await flushPromises();

    const confirmBtn = document.body.querySelector('[data-testid="paste-confirm"]');
    expect(confirmBtn).toBeTruthy();
    (confirmBtn as HTMLElement).click();
    await flushPromises();

    // Bridge received `table.applyPasteRequested` with collection, the non-empty
    // single-use token from the plan, and a fresh non-empty idempotencyKey.
    const apply = posted.find((p) => p.type === "table.applyPasteRequested");
    expect(apply).toBeTruthy();
    const payload = apply?.payload as {
      collection: string;
      token: string;
      idempotencyKey: string;
    };
    expect(payload.collection).toBe("users");
    expect(payload.token).toBe("tok-xyz");
    expect(payload.idempotencyKey).toBeTruthy();
    // idempotencyKey should be unique per call (UUID shape).
    expect(payload.idempotencyKey).not.toBe("tok-xyz");

    // pasteService.apply flips the store to "applying" synchronously.
    expect(paste.phase).toBe("applying");
  });

  it("on paste-confirm with no plan or no table, does NOT post applyPasteRequested", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);

    mountView();
    await flushPromises();

    // No plan staged and no table selected: clicking confirm (if rendered)
    // must not produce an apply notification.
    const confirmBtn = document.body.querySelector('[data-testid="paste-confirm"]');
    if (confirmBtn) {
      (confirmBtn as HTMLElement).click();
      await flushPromises();
    }
    expect(posted.some((p) => p.type === "table.applyPasteRequested")).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Task M5: keyboard shortcut wiring (copy/paste/delete/refresh/newTable).
  // -------------------------------------------------------------------------

  /**
   * Dispatch from the focused control so the document listener sees the same target as in WebView2.
   */
  function fireKey(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    (document.activeElement ?? document).dispatchEvent(event);
    return event;
  }

  function focusGridBody(): HTMLElement {
    const mount = document.querySelector(".tabulator-mount")!;
    let holder = mount.querySelector<HTMLElement>(".tabulator-tableholder");
    if (!holder) {
      holder = document.createElement("div");
      holder.className = "tabulator-tableholder";
      holder.tabIndex = 0;
      mount.append(holder);
    }
    holder.focus();
    return holder;
  }

  function startCellSelection(): HTMLElement {
    const cell = document.createElement("div");
    cell.className = "tabulator-cell";
    document.querySelector(".tabulator-mount")!.append(cell);
    for (const event of ["pointerdown", "mousedown", "mouseup"]) {
      cell.dispatchEvent(new MouseEvent(event, { bubbles: true }));
    }
    cell.remove();
    return focusGridBody();
  }

  async function selectTwoUsers() {
    const element = document.createElement("div");
    const digestA = `sha256:${"a".repeat(64)}`;
    const digestB = `sha256:${"b".repeat(64)}`;
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const tableStore = useTableStore();
    const ui = useUiStore();
    ui.navigate("tables");
    workspace.setOpened([{ collection: "users" }], { users: "Users" });
    workspace.selectTable("users");
    // Seed a page so useTabulator's init watch fires and the mocked Tabulator
    // instance (with our getRanges stub) is instantiated + provided.
    tableStore.beginLoad();
    tableStore.setDatasetReady({
      table: "users",
      columns: [{ name: "name", title: "Name", dataType: "text", editable: true, nullable: true }],
      rows: [
        { rowKey: 7, name: "a", __vibetableDigest: digestA },
        { rowKey: 11, name: "b", __vibetableDigest: digestB },
      ],
      offset: 0,
      limit: 2,
      totalRows: 2,
      mode: "remote",
    });

    // Stage an active Tabulator range with two selected rows. mutationService
    // uses ws.currentTable as the `table` field; the bridge call should carry
    // the rowKeys with QueryPort-issued authoritative digests.
    mockTabulatorRef.current = {
      setData: vi.fn().mockResolvedValue(undefined),
      replaceData: vi.fn().mockResolvedValue(undefined),
      setColumns: vi.fn(),
      destroy: vi.fn(),
      getRanges: () => [
        {
          getCells: () => [[{ getElement: () => element }]],
          getRows: () => [
            { getData: () => ({ rowKey: 7, name: "a", __vibetableDigest: digestA }) },
            { getData: () => ({ rowKey: 11, name: "b", __vibetableDigest: digestB }) },
          ],
          getColumns: () => [{ getField: () => "name" }],
        },
      ],
    };

    mountView();
    await flushPromises();

    const holder = startCellSelection();
    await flushPromises();
    return { posted, digestA, digestB, holder, element };
  }

  it.each(["Delete", "Backspace"])("keeps selected records when %s belongs to navigation or a toolbar", async key => {
    const { posted, holder } = await selectTwoUsers();
    const sidebar = document.querySelector('[data-testid="sidebar-table-name"]')!.closest("button")!;
    const copy = document.querySelector<HTMLButtonElement>('[data-testid="grid-menu-copy"]')!;
    const addField = document.querySelector<HTMLButtonElement>('[data-testid="grid-add-field"]')!;
    for (const button of [sidebar, copy, addField]) {
      button.focus();
      expect(document.activeElement).toBe(button);
      const event = fireKey(key);
      await flushPromises();
      expect.soft(event.defaultPrevented).toBe(false);
      expect.soft(posted.some(p => p.type === "table.deleteRowsRequested")).toBe(false);
    }
    holder.focus();
    fireKey(key);
    await flushPromises();
    expect(posted.filter(p => p.type === "table.deleteRowsRequested")).toHaveLength(1);
  });

  it("does not toggle a previous checkbox or redirect range shortcuts from the sidebar", async () => {
    const { posted, holder, element } = await selectTwoUsers();
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "vt-cell-checkbox";
    element.append(checkbox);
    const sidebar = document.querySelector('[data-testid="sidebar-table-name"]')!.closest("button")!;
    sidebar.focus();
    expect(document.activeElement).toBe(sidebar);

    for (const key of ["F2", "c", "v", "a"]) {
      const event = fireKey(key, { ctrlKey: key !== "F2" });
      expect.soft(event.defaultPrevented).toBe(false);
    }
    await flushPromises();
    expect.soft(checkbox.checked).toBe(false);
    expect.soft(posted.some(p => p.type.startsWith("clipboard."))).toBe(false);
    expect.soft(useKeyboardStore().lastFired).toBeNull();

    holder.focus();
    fireKey("F2");
    expect(checkbox.checked).toBe(true);
  });

  it("Delete shortcut with an active range posts table.deleteRowsRequested (no confirm dialog)", async () => {
    const { posted, digestA, digestB } = await selectTwoUsers();
    fireKey("Delete");
    await flushPromises();

    const del = posted.find((p) => p.type === "table.deleteRowsRequested");
    expect(del).toBeTruthy();
    const payload = del?.payload as {
      table: string;
      rows: { rowKey: number; expectedDigest: string }[];
      schemaRevision: string;
    };
    expect(payload.table).toBe("users");
    expect(payload.rows).toEqual([
      { rowKey: 7, expectedDigest: digestA },
      { rowKey: 11, expectedDigest: digestB },
    ]);
  });

  it("Delete shortcut with NO active range does not post deleteRowsRequested", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const ui = useUiStore();
    ui.navigate("tables");
    workspace.selectTable("users");

    // Default mock has getRanges -> []; no range active.
    mountView();
    await flushPromises();
    focusGridBody();
    fireKey("Delete");
    await flushPromises();

    expect(posted.some((p) => p.type === "table.deleteRowsRequested")).toBe(false);
  });

  async function mountOrdersForRefresh(filtered = true, presets: PresetEntry[] = []) {
    configureWorkspaceEpochPair();
    enableGridPresentation();
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    useUiStore().navigate("tables");
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "订单" });
    workspace.selectTable("orders");
    const wrapper = mountView();
    await flushPromises();
    const columns: ColumnSchema[] = [
      { name: "name", title: "名称", editable: true, nullable: false, dataType: "text" },
    ];
    useTableStore().setDatasetReady({
      table: "orders", columns, mode: "remote", offset: 0, limit: 500, totalRows: 504,
      rows: [{ rowKey: "unrelated", name: "单位" }],
      revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 11 },
    });
    await flushPromises();
    const preset = posted.find(item => item.type === "preset.list")!;
    const layout = posted.find(item => item.type === "gridState.get")!;
    emit({ type: "preset.list", requestId: preset.requestId, payload: { collection: "orders", presets } });
    emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: null, revision: null, conflict: false } });
    await flushPromises();
    if (filtered) wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "家庭");
    await flushPromises();
    posted.length = 0;
    return { wrapper, posted, emit, columns };
  }

  it.each(["before failure", "after failure", "all records"])(
    "retries the chosen preset when realtime recovery is waiting for its columns (%s)", async timing => {
      const preset = (search: string): PresetEntry => ({
        id: search, name: search, collection: "orders", scope: "personal", revision: "v1",
        changeSetId: "change-" + search, emittedEvents: [],
        view: { kind: "table", layout: "table", filters: [], sorts: [], visibleFields: ["name"], search, isDefault: search === "0005" },
      });
      const target = preset("0007");
      const { wrapper, posted, emit, columns } = await mountOrdersForRefresh(false, [preset("0005"), target]);
      const table = useTableStore();
      const controls = wrapper.getComponent({ name: "ViewQueryControls" });
      const reads = () => posted.filter(item => item.type === "table.queryRequested");
      const recover = async () => {
        emit({ type: "realtime.recovered", payload: {
          contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
        } });
        await flushPromises();
      };
      fireKey("r", { ctrlKey: true });
      await flushPromises();
      expect(reads().at(-1)?.payload).toMatchObject({ query: { keyword: "0005" } });
      expect(table.schema).toBeNull();
      const bar = wrapper.getComponent(DataSourceViewBar);
      const reset = timing === "all records";
      if (reset) bar.vm.$emit("reset");
      else bar.vm.$emit("switch", target);
      await flushPromises();
      const failed = reads().at(-1)!;
      expect(failed.payload).toMatchObject({ includeEditSchema: true });
      expect((failed.payload as TableQueryRequestedPayload).query.keyword ?? "").toBe(reset ? "" : "0007");
      expect(failed.requestId).toBeTruthy();
      if (timing !== "after failure") await recover();
      emit({ type: "operation.failed", requestId: reads()[0]!.requestId,
        payload: { operation: "query", code: "QUERY_CANCELLED", message: "cancelled" } });
      emit({ type: "operation.failed", requestId: failed.requestId,
        payload: { operation: "query", code: "QUERY_FAILED", message: "offline" } });
      await flushPromises();
      if (timing === "after failure") await recover();
      expect(table.error).toBeTruthy();
      expect(table.loading).toBe(false);
      expect(controls.props("disabled")).toBe(true);
      expect(reads()).toHaveLength(2);
      fireKey("r", { ctrlKey: true });
      await flushPromises();
      const keyword = reset ? "" : "0007";
      const rows = [{ rowKey: "seven", name: "0007" }];
      if (reset) rows.push({ rowKey: "five", name: "0005" });
      const page = {
        table: "orders", columns, rows, totalRows: reset ? rows.length : 504, filteredRows: rows.length,
        offset: 0, limit: 500, mode: "remote",
        revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 12 },
      };
      if (reset) {
        expect(posted.filter(item => item.type === "table.selected")).toHaveLength(1);
        expect(reads()).toHaveLength(2);
        expect(useViewQueryStore().search).toBe("");
        emit({ type: "table.datasetReady", payload: page });
      } else {
        expect(posted.some(item => item.type === "table.selected")).toBe(false);
        expect(reads()).toHaveLength(3);
        const retry = reads()[2]!;
        expect(retry.requestId).toBeTruthy();
        expect(retry.payload).toMatchObject({ query: { keyword }, includeEditSchema: true });
        emit({ type: "table.pageLoaded", requestId: retry.requestId, payload: {
          ...page, editSchema: { table: "orders", schemaRevision: "schema_0001", columns: [] },
        } });
      }
      await flushPromises();
      expect(controls.props("disabled")).toBe(false);
      expect(table.error).toBeNull();
      expect(table.allRows).toEqual(rows);
      // Only after the view has its columns can the deferred reconnect catch up.
      expect(reads()).toHaveLength(reset ? 3 : 4);
      const catchUp = reads().at(-1)!;
      expect(catchUp.requestId).toBeTruthy();
      expect((catchUp.payload as TableQueryRequestedPayload).query.keyword ?? "").toBe(keyword);
      emit({ type: "table.pageLoaded", requestId: catchUp.requestId, payload: page });
      await flushPromises();
      expect(table.allRows).toEqual(rows);
      expect(table.error).toBeNull();
      expect(useViewQueryStore().search).toBe(keyword);
      expect(wrapper.get('[data-testid="table-summary"]').text()).toBe(reset ? "2 行" : "命中 1 行 · 全表 504 行");
    },
  );

  it("allows an explicit selection retry before the first schema during recovery", async () => {
    configureWorkspaceEpochPair();
    enableGridPresentation();
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "订单" });
    useUiStore().navigate("tables");
    const wrapper = mountView();
    await flushPromises();
    wrapper.getComponent(AppToolbar).vm.$emit("selectTable", "orders");
    await flushPromises();
    const selected = () => posted.filter(item => item.type === "table.selected");
    expect(selected()).toHaveLength(1);
    const preset = posted.find(item => item.type === "preset.list")!;
    const layout = posted.find(item => item.type === "gridState.get")!;
    emit({ type: "preset.list", requestId: preset.requestId, payload: { collection: "orders", presets: [] } });
    emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: null, revision: null, conflict: false } });
    await flushPromises();
    emit({ type: "realtime.recovered", payload: {
      contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
    } });
    emit({ type: "operation.failed", payload: {
      operation: "table.selected", code: "BACKEND_UNAVAILABLE", message: "服务不可用",
    } });
    await flushPromises();
    expect(useTableStore().error).toBe("服务不可用");
    expect(selected()).toHaveLength(1);
    wrapper.getComponent(AppToolbar).vm.$emit("refresh");
    await flushPromises();
    expect(selected()).toHaveLength(2);
    expect(posted.some(item => item.type === "table.queryRequested")).toBe(false);
  });

    it.each(["query", "mutation"])("clears only the replaced query error (last failure: %s)", async operation => {
    const { wrapper, posted, emit, columns } = await mountOrdersForRefresh(false);
    const store = useTableStore();
    const search = async (term: string) => {
      wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", term);
      await flushPromises();
      const read = posted.filter(item => item.type === "table.queryRequested").at(-1)!;
      expect(read.payload).toMatchObject({ query: { keyword: term } });
      expect(read.requestId).toBeUndefined();
      return (read.payload as TableQueryRequestedPayload).windowRequestId;
    };
    const failedId = await search("0006");
    const message = "读取失败";
    emit({ type: "operation.failed", payload: { operation: "query", code: "QUERY_FAILED", message, windowRequestId: failedId } });
    await flushPromises();
    expect(store.error).toBe(message);
    const windowRequestId = await search("0007");
    if (operation === "mutation") {
      // A write may fail with the same diagnostic text during the replacement read.
      emit({ type: "operation.failed", payload: { operation, code: "WRITE_FAILED", message } });
    }
    expect(store.error).toBe(message);
    const rows = [{ rowKey: "new", name: "0007" }];
    emit({ type: "table.datasetReady", payload: {
      table: "orders", columns, rows, windowRequestId, totalRows: 504, filteredRows: 1, offset: 0, limit: 500, mode: "remote",
      revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 12 },
    } });
    await flushPromises();
    expect(store.allRows).toEqual(rows);
    if (operation === "mutation") expect(store.error).toBe(message);
    else {
      expect(store.error).toBeNull();
      expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 1 行 · 全表 504 行");
    }
  });

  it.each(["sidebar", "recovery", "rejected", "unfiltered", "second search", "all records", "unfiltered recovery"])(
    "keeps the newest editable query when a same-table read overlaps another action (%s)", async action => {
      const emptyFirst = action === "all records" || action === "unfiltered recovery";
      const unfiltered = action === "unfiltered" || action === "second search" || emptyFirst;
      const { wrapper, posted, emit, columns } = await mountOrdersForRefresh(!unfiltered);
      const store = useTableStore();
      if (action === "sidebar") {
        await wrapper.get('.table-select[aria-current="page"]').trigger("click");
      } else {
        fireKey("r", { ctrlKey: true });
        await flushPromises();
        if (unfiltered) {
          expect(posted.some(item => item.type === "table.selected")).toBe(true);
          if (action === "all records") {
            await wrapper.get('[data-testid="view-all-records"]').trigger("click");
          } else if (action === "unfiltered recovery") {
            emit({ type: "realtime.recovered", payload: {
              contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
            } });
          } else wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "家庭");
        } else {
          emit({ type: "realtime.recovered", payload: {
            contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
          } });
        }
      }
      await flushPromises();
      const reads = posted.filter(item => item.type === "table.queryRequested");
      const recovery = action === "recovery" || action === "rejected";
      expect(reads).toHaveLength(recovery ? 2 : 1);
      const latest = reads.at(-1)!;
      const page = {
        table: "orders", columns, rows: [{ rowKey: "kept", name: "家庭" }], totalRows: 504, filteredRows: 1,
        offset: 0, limit: 500, mode: "remote",
        revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 12 },
      };
      const editSchema = {
        table: "orders", schemaRevision: "schema_0001", rowKeyKind: "primary_key", rowKeyStable: true,
        editable: true, columns: [{
          name: "name", storageName: "name", dataType: "text", editable: true,
          nullable: true, primaryKey: false, editor: { kind: "text" }, validation: [],
        }],
      };
      if (action === "rejected") {
        emit({ type: "operation.failed", requestId: latest.requestId,
          payload: { operation: "query", code: "QUERY_FAILED", message: "read failed" } });
      } else {
        const withSchema = (latest.payload as { includeEditSchema?: boolean }).includeEditSchema;
        emit({ type: latest.requestId ? "table.pageLoaded" : "table.datasetReady", requestId: latest.requestId,
          payload: { ...page, ...(emptyFirst ? { filteredRows: 504 } : {}), ...(withSchema ? { editSchema } : {}) } });
      }
      await flushPromises();
      const secondSearch = action === "second search" || emptyFirst;
      const newest = secondSearch ? { ...page, rows: [{ rowKey: "office", name: "单位" }] } : page;
      if (secondSearch) {
        wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "单位");
        await flushPromises();
        const next = posted.filter(item => item.type === "table.queryRequested").at(-1)!;
        expect(next.requestId).toBeUndefined();
        expect(next.payload).toMatchObject({ query: { keyword: "单位" }, windowRequestId: expect.any(String) });
        const { windowRequestId } = next.payload as { windowRequestId: string };
        emit({ type: "table.datasetReady", payload: { ...newest, windowRequestId } });
        await flushPromises();
        expect(store.allRows).toEqual(newest.rows);
      }
      emit({ type: recovery ? "table.pageLoaded" : "table.datasetReady",
        requestId: recovery ? reads[0]!.requestId : undefined,
        payload: { ...page, rows: [{ rowKey: "other", name: "单位" }], filteredRows: 504, editSchema } });
      await flushPromises();
      expect(store.loading).toBe(false);
      expect(useViewQueryStore().search).toBe(secondSearch ? "单位" : "家庭");
      if (action === "rejected") {
        expect(store.error).toBeTruthy();
        expect(store.datasetReady).toBe(false);
        expect(store.allRows).toEqual([]);
      } else {
        expect(store.allRows).toEqual(newest.rows);
        expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 1 行 · 全表 504 行");
        expect(store.editSchema).toEqual(editSchema.columns);
        expect(store.datasetReady).toBe(true);
      }
      if (emptyFirst) {
        expect(latest.payload).toMatchObject({ table: "orders", query: { filters: [], sorts: [] }, includeEditSchema: true });
        expect(latest.payload).not.toHaveProperty("query.keyword");
      } else {
        expect(latest.payload).toMatchObject({ table: "orders", query: { keyword: "家庭" }, includeEditSchema: true });
      }
    },
  );

  it("withholds the unfiltered bootstrap rows until the first saved query is applied", async () => {
    const { wrapper, columns } = await mountOrdersForRefresh(false, [{
      id: "third", name: "03", collection: "orders", scope: "personal", revision: "p", emittedEvents: [],
      view: { layout: "table", filters: [], sorts: [], search: "03", visibleFields: ["name"], isDefault: true },
    }]);
    const grid = wrapper.getComponent(GridHost);
    const bar = wrapper.getComponent(DataSourceViewBar);
    expect(useViewQueryStore().search).toBe("03");
    expect(bar.props("exportDisabled")).toBe(true);
    expect(wrapper.find('[data-testid="table-summary"]').exists()).toBe(false);
    expect(grid.props("suspendRows")).toBe(true);
    expect(wrapper.get('[data-testid="grid-menu-copy"]').attributes("disabled")).toBeDefined();
    useTableStore().setDatasetReady({
      table: "orders", columns, rows: [{ rowKey: "third", name: "03" }], totalRows: 7, filteredRows: 1,
      offset: 0, limit: 500, mode: "remote",
      revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 12 },
    });
    await flushPromises();
    expect(grid.props("suspendRows")).toBe(false);
    expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 1 行 · 全表 7 行");
    expect(bar.props("exportDisabled")).toBe(false);
  });

  it("does not label a previous zero as the pending or rejected query's match count", async () => {
    const { wrapper, emit, columns } = await mountOrdersForRefresh();
    const store = useTableStore();
    store.setDatasetReady({
      table: "orders", columns, rows: [], totalRows: 7, filteredRows: 0, offset: 0, limit: 500, mode: "remote",
      revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 12 },
    });
    await flushPromises();
    const summary = () => wrapper.get('[data-testid="table-summary"]').text();
    const exportGuard = () => wrapper.getComponent(DataSourceViewBar).props("exportDisabled");
    expect(exportGuard()).toBe(false);
    expect(summary()).toBe("命中 0 行 · 全表 7 行");
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "03");
    await flushPromises();
    expect(summary()).toBe("全表 7 行");
    expect.soft(exportGuard()).toBe(true);
    emit({ type: "operation.failed", payload: { operation: "query", code: "QUERY_FAILED", message: "read failed" } });
    await flushPromises();
    expect(store.error).toBeTruthy();
    expect(summary()).toBe("全表 7 行");
    expect(exportGuard()).toBe(true);
  });

  it.each(["settled", "pending", "failed"])("keeps the record range and edit definitions after Ctrl+R on filtered results (%s)", async state => {
    const { wrapper, posted, emit, columns } = await mountOrdersForRefresh();
    fireKey("r", { ctrlKey: true });
    await flushPromises();
    const request = posted.find(item => item.type === "table.queryRequested" && item.requestId);
    expect(request?.payload).toMatchObject({
      table: "orders", query: { keyword: "家庭" }, includeEditSchema: true,
    });
    expect(posted.some(item => item.type === "table.selected")).toBe(false);
    let current = request!;
    if (state !== "settled") {
      if (state === "failed") {
        emit({ type: "operation.failed", requestId: current.requestId,
          payload: { operation: "query", code: "QUERY_FAILED", message: "invalid filter" } });
        await flushPromises();
        expect(useTableStore().error).toBeTruthy();
      }
      wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "图书");
      await flushPromises();
      const queries = posted.filter(item => item.type === "table.queryRequested");
      expect(queries).toHaveLength(2);
      current = queries[1]!;
      expect(current.payload).toMatchObject({ query: { keyword: "图书" }, includeEditSchema: true });
      expect(current.requestId).toBeTruthy();
      expect(useTableStore().error).toBeNull();
    }
    emit({
      type: "table.pageLoaded", requestId: current.requestId,
      payload: {
        table: "orders", columns, rows: [], totalRows: 504, filteredRows: 0,
        offset: 0, limit: 500, mode: "remote",
        editSchema: {
          table: "orders", schemaRevision: "schema_0001", rowKeyKind: "primary_key",
          rowKeyStable: true, editable: true, columns: [],
        },
        revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 12 },
      },
    });
    await flushPromises();
    expect(useTableStore().datasetReady).toBe(true);
    expect(useTableStore().editSchema).toEqual([]);
    expect(useViewQueryStore().search).toBe(state === "settled" ? "家庭" : "图书");
    const stale = {
      table: "orders", columns, rows: [{ rowKey: "old", name: "单位" }], totalRows: 504, filteredRows: 504,
      offset: 0, limit: 500, mode: "remote",
      revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 12 },
    };
    if (state === "pending") emit({ type: "table.pageLoaded", requestId: request!.requestId, payload: stale });
    emit({ type: "table.datasetReady", payload: stale });
    await flushPromises();
    expect(useTableStore().allRows).toEqual([]);
    expect(wrapper.get('[data-testid="table-summary"]').text()).toContain("命中 0 行");

    // A new ordinary query can still replace this result after an explicit clear.
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "");
    await flushPromises();
    const cleared = posted.filter(item => item.type === "table.queryRequested").at(-1)!;
    expect(cleared.requestId).toBeUndefined();
    expect(cleared.payload).toMatchObject({ table: "orders", query: { filters: [], sorts: [] } });
    const { windowRequestId } = cleared.payload as TableQueryRequestedPayload;
    expect(windowRequestId).toBeTruthy();
    emit({ type: "table.datasetReady", payload: { ...stale, windowRequestId } });
    await flushPromises();
    expect(useTableStore().allRows).toEqual(stale.rows);
  });

  it("Ctrl+R shortcut posts table.selected (refresh re-uses selectTable channel)", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const ui = useUiStore();
    ui.navigate("tables");
    workspace.selectTable("orders");

    mountView();
    await flushPromises();
    posted.length = 0; // ignore the mount-time notifications

    fireKey("r", { ctrlKey: true });
    await flushPromises();

    // tableService.refresh re-posts `table.selected` for the current table.
    const sel = posted.find((p) => p.type === "table.selected");
    expect(sel).toBeTruthy();
    expect((sel?.payload as { table: string }).table).toBe("orders");
  });

  it("keeps Ctrl+N out of the creation flow without an open workspace", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    useWorkspaceSessionStore().configureCapabilities(["workspace.session.v2"]);
    mountView();
    await flushPromises();

    fireKey("n", { ctrlKey: true });
    await flushPromises();

    expect(useUiStore().createModalOpen).toBe(false);
    expect(document.body.textContent).toContain("请先打开工作区，再新建数据表。");
    expect(useTableAdminStore().creation).toBeNull();
    expect(posted.some(item => item.type === "tableAdmin.createRequested")).toBe(false);
  });

  it("Ctrl+N shortcut opens the create-table modal (admin + ui)", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const ui = useUiStore();
    const admin = useTableAdminStore();

    mountView();
    await flushPromises();

    fireKey("n", { ctrlKey: true });
    await flushPromises();

    expect(admin.phase).toBe("creating");
    expect(ui.createModalOpen).toBe(true);
  });

  it("'?' shortcut opens the shortcuts help page", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const ui = useUiStore();

    mountView();
    await flushPromises();

    fireKey("?");
    await flushPromises();

    expect(ui.shortcutsOpen).toBe(true);
  });

  it("Ctrl+Z routes through mutationService.performUndo (entry moves to redo)", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const history = useHistoryStore();
    const ui = useUiStore();
    ui.navigate("tables");
    let undoCalled = 0;
    // Seed an entry whose undo closure is observable. WorkspaceView's onUndo
    // calls mutationService.performUndo -> history.undo -> entry.undo().
    history.push({
      id: "seed",
      kind: "updateCell",
      label: "seed",
      timestamp: 0,
      undo: async () => {
        undoCalled++;
      },
      redo: async () => {},
    });

    mountView();
    await flushPromises();

    fireKey("z", { ctrlKey: true });
    await flushPromises();

    // The undo closure ran (proving the shortcut reached history.undo via
    // performUndo), and the entry has moved to the redo stack.
    expect(undoCalled).toBe(1);
    expect(history.canRedo).toBe(true);
    expect(history.canUndo).toBe(false);
  });

  it("switching tables (sidebar select) clears the undo history", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const history = useHistoryStore();

    workspace.setOpened([
      { collection: "users", metadata: {} },
      { collection: "orders", metadata: {} },
    ], { users: "Users", orders: "Orders" });

    // Seed the history with a fake entry so we can observe the clear.
    history.push({
      id: "seed",
      kind: "updateCell",
      label: "seed",
      timestamp: 0,
      undo: async () => {},
      redo: async () => {},
    });
    expect(history.canUndo).toBe(true);

    mountView();
    await flushPromises();

    // Click the first table row to trigger onSelect -> tableService.selectTable
    // -> history.clear() (now lives inside the service, not onSelect).
    const row = document.body.querySelector('[data-testid="sidebar-table-name"]');
    expect(row).toBeTruthy();
    (row as HTMLElement).click();
    await flushPromises();

    expect(history.canUndo).toBe(false);
  });

  it("Ctrl+R refresh clears the undo history (service owns the clear)", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const history = useHistoryStore();
    const ui = useUiStore();
    ui.navigate("tables");
    workspace.selectTable("orders");

    // Seed history; refresh must clear it (tableService.refresh now clears).
    history.push({
      id: "seed",
      kind: "updateCell",
      label: "seed",
      timestamp: 0,
      undo: async () => {},
      redo: async () => {},
    });
    expect(history.canUndo).toBe(true);

    mountView();
    await flushPromises();
    posted.length = 0;

    fireKey("r", { ctrlKey: true });
    await flushPromises();

    expect(history.canUndo).toBe(false);
  });

  it("gives structured editors dialog semantics and restores keyboard focus", async () => {
    document.body.tabIndex = -1;
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    const ui = useUiStore();
    workspace.setOpened([{ collection: "items" }], { items: "Items" });
    workspace.selectTable("items");
    ui.navigate("tables");
    const trigger = document.createElement("button");
    trigger.textContent = "Open JSON";
    document.body.append(trigger);
    trigger.focus();
    seedStructuredTablePage({
      name: "metadata",
      title: "Metadata",
      dataType: "json",
      editable: true,
      nullable: true,
    });
    exposeStructuredGridCell("row-1", "metadata", trigger);

    const wrapper = mountView({ realTransitions: true });
    await flushPromises();
    trigger.focus();
    wrapper.findComponent(GridHost).vm.$emit("jsonEdit", {
      rowKey: "row-1",
      column: {
        name: "metadata",
        title: "Metadata",
        dataType: "json",
        editable: true,
        nullable: true,
      },
      value: { approved: true },
    });
    expect(document.activeElement).not.toBe(trigger);
    await flushPromises();

    const dialog = document.body.querySelector<HTMLElement>(
      '[data-testid="json-editor-modal"]',
    );
    expect(dialog?.getAttribute("role")).toBe("dialog");
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-labelledby")).toBe("json-editor-title");
    await vi.waitFor(() => {
      expect(
        dialog?.contains(document.activeElement),
        document.activeElement instanceof HTMLElement ? document.activeElement.outerHTML : "",
      ).toBe(true);
    });
    expect(document.activeElement?.closest('[aria-hidden="true"]')).toBeNull();

    document.body.querySelector<HTMLElement>(
      '[data-testid="json-editor-close"]',
    )?.click();
    await flushPromises();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });

  it("retires a structured editor when the workspace epoch rotates", async () => {
    document.body.tabIndex = -1;
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const { rotate } = configureWorkspaceEpochPair();
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "items" }], { items: "Items" });
    workspace.selectTable("items");
    useUiStore().navigate("tables");
    const trigger = document.createElement("button");
    trigger.textContent = "Open workspace A JSON";
    document.body.append(trigger);
    seedStructuredTablePage({
      name: "metadata",
      title: "Metadata",
      dataType: "json",
      editable: true,
      nullable: true,
    });
    exposeStructuredGridCell("row-1", "metadata", trigger);

    const wrapper = mountView({ realTransitions: true });
    await flushPromises();
    trigger.focus();
    wrapper.findComponent(GridHost).vm.$emit("jsonEdit", {
      rowKey: "row-1",
      column: {
        name: "metadata",
        title: "Metadata",
        dataType: "json",
        editable: true,
        nullable: true,
      },
      value: { owner: "workspace-a" },
    });
    await flushPromises();
    const input = document.body.querySelector<HTMLTextAreaElement>(
      '[data-testid="json-editor-input"]',
    );
    expect(input?.value).toContain("workspace-a");

    rotate();
    await flushPromises();

    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="json-editor-modal"]')).toBeNull();
      expect(document.activeElement).not.toBe(trigger);
    });
  });

  it("retires an attachment panel when the workspace epoch rotates", async () => {
    document.body.tabIndex = -1;
    setHostBridgeForTesting({
      request: vi.fn(async (method: string) => {
        if (method === "file.list") return { attachments: [] };
        throw new Error(`unexpected request: ${method}`);
      }),
      notify: vi.fn(),
      notifyWithAdditionalObjects: vi.fn(() => false),
      on: vi.fn(() => vi.fn()),
      start: vi.fn(),
      stop: vi.fn(),
    } as unknown as HostBridge);
    const { rotate } = configureWorkspaceEpochPair();
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "items" }], { items: "Items" });
    workspace.selectTable("items");
    useUiStore().navigate("tables");
    const column: ColumnSchema = {
      name: "photos",
      title: "Photos",
      fieldId: "photos-id",
      dataType: "text",
      editable: true,
      nullable: true,
      attachmentPolicy: {
        maxFiles: 3,
        maxBytesPerFile: 1024,
        allowedMimeTypes: ["image/png"],
        thumbnailVariants: [],
      },
    };
    seedStructuredTablePage(column);
    const trigger = document.createElement("div");
    trigger.tabIndex = 0;
    trigger.setAttribute("role", "gridcell");
    document.body.append(trigger);
    exposeStructuredGridCell("row-1", "photos", trigger);

    const wrapper = mountView({ realTransitions: true });
    await flushPromises();
    trigger.focus();
    wrapper.findComponent(GridHost).vm.$emit("attachmentOpen", {
      rowKey: "row-1",
      column,
    });
    await flushPromises();
    expect(document.body.querySelector('[data-testid="attachment-panel"]')).not.toBeNull();

    rotate();
    await flushPromises();

    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-testid="attachment-panel"]')).toBeNull();
      expect(document.activeElement).not.toBe(trigger);
    });
  });

  it("accepts a hidden grid invalidation without activating its automatic fallback cell", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    configureWorkspaceEpochPair();
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "items" }], { items: "租约变更" });
    workspace.selectTable("items");
    useUiStore().navigate("tables");
    const column = { name: "name", title: "铺位", dataType: "text", editable: true, nullable: true } as const;
    seedStructuredTablePage(column);
    useTableStore().appendPage({ table: "items", columns: [column], offset: 0, limit: 2, totalRows: 2,
      rows: [{ rowKey: "A", name: "一号" }, { rowKey: "B", name: "二号" }], mode: "remote" });
    const wrapper = mountView();
    await flushPromises();
    const grid = wrapper.getComponent(GridHost);
    const toolbar = wrapper.getComponent(AppToolbar);
    const panel = wrapper.getComponent(ContentRecordPanel);
    grid.vm.$emit("selectionChange", { scope: "cell", rowKey: "B", field: "name" });
    await flushPromises();
    expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
    useUiStore().navigate("files");
    await flushPromises();
    grid.vm.$emit("selectionChange", { scope: "table" });
    grid.vm.$emit("selectionChange", { scope: "cell", rowKey: "A", field: "name" });
    useUiStore().navigate("tables");
    await flushPromises();
    expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
    expect(useRevisionHistoryStore().selection).toMatchObject({ scope: "table" });
    toolbar.vm.$emit("openRecordDocuments");
    await flushPromises();
    expect(panel.props("show")).toBe(false);
    toolbar.vm.$emit("openContent");
    await flushPromises();
    expect(panel.props()).toMatchObject({ show: true, row: null });
  });

  it("binds the content record to its page revision across unrelated edits and Lookup labels", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "items" }], { items: "文章" });
    workspace.selectTable("items");
    useUiStore().navigate("tables");
    const table = useTableStore();
    const revision = { databaseSessionId: "pocketbase", schemaRevision: "s", dataRevision: 1 };
    const row = { rowKey: "target", name: "甲" };
    const page = {
      table: "items", revision, offset: 0, limit: 2, totalRows: 2, mode: "remote" as const,
      columns: [{ name: "name", title: "标题", dataType: "text" as const, editable: true, nullable: true }],
      rows: [row, { rowKey: "other", name: "旧" }],
    };
    table.setDatasetReady(page);
    const wrapper = mountView();
    await flushPromises();
    wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "row", rowKey: row.rowKey });
    await flushPromises();
    const panel = wrapper.getComponent(ContentRecordPanel);
    const later = { ...revision, dataRevision: 3 };
    table.applyCellEdit({ rowKey: "other", column: "name", storedValue: "新", currentRow: {}, revision: later });
    table.applyLookupQueryResult({
      contract: "vibetable.lookup-query.v1", collection: "items", requestGeneration: 1,
      schemaRevision: "s", permissionRevision: "p", lookupRevision: "l", columns: [], groups: [],
      rows: [{ id: "target", __vibetableRelationLabels: { owner: "新标签" } }],
      offset: 0, limit: 2, totalRows: 2, filteredRows: 2,
      snapshot: { snapshotId: "labels", digest: "labels", databaseId: "db", table: "items",
        schemaRevision: "s", dataRevision: 3, normalizedQuery: {} },
    }, { labelsOnly: true });
    await flushPromises();
    expect(panel.props()).toMatchObject({ row: { ...row, __vibetableRelationLabels: { owner: "新标签" } }, rowRevision: revision });
    table.setDatasetReady({ ...page, revision: later });
    await flushPromises();
    expect(panel.props()).toMatchObject({ row, rowRevision: later });
  });

  it("never offers the previous record to either document entry after a multi-row selection", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const { rotate } = configureWorkspaceEpochPair();
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "items" }], { items: "租约变更" });
    workspace.selectTable("items");
    useUiStore().navigate("tables");
    const column = { name: "name", title: "铺位", dataType: "text", editable: true, nullable: true } as const;
    seedStructuredTablePage(column);
    const table = useTableStore();
    const second = { rowKey: "row-2", name: "铺位 02 号" };
    table.appendPage({
      table: "items", columns: [column], rows: [{ rowKey: "row-1", name: "铺位 01 号" }, second],
      offset: 0, limit: 2, totalRows: 2, mode: "remote",
    });
    const wrapper = mountView();
    await flushPromises();
    const grid = wrapper.getComponent(GridHost);
    const toolbar = wrapper.getComponent(AppToolbar);
    const panel = wrapper.getComponent(ContentRecordPanel);
    grid.vm.$emit("selectionChange", { scope: "cell", rowKey: "row-1", field: "name" });
    await flushPromises();
    expect(panel.props("row")).toMatchObject({ rowKey: "row-1" });
    grid.vm.$emit("selectionChange", { scope: "multiple" });
    toolbar.vm.$emit("openContent");
    await flushPromises();
    expect(panel.props("row")).toBeNull();
    expect(panel.props("show")).toBe(true);
    expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
    expect(toolbar.props("historyDisabled")).toBe(true);
    panel.vm.$emit("close");
    toolbar.vm.$emit("openRecordDocuments");
    await flushPromises();
    expect(panel.props("show")).toBe(false);

    // Multiple fields on one row still identify one record, but not one history cell.
    grid.vm.$emit("selectionChange", { scope: "multiple", rowKey: "row-2" });
    await flushPromises();
    expect(toolbar.props("historyDisabled")).toBe(true);
    expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
    toolbar.vm.$emit("openRecordDocuments");
    await flushPromises();
    expect(panel.props()).toMatchObject({ show: true, documentsOnly: true, row: second });
    table.appendPage({ table: "items", columns: [column], rows: [], offset: 0, limit: 2, totalRows: 0, mode: "remote" });
    await flushPromises();
    expect(panel.props()).toMatchObject({ show: false, row: null });
    expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
    table.appendPage({ table: "items", columns: [column], rows: [second], offset: 0, limit: 2, totalRows: 1, mode: "remote" });
    await flushPromises();
    expect(panel.props("show")).toBe(false);
    expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
    expect(panel.props("row")).toBeNull();
    grid.vm.$emit("selectionChange", { scope: "row", rowKey: second.rowKey });
    toolbar.vm.$emit("openRecordDocuments");
    await flushPromises();
    expect(panel.props("show")).toBe(true);
    rotate();
    await flushPromises();
    expect(panel.props()).toMatchObject({ show: false, row: null });
    expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
  });

  it("retires lookup and content panels when the workspace epoch rotates", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const { rotate } = configureWorkspaceEpochPair();
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "items" }], { items: "Items" });
    workspace.selectTable("items");
    useUiStore().navigate("tables");
    seedStructuredTablePage({
      name: "name",
      title: "Name",
      dataType: "text",
      editable: true,
      nullable: true,
    });
    const wrapper = mountView({ realTransitions: true });
    await flushPromises();

    wrapper.findComponent(GridHost).vm.$emit("selectionChange", {
      scope: "row",
      rowKey: "row-1",
    });
    wrapper.findComponent(AppToolbar).vm.$emit("openContent");
    wrapper.findComponent(GridHost).vm.$emit("lookupSourcePage", {
      fieldRef: "customer-name",
      sourceRecordId: "row-1",
      cell: {
        state: "ok",
        value: "Customer one",
        diagnostic: null,
        provenance: [],
        provenanceTotal: 0,
        provenanceTotalKnown: true,
        provenanceOffset: 0,
        provenanceLimit: 100,
        provenanceHasMore: false,
      },
    });
    await flushPromises();
    expect(wrapper.findComponent(ContentRecordPanel).props("show")).toBe(true);
    expect(document.body.querySelector('[data-testid="lookup-sources-panel"]')).not.toBeNull();

    rotate();
    await flushPromises();

    await vi.waitFor(() => {
      expect(wrapper.findComponent(ContentRecordPanel).props("show")).toBe(false);
      expect(wrapper.findComponent(ContentRecordPanel).props("row")).toBeNull();
      expect(document.body.querySelector('[data-testid="lookup-sources-panel"]')).toBeNull();
    });
  });

  it("retires a relation editor when the workspace epoch rotates", async () => {
    const descriptor: NormalizedRelationDescriptor = {
      relationId: "orders.contract",
      fieldRef: "contract",
      sourceCollection: "orders",
      kind: "m2o",
      relatedCollection: "contracts",
      unique: false,
      nullable: true,
      onDelete: "nullify",
      preset: "standard",
      selfRelation: false,
      managed: true,
      state: "valid",
      diagnostics: [],
    };
    setHostBridgeForTesting({
      request: vi.fn(async (method: string, payload: unknown) => {
        if (method === "schema.describe") {
          return {
            contract: "vibetable.schema-describe.v1",
            collection: "orders",
            requestGeneration: (payload as { requestGeneration: number }).requestGeneration,
            schema: {
              collection: "orders",
              primaryKey: "id",
              columns: [{
                name: "contract",
                title: "Contract",
                fieldId: "orders.contract",
                kind: "relation",
                relationId: "orders.contract",
                dataType: "text",
                editable: true,
                nullable: true,
              }],
              normalizedRelations: [descriptor],
              schemaRevision: "schema-1",
              permissionRevision: "permission-1",
              capabilityHash: "capability-1",
              lookupRevision: "lookup-1",
            },
            capabilities: {
              contract: "vibetable.relation-capabilities.v1",
              relationReadV1: true,
              relationEditV1: true,
              lookupQueryV1: true,
            },
          };
        }
        if (method === "lookup.list") {
          return { collection: "orders", definitions: [], lookupRevision: "lookup-1" };
        }
        throw new Error(`unexpected request: ${method}`);
      }),
      notify: vi.fn(),
      notifyWithAdditionalObjects: vi.fn(() => false),
      on: vi.fn(() => vi.fn()),
      start: vi.fn(),
      stop: vi.fn(),
    } as unknown as HostBridge);
    const { rotate } = configureWorkspaceEpochPair();
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    useTableStore().appendPage({
      table: "orders",
      columns: [{
        name: "contract",
        title: "Contract",
        fieldId: "orders.contract",
        kind: "relation",
        relationId: "orders.contract",
        dataType: "text",
        editable: true,
        nullable: true,
      }],
      rows: [{ rowKey: "order-1", contract: null }],
      offset: 0,
      limit: 1,
      totalRows: 1,
      mode: "remote",
    });
    const wrapper = mountView();
    await flushPromises();

    wrapper.findComponent(GridHost).vm.$emit("relationEdit", {
      rowKey: "order-1",
      field: "contract",
      descriptor,
      value: null,
    });
    await flushPromises();
    expect(wrapper.findComponent(RelationEditorPanel).exists()).toBe(true);

    rotate();
    await flushPromises();

    expect(wrapper.findComponent(RelationEditorPanel).exists()).toBe(false);
  });

  it("restores attachment gridcell focus after NModal releases its focus trap", async () => {
    document.body.tabIndex = -1;
    setHostBridgeForTesting({
      request: vi.fn(async (method: string) => {
        if (method === "file.list") return { attachments: [] };
        throw new Error(`unexpected request: ${method}`);
      }),
      notify: vi.fn(),
      notifyWithAdditionalObjects: vi.fn(() => false),
      on: vi.fn(() => vi.fn()),
      start: vi.fn(),
      stop: vi.fn(),
    } as unknown as HostBridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "items" }], { items: "Items" });
    workspace.selectTable("items");
    useUiStore().navigate("tables");
    seedStructuredTablePage({
      name: "photos",
      title: "Photos",
      fieldId: "photos-id",
      dataType: "text",
      editable: true,
      nullable: true,
      attachmentPolicy: {
        maxFiles: 3,
        maxBytesPerFile: 1024,
        allowedMimeTypes: ["image/png"],
        thumbnailVariants: [],
      },
    });

    const wrapper = mountView({ realTransitions: true });
    await flushPromises();
    const trigger = document.createElement("div");
    trigger.tabIndex = 0;
    trigger.setAttribute("role", "gridcell");
    document.body.append(trigger);
    trigger.focus();
    exposeStructuredGridCell("row-1", "photos", trigger);

    wrapper.findComponent(GridHost).vm.$emit("attachmentOpen", {
      rowKey: "row-1",
      column: {
        name: "photos",
        title: "Photos",
        fieldId: "photos-id",
        dataType: "file",
        editable: true,
        nullable: true,
        attachmentPolicy: {
          maxFiles: 3,
          maxBytesPerFile: 1024,
          allowedMimeTypes: ["image/png"],
          thumbnailVariants: [],
        },
      },
    });

    expect(document.activeElement).not.toBe(trigger);
    await flushPromises();
    const dialog = document.body.querySelector<HTMLElement>(
      '[data-testid="attachment-panel"]',
    );
    await vi.waitFor(() => {
      expect(dialog?.contains(document.activeElement)).toBe(true);
    });
    expect(document.activeElement?.closest('[aria-hidden="true"]')).toBeNull();

    document.body.querySelector<HTMLButtonElement>(
      '[data-testid="attachment-panel"] header button',
    )?.click();
    await flushPromises();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });

  it("loads the next lookup provenance page and queries the selected target by its own primary key", async () => {
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }, { collection: "customers" }], { orders: "订单", customers: "客户" });
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    const wrapper = mountView();
    await flushPromises();
    const relations = useRelationLookupStore();
    const schema = { collection: "orders", primaryKey: "id", columns: [], normalizedRelations: [],
      schemaRevision: "s1", permissionRevision: "p1", capabilityHash: "cap", lookupRevision: "l1" };
    relations.schema = schema;
    relations.capabilities = { contract: "vibetable.relation-capabilities.v1", relationReadV1: true,
      relationEditV1: true, lookupQueryV1: true };
    const source = (itemId: string, recordLabel: string) => ({
      collection: "customers", collectionLabel: "客户", itemId, recordLabel, fieldId: "fld-name",
      fieldLabel: "名称", value: recordLabel,
    });
    wrapper.getComponent(GridHost).vm.$emit("lookupSourcePage", {
      fieldRef: "customer-name", sourceRecordId: "order-1",
      cell: { state: "ok", value: "A、B", diagnostic: null, provenance: [source("a", "第一条")],
        provenanceTotal: 2, provenanceTotalKnown: true, provenanceOffset: 0, provenanceLimit: 1, provenanceHasMore: true },
    });
    await flushPromises();
    const dialog = document.querySelector<HTMLElement>('[data-testid="lookup-sources-panel"]')!;
    dialog.querySelector<HTMLButtonElement>("footer button")!.click();
    await flushPromises();
    const more = posted.filter(item => item.type === "lookup.valuePage").at(-1)!;
    expect(more.payload).toMatchObject({ collection: "orders", fieldRef: "customer-name", sourceRecordId: "order-1",
      offset: 1, schemaRevision: "s1", permissionRevision: "p1", lookupRevision: "l1" });
    emit({ type: "lookup.valuePage", requestId: more.requestId, payload: {
      state: "ok", value: "A、B", diagnostic: null, provenance: [source("b", "第二条")],
      provenanceTotal: 2, provenanceTotalKnown: true, provenanceOffset: 1, provenanceLimit: 100, provenanceHasMore: false,
    } });
    await flushPromises();
    const second = dialog.querySelectorAll<HTMLButtonElement>("li button")[1]!;
    expect(second.textContent).toContain("第二条");
    second.click();
    await flushPromises();
    expect(workspace.currentTable).toBe("customers");
    relations.schema = { ...schema, collection: "customers", primaryKey: "public_id" };
    await flushPromises();
    expect(posted).toContainEqual({
      type: "table.queryRequested", requestId: expect.stringMatching(/\S/),
      payload: { table: "customers", query: {
        filters: [{ field: "public_id", operator: "eq", value: "b" }], sorts: [], offset: 0, limit: 1,
      } },
    });
  });

  it("retires pending view restoration before a different table loads its preset", async () => {
    configureWorkspaceEpochPair();
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }, { collection: "customers" }], { orders: "订单", customers: "客户" });
    Object.assign(mockTabulatorRef.current, {
      getColumns: () => [], getData: () => [], getSorters: () => [], getHeaderFilters: () => [],
      setSort: vi.fn(), clearHeaderFilter: vi.fn(), setHeaderFilterValue: vi.fn(),
      getRows: () => [{ getIndex: () => "orders", getData: () => ({ rowKey: "orders" }), scrollTo: async () => {} }],
    });
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    const wrapper = mountView();
    await flushPromises();
    workspace.selectTable("orders");
    useUiStore().navigate("files");
    await flushPromises();
    const lastQuery = () => posted.filter(item => item.type === "table.queryRequested" && item.requestId).at(-1)!;
    const page = (table: string) => ({ table, columns: [{ name: "name", title: "名称", editable: false, nullable: false, dataType: "text" as const }],
      revision: { databaseSessionId: "session-1", schemaRevision: "s", dataRevision: 1 },
      rows: [{ rowKey: table, name: table }], offset: 0, limit: 1, totalRows: 1, mode: "remote" as const });
    async function locate(table: string) {
      wrapper.getComponent(FileWorkspaceView).vm.$emit("locateRecord", table, table);
      await flushPromises();
      useRelationLookupStore().schema = { collection: table, primaryKey: "id", columns: [], normalizedRelations: [],
        schemaRevision: "s", permissionRevision: "p", capabilityHash: "c", lookupRevision: "l" };
      useTableStore().setDatasetReady(page(table));
      await flushPromises();
      const presets = posted.filter(item => item.type === "preset.list").at(-1)!;
      const layout = posted.filter(item => item.type === "gridState.get").at(-1)!;
      emit({ type: "preset.list", requestId: presets.requestId, payload: { collection: table, presets: [] } });
      emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: null, revision: null, conflict: false } });
      await flushPromises();
      expect(lastQuery()?.payload).toMatchObject({ table, query: { filters: [{ field: "id", value: table }] } });
    }
    await locate("orders");
    const first = lastQuery();
    emit({ type: "table.pageLoaded", requestId: first.requestId, payload: page("orders") });
    await flushPromises();
    useUiStore().navigate("files");
    await flushPromises();
    const restore = lastQuery();
    expect(restore.requestId).not.toBe(first.requestId);
    await locate("customers");
    emit({ type: "table.pageLoaded", requestId: restore.requestId, payload: page("orders") });
    await flushPromises();
    expect(useTableStore().allRows[0]?.rowKey).toBe("customers");
  });

  function enableGridPresentation() {
    Object.assign(mockTabulatorRef.current, {
      getColumns: () => [], getData: () => [], getSorters: () => [], getHeaderFilters: () => [],
      setSort: vi.fn(), clearHeaderFilter: vi.fn(), setHeaderFilterValue: vi.fn(),
      replaceData: vi.fn().mockResolvedValue(undefined),
    });
  }

  function installOrdinaryRange() {
    const range = { remove: () => { mockTabulatorRef.current.getRanges = () => []; } };
    mockTabulatorRef.current.getRanges = () => [range];
  }

  async function showFileReferences(initialTable: string, restoreView = false, empty = false, multipleRows = false) {
    if (restoreView) {
      configureWorkspaceEpochPair();
      enableGridPresentation();
    }
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "customers" }, { collection: "orders" }], { customers: "客户", orders: "订单" });
    workspace.selectTable(initialTable);
    useUiStore().navigate(initialTable === "customers" ? "tables" : "files");
    const wrapper = mountView({ realTransitions: true });
    await flushPromises();
    const schema = (collection: string) => ({ collection, primaryKey: "public_id", columns: [], normalizedRelations: [],
      schemaRevision: "s", permissionRevision: "p", capabilityHash: "c", lookupRevision: "l" });
    useRelationLookupStore().schema = schema(initialTable);
    const viewQuery = useViewQueryStore();
    async function present(collection: string, presets: PresetEntry[] = []) {
      await flushPromises();
      const preset = posted.filter(item => item.type === "preset.list").at(-1)!;
      const layout = posted.filter(item => item.type === "gridState.get").at(-1)!;
      emit({ type: "preset.list", requestId: preset.requestId, payload: { collection, presets } });
      emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: null, revision: null, conflict: false } });
      await flushPromises();
    }
    const filters = [{ field: "name", operator: "eq" as const, value: "普通记录" }];
    const sorts = [{ field: "name", direction: "desc" as const }];
    const savedView = { layout: "table", search: "", columns: [{ name: "name" }], visibleFields: ["name"], filters, sorts };
    const columns: ColumnSchema[] = [{ name: "name", title: "名称", editable: false, nullable: false, dataType: "text" }];
    const revision = { databaseSessionId: "session-1", schemaRevision: "s", dataRevision: 1 };
    if (initialTable === "customers") {
      useTableStore().setDatasetReady({ table: "customers", columns, revision,
        rows: [{ rowKey: "ordinary-row", name: "普通记录" },
          ...(multipleRows ? [{ rowKey: "last-row", name: "另一记录" }] : [])],
        offset: 0, limit: 500, totalRows: multipleRows ? 2 : 1, mode: "remote" });
      await flushPromises();
      if (restoreView) await present("customers");
      viewQuery.replace("customers", savedView, ["name"]);
      wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "cell", rowKey: "ordinary-row", field: "name" });
      await flushPromises();
      expect(wrapper.getComponent(ContentRecordPanel).props("row")).toMatchObject({ rowKey: "ordinary-row" });
      expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(true);
      useUiStore().navigate("files");
      await flushPromises();
    }
    const documents = useDocumentWorkspaceStore();
    const documentId = "11111111-1111-4111-8111-111111111111";
    documents.setEntries([{
      documentId, displayName: "a.txt", entryHandle: "entry-a", relativePath: "docs/a.txt", extension: ".txt",
      availability: "available", mimeType: "text/plain", sizeBytes: 1,
      effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z", formalVersion: 1, status: "active", capabilities: [],
    }]);
    documents.selectAt(0);
    await flushPromises();
    await wrapper.get('[data-testid="document-references-toggle"]').trigger("click");
    const references = posted.find(message => message.type === "recordDocumentLink.listByDocument")!;
    expect(references.payload).toEqual({ documentId, offset: 0, limit: 20, versionScope: "all" });
    emit({ type: references.type, requestId: references.requestId, payload: empty ? { total: 0, items: [] } : { total: 1, items: [{
      link: { contractVersion: "1.0", linkId: "linked-customer", tableId: "customers", recordId: "target-row", documentId, role: "source", order: 0 },
      revision: "link-rev", recordAvailable: true,
    }] } });
    await flushPromises();

    return { wrapper, posted, emit, columns, revision, viewQuery, filters, sorts, schema, present, workspace, documentId };
  }

  it.each(["current", "before result", "after result", "write"])(
    "scopes selection failures while choosing a record (%s)", async timing => {
      const { wrapper, posted, emit, columns, revision, viewQuery } = await showFileReferences("customers", true, true);
      viewQuery.replace("customers", { layout: "table", search: "", columns: [{ name: "name" }], visibleFields: ["name"], filters: [], sorts: [] }, ["name"]);
      await wrapper.get('[data-testid="document-reference-add"]').trigger("click");
      await flushPromises();
      posted.length = 0;
      fireKey("r", { ctrlKey: true });
      await flushPromises();
      expect(posted.some(item => item.type === "table.selected")).toBe(true);
      const table = useTableStore();
      const fail = async () => {
        emit({ type: "operation.failed", payload: {
          operation: "table.selected", message: "服务不可用",
          code: timing === "write" ? "WRITE_TERMINAL_UNCONFIRMED" : "BACKEND_UNAVAILABLE",
        } });
        await flushPromises();
      };
      if (timing === "current") {
        await fail();
        expect(table.error).toBe("服务不可用");
        expect(table.loading).toBe(false);
      }
      for (const keyword of ["0007", "0005"]) {
        wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", keyword);
        await flushPromises();
        const read = posted.filter(item => item.type === "table.queryRequested").at(-1)!;
        expect(read.payload).toMatchObject({ query: { keyword } });
        const first = keyword === "0007";
        if (first && timing === "before result") {
          await fail();
          expect.soft(table.loading).toBe(true);
        }
        const page = {
          table: "customers", columns, revision, offset: 0, limit: 500, totalRows: 1001, filteredRows: 1,
          rows: [{ rowKey: keyword, name: "铺位 " + keyword }], mode: "remote",
        };
        if (first) {
          expect(read.requestId).toBeTruthy();
          emit({ type: "table.pageLoaded", requestId: read.requestId, payload: {
            ...page, editSchema: { table: "customers", schemaRevision: "s", columns: [] },
          } });
        } else {
          const { windowRequestId } = read.payload as TableQueryRequestedPayload;
          expect(windowRequestId).toBeTruthy();
          emit({ type: "table.datasetReady", payload: { ...page, windowRequestId } });
        }
        await flushPromises();
        if (first && (timing === "after result" || timing === "write")) await fail();
        expect(table.pages[0]?.rows).toEqual(page.rows);
        wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "cell", rowKey: keyword, field: "name" });
        await flushPromises();
        const disabled = wrapper.get('[data-testid="file-record-confirm"]').attributes("disabled");
        if (timing === "write") {
          expect(table.error).toBe("服务不可用");
          expect(disabled).toBeDefined();
        } else {
          expect.soft(table.error).toBeNull();
          expect.soft(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 1 行 · 全表 1001 行");
          expect.soft(disabled).toBeUndefined();
        }
      }
    },
  );

  it.each(["ordered", "returned to same term", "late failure"])(
    "accepts only the last ordinary query when choosing a record (%s)", async order => {
      const { wrapper, posted, emit, columns, revision } = await showFileReferences("customers", true, true);
      await wrapper.get('[data-testid="document-reference-add"]').trigger("click");
      await flushPromises();
      const table = useTableStore();
      const page = {
        table: "customers", columns, revision, offset: 0, limit: 500, totalRows: 1001, mode: "remote" as const,
        rows: [{ rowKey: "five", name: "铺位 0005" }], filteredRows: 1,
      };
      table.setDatasetReady(page);
      const read = async (keyword: string) => {
        wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", keyword);
        await flushPromises();
        const request = posted.filter(item => item.type === "table.queryRequested").at(-1)!;
        expect(request.payload).toMatchObject({ query: { keyword } });
        return (request.payload as TableQueryRequestedPayload).windowRequestId;
      };
      const first = await read(order === "returned to same term" ? "0007" : "000");
      if (order === "returned to same term") await read("000");
      const latest = await read("0007");
      const summary = () => wrapper.get('[data-testid="table-summary"]').text();
      const confirm = wrapper.get('[data-testid="file-record-confirm"]');
      const choose = async (rowKey: string) => {
        wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "cell", rowKey, field: "name" });
        await flushPromises();
      };
      const epoch = table.pageGeneration;
      if (order !== "late failure") {
        emit({ type: "table.datasetReady", payload: { ...page, windowRequestId: first, filteredRows: 10 } });
        await flushPromises();
        await choose("five");
        expect.soft(table.pageGeneration).toBe(epoch);
        expect.soft(summary()).toBe("全表 1001 行");
        expect.soft(confirm.attributes("disabled")).toBeDefined();
      }
      emit({ type: "table.datasetReady", payload: {
        ...page, windowRequestId: latest, rows: [{ rowKey: "seven", name: "铺位 0007" }],
      } });
      await flushPromises();
      if (order === "late failure") {
        emit({ type: "operation.failed", payload: {
          operation: "query", code: "query.field.unknown", message: "旧查询失败", windowRequestId: first,
        } });
      }
      await choose("seven");
      expect(table.error).toBeNull();
      expect(summary()).toBe("命中 1 行 · 全表 1001 行");
      expect(confirm.attributes("disabled")).toBeUndefined();
      await confirm.trigger("click");
      expect(wrapper.getComponent(ContentRecordPanel).props("row")).toMatchObject({ rowKey: "seven" });
    },
  );

  async function beginUnlinkedLocation() {
    const { wrapper, posted, emit, columns, revision } = await showFileReferences("customers", true, true);
    const files = wrapper.getComponent(FileWorkspaceView);
    const workspaceScope = files.props("workspaceScope")!;
    const scope = { tableId: "customers", keyword: "陈工", filters: [
      { field: "station.name", operator: "eq", value: "北站" },
    ] };
    const settings = {
      recordSource: { workspaceScope, title: "客户", fields: [], scope }, recordVersion: "north-1",
      query: "说明", folder: "存档", filters: [], logic: "and", filtersOpen: true, compact: true,
    };
    posted.length = 0;
    files.vm.$emit("locateUnlinked", "new", settings);
    await flushPromises();
    const exact = posted.find(item => item.type === "table.queryRequested" && item.requestId)!;
    expect(exact.payload).toMatchObject({ table: "customers", query: {
      filters: [{ field: "public_id", operator: "eq", value: "new" }], limit: 1,
    } });
    const element = document.createElement("div");
    mockTabulatorRef.current.getRows = () => useTableStore().allRows.map(row => ({
      getIndex: () => row.rowKey, getData: () => row, scrollTo: async () => {}, getElement: () => element,
    }));
    const page = {
      table: "customers", columns, revision, offset: 0, limit: 1, totalRows: 4, mode: "remote" as const,
      rows: [{ rowKey: "new", name: "陈工" }],
    };
    emit({ type: "table.pageLoaded", requestId: exact.requestId, payload: page });
    await flushPromises();
    // A delayed click receipt can precede a change to only the related table.
    // The primary-key read can still succeed, but must not publish anything yet.
    expect(useTableStore().allRows.map(row => row.rowKey)).toEqual(["ordinary-row"]);
    expect(posted.filter(item => item.type === "table.queryRequested")).toHaveLength(1);
    const checks = posted.filter(item => item.type === "document.recordSelectionVersionRequested");
    expect(checks).toHaveLength(1);
    expect(checks[0]!.payload).toEqual(scope);
    expect(element.matches('[aria-selected="true"]')).toBe(false);
    return { wrapper, posted, emit, scope, element, page, requestId: checks[0]!.requestId };
  }

  function notifyDuringLocation(emit: Awaited<ReturnType<typeof beginUnlinkedLocation>>["emit"], tableId: string) {
    emit({ type: "data.changed", payload: {
      contractVersion: "2.0", topic: "data.changed", eventId: "new-evidence", sequence: 1,
      occurredAt: "2026-09-09T01:00:00Z", schemaRevision: "s", dataRevision: "data_0002",
      changeSetId: "new-evidence", tableId, recordIds: ["link-id"], operation: "update",
    } });
  }

  it.each(["changed", "link notice", "related notice", "unavailable", "wrong table", "cancel", "switch"])(
    "never installs a stale unlinked row while checking its delivery (%s)", async state => {
      const { wrapper, posted, emit, scope, element, requestId } = await beginUnlinkedLocation();
      // The host has already read north-1. A later change arrives before the caller receives it.
      if (state === "link notice") notifyDuringLocation(emit, "metadata:record_document_links");
      if (state === "related notice") notifyDuringLocation(emit, "stations");
      if (state === "cancel") await wrapper.get('[data-testid="document-reference-exit"]').trigger("click");
      if (state === "switch") {
        const session = useWorkspaceSessionStore();
        expect(session.beginSwitch(session.workspaces[1]!.workspaceId)).toBe(true);
      }
      if (state === "unavailable") {
        emit({ type: "operation.failed", requestId, payload: {
          code: "DOCUMENT_LIST_UNAVAILABLE", message: "读取失败", operation: "document.recordSelectionVersionRequested",
        } });
      } else {
        emit({ type: "document.recordSelectionVersionLoaded", requestId, payload: {
          tableId: state === "wrong table" ? "orders" : "customers", version: state === "changed" ? "north-2" : "north-1",
        } });
      }
      await flushPromises();
      expect(useTableStore().allRows.some(row => row.rowKey === "new")).toBe(false);
      expect(element.matches('[aria-selected="true"]')).toBe(false);
      expect(posted.filter(item => item.type === "table.queryRequested")).toHaveLength(1);
      expect(wrapper.find('[data-testid="document-reference-return"]').exists()).toBe(false);
      const lists = posted.filter(item => item.type === "document.listRequested");
      if (state !== "cancel" && state !== "switch") {
        expect(useUiStore().activeView).toBe("files");
        expect(document.body.textContent).toContain("刷新");
        expect(lists).toHaveLength(1);
        expect(lists[0]!.payload).toMatchObject({ query: { recordScope: scope, folder: "存档", cursor: null } });
      } else expect(lists).toHaveLength(0);
    },
  );

  it.each(["replace", "scroll", "unrelated", "cancel"])(
    "guards an unlinked row through the first grid selection (%s)", async step => {
      const { wrapper, emit, element, requestId, scope, posted } = await beginUnlinkedLocation();
      let release!: () => void;
      const waiting = new Promise<void>(resolve => { release = resolve; });
      const delayed = vi.fn(() => waiting);
      if (step === "scroll") {
        mockTabulatorRef.current.getRows = () => [{
          getIndex: () => "new", getData: () => useTableStore().allRows[0],
          scrollTo: delayed, getElement: () => element,
        }];
      } else {
        mockTabulatorRef.current.replaceData.mockImplementationOnce(delayed);
      }
      emit({ type: "document.recordSelectionVersionLoaded", requestId, payload: { tableId: "customers", version: "north-1" } });
      await flushPromises();
      expect(delayed).toHaveBeenCalledOnce();
      expect(useTableStore().allRows.map(row => row.rowKey)).toEqual(["new"]);
      expect(element.matches('[aria-selected="true"]')).toBe(false);
      if (step === "cancel") await wrapper.get('[data-testid="document-reference-exit"]').trigger("click");
      notifyDuringLocation(emit, step === "unrelated" ? "metadata:unrelated" : "metadata:record_document_links");
      release();
      await flushPromises();
      expect(element.matches('[aria-selected="true"]')).toBe(step === "unrelated");
      const lists = posted.filter(item => item.type === "document.listRequested");
      if (step === "replace" || step === "scroll") {
        expect(document.body.textContent).not.toContain("中定位记录");
        expect(document.body.textContent).toContain("刷新");
        expect(useUiStore().activeView).toBe("files");
        expect(lists).toHaveLength(1);
        expect(lists[0]!.payload).toMatchObject({ query: { recordScope: scope, folder: "存档", cursor: null } });
      } else {
        expect(useUiStore().activeView).toBe("tables");
        expect(lists).toHaveLength(0);
      }
    },
  );

  it("opens the stable unlinked row and returns to its own file conditions without a file anchor", async () => {
    const { wrapper, posted, emit, scope, page, element, requestId } = await beginUnlinkedLocation();
    notifyDuringLocation(emit, "metadata:unrelated");
    emit({ type: "document.recordSelectionVersionLoaded", requestId, payload: { tableId: "customers", version: "north-1" } });
    await flushPromises();
    const panel = wrapper.getComponent(ContentRecordPanel);
    expect(panel.props("row")).toMatchObject({ rowKey: "new" });
    expect(element.matches('[aria-selected="true"]')).toBe(true);
    expect(posted.filter(item => item.type === "table.queryRequested")).toHaveLength(1);
    notifyDuringLocation(emit, "metadata:record_document_links");
    await flushPromises();
    expect(useUiStore().activeView).toBe("tables");
    expect(element.matches('[aria-selected="true"]')).toBe(true);
    // A save can itself change the selection version. Once located, the row
    // refresh follows the primary key without repeating the initial check.
    panel.vm.$emit("saved");
    await flushPromises();
    const reloads = posted.filter(item => item.type === "table.queryRequested");
    expect(reloads).toHaveLength(2);
    expect(reloads[1]!.payload).toEqual(reloads[0]!.payload);
    emit({ type: "table.pageLoaded", requestId: reloads[1]!.requestId, payload: {
      ...page, rows: [{ rowKey: "new", name: "已保存" }],
    } });
    await flushPromises();
    expect(posted.filter(item => item.type === "document.recordSelectionVersionRequested")).toHaveLength(1);
    expect(panel.props("row")).toMatchObject({ rowKey: "new", name: "已保存" });
    const back = wrapper.get('[data-testid="document-reference-return"]');
    expect(back.text()).toBe("返回关联原件");
    await back.trigger("click");
    await flushPromises();
    expect(posted.filter(item => item.type === "document.listRequested").at(-1)?.payload).toMatchObject({
      query: { recordScope: scope, folder: "存档", filters: [{ field: "displayName", value: "说明" }] },
    });
    expect(wrapper.get('[data-testid="file-record-source"]').text()).toContain("陈工");
    expect(posted.some(item => item.type === "recordDocumentLink.listByDocument")).toBe(false);
  });

  it.each(["present", "removed", "switched"])("returns from a shared original to its record results (%s)", async state => {
    const { wrapper, posted, workspace, documentId, emit, revision, columns, present, schema } =
      await showFileReferences("orders", true);
    const files = wrapper.getComponent(FileWorkspaceView);
    const workspaceScope = files.props("workspaceScope")!;
    const filters = [{ field: "name", operator: "eq" as const, value: "陈工" }];
    const scope = { tableId: "orders", keyword: "项目", filters };
    const ordering = { sorts: [{ field: "name", direction: "desc" as const }] };
    const source = { workspaceScope, title: "订单", fields: [{ name: "name", title: "经办人", dataType: "text" as const, editable: true, nullable: true }], scope, ordering };
    const origin = {
      recordSource: source, query: "说明", folder: "", filters: [], logic: "and" as const,
      filtersOpen: false, compact: false, tab: "preview" as const, location: null,
      page: { workspaceScope, documentId, tableId: "customers", recordId: "target-row", linkId: "linked-customer", offset: 0 },
    };
    files.vm.$emit("locateRecord", "customers", "target-row", origin);
    await flushPromises();
    useRelationLookupStore().schema = schema("customers");
    const dataset = (table: string) => ({ table, columns, revision, rows: [{ rowKey: "target-row", name: "签收" }],
      offset: 0, limit: 500, totalRows: 1, mode: "remote" });
    emit({ type: "table.datasetReady", payload: dataset("customers") });
    await present("customers");
    expect(workspace.currentTable).toBe("customers");
    await wrapper.get('[data-testid="document-reference-return"]').trigger("click");
    await flushPromises();
    const lastList = posted.filter(item => item.type === "document.listRequested").at(-1)!;
    expect(lastList.payload).toMatchObject({ query: { recordScope: scope } });
    expect(wrapper.get('[data-testid="file-record-source"]').text()).toContain("订单");
    if (state === "removed") {
      workspace.setCollections([{ collection: "customers" }, { collection: "replacement" }],
        { customers: "客户", replacement: "订单" });
    }
    posted.length = 0;
    await wrapper.get('[data-testid="file-record-return"]').trigger("click");
    await flushPromises();
    if (state === "removed") {
      expect(workspace.currentTable).toBe("customers");
      expect(useUiStore().activeView).toBe("files");
      expect(posted.some(item => item.type === "table.selected")).toBe(false);
      return;
    }
    expect(workspace.currentTable).toBe("orders");
    expect(useUiStore().activeView).toBe("tables");
    if (state === "switched") {
      wrapper.getComponent(AppToolbar).vm.$emit("selectTable", "customers");
      await flushPromises();
      wrapper.getComponent(AppToolbar).vm.$emit("selectTable", "orders");
      await flushPromises();
    }
    emit({ type: "table.datasetReady", payload: dataset("orders") });
    await present("orders");
    const view = useViewQueryStore();
    const query = state === "present" ? { keyword: "项目", filters, ...ordering } : { filters: [], sorts: [] };
    expect(view.toQuery()).toMatchObject(query);
    expect(view.search).toBe(state === "present" ? "项目" : "");
    expect(posted.filter(item => item.type === "table.queryRequested").at(-1)?.payload)
      .toMatchObject({ table: "orders", query });
  });

  async function startFileRecordSearch(source?: PresetEntry, labelFields?: readonly string[]) {
    const context = await showFileReferences("customers", true, true);
    const { wrapper, documentId, viewQuery, filters, sorts } = context;
    const files = wrapper.getComponent(FileWorkspaceView);
    const workspaceScope = files.props("workspaceScope")!;
    const before = viewQuery.toQuery();
    const scope = { tableId: "customers", keyword: source?.view.search ?? "", filters: source?.view.filters ?? filters };
    files.vm.$emit("chooseRecord", {
      recordSource: { workspaceScope, title: "客户", fields: [{ name: "name", title: "名称", dataType: "text" as const, editable: true, nullable: true }], scope,
        ordering: { sorts: source?.view.sorts ?? sorts }, presetId: source?.id, labelFields },
      query: "", folder: "", filters: [], logic: "and" as const, filtersOpen: false, compact: false,
      tab: "preview" as const, location: null, page: { workspaceScope, documentId, linkId: null, offset: 0 },
    });
    await flushPromises();
    return { ...context, before, scope };
  }

  async function editTemporaryPreset(crossTable = false) {
    const entry = (id: string, search: string): PresetEntry => ({
      id, name: id, collection: "customers", scope: "personal", revision: "v1", emittedEvents: [],
      view: { kind: "table", layout: "table", filters: [], sorts: [], visibleFields: ["name"], search },
    });
    const project = entry("project", "陈工");
    const records = { ...entry("records", "徐工"), collection: crossTable ? "orders" : "customers" };
    const context = await startFileRecordSearch(project);
    const { wrapper, posted, emit, viewQuery } = context;
    const presets = usePresetVersionStore();
    presets.receivePresets({ collection: "customers", presets: crossTable ? [project] : [project, records] });
    viewQuery.replace("customers", project.view, ["name"]);
    await flushPromises();
    if (crossTable) {
      wrapper.getComponent(AppToolbar).vm.$emit("selectTable", "orders");
      await flushPromises();
      useTableStore().setDatasetReady({ table: "orders", columns: context.columns, revision: context.revision,
        rows: [], offset: 0, limit: 500, totalRows: 0, mode: "remote" });
      await context.present("orders", [records]);
    }
    await wrapper.get('[data-testid="view-tab-records"]').trigger("click");
    await flushPromises();
    expect(viewQuery.search).toBe("徐工");
    const search = async (word: string) => {
      wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", word);
      await flushPromises();
    };
    await search("复查");
    const saves = () => posted.filter(item => item.type === "preset.save");
    const back = () => wrapper.get('[data-testid="file-record-return"]');
    const cancel = async () => {
      await wrapper.get('[data-testid="file-record-cancel"]').trigger("click");
      await flushPromises();
      expect(wrapper.get('[data-testid="file-record-source"]').text()).toContain("陈工");
    };
    const accept = async (request: Outbound, revision = "v2") => {
      const { view } = request.payload as { view: PresetEntry["view"] };
      emit({ type: "preset.save", requestId: request.requestId,
        payload: { ...records, view, revision, changeSetId: "saved" } });
      await flushPromises();
      expect(presets.error).toBeNull();
    };
    return { ...context, project, records, presets, saves, back, cancel, search, accept };
  }

  it("waits for the pending preset save before leaving the file results", async () => {
    const { wrapper, posted, viewQuery, project, records, presets, saves, back, cancel, accept } = await editTemporaryPreset();
    await wrapper.get('[data-testid="view-all-records"]').trigger("click");
    await flushPromises();
    const pending = saves()[0]!;
    expect(pending.payload).toMatchObject({ presetId: records.id, view: { search: "复查" } });
    await cancel();
    await back().trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-testid="file-record-source"]').text()).toContain("陈工");
    expect(back().attributes("disabled")).toBeDefined();
    await accept(pending);
    expect(presets.presets.find(preset => preset.id === records.id)?.revision).toBe("v2");
    expect(back().attributes("disabled")).toBeUndefined();
    await back().trigger("click");
    await flushPromises();
    expect(useUiStore().activeView).toBe("tables");
    expect(presets.activePresetId).toBe(project.id);
    expect(viewQuery.search).toBe("陈工");
    expect(presets.dirty).toBe(false);
    expect(posted.filter(item => item.type === "table.queryRequested").at(-1)?.payload)
      .toMatchObject({ query: { keyword: "陈工" } });
    await wrapper.get('[data-testid="view-tab-records"]').trigger("click");
    await flushPromises();
    expect(viewQuery.search).toBe("复查");
    expect(saves()).toHaveLength(1);
  });

  it.each(["rejection", "conflict", "new edit"])("keeps the file results and draft for a deliberate retry after %s", async reason => {
    const { wrapper, emit, viewQuery, project, records, presets, saves, back, cancel, search, accept } = await editTemporaryPreset();
    await cancel();
    await back().trigger("click");
    await flushPromises();
    const pending = saves()[0]!;
    expect(pending.payload).toMatchObject({ presetId: records.id, view: { search: "复查" } });
    const rejected = reason !== "new edit";
    const failure = reason === "conflict" ? "视图已被修改" : "服务暂不可用";
    if (rejected) {
      if (reason === "conflict") {
        emit({ type: "preset.save", requestId: pending.requestId, payload: {
          error: { code: "preset_edit_conflict", path: "expectedRevision", message: failure },
        } });
      } else {
        emit({ type: "operation.failed", requestId: pending.requestId, payload: {
          operation: "preset.save", code: "BACKEND_UNAVAILABLE", message: failure,
        } });
      }
      await flushPromises();
      expect(presets.error).toBe(failure);
    } else {
      await search("再修改");
      await accept(pending);
    }
    const draft = rejected ? "复查" : "再修改";
    expect(viewQuery.search).toBe(draft);
    expect(presets.dirty).toBe(true);
    expect(presets.activePresetId).toBe(records.id);
    expect(saves()).toHaveLength(1);
    expect(useUiStore().activeView).toBe("files");
    const banner = wrapper.get('[data-testid="file-record-source"]');
    expect(banner.text()).toContain("陈工");
    if (rejected) expect(banner.text()).toContain(failure);
    expect(back().attributes("disabled")).toBeUndefined();
    if (reason === "conflict") return;
    await back().trigger("click");
    await flushPromises();
    expect(saves()).toHaveLength(2);
    const retry = saves()[1]!;
    expect(retry.payload).toMatchObject({
      presetId: records.id, expectedRevision: rejected ? "v1" : "v2", view: { search: draft },
    });
    await accept(retry, "v3");
    expect(useUiStore().activeView).toBe("tables");
    expect(presets.activePresetId).toBe(project.id);
    expect(viewQuery.search).toBe("陈工");
    expect(presets.dirty).toBe(false);
  });

  it.each(["return", "exited", "removed", "workspace", "material"])(
    "only completes a cross-table return for the current source after saving (%s)", async state => {
      const { wrapper, workspace, presets, saves, back, cancel, accept, posted, columns, revision, present, project } =
        await editTemporaryPreset(true);
      await cancel();
      await back().trigger("click");
      await flushPromises();
      const pending = saves()[0]!;
      expect(pending.payload).toMatchObject({ collection: "orders", presetId: "records", view: { search: "复查" } });
      expect(workspace.currentTable).toBe("orders");
      expect(back().attributes("disabled")).toBeDefined();
      if (state === "exited") await wrapper.get('[data-testid="file-record-exit"]').trigger("click");
      if (state === "material") {
        wrapper.getComponent({ name: "DocumentInspector" }).vm.$emit("locateMaterial", "source", "revision");
        await flushPromises();
        expect(wrapper.find('[data-testid="material-location"]').exists()).toBe(true);
      }
      if (state === "removed") workspace.setCollections([{ collection: "orders" }], { orders: "订单" });
      if (state === "workspace") {
        const session = useWorkspaceSessionStore();
        expect(session.applySession({
          contractVersion: "2.0", workspaceId: session.workspaces[1]!.workspaceId, sessionEpoch: 2,
          state: "openedWritable", openMode: "writable", writable: true, provisional: false, phase: "idle", errorCode: null,
        })).toBe(true);
      }
      await flushPromises();
      const previousView = useUiStore().activeView;
      posted.length = 0;
      await accept(pending);
      expect(saves()).toHaveLength(0);
      if (state !== "return") {
        expect(useUiStore().activeView).toBe(previousView);
        expect(posted.some(item => item.type === "table.selected")).toBe(false);
        expect(wrapper.find('[data-testid="file-record-source"]').exists()).toBe(state === "removed");
        return;
      }
      expect(workspace.currentTable).toBe("customers");
      useTableStore().setDatasetReady({ table: "customers", columns, revision,
        rows: [], offset: 0, limit: 500, totalRows: 0, mode: "remote" });
      await present("customers", [project]);
      expect(presets.activePresetId).toBe(project.id);
      expect(posted.filter(item => item.type === "table.queryRequested").at(-1)?.payload)
        .toMatchObject({ table: "customers", query: { keyword: "陈工" } });
    },
  );

  function setFilePageWithMissingRecord(documentId: string) {
    const summary = { matchedRecords: 4, linkedRecords: 3, documentCount: 5, version: "a" };
    useDocumentWorkspaceStore().setPage([{
      documentId, displayName: "a.txt", entryHandle: "renewed", relativePath: "docs/a.txt", extension: ".txt",
      availability: "available", mimeType: "text/plain", sizeBytes: 1, capabilities: [],
      effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z", formalVersion: 1, status: "active",
    }], null, 1, false, false, summary);
  }

  it.each(["reference", "hidden", "schema", "removed", "recovered", "unrelated"])(
    "uses only confirmed source labels after a cross-table file detour (%s)", async state => {
      const context = state === "reference"
        ? await showFileReferences("customers", true)
        : await startFileRecordSearch(undefined, ["person", "topic"]);
      const { wrapper, posted, emit, viewQuery, revision, documentId, workspace, present, schema } = context;
      const text = { editable: false, nullable: false, kind: "scalar" as const, dataType: "text" as const };
      const columns = [
        { ...text, name: "name", fieldId: "person", title: "经办人" },
        { ...text, name: "matter", fieldId: "topic", title: "事项" },
      ];
      useTableStore().setDatasetReady({
        table: "customers", columns, revision, mode: "remote", offset: 0, limit: 500, totalRows: 1,
        rows: [{ rowKey: "new", name: "陈工", matter: "新馆立项" }],
      });
      await flushPromises();
      viewQuery.visibleFields = ["name", "matter"];
      if (state === "reference") {
        const files = wrapper.getComponent(FileWorkspaceView);
        const workspaceScope = files.props("workspaceScope")!;
        const scope = { tableId: "customers", keyword: "陈工", filters: [] };
        files.vm.$emit("locateRecord", "orders", "signed", {
          recordSource: { workspaceScope, title: "客户", fields: [], scope, labelFields: ["person", "topic"] },
          query: "", folder: "", filters: [], logic: "and", filtersOpen: false, compact: false, tab: "preview", location: null,
          page: { workspaceScope, documentId, tableId: "orders", recordId: "signed", linkId: "receipt", offset: 0 },
        });
      } else {
        if (state === "hidden") viewQuery.visibleFields = ["name"];
        wrapper.getComponent(AppToolbar).vm.$emit("selectTable", "orders");
      }
      await flushPromises();
      expect(workspace.currentTable).toBe("orders");
      useRelationLookupStore().schema = schema("orders");
      emit({ type: "table.datasetReady", payload: {
        table: "orders", columns: [{ ...columns[0]!, fieldId: "other" }], revision,
        rows: [{ rowKey: "signed", name: "签收" }], offset: 0, limit: 500, totalRows: 1, mode: "remote",
      } });
      await present("orders");
      if (state === "unrelated") {
        workspace.setCollections([{ collection: "customers" }, { collection: "orders" }, { collection: "notes" }],
          { customers: "客户", orders: "订单", notes: "备注" });
      }
      if (state === "recovered") emit({ type: "realtime.recovered", payload: {
        contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
      } });
      if (state === "schema") emit({ type: "data.changed", payload: {
        contractVersion: "2.0", topic: "data.changed", eventId: "external", sequence: 1,
        occurredAt: "2026-09-09T01:00:00Z", schemaRevision: "changed", dataRevision: "data_0002",
        changeSetId: "external", tableId: "customers", recordIds: [], operation: "update",
      } });
      if (state === "removed") {
        workspace.setCollections([{ collection: "orders" }], { orders: "订单" });
        workspace.setCollections([{ collection: "customers" }, { collection: "orders" }], { customers: "客户", orders: "订单" });
      }
      await wrapper.get(state === "reference"
        ? '[data-testid="document-reference-return"]'
        : '[data-testid="file-record-cancel"]').trigger("click");
      await flushPromises();
      setFilePageWithMissingRecord(documentId);
      await flushPromises();
      posted.length = 0;
      await wrapper.get('[data-testid="file-record-gaps"]').trigger("click");
      await flushPromises();
      const requests = posted.filter(item => item.type === "document.unlinkedRecordsRequested");
      expect(requests).toHaveLength(1);
      expect(requests[0]!.payload).toMatchObject({
        recordScope: { tableId: "customers" },
        labelFields: state === "reference" || state === "unrelated" ? ["person", "topic"] : state === "hidden" ? ["person"] : [],
        offset: 0, limit: 50,
      });
    },
  );

  it("recomputes visible labels when cancelling a record choice and retrying its file list", async () => {
    const { wrapper, posted, emit, viewQuery, revision, filters, scope, documentId } =
      await startFileRecordSearch(undefined, ["person", "topic"]);
    const text = { editable: false, nullable: false, kind: "scalar" as const, dataType: "text" as const };
    const columns = [
      { ...text, name: "name", fieldId: "person", title: "经办人" },
      { ...text, name: "matter", fieldId: "topic", title: "事项" },
    ];
    useTableStore().setDatasetReady({
      table: "customers", columns, revision, mode: "remote", offset: 0, limit: 500, totalRows: 1,
      rows: [{ rowKey: "new", name: "陈工", matter: "新馆立项" }],
    });
    await flushPromises();
    viewQuery.visibleFields = ["name", "matter"];
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("change", {
      filters, summaries: [], groups: [], visibleFields: ["name"],
    });
    await flushPromises();
    expect(viewQuery.visibleFields).toEqual(["name"]);
    await wrapper.get('[data-testid="file-record-cancel"]').trigger("click");
    await flushPromises();

    const open = async (labelFields: string[]) => {
      const list = posted.filter(item => item.type === "document.listRequested").at(-1)!;
      expect(list.payload).toMatchObject({ query: { recordScope: scope } });
      setFilePageWithMissingRecord(documentId);
      await flushPromises();
      await wrapper.get('[data-testid="file-record-gaps"]').trigger("click");
      await flushPromises();
      const read = posted.filter(item => item.type === "document.unlinkedRecordsRequested").at(-1)!;
      expect(read.payload).toEqual({ recordScope: scope, labelFields, offset: 0, limit: 50 });
      return read;
    };
    const first = await open(["person"]);
    emit({ type: "document.unlinkedRecordsLoaded", requestId: first.requestId, payload: {
      tableId: "customers", matchedRecords: 4, linkedRecords: 3, offset: 0, version: "a",
      items: [{ recordId: "new", title: "陈工", summary: null }],
    } });
    await flushPromises();
    const row = () => document.querySelector('[data-testid="unlinked-record"]');
    expect(row()?.textContent).toContain("陈工");
    expect(row()?.textContent).not.toContain("新馆立项");
    viewQuery.visibleFields = [];
    await flushPromises();
    expect(row()).toBeNull();
    await wrapper.get('[data-testid="document-refresh"]').trigger("click");
    await flushPromises();
    const retry = await open([]);
    emit({ type: "document.unlinkedRecordsLoaded", requestId: retry.requestId, payload: {
      tableId: "customers", matchedRecords: 4, linkedRecords: 3, offset: 0, version: "a",
      items: [{ recordId: "new", title: "陈工", summary: "新馆立项" }],
    } });
    await flushPromises();
    expect(row()).toBeNull();
    expect(document.querySelector('[data-testid="unlinked-refresh"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="unlinked-records"]')?.textContent).not.toContain("新馆立项");
  });

  it.each(["different", "pending", "confirmed"])(
    "only exposes confirmed rows on return from a temporary record search (%s)", async state => {
      const { wrapper, posted, emit, columns, revision, filters, before } = await startFileRecordSearch();
      const requests = () => posted.filter(item => item.type === "table.queryRequested");
      const changeFilters = async (next: typeof filters) => {
        wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("change", {
          filters: next, summaries: [], visibleFields: ["name"], groups: [],
        });
        await flushPromises();
      };
      const respond = async (filtered: boolean) => {
        const { windowRequestId } = requests().at(-1)!.payload as TableQueryRequestedPayload;
        const rows = [{ rowKey: "ordinary-row", name: "普通记录" }];
        if (!filtered) rows.push({ rowKey: "other-row", name: "无关" });
        emit({ type: "table.datasetReady", payload: {
          table: "customers", columns, revision, rows, mode: "remote", offset: 0, limit: 500,
          totalRows: 2, filteredRows: rows.length, windowRequestId,
        } });
        await flushPromises();
      };
      await changeFilters([]);
      await respond(false);
      if (state !== "different") await changeFilters(filters);
      if (state === "confirmed") await respond(true);
      await wrapper.get('[data-testid="file-record-cancel"]').trigger("click");
      await flushPromises();
      const previous = requests().length;
      await wrapper.get('[data-testid="file-record-return"]').trigger("click");
      await flushPromises();
      expect(requests()).toHaveLength(previous + (state === "different" ? 1 : 0));
      expect(requests().at(-1)?.payload).toMatchObject({ query: before });
      const grid = wrapper.getComponent(GridHost);
      const toolbar = wrapper.getComponent(AppToolbar);
      if (state !== "confirmed") {
        grid.vm.$emit("selectionChange", { scope: "cell", rowKey: "other-row", field: "name" });
        await flushPromises();
        expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
        expect(grid.props("suspendRows")).toBe(true);
        expect(wrapper.find('[data-testid="table-summary"]').exists()).toBe(false);
        await respond(true);
      }
      expect(grid.props("suspendRows")).toBe(false);
      grid.vm.$emit("selectionChange", { scope: "cell", rowKey: "ordinary-row", field: "name" });
      await flushPromises();
      expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
      expect(wrapper.getComponent(ContentRecordPanel).props("row")).toMatchObject({ rowKey: "ordinary-row" });
    },
  );

  it("returns to the original results after changing a search to find another record for the file", async () => {
    const { wrapper, posted, viewQuery, before, scope } = await startFileRecordSearch();
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "暂查别处");
    await flushPromises();
    expect(viewQuery.search).toBe("暂查别处");
    await wrapper.get('[data-testid="file-record-cancel"]').trigger("click");
    await flushPromises();
    expect(posted.filter(item => item.type === "document.listRequested").at(-1)?.payload)
      .toMatchObject({ query: { recordScope: scope } });
    posted.length = 0;
    await wrapper.get('[data-testid="file-record-return"]').trigger("click");
    await flushPromises();
    expect(viewQuery.toQuery()).toEqual(before);
    expect(posted.filter(item => item.type === "table.queryRequested").at(-1)?.payload)
      .toMatchObject({ table: "customers", query: before });
    expect(posted.some(item => item.type === "recordDocumentLink.commit")).toBe(false);
  });

  it("keeps a failed return closed and lets a newer search supersede the retry", async () => {
    const { wrapper, posted, emit, columns, revision, before } = await startFileRecordSearch();
    const latest = () => posted.filter(item => item.type === "table.queryRequested").at(-1)!;
    const search = async (word: string) => {
      wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", word);
      await flushPromises();
    };
    await search("临时");
    await wrapper.get('[data-testid="file-record-cancel"]').trigger("click");
    await flushPromises();
    await wrapper.get('[data-testid="file-record-return"]').trigger("click");
    await flushPromises();
    expect(latest().payload).toMatchObject({ query: before });
    emit({ type: "operation.failed", payload: {
      operation: "query", code: "QUERY_FAILED", message: "读取失败",
      windowRequestId: (latest().payload as TableQueryRequestedPayload).windowRequestId,
    } });
    await flushPromises();
    expect(wrapper.getComponent(GridHost).props("suspendRows")).toBe(true);
    expect(wrapper.get(".reference-actions").text()).toContain("读取失败");
    await wrapper.get(".reference-actions button").trigger("click");
    await flushPromises();
    const retry = latest();
    expect(retry.payload).toMatchObject({ query: before, includeEditSchema: true });
    await search("最新");
    const newer = latest();
    expect(newer.payload).toMatchObject({ query: { keyword: "最新" }, includeEditSchema: true });
    expect(newer.requestId).not.toBe(retry.requestId);
    const page = {
      table: "customers", columns, revision, mode: "remote", offset: 0, limit: 500, totalRows: 2,
      editSchema: { table: "customers", schemaRevision: "s", columns: [] },
    };
    emit({ type: "table.pageLoaded", requestId: newer.requestId, payload: {
      ...page, rows: [], filteredRows: 0,
    } });
    await flushPromises();
    emit({ type: "table.pageLoaded", requestId: retry.requestId, payload: {
      ...page, rows: [{ rowKey: "ordinary-row", name: "普通记录" }], filteredRows: 1,
    } });
    await flushPromises();
    expect(useViewQueryStore().search).toBe("最新");
    expect(wrapper.getComponent(GridHost).props("suspendRows")).toBe(false);
    expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 0 行 · 全表 2 行");
    expect(useTableStore().allRows).toEqual([]);
  });

  it("cannot page or link the previous result while its replacement is pending", async () => {
    const { wrapper, posted, emit, columns, revision } = await showFileReferences("customers", true, true);
    await wrapper.get('[data-testid="document-reference-add"]').trigger("click");
    await flushPromises();
    const grid = wrapper.getComponent(GridHost);
    const initial = {
      table: "customers", columns, revision, rows: [{ rowKey: "old", name: "旧结果" }],
      offset: 0, limit: 500, totalRows: 1001, mode: "remote" as const,
      nextCursor: "old-cursor", hasMore: true,
    };
    useTableStore().setDatasetReady(initial);
    posted.length = 0;
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "铺位");
    await flushPromises();
    const requested = posted.find(item => item.type === "table.queryRequested")!.payload;
    expect(requested).toMatchObject({
      query: { keyword: "铺位" }, windowRequestId: expect.stringMatching(/\S/),
    });
    grid.vm.$emit("windowBoundary");
    grid.vm.$emit("selectionChange", { scope: "cell", rowKey: "old", field: "name" });
    await flushPromises();
    const confirm = wrapper.get('[data-testid="file-record-confirm"]');
    expect(confirm.attributes("disabled")).toBeDefined();
    expect(posted.some(item => item.type === "table.cursorRequested")).toBe(false);
    emit({ type: "table.datasetReady", payload: {
      ...initial, rows: [{ rowKey: "current", name: "铺位 05" }], nextCursor: "current-cursor",
      windowRequestId: (requested as TableQueryRequestedPayload).windowRequestId,
    } });
    await flushPromises();
    grid.vm.$emit("windowBoundary");
    grid.vm.$emit("selectionChange", { scope: "cell", rowKey: "current", field: "name" });
    await flushPromises();
    expect(posted.filter(item => item.type === "table.cursorRequested").map(item => item.payload))
      .toEqual([{ cursor: "current-cursor", windowRequestId: expect.stringMatching(/\S/) }]);
    expect(confirm.attributes("disabled")).toBeUndefined();
    await confirm.trigger("click");
    expect(wrapper.getComponent(ContentRecordPanel).props("row")).toMatchObject({ rowKey: "current" });
  });

  it.each(["task", "data", "reconnect", "exit", "new query", "search first", "refresh first", "sort first", "search denied"])(
    "respects the latest file navigation while a filtered refresh completes (%s)", async action => {
      const { wrapper, posted, emit, columns, revision, schema, filters, sorts } = await showFileReferences("customers", true);
      const calls = () => posted.filter(item => item.type === "table.queryRequested");
      const back = '[data-testid="document-reference-return"]';
      const table = useTableStore();
      const relation = useRelationLookupStore();
      posted.length = 0;
      if (action === "data") {
        emit({ type: "data.changed", payload: {
          contractVersion: "2.0", topic: "data.changed", eventId: "external", sequence: 1,
          occurredAt: "2026-09-09T01:00:00Z", schemaRevision: "s", dataRevision: "data_0002",
          changeSetId: "external", tableId: "customers", recordIds: ["ordinary-row"], operation: "update",
        } });
        await flushPromises();
        const reconcile = posted.find(item => item.type === "events.reconcile")!;
        emit({ type: "events.reconcile", requestId: reconcile.requestId, payload: { action: "refresh-data" } });
      } else {
        emit({ type: "task.changed", payload: {
          contractVersion: "2.0", topic: "task.changed", eventId: "backfill", sequence: 1,
          occurredAt: "2026-07-24T08:30:00Z", taskId: "formula", taskType: "formulaBackfill",
          state: "succeeded", progress: 1, cursor: "100", error: null,
        } });
      }
      await flushPromises();
      expect(calls()).toHaveLength(1);
      let refresh = calls()[0]!;
      expect(refresh.requestId).toBeTruthy();
      expect(refresh.payload).toMatchObject({ table: "customers", query: { filters, sorts, limit: 500 } });
      expect(table.datasetReady).toBe(false);
      if (action === "new query" || action === "data") {
        relation.schema = null;
        relation.loading = true;
      }
      await wrapper.get('[data-testid="document-reference-locate"]').trigger("click");
      await flushPromises();
      expect(calls()).toHaveLength(1);
      expect(wrapper.find(back).exists()).toBe(true);
      if (action === "exit") await wrapper.get('[data-testid="document-reference-exit"]').trigger("click");
      const ordinary = { rowKey: "ordinary-row", name: "普通记录" };
      const page = {
        table: "customers", columns, revision: { ...revision, dataRevision: 2 },
        offset: 0, limit: 500, totalRows: 1001, filteredRows: 1, rows: [ordinary], mode: "remote",
        editSchema: { table: "customers", schemaRevision: "s", columns: [] },
      };
      if (action === "search denied" || action === "search first" || action === "refresh first" || action === "sort first") {
        if (action === "sort first") {
          wrapper.getComponent(GridHost).vm.$emit("viewQueryChange", {
            headerFilters: [], sorts: [{ field: "name", direction: "asc" }], groups: [],
          });
        } else {
          wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "0007");
        }
        await flushPromises();
        expect(calls()).toHaveLength(2);
        const newer = calls()[1]!;
        const change = action === "sort first" ? { sorts: [{ field: "name", direction: "asc" }] } : { keyword: "0007" };
        expect(newer.payload).toMatchObject({ query: { ...change, limit: 500 }, includeEditSchema: true });
        const replacement = { rowKey: "0007", name: "普通记录" };
        const deliverOld = () => emit({ type: "table.pageLoaded", requestId: refresh.requestId, payload: page });
        expect(wrapper.find(back).exists()).toBe(false);
        if (action === "search denied") {
          emit({ type: "operation.failed", requestId: newer.requestId,
            payload: { operation: "query", code: "QUERY_FAILED", message: "offline" } });
          await flushPromises();
          deliverOld();
          await flushPromises();
          expect(calls()).toHaveLength(2);
          expect(table.error).toBeTruthy();
          expect(wrapper.find(back).exists()).toBe(false);
          expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(false);
          return;
        }
        if (action === "refresh first") {
          deliverOld();
          await flushPromises();
          expect(table.datasetReady).toBe(false);
        }
        emit({ type: "table.pageLoaded", requestId: newer.requestId, payload: { ...page, rows: [replacement] } });
        await flushPromises();
        if (action !== "refresh first") {
          deliverOld();
          await flushPromises();
        }
        expect(calls()).toHaveLength(2);
        expect(table.allRows).toEqual([replacement]);
        expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(false);
        expect(wrapper.getComponent(ContentRecordPanel).props("row")).toBeNull();
        expect(wrapper.find(back).exists()).toBe(false);
        expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 1 行 · 全表 1001 行");
        return;
      }
      if (action === "reconnect") {
        emit({ type: "realtime.recovered", payload: {
          contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
        } });
        await flushPromises();
        expect(calls()).toHaveLength(2);
        emit({ type: "table.pageLoaded", requestId: refresh.requestId, payload: page });
        await flushPromises();
        expect(table.datasetReady).toBe(false);
        expect(wrapper.find(back).exists()).toBe(true);
        refresh = calls()[1]!;
        expect(refresh.payload).toMatchObject({ query: { filters, sorts, limit: 500 } });
      }
      const ordinaryReads = calls().length;
      emit({ type: "table.pageLoaded", requestId: refresh.requestId, payload: page });
      await flushPromises();
      expect(table.allRows).toEqual([ordinary]);
      if (action === "exit") {
        expect(calls()).toHaveLength(1);
        expect(wrapper.find(back).exists()).toBe(false);
        expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 1 行 · 全表 1001 行");
        return;
      }
      expect(wrapper.find(back).exists()).toBe(true);
      if (action === "data" || action === "new query") {
        expect(calls()).toHaveLength(1);
        if (action === "new query") {
          wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "其他");
          await flushPromises();
        }
        relation.schema = schema("customers");
        relation.loading = false;
        await flushPromises();
      }
      expect(calls()).toHaveLength(ordinaryReads + 1);
      const next = calls()[ordinaryReads]!;
      if (action === "new query") {
        expect(next.payload).toMatchObject({ query: { keyword: "其他", limit: 500 } });
        expect(wrapper.find(back).exists()).toBe(false);
        return;
      }
      expect(next.requestId).toBeTruthy();
      expect(next.payload).toEqual({ table: "customers", query: {
        filters: [{ field: "public_id", operator: "eq", value: "target-row" }], sorts: [], offset: 0, limit: 1,
      } });
      const row = { rowKey: "target-row", name: "筛选外的依据" };
      mockTabulatorRef.current.getRows = () => [{ getIndex: () => row.rowKey, getData: () => row, scrollTo: async () => {} }];
      emit({ type: "table.pageLoaded", requestId: next.requestId, payload: { ...page, limit: 1, rows: [row] } });
      await flushPromises();
      expect(wrapper.getComponent(ContentRecordPanel).props("row")).toEqual(row);
      await wrapper.get(back).trigger("click");
      await flushPromises();
      expect(useUiStore().activeView).toBe("files");
      expect(calls()).toHaveLength(ordinaryReads + 2);
      const restore = calls().at(-1)!;
      expect(restore.payload).toMatchObject({ query: { filters, sorts, limit: 500 } });
      emit({ type: "table.pageLoaded", requestId: restore.requestId, payload: page });
      await flushPromises();
      expect(table.allRows).toEqual([ordinary]);
      expect(posted.some(item => item.type === "recordDocumentLink.commit")).toBe(false);
    },
  );

  it.each(["failed", "exit"])("restores a stale cursor reopen displaced by a file lookup (%s)", async outcome => {
    const { wrapper, posted, emit, columns, revision } = await showFileReferences("customers", true);
    useUiStore().navigate("tables");
    await flushPromises();
    const table = useTableStore();
    const grid = wrapper.getComponent(GridHost);
    const summary = '[data-testid="table-summary"]';
    const exit = '[data-testid="document-reference-exit"]';
    const reads = () => posted.filter(item => item.type === "table.queryRequested");
    const first = {
      table: "customers", columns, revision, offset: 0, limit: 500, totalRows: 1001, filteredRows: 700,
      mode: "remote", nextCursor: "more", hasMore: true, rows: [{ rowKey: "old", name: "铺位 04" }],
    };
    posted.length = 0;
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "铺位");
    await flushPromises();
    const initial = reads().at(-1)!.payload as TableQueryRequestedPayload;
    emit({ type: "table.datasetReady", payload: { ...first, windowRequestId: initial.windowRequestId } });
    await flushPromises();
    expect(wrapper.get(summary).text()).toBe("命中 700 行 · 全表 1001 行");
    grid.vm.$emit("windowBoundary");
    await flushPromises();
    const cursor = posted.find(item => item.type === "table.cursorRequested")!.payload;
    useUiStore().navigate("files");
    await flushPromises();
    emit({ type: "operation.failed", payload: {
      operation: "query.cursor", code: "query.cursor_stale", message: "expired",
      windowRequestId: (cursor as { windowRequestId: string }).windowRequestId,
    } });
    await flushPromises();
    expect(table.loading).toBe(true);
    const reopen = reads().at(-1)!.payload as TableQueryRequestedPayload;
    expect(reopen.windowRequestId).not.toBe(initial.windowRequestId);
    wrapper.getComponent(FileWorkspaceView).vm.$emit("locateRecord", "customers", "951");
    await flushPromises();
    const exact = reads().at(-1)!;
    expect(exact.requestId).toBeTruthy();
    expect(exact.payload).toMatchObject({ query: { filters: [{ value: "951" }], limit: 1 } });
    const count = reads().length;
    if (outcome === "exit") {
      await wrapper.get(exit).trigger("click");
      emit({ type: "table.pageLoaded", requestId: exact.requestId, payload: {
        ...first, rows: [{ rowKey: "951" }], limit: 1, filteredRows: 1, hasMore: false, nextCursor: null,
      } });
    } else {
      emit({ type: "operation.failed", requestId: exact.requestId,
        payload: { operation: "query", code: "BACKEND_UNAVAILABLE", message: "读取失败" } });
    }
    await flushPromises();
    emit({ type: "table.datasetReady", payload: { ...first, windowRequestId: reopen.windowRequestId } });
    await flushPromises();
    expect(reads()).toHaveLength(count + 1);
    expect(grid.attributes("inert")).toBeDefined();
    expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(true);
    let restore = reads().at(-1)!;
    expect(restore.requestId).toBeTruthy();
    expect(restore.payload).toMatchObject({ query: initial.query });
    if (outcome === "failed") {
      emit({ type: "operation.failed", requestId: restore.requestId,
        payload: { operation: "query", code: "BACKEND_UNAVAILABLE", message: "恢复失败" } });
      await flushPromises();
      expect(table.loading).toBe(false);
      expect(wrapper.get(exit).text()).toContain("重试");
      expect(grid.attributes("inert")).toBeDefined();
      await wrapper.get(exit).trigger("click");
      await flushPromises();
      expect(reads()).toHaveLength(count + 2);
      restore = reads().at(-1)!;
      expect(restore.payload).toMatchObject({ query: initial.query });
    }
    const rows = [{ rowKey: "current", name: "铺位 05" }];
    emit({ type: "table.pageLoaded", requestId: restore.requestId, payload: { ...first, rows, filteredRows: 699 } });
    await flushPromises();
    expect(table.loading).toBe(false);
    expect(table.allRows).toEqual(rows);
    expect(table.error).toBeNull();
    expect(grid.attributes("inert")).toBeUndefined();
    expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(false);
    expect(wrapper.get(summary).text()).toBe("命中 699 行 · 全表 1001 行");
  });

  it.each(["search", "cursor", "nested recovery"])("settles a rejected recovery that replaced a %s read", async kind => {
    const { wrapper, posted, emit, columns, revision } = await showFileReferences("customers", true, true);
    await wrapper.get('[data-testid="document-reference-add"]').trigger("click");
    await flushPromises();
    const grid = wrapper.getComponent(GridHost);
    const table = useTableStore();
    const reads = () => posted.filter(item => item.type === "table.queryRequested");
    const search = wrapper.getComponent({ name: "ViewQueryControls" });
    const confirm = wrapper.get('[data-testid="file-record-confirm"]');
    const first = {
      table: "customers", columns, revision, offset: 0, limit: 500, totalRows: 1001, filteredRows: 700,
      mode: "remote", nextCursor: "more", hasMore: true, rows: [{ rowKey: "old", name: "铺位 04" }],
    };
    posted.length = 0;
    search.vm.$emit("keywordChange", "铺位");
    await flushPromises();
    const initial = reads().at(-1)!.payload as TableQueryRequestedPayload;
    emit({ type: "table.datasetReady", payload: { ...first, windowRequestId: initial.windowRequestId } });
    await flushPromises();
    if (kind === "cursor") {
      grid.vm.$emit("windowBoundary");
      await flushPromises();
      const cursor = posted.find(item => item.type === "table.cursorRequested")!.payload;
      expect(cursor).toMatchObject({ cursor: "more", windowRequestId: expect.any(String) });
      emit({ type: "operation.failed", payload: {
        operation: "query.cursor", code: "query.cursor_stale", message: "expired",
        windowRequestId: (cursor as { windowRequestId: string }).windowRequestId,
      } });
      expect(table.loading).toBe(true);
      await flushPromises();
      expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("全表 1001 行");
    } else search.vm.$emit("keywordChange", "铺位 05");
    await flushPromises();
    const previous = reads().at(-1)!.payload as TableQueryRequestedPayload;
    expect(previous.windowRequestId).not.toBe(initial.windowRequestId);
    const recover = async () => {
      emit({ type: "realtime.recovered", payload: {
        contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
      } });
      await flushPromises();
      return reads().at(-1)!.requestId;
    };
    const before = kind === "nested recovery" ? await recover() : undefined;
    const recovery = await recover();
    expect(recovery).toBeTruthy();
    const count = reads().length;
    emit({ type: "operation.failed", requestId: recovery,
      payload: { operation: "query", code: "QUERY_FAILED", message: "disconnected" } });
    await flushPromises();
    expect(table.loading).toBe(false);
    expect(table.error).toBeTruthy();
    if (before) emit({ type: "table.pageLoaded", requestId: before, payload: first });
    emit({ type: "table.datasetReady", payload: { ...first, windowRequestId: previous.windowRequestId } });
    grid.vm.$emit("selectionChange", { scope: "cell", rowKey: "old", field: "name" });
    await flushPromises();
    expect(table.error).toBeTruthy();
    expect(confirm.attributes("disabled")).toBeDefined();
    expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("全表 1001 行");
    expect(reads()).toHaveLength(count);
    fireKey("r", { ctrlKey: true });
    await flushPromises();
    const retry = reads().at(-1)!;
    expect(reads()).toHaveLength(count + 1);
    expect(retry.requestId).toBeTruthy();
    expect(retry.payload).toMatchObject({ query: { keyword: kind === "cursor" ? "铺位" : "铺位 05" } });
    const rows = [{ rowKey: "current", name: "铺位 05" }];
    emit({ type: "table.pageLoaded", requestId: retry.requestId, payload: {
      ...first, rows, filteredRows: 1, hasMore: false, nextCursor: null,
    } });
    await flushPromises();
    expect(table.allRows).toEqual(rows);
    expect(table.error).toBeNull();
    grid.vm.$emit("selectionChange", { scope: "cell", rowKey: "current", field: "name" });
    await flushPromises();
    expect(confirm.attributes("disabled")).toBeUndefined();
    expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 1 行 · 全表 1001 行");
  });

  it.each(["cancel", "follow", "pinned"])("returns from adding to a pinned list (%s)", async action => {
    const { wrapper, documentId, posted, emit } = await showFileReferences("customers", true, true);
    const original = useDocumentWorkspaceStore().primaryEntry!;
    const last = (type: string) => posted.filter(item => item.type === type).at(-1)!;
    const reply = (type: string, payload: unknown, response = type) =>
      emit({ type: response, requestId: last(type).requestId, payload });
    const read = "recordDocumentLink.listByDocument";
    const pin = "12345678-1234-4123-8123-111111111111";
    const empty = { total: 0, items: [], recordCount: 0, followCount: 0, pinnedCount: 0, followRecordCount: 0, pinnedRecordCount: 0 };
    const click = async (testId: string) => {
      await wrapper.get(`[data-testid="${testId}"]`).trigger("click");
      await flushPromises();
    };
    await click("document-references-refresh");
    reply(read, empty);
    await flushPromises();
    await click("reference-scope-pinned");
    expect(last(read).payload).toMatchObject({ versionScope: "pinned" });
    reply(read, empty);
    await flushPromises();
    await click("document-reference-add");
    const link = { contractVersion: "1.0", linkId: "new-use", tableId: "customers", recordId: "ordinary-row",
      documentId, role: "reference", revisionId: action === "pinned" ? pin : null, order: 0 };
    if (action === "cancel") await click("file-record-cancel");
    else {
      wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "cell", rowKey: "ordinary-row", field: "name" });
      await flushPromises();
      await click("file-record-confirm");
      wrapper.getComponent(ContentRecordPanel).vm.$emit("linked", { link, revision: "saved" });
      await flushPromises();
    }
    expect(useUiStore().activeView).toBe("files");
    reply("document.listRequested", { entries: [original], nextCursor: null, topologyRevision: 1 }, "document.listLoaded");
    await flushPromises();
    const following = action === "follow";
    expect(last(read).payload).toEqual({ documentId, offset: 0, limit: 20, versionScope: following ? "all" : "pinned" });
    const observed = following ? { followCount: 1, followRecordCount: 1 } : { pinnedCount: 1, pinnedRecordCount: 1 };
    reply(read, action === "cancel" ? empty : {
      ...empty, ...observed, recordCount: 1, items: [{ link, revision: "saved", recordAvailable: true }], total: 1,
    });
    await flushPromises();
    expect(wrapper.get('[aria-pressed="true"][data-testid^="reference-scope-"]').attributes("data-testid"))
      .toBe(following ? "reference-scope-all" : "reference-scope-pinned");
    const marked = wrapper.find('[data-testid="document-reference"][aria-current="true"]');
    if (action === "cancel") expect(marked.exists()).toBe(false);
    else expect(marked.attributes("data-link-id")).toBe(link.linkId);
  });

  it("starts from the one highlighted file after Ctrl toggling a lookalike", async () => {
    const { wrapper, documentId } = await showFileReferences("customers", true, true);
    const files = useDocumentWorkspaceStore();
    const source = files.primaryEntry!;
    files.setEntries([source, { ...source, entryHandle: "other", relativePath: "other/a.txt",
      documentId: "22222222-2222-4222-8222-222222222222" }]);
    await flushPromises();
    const other = wrapper.get('[data-testid="document-row-other"]');
    const add = '[data-testid="document-reference-add"]';
    await other.trigger("click", { ctrlKey: true });
    expect(wrapper.find(add).exists()).toBe(false);
    await other.trigger("click", { ctrlKey: true });
    expect(other.attributes("aria-selected")).toBe("false");
    expect(files.selectedHandles).toEqual([source.entryHandle]);
    await wrapper.get(add).trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-testid="file-record-choice"]').text()).toContain(source.relativePath);
    wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "cell", rowKey: "ordinary-row", field: "name" });
    await flushPromises();
    await wrapper.get('[data-testid="file-record-confirm"]').trigger("click");
    expect(wrapper.getComponent(ContentRecordPanel).props("sourceDocument")).toMatchObject({ documentId });
  });

  it.each(["cancel", "switch", "leave", "invalidate", "confirm"])(
    "requires a fresh single selection when linking from the file (%s)", async action => {
      const { wrapper, posted, documentId } = await showFileReferences("customers", true, action !== "switch");
      const grid = wrapper.getComponent(GridHost);
      const panel = wrapper.getComponent(ContentRecordPanel);
      const files = useDocumentWorkspaceStore();
      const source = files.primaryEntry!;
      const confirm = '[data-testid="file-record-confirm"]';
      const cancel = '[data-testid="file-record-cancel"]';
      const removeEarlierSelection = vi.fn();
      mockTabulatorRef.current.getRanges = () => [{ remove: removeEarlierSelection }];
      await wrapper.get('[data-testid="document-reference-add"]').trigger("click");
      await flushPromises();
      expect(useUiStore().activeView).toBe("tables");
      expect(wrapper.get(confirm).attributes("disabled")).toBeDefined();
      expect(panel.props("row")).toBeNull();
      expect(removeEarlierSelection).toHaveBeenCalled();
      const select = () => grid.vm.$emit("selectionChange", { scope: "cell", rowKey: "ordinary-row", field: "name" });
      select();
      await flushPromises();
      expect(wrapper.get(confirm).attributes("disabled")).toBeUndefined();
      grid.vm.$emit("selectionChange", { scope: "multiple" });
      await flushPromises();
      expect(wrapper.get(confirm).attributes("disabled")).toBeDefined();
      select();
      await flushPromises();
      if (action === "cancel") {
        await wrapper.get(cancel).trigger("click");
        await flushPromises();
        expect(useUiStore().activeView).toBe("files");
        // The remounted file page consumes its return anchor immediately, then waits for fresh grants.
        expect(files.primaryEntry).toBeNull();
        files.setEntries([
          { ...source, entryHandle: "lookalike", documentId: "22222222-2222-4222-8222-222222222222" },
          { ...source, entryHandle: "fresh" },
        ]);
        await flushPromises();
        expect(files.primaryEntry).toMatchObject({ entryHandle: "fresh", documentId });
        expect(wrapper.get('[data-testid="document-references-toggle"]').attributes("aria-expanded")).toBe("true");
      } else if (action === "switch") {
        wrapper.getComponent(AppToolbar).vm.$emit("selectTable", "orders");
        await flushPromises();
        expect(wrapper.get(confirm).attributes("disabled")).toBeDefined();
        expect(panel.props("row")).toBeNull();
      } else {
        await wrapper.get(confirm).trigger("click");
        await flushPromises();
        expect(panel.props()).toMatchObject({ show: true, documentsOnly: true, sourceDocument: { documentId, revisionId: null },
          row: { rowKey: "ordinary-row" } });
        if (action === "leave") useUiStore().navigate("home");
        if (action === "invalidate") grid.vm.$emit("selectionChange", { scope: "table" });
        await flushPromises();
        const link = { contractVersion: "1.0", linkId: "new-link", tableId: "customers", recordId: "ordinary-row",
          documentId, role: "reference", order: 0 };
        panel.vm.$emit("linked", { link: { ...link, documentId: "another" }, revision: "other" });
        await flushPromises();
        expect(useUiStore().activeView).not.toBe("files");
        panel.vm.$emit("linked", { link, revision: "created" });
        await flushPromises();
        expect(useUiStore().activeView).toBe(action === "leave" ? "home" : action === "confirm" ? "files" : "tables");
        if (action !== "confirm") expect(panel.props("show")).toBe(false);
      }
      expect(posted.filter(item => item.type === "recordDocumentLink.commit")).toEqual([]);
    },
  );

  it.each([
    ["success", "data"], ["failure", "data"], ["leave", "data"], ["failure", "filtered"],
    ["success", "schema"], ["failure", "schema"], ["leave", "schema"],
    ["success", "recovery"], ["failure", "recovery"], ["leave", "recovery"],
    ["success", "cursor"], ["failure", "cursor"], ["switch", "cursor"],
  ] as const)(
    "settles a submitted file link through background refreshes (%s, %s)", async (outcome, reason) => {
      const { wrapper, posted, emit, documentId, revision, columns, filters, sorts } = await showFileReferences("customers", true, true);
      const original = useDocumentWorkspaceStore().primaryEntry!;
      const windowed = reason === "recovery" || reason === "cursor";
      const table = useTableStore();
      const first = {
        table: "customers", columns, revision, totalRows: 1001, mode: "remote" as const, offset: 0, limit: 500,
        querySnapshot: { snapshotId: "q", digest: "d", databaseId: "session-1", table: "customers",
          schemaRevision: "s", dataRevision: 1, normalizedQuery: {} },
        nextCursor: "next", hasMore: true,
        rows: Array.from({ length: 500 }, (_, i) => ({ rowKey: "first-" + i, name: "普通记录" })),
      };
      if (windowed) {
        table.setDatasetReady(first);
        const active = reason === "cursor" ? 499 : 0;
        expect(table.appendWindow({ ...first, offset: 500, nextCursor: "last",
          rows: first.rows.map((row, i) => ({ ...row, rowKey: i === active ? "ordinary-row" : "second-" + i })),
        })).toBe(true);
        if (reason === "cursor") expect(table.beginNextWindow()).toBe("last");
        await flushPromises();
      }
      const calls = (type: string) => posted.filter(item => item.type === type);
      const respond = (type: string, payload: unknown, reply = type) => {
        const call = calls(type).at(-1)!;
        expect(call?.requestId, type).toBeTruthy();
        emit({ type: reply, requestId: call.requestId, payload });
      };
      await wrapper.get('[data-testid="document-reference-add"]').trigger("click");
      await flushPromises();
      const match = {
        ...first, filteredRows: 1, nextCursor: null, hasMore: false,
        querySnapshot: { ...first.querySnapshot, normalizedQuery: { keyword: "0005", sorts } },
        rows: [{ rowKey: "ordinary-row", name: "铺位 0005 号" }],
      };
      if (reason === "filtered") {
        useViewQueryStore().filters = [];
        wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "0005");
        await flushPromises();
        expect(calls("table.queryRequested").at(-1)?.payload).toMatchObject({ query: { keyword: "0005" } });
        const { windowRequestId } = calls("table.queryRequested").at(-1)!.payload as TableQueryRequestedPayload;
        emit({ type: "table.datasetReady", payload: { ...match, windowRequestId } });
        await flushPromises();
      }
      wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "cell", rowKey: "ordinary-row", field: "name" });
      await flushPromises();
      await wrapper.get('[data-testid="file-record-confirm"]').trigger("click");
      await flushPromises();
      respond("schema.getTable", { tableId: "customers", fields: [] });
      respond("contentProfile.load", { error: { code: "content_profile.not_found", message: "missing" } });
      await flushPromises();
      const documents = { entries: [original], nextCursor: null, topologyRevision: 1 };
      respond("document.listRequested", documents, "document.listLoaded");
      respond("recordDocumentLink.list", { items: [] });
      await flushPromises();
      const create = () => document.querySelector<HTMLButtonElement>('[data-testid="content-link-create"]');
      expect(create()?.disabled).toBe(false);
      create()!.click();
      await flushPromises();
      respond("document.listRequested", documents, "document.listLoaded");
      await flushPromises();
      const commit = "recordDocumentLink.commit";
      expect(calls(commit)).toHaveLength(1);
      const { link } = calls(commit)[0]!.payload as { link: { linkId: string } };
      expect(link).toMatchObject({ documentId, tableId: "customers", recordId: "ordinary-row" });
      const refreshes = calls("table.selected").length;
      const queryCount = calls("table.queryRequested").length;
      const clearHistory = vi.spyOn(useHistoryStore(), "clear");
      if (reason === "recovery") {
        emit({ type: "realtime.recovered", payload: {
          contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
        } });
        await flushPromises();
        expect(calls("table.queryRequested").at(-1)?.payload).toMatchObject({ query: { offset: 0, limit: 500 } });
        respond("table.queryRequested", first, "table.pageLoaded");
        await flushPromises();
        expect(table.allRows).toHaveLength(500);
      } else if (reason === "cursor") {
        emit({ type: "operation.failed", payload: {
          operation: "query.cursor", code: "query.cursor_stale", message: "cursor expired",
        } });
        await flushPromises();
        expect(table.loading).toBe(true);
        expect(calls("table.queryRequested").at(-1)?.payload).toMatchObject({ query: { offset: 0, limit: 500 } });
      } else if (reason === "schema") {
        emit({ type: "data.changed", payload: {
          contractVersion: "2.0", topic: "data.changed", eventId: "external", sequence: 1,
          occurredAt: "2026-09-09T01:00:00Z", schemaRevision: "s", dataRevision: "data_0002",
          changeSetId: "external", tableId: "customers", recordIds: ["ordinary-row"], operation: "update",
        } });
        await flushPromises();
        respond("events.reconcile", { action: "reload-schema" });
        await flushPromises();
      }
      for (const sequence of windowed ? [] : [12, 13]) {
        emit({ type: "task.changed", payload: { contractVersion: "2.0", topic: "task.changed",
          eventId: "backfill-" + sequence, sequence, occurredAt: "2026-07-24T08:30:00Z", taskId: "formula-" + sequence,
          taskType: "formulaBackfill", state: "succeeded", progress: 1, cursor: "100", error: null } });
        await flushPromises();
      }
      expect(calls("table.selected")).toHaveLength(refreshes);
      if (!windowed) expect(calls("table.queryRequested")).toHaveLength(queryCount);
      expect(wrapper.getComponent(ContentRecordPanel).props("show")).toBe(true);
      expect(wrapper.getComponent(ContentRecordPanel).props("row")).toMatchObject({ rowKey: "ordinary-row" });
      expect(create()?.disabled).toBe(true);
      create()!.click();
      await flushPromises();
      expect(calls(commit)).toHaveLength(1);
      if (outcome === "switch") {
        wrapper.getComponent(AppToolbar).vm.$emit("selectTable", "orders");
        await flushPromises();
      } else if (outcome === "leave") {
        useUiStore().navigate("home");
        await flushPromises();
      }
      respond(commit, outcome === "failure"
        ? { error: { code: "record_document_link.write_failed", message: "关联写入失败" } }
        : { link, revision: "created" });
      await flushPromises();
      expect(calls(commit)).toHaveLength(1);
      if (outcome === "switch") {
        expect(useWorkspaceStore().currentTable).toBe("orders");
        expect(useUiStore().activeView).toBe("tables");
        expect(wrapper.getComponent(ContentRecordPanel).props("show")).toBe(false);
        return;
      }
      expect(calls("table.selected")).toHaveLength(refreshes);
      if (!windowed) {
        const reads = calls("table.queryRequested");
        expect(reads).toHaveLength(queryCount + 1);
        const query = reason === "filtered" ? { keyword: "0005", filters: [], sorts } : { filters, sorts };
        const result = reason === "filtered" ? match : first;
        expect(reads.at(-1)?.requestId).toBeTruthy();
        expect(reads.at(-1)?.payload).toMatchObject({
          table: "customers", query, includeEditSchema: true,
        });
        respond("table.queryRequested", {
          ...result, editSchema: { table: "customers", schemaRevision: "s", columns: [] },
        }, "table.pageLoaded");
        await flushPromises();
        expect(table.allRows).toEqual(result.rows);
      }
      expect(clearHistory).toHaveBeenCalledTimes(reason === "schema" ? 1 : 0);
      if (outcome === "leave") {
        expect(useUiStore().activeView).toBe("home");
      } else if (outcome === "failure") {
        expect(useUiStore().activeView).toBe("tables");
        expect(document.body.textContent).toContain("关联写入失败");
      } else {
        expect(useUiStore().activeView).toBe("files");
        respond("document.listRequested", documents, "document.listLoaded");
        await flushPromises();
        respond("recordDocumentLink.listByDocument", { total: 1, items: [{ link, revision: "created", recordAvailable: true }] });
        await flushPromises();
        expect(wrapper.get('[data-testid="document-reference"][aria-current="true"]').attributes("data-link-id")).toBe(link.linkId);
      }
    },
  );

  async function startFileReference(initialTable: string, restoreView = false, range?: "prior" | "new") {
    const { wrapper, posted, emit, columns, revision, viewQuery, filters, sorts, schema, present, workspace } =
      await showFileReferences(initialTable, restoreView, false, range !== undefined);
    if (range === "prior") {
      installOrdinaryRange();
      useRevisionHistoryStore().setSelection({ scope: "multiple" });
    } else {
      useRevisionHistoryStore().setSelection({ scope: "cell", itemId: "ordinary-row", field: "name" });
    }
    const selectsBeforeClick = posted.filter(message => message.type === "table.selected").length;
    await wrapper.get('[data-testid="document-reference-locate"]').trigger("click");
    expect(useUiStore().activeView).toBe("tables");
    expect(workspace.currentTable).toBe("customers");
    if (initialTable === "customers") {
      expect(posted.filter(message => message.type === "table.selected")).toHaveLength(selectsBeforeClick);
    } else {
      useRelationLookupStore().schema = schema("customers");
      if (restoreView) {
        const rows = [{ rowKey: "A", name: "A" }, { rowKey: "target-row", name: "B" }, { rowKey: "C", name: "C" }];
        emit({ type: "table.datasetReady", payload: { table: "customers", columns, revision,
          rows, offset: 0, limit: 500, totalRows: rows.length, mode: "remote" } });
        await present("customers", [{
          id: "only-c", collection: "customers", name: "仅 C", scope: "personal", revision: "p", emittedEvents: [],
          view: { layout: "table", filters: [], sorts: [], search: "C", visibleFields: ["name"], isDefault: true },
        }]);
      }
    }
    await flushPromises();
    const request = posted.filter(message => message.type === "table.queryRequested" && message.requestId).at(-1)!;
    expect(request.payload).toEqual({ table: "customers", query: {
      filters: [{ field: "public_id", operator: "eq", value: "target-row" }], sorts: [], offset: 0, limit: 1,
    } });

    // Until the exact result arrives the previous table page can still emit selection events.
    if (initialTable === "customers") {
      const toolbar = wrapper.getComponent(AppToolbar);
      const panel = wrapper.getComponent(ContentRecordPanel);
      expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
      expect(panel.props("row")).toBeNull();
      wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "cell", rowKey: "ordinary-row", field: "name" });
      await flushPromises();
      expect(panel.props("row")).toBeNull();
      expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
    }

    return { wrapper, posted, emit, request, columns, revision, viewQuery, filters, sorts, schema, selectsBeforeClick, present };
  }

  it.each(["reselect", "recover", "restore", "clear"])(
    "projects the changed view when an exact row restoration is handled by %s", async action => {
      const { wrapper, posted, emit, request, columns, revision, schema } = await startFileReference(action === "recover" ? "customers" : "orders", true);
      const table = useTableStore();
      const relations = useRelationLookupStore();
      const install = () => relations.acceptContext(relations.generation, schema("customers"), [{
        lookupId: "customers.amount", collection: "customers", fieldKey: "amount", displayName: "Amount",
        path: [{ relationId: "customers.contract" }], source: { kind: "target_field", fieldRef: "contracts.amount" },
        outputType: "decimal", revision: 1, state: "valid", diagnostics: [], dependencies: [],
      }], { contract: "vibetable.relation-capabilities.v1", relationReadV1: true,
        relationEditV1: true, lookupQueryV1: true });
      install();
      const element = document.createElement("div");
      mockTabulatorRef.current.getRows = () => table.allRows.map(row => ({
        getIndex: () => row.rowKey, getData: () => row, scrollTo: async () => {}, getElement: () => element,
      }));
      const page = { table: "customers", columns, revision, offset: 0, totalRows: 1001, filteredRows: 1, mode: "remote" as const };
      emit({ type: "table.pageLoaded", requestId: request.requestId, payload: {
        ...page, limit: 1, rows: [{ rowKey: "target-row", name: "0951" }],
      } });
      await flushPromises();
      const lookups = () => posted.filter(item => item.type === "lookup.query");
      expect(lookups().at(-1)?.payload).toMatchObject({ query: { filters: [{ value: "target-row" }], limit: 1 } });
      const read = () => posted.filter(item => item.type === "table.queryRequested").at(-1)!;
      posted.length = 0;
      const clear = action === "clear";
      wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", clear ? "" : "0007");
      await flushPromises();
      const first = read();
      expect(first.payload).toMatchObject({ query: { limit: 500 } });
      if (!clear) expect(first.payload).toMatchObject({ query: { keyword: "0007" } });
      expect(lookups()).toHaveLength(0);
      if (action === "reselect" || clear) {
        wrapper.getComponent(AppToolbar).vm.$emit("selectTable", "customers");
      } else if (action === "recover") {
        emit({ type: "realtime.recovered", payload: {
          contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
        } });
      }
      await flushPromises();
      const current = read();
      if (clear) {
        expect(posted.at(-1)?.type).toBe("table.selected");
        const rows = Array.from({ length: 500 }, (_, i) => ({ rowKey: String(i), name: String(i) }));
        emit({ type: "table.datasetReady", payload: {
          ...page, rows, limit: 500, filteredRows: 1001, nextCursor: "more", hasMore: true,
        } });
        await flushPromises();
        expect(lookups().length).toBeGreaterThan(0);
        for (const projection of lookups()) {
          const { query } = projection.payload as WebPayloadMap["lookup.query"];
          expect(query.keyword ?? "").toBe("");
          expect(query.limit).toBe(500);
        }
        expect(table.allRows).toEqual(rows);
        expect(table.nextCursor).toBe("more");
        return;
      }
      if (action !== "restore") expect(current.requestId).not.toBe(first.requestId);
      expect(current.payload).toMatchObject({ query: { keyword: "0007" } });
      const result = { ...page, rows: [{ rowKey: "seven", name: "0007" }], limit: 500,
        ...(action === "reselect" ? { editSchema: { table: "customers", schemaRevision: "s", columns: [] } } : {}),
      };
      if (action === "recover") install();
      emit({ type: "table.pageLoaded", requestId: current.requestId, payload: result });
      await flushPromises();
      if (action !== "restore") emit({ type: "table.pageLoaded", requestId: first.requestId, payload: result });
      await flushPromises();
      expect(table.allRows).toEqual(result.rows);
      expect(lookups().length).toBeGreaterThan(0);
      for (const projection of lookups()) {
        expect(projection.payload).toMatchObject({ query: { keyword: "0007", limit: 500 } });
      }
    },
  );

  it("retires the source file as soon as a different same-table target starts waiting for schema", async () => {
    const { wrapper, posted } = await startFileReference("customers");
    const back = '[data-testid="document-reference-return"]';
    expect(wrapper.find(back).exists()).toBe(true);
    const relation = useRelationLookupStore();
    relation.schema = null;
    relation.loading = true;
    posted.length = 0;
    wrapper.getComponent(GridHost).vm.$emit("lookupSource", {
      collection: "customers", collectionLabel: "客户", itemId: "other", recordLabel: "另一份", fieldId: "", fieldLabel: "", value: null,
    });
    await flushPromises();
    expect(posted.some(message => message.type === "table.queryRequested")).toBe(false);
    expect(wrapper.find(back).exists()).toBe(false);
  });

  it("tracks the latest same-table relation when a file lookup is replaced before rendering", async () => {
    const { wrapper, posted, emit, request, columns, revision } = await startFileReference("customers");
    const grid = wrapper.getComponent(GridHost);
    const panel = wrapper.getComponent(ContentRecordPanel);
    const toolbar = wrapper.getComponent(AppToolbar);
    const follow = async (itemId: string) => {
      grid.vm.$emit("lookupSource", { collection: "customers", collectionLabel: "客户", itemId,
        recordLabel: itemId, fieldId: "", fieldLabel: "", value: null });
      await flushPromises();
      const exact = posted.filter(item => item.type === "table.queryRequested" && item.requestId).at(-1)!;
      expect(exact.payload).toMatchObject({ query: { filters: [{ value: itemId }] } });
      expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
      expect(panel.props("row")).toBeNull();
      return exact;
    };
    const loaded = async (query: typeof request, rowKey: string) => {
      const rowElement = document.createElement("div");
      mockTabulatorRef.current.getRows = () => [{ getIndex: () => rowKey, getData: () => ({ rowKey }),
        scrollTo: async () => {}, getElement: () => rowElement }];
      emit({ type: "table.pageLoaded", requestId: query.requestId, payload: { table: "customers", columns, revision,
        rows: [{ rowKey, name: rowKey }], offset: 0, limit: 1, totalRows: 1, mode: "remote" } });
      await flushPromises();
    };
    const returnToFile = () => wrapper.find('[data-testid="document-reference-return"]').exists();
    expect(returnToFile()).toBe(true);
    const latest = await follow("related-row");
    expect(returnToFile()).toBe(false);
    await loaded(latest, "related-row");
    expect(panel.props("row")).toMatchObject({ rowKey: "related-row" });
    await loaded(request, "target-row");
    expect(returnToFile()).toBe(false);
    expect(panel.props("row")).toMatchObject({ rowKey: "related-row" });
    const next = await follow("next-row");
    grid.vm.$emit("selectionChange", { scope: "row", rowKey: "related-row" });
    await flushPromises();
    expect(panel.props("row")).toBeNull();
    await loaded(next, "next-row");
    expect(panel.props("row")).toMatchObject({ rowKey: "next-row" });
    expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
  });

  it.each(["failure", "exit"])("reapplies the interrupted default filter after first cross-table file lookup %s", async outcome => {
    const { wrapper, emit, posted, request, columns, revision } = await startFileReference("orders", true);
    const queries = () => posted.filter(item => item.type === "table.queryRequested");
    const guarded = () => wrapper.getComponent(DataSourceViewBar).props("exportDisabled");
    const exit = '[data-testid="document-reference-exit"]';
    expect(queries()).toHaveLength(2);
    expect(queries()[0]?.requestId).toBeFalsy();
    expect(queries()[0]?.payload).toMatchObject({ query: { keyword: "C", limit: 500 } });
    const page = { table: "customers", columns, revision, offset: 0, totalRows: 1, mode: "remote" as const };
    if (outcome === "exit") {
      await wrapper.get(exit).trigger("click");
      emit({ type: "table.pageLoaded", requestId: request.requestId, payload: {
        ...page, rows: [{ rowKey: "target-row", name: "B" }], limit: 1,
      } });
    } else {
      emit({ type: "operation.failed", requestId: request.requestId, payload: {
        operation: "query", code: "BACKEND_UNAVAILABLE", message: "读取失败",
      } });
    }
    await flushPromises();
    expect(guarded()).toBe(true);
    expect(queries()).toHaveLength(3);
    const restore = queries()[2]!;
    expect(restore.requestId).toBeTruthy();
    expect(queries()[0]?.payload).toEqual({
      ...restore.payload as TableQueryRequestedPayload, windowRequestId: expect.stringMatching(/\S/),
    });
    const grid = wrapper.getComponent(GridHost);
    expect(grid.attributes("inert")).toBeDefined();
    grid.vm.$emit("selectionChange", { scope: "row", rowKey: "A" });
    await flushPromises();
    expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(false);
    expect(wrapper.getComponent(ContentRecordPanel).props("row")).toBeNull();
    emit({ type: "table.pageLoaded", requestId: restore.requestId, payload: {
      ...page, rows: [{ rowKey: "C", name: "C" }], limit: 500,
    } });
    await flushPromises();
    expect(useTableStore().allRows.map(row => row.rowKey)).toEqual(["C"]);
    expect(grid.attributes("inert")).toBeUndefined();
    expect(wrapper.find(exit).exists()).toBe(false);
    expect(guarded()).toBe(false);
    grid.vm.$emit("selectionChange", { scope: "row", rowKey: "C" });
    await flushPromises();
    expect(wrapper.getComponent(ContentRecordPanel).props("row")).toMatchObject({ rowKey: "C" });
  });

  it.each(["exit", "failed", "select while waiting"])(
    "does not offer table history for a visible ordinary multi-selection during same-table lookup (%s)", async outcome => {
      const { wrapper, emit, posted, request, columns, revision } =
        await startFileReference("customers", false, outcome === "select while waiting" ? "new" : "prior");
      const grid = wrapper.getComponent(GridHost);
      const toolbar = wrapper.getComponent(AppToolbar);
      if (outcome === "select while waiting") {
        installOrdinaryRange();
        grid.vm.$emit("selectionChange", { scope: "multiple" });
        await flushPromises();
      }
      const countQueries = () => posted.filter(item => item.type === "table.queryRequested").length;
      const before = countQueries();
      const checkScope = async (multiple: boolean) => {
        expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
        expect(wrapper.getComponent(ContentRecordPanel).props("row")).toBeNull();
        expect(mockTabulatorRef.current.getRanges()).toHaveLength(multiple ? 1 : 0);
        if (multiple) {
          expect(useRevisionHistoryStore().selection.scope).toBe("multiple");
          expect(toolbar.props("historyDisabled")).toBe(true);
          toolbar.vm.$emit("openHistory");
          await flushPromises();
          expect(posted.some(item => item.type === "history.queryRequested")).toBe(false);
        } else {
          expect(useRevisionHistoryStore().selection.scope).toBe("table");
          expect(toolbar.props("historyDisabled")).toBe(false);
        }
      };
      await checkScope(outcome === "select while waiting");
      if (outcome === "failed") {
        emit({ type: "operation.failed", requestId: request.requestId, payload: {
          operation: "query", code: "BACKEND_UNAVAILABLE", message: "读取失败",
        } });
      } else {
        await wrapper.get('[data-testid="document-reference-exit"]').trigger("click");
        emit({ type: "table.pageLoaded", requestId: request.requestId, payload: {
          table: "customers", columns, revision, rows: [{ rowKey: "target-row", name: "目标记录" }],
          offset: 0, limit: 1, totalRows: 1, mode: "remote",
        } });
      }
      await flushPromises();
      expect(countQueries()).toBe(before);
      expect(useTableStore().allRows.map(row => row.rowKey)).toEqual(["ordinary-row", "last-row"]);
      await checkScope(false);
      grid.vm.$emit("selectionChange", { scope: "row", rowKey: "last-row" });
      await flushPromises();
      expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
      expect(useRevisionHistoryStore().selection).toMatchObject({ scope: "row", itemId: "last-row" });
    },
  );

  it("keeps a confirmed ordinary page after an unsuccessful first file lookup", async () => {
    const { wrapper, emit, posted, request } = await startFileReference("customers");
    const count = () => posted.filter(item => item.type === "table.queryRequested").length;
    const before = count();
    emit({ type: "operation.failed", requestId: request.requestId, payload: {
      operation: "query", code: "BACKEND_UNAVAILABLE", message: "读取失败",
    } });
    await flushPromises();
    expect(count()).toBe(before);
    expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(false);
    wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "row", rowKey: "ordinary-row" });
    await flushPromises();
    expect(wrapper.getComponent(ContentRecordPanel).props("row")).toMatchObject({ rowKey: "ordinary-row" });
  });

  it("retires a cross-table lookup target on sort even when following a file reference", async () => {
    const { wrapper, emit, request, columns, revision, posted, schema, present } = await startFileReference("customers", true);
    const grid = wrapper.getComponent(GridHost);
    const panel = wrapper.getComponent(ContentRecordPanel);
    const toolbar = wrapper.getComponent(AppToolbar);
    const first = { rowKey: "first", name: "A 类订单" };
    const order = { rowKey: "last", name: "B 类订单" };
    const customer = { rowKey: "target-row", name: "乙方客户" };
    const page = { columns, revision, offset: 0, mode: "remote" as const };
    const rendered = (target: typeof first) => {
      mockTabulatorRef.current.getRows = () => [{
        getIndex: () => target.rowKey, getData: () => target,
        getElement: () => document.createElement("div"), scrollTo: async () => {},
      }];
    };
    rendered(customer);
    emit({ type: "table.pageLoaded", requestId: request.requestId,
      payload: { ...page, table: "customers", rows: [customer], limit: 1, totalRows: 1 } });
    await flushPromises();
    expect(panel.props("row")).toMatchObject(customer);
    posted.length = 0;
    grid.vm.$emit("lookupSource", { collection: "orders", collectionLabel: "订单", itemId: order.rowKey,
      recordLabel: order.name, fieldId: "order-name", fieldLabel: "名称", value: order.name });
    await flushPromises();
    expect(useWorkspaceStore().currentTable).toBe("orders");
    const ordinary = { ...page, table: "orders", rows: [first, order], limit: 500, totalRows: 2 };
    useTableStore().setDatasetReady(ordinary);
    useRelationLookupStore().schema = schema("orders");
    await present("orders");
    const read = posted.filter(item => item.type === "table.queryRequested").at(-1)!;
    expect(read.payload).toMatchObject({ table: "orders", query: { filters: [{ value: order.rowKey }], limit: 1 } });
    expect(read.requestId).toBeTruthy();
    expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
    rendered(order);
    emit({ type: "table.pageLoaded", requestId: read.requestId,
      payload: { ...ordinary, rows: [order], limit: 1, totalRows: 1 } });
    await flushPromises();
    expect(panel.props("row")).toMatchObject(order);
    expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
    grid.vm.$emit("viewQueryChange", { headerFilters: [], sorts: [{ field: "name", direction: "asc" }], groups: [] });
    await flushPromises();
    expect(posted.filter(item => item.type === "table.queryRequested").at(-1)?.payload)
      .toMatchObject({ table: "orders", query: { sorts: [{ field: "name", direction: "asc" }] } });
    expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
    expect(panel.props("row")).toBeNull();
    rendered(first);
    useTableStore().setDatasetReady(ordinary);
    await flushPromises();
    expect(panel.props("row")).toBeNull();
    expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
    expect(useRevisionHistoryStore().selection.scope).toBe("table");
    grid.vm.$emit("selectionChange", { scope: "row", rowKey: first.rowKey });
    await flushPromises();
    expect(panel.props("row")).toMatchObject(first);
  });

  it.each(["file", "lookup"])("withdraws the actual previous page when a second %s target is interrupted", async via => {
    const summary = '[data-testid="table-summary"]';
    const { wrapper, emit, request, columns, revision, posted } = await startFileReference("customers", true);
    const page = { table: "customers", columns, revision, offset: 0, mode: "remote" as const, totalRows: 7, filteredRows: 1 };
    const target = { rowKey: "target-row", name: "乙方客户" };
    const element = document.createElement("div");
    mockTabulatorRef.current.getRows = () => [{
      getIndex: () => target.rowKey, getData: () => target, getElement: () => element, scrollTo: async () => {},
    }];
    const grid = wrapper.getComponent(GridHost);
    const toolbar = wrapper.getComponent(AppToolbar);
    const panel = wrapper.getComponent(ContentRecordPanel);
    const lastQuery = () => posted.filter(item => item.type === "table.queryRequested" && item.requestId).at(-1)!;
    const fail = (query: typeof request, code: string) => emit({ type: "operation.failed", requestId: query.requestId,
      payload: { operation: "query", code, message: "读取未完成" } });
    emit({ type: "table.pageLoaded", requestId: request.requestId, payload: { ...page, rows: [target], limit: 1 } });
    await flushPromises();
    expect(panel.props("row")).toMatchObject(target);
    expect(wrapper.get(summary).text()).toBe("定位 1 行 · 全表 7 行");
    if (via === "file") {
      useUiStore().navigate("files");
      await flushPromises();
      const firstRestore = lastQuery();
      expect(firstRestore.payload).toMatchObject({ query: { limit: 500 } });
      wrapper.getComponent(FileWorkspaceView).vm.$emit("locateRecord", "customers", "next-row");
      await flushPromises();
      fail(firstRestore, "QUERY_CANCELLED");
    } else {
      grid.vm.$emit("lookupSource", { collection: "customers", collectionLabel: "客户", itemId: "next-row",
        recordLabel: "下一条", fieldId: "", fieldLabel: "", value: null });
    }
    await flushPromises();
    const next = lastQuery();
    expect(next.payload).toMatchObject({ query: { filters: [{ value: "next-row" }], limit: 1 } });
    expect(grid.attributes("inert")).toBeDefined();
    const exit = '[data-testid="document-reference-exit"]';
    if (via === "file") await wrapper.get(exit).trigger("click");
    else wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "乙方");
    await flushPromises();
    const restore = lastQuery();
    expect(restore.payload).toMatchObject({ query: { limit: 500, ...(via === "lookup" ? { keyword: "乙方" } : {}) } });
    fail(next, "QUERY_CANCELLED");
    const select = () => grid.vm.$emit("selectionChange", { scope: "cell", rowKey: target.rowKey, field: "name" });
    const expectWithdrawn = async () => {
      await flushPromises();
      expect(grid.attributes("inert")).toBeDefined();
      expect(wrapper.find(summary).exists()).toBe(false);
      expect(wrapper.get('[data-testid="grid-menu-copy"]').attributes("disabled")).toBeDefined();
      expect(wrapper.get('[data-testid="grid-menu-paste"]').attributes("disabled")).toBeDefined();
      select();
      await flushPromises();
      expect(panel.props("row")).toBeNull();
      expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
      expect(useRevisionHistoryStore().selection.scope).toBe("table");
    };
    await expectWithdrawn();
    fail(restore, "BACKEND_UNAVAILABLE");
    await expectWithdrawn();
    expect(wrapper.get(exit).text()).toContain("重试");
    await wrapper.get(exit).trigger("click");
    await flushPromises();
    emit({ type: "table.pageLoaded", requestId: lastQuery().requestId,
      payload: { ...page, rows: [target], limit: 500 } });
    await flushPromises();
    expect(grid.attributes("inert")).toBeUndefined();
    expect(wrapper.get(summary).text()).toBe("命中 1 行 · 全表 7 行");
    expect(panel.props("row")).toBeNull();
    select();
    await flushPromises();
    expect(panel.props("row")).toMatchObject(target);
    expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
  });

  it("retires a file navigation target when the ordinary view still includes it", async () => {
    const { wrapper, emit, request, columns, revision, posted } = await startFileReference("customers");
    const panel = wrapper.getComponent(ContentRecordPanel);
    const toolbar = wrapper.getComponent(AppToolbar);
    const target = { rowKey: "target-row", name: "乙方客户" };
    const other = { rowKey: "ordinary-row", name: "甲方客户" };
    const element = document.createElement("div");
    mockTabulatorRef.current.getRows = () => [{
      getIndex: () => target.rowKey, getData: () => target, getElement: () => element, scrollTo: async () => {},
    }];
    const page = { table: "customers", columns, revision, offset: 0, mode: "remote" as const };
    emit({ type: "table.pageLoaded", requestId: request.requestId,
      payload: { ...page, rows: [target], limit: 1, totalRows: 1 } });
    await flushPromises();
    expect(panel.props("row")).toMatchObject(target);
    expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
    await wrapper.get('[data-testid="document-reference-exit"]').trigger("click");
    await flushPromises();
    const restore = posted.filter(item => item.type === "table.queryRequested").at(-1)!;
    expect(restore.requestId).not.toBe(request.requestId);
    emit({ type: "table.pageLoaded", requestId: restore.requestId,
      payload: { ...page, rows: [other, target], limit: 500, totalRows: 2 } });
    await flushPromises();
    expect(panel.props("row")).toBeNull();
    expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
    expect(useRevisionHistoryStore().selection.scope).toBe("table");
    wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "cell", rowKey: other.rowKey, field: "name" });
    await flushPromises();
    expect(panel.props("row")).toMatchObject(other);
    expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
  });

  it("allows manual selection of the exact row after grid scrolling fails", async () => {
    const { wrapper, emit, request, columns, revision } = await startFileReference("customers");
    const row = { rowKey: "target-row", name: "目标记录" };
    const scrollTo = vi.fn(async (position: string) => {
      if (position === "center") throw new Error("row not rendered");
    });
    mockTabulatorRef.current.getRows = () => [{ getIndex: () => row.rowKey, getData: () => row, scrollTo }];
    emit({ type: "table.pageLoaded", requestId: request.requestId, payload: { table: "customers", columns, revision,
      rows: [row], offset: 0, limit: 1, totalRows: 1, mode: "remote" } });
    await flushPromises();
    expect(scrollTo).toHaveBeenCalledWith("center", true);
    expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(false);
    wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "row", rowKey: row.rowKey });
    await flushPromises();
    expect(wrapper.getComponent(ContentRecordPanel).props("row")).toMatchObject(row);
    expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(true);
  });

  it.each(["customers", "orders"])("selects the exact grid row from Files with %s already selected", async initialTable => {
    const { wrapper, posted, emit, request, columns, revision, viewQuery, filters, sorts, schema, selectsBeforeClick } =
      await startFileReference(initialTable);
    const selected = vi.fn();
    const otherSelected = vi.fn();
    const rowElement = document.createElement("div");
    mockTabulatorRef.current.getRows = () => [
      { getIndex: () => "other-row", getData: () => ({ rowKey: "other-row" }), select: otherSelected },
      { getIndex: () => "target-row", getData: () => ({ rowKey: "target-row" }),
        scrollTo: async () => {}, select: selected, getElement: () => rowElement },
    ];
    emit({ type: "table.pageLoaded", requestId: request.requestId, payload: { table: "customers", columns, revision,
      rows: [{ rowKey: "target-row", name: "目标记录" }], offset: 0, limit: 1, totalRows: 1, mode: "remote" } });
    await flushPromises();
    expect(selected).not.toHaveBeenCalled();
    expect(otherSelected).not.toHaveBeenCalled();
    expect(rowElement.matches('.vt-row-selected[aria-selected="true"]')).toBe(true);
    expect(wrapper.getComponent(ContentRecordPanel).props("row")).toMatchObject({ rowKey: "target-row" });
    useRevisionHistoryStore().updateQuery({ recordId: "ordinary-row" });
    wrapper.getComponent(AppToolbar).vm.$emit("openHistory");
    await flushPromises();
    expect(posted.filter(item => item.type === "history.queryRequested").at(-1)?.payload)
      .toMatchObject({ collection: "customers", scope: "row", itemId: "target-row" });
    expect(posted.filter(item => item.type === "history.queryRequested").at(-1)?.payload).not.toHaveProperty("recordId", "ordinary-row");
    expect(document.querySelector(".revision-history-drawer")).not.toBeNull();
    useRevisionHistoryStore().close();
    await vi.waitFor(() => expect(document.querySelector(".revision-history-drawer")).toBeNull());
    if (initialTable === "orders") {
      const files = useDocumentWorkspaceStore();
      const previous = files.primaryEntry!;
      const list = () => posted.filter(item => item.type === "document.listRequested");
      const originalList = list().at(-1)!;
      const links = () => posted.filter(item => item.type === "recordDocumentLink.listByDocument");
      const linkReads = links().length;
      await wrapper.get('[data-testid="document-reference-return"]').trigger("click");
      await flushPromises();
      expect(useUiStore().activeView).toBe("files");
      expect(files.primaryEntry).toBeNull();
      expect(links()).toHaveLength(linkReads);
      const read = list().at(-1)!;
      expect(read.requestId).not.toBe(originalList.requestId);
      expect(read.payload).toEqual(originalList.payload);
      expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(true);
      emit({ type: "document.listLoaded", requestId: read.requestId, payload: { entries: [{
        ...previous, entryHandle: "fresh", effectiveRevisionId: "22222222-2222-4222-8222-222222222222",
      }], nextCursor: null, topologyRevision: 7 } });
      await flushPromises();
      expect(files.primaryHandle).toBe("fresh");
      expect(links()).toHaveLength(linkReads + 1);
      expect(links().at(-1)!.payload).toEqual({ documentId: previous.documentId, offset: 0, limit: 20, versionScope: "all" });
      emit({ type: "recordDocumentLink.listByDocument", requestId: links().at(-1)!.requestId, payload: { total: 0, items: [] } });
      await flushPromises();
      expect(wrapper.find('[data-testid="document-reference-moved"]').exists()).toBe(true);
      expect(wrapper.find('[aria-current="true"][data-testid="document-reference"]').exists()).toBe(false);
    }
    if (initialTable === "customers") {
      expect(viewQuery.filters).toEqual(filters);
      expect(viewQuery.sorts).toEqual(sorts);
      expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(true);
      emit({ type: "data.changed", payload: {
        contractVersion: "2.0", topic: "data.changed", eventId: "external", sequence: 1,
        occurredAt: "2026-09-09T01:00:00Z", schemaRevision: "s", dataRevision: "data_0002",
        changeSetId: "external", tableId: "customers", recordIds: ["ordinary-row"], operation: "update",
      } });
      await flushPromises();
      const reconcile = posted.filter(item => item.type === "events.reconcile").at(-1)!;
      emit({ type: "events.reconcile", requestId: reconcile.requestId, payload: { action: "refresh-data" } });
      await flushPromises();
      // data.changed also retires the old Relation schema; the read waits for its replacement.
      useRelationLookupStore().schema = schema("customers");
      await flushPromises();
      const refreshed = posted.filter(message => message.type === "table.queryRequested" && message.requestId).at(-1)!;
      expect(refreshed.requestId).not.toBe(request.requestId);
      expect(refreshed.payload).toEqual(request.payload);
      expect(posted.filter(message => message.type === "table.selected")).toHaveLength(selectsBeforeClick);
      wrapper.getComponent(ContentRecordPanel).vm.$emit("saved");
      await flushPromises();
      const saved = posted.filter(message => message.type === "table.queryRequested" && message.requestId).at(-1)!;
      expect(saved.requestId).not.toBe(refreshed.requestId);
      expect(saved.payload).toEqual(request.payload);
      emit({ type: "table.pageLoaded", requestId: saved.requestId, payload: { table: "customers", columns, revision,
        rows: [{ rowKey: "target-row", name: "已保存" }], offset: 0, limit: 1, totalRows: 1, mode: "remote" } });
      await flushPromises();
      expect(wrapper.getComponent(ContentRecordPanel).props("row")).toMatchObject({ rowKey: "target-row", name: "已保存" });
      const recover = async () => {
        emit({ type: "realtime.recovered", payload: {
          contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
        } });
        await flushPromises();
        expect(wrapper.find('[data-testid="document-reference-exit"]').exists()).toBe(true);
        return posted.filter(message => message.type === "table.queryRequested" && message.requestId).at(-1)!;
      };
      const stale = await recover();
      const failed = await recover();
      expect(failed.requestId).not.toBe(stale.requestId);
      emit({ type: "table.pageLoaded", requestId: stale.requestId, payload: { table: "customers", columns, revision,
        rows: [], offset: 0, limit: 500, totalRows: 0, mode: "remote" } });
      emit({ type: "operation.failed", requestId: failed.requestId,
        payload: { code: "BACKEND_UNAVAILABLE", message: "read failed", operation: "query" } });
      await flushPromises();
      expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(true);
      expect(wrapper.find('[data-testid="document-reference-exit"]').exists()).toBe(true);
      expect(useTableStore().allRows[0]?.rowKey).toBe("target-row");
      fireKey("r", { ctrlKey: true });
      await flushPromises();
      const restore = posted.filter(message => message.type === "table.queryRequested" && message.requestId).at(-1)!;
      expect(restore.requestId).not.toBe(request.requestId);
      expect(restore.requestId).not.toBe(failed.requestId);
      expect(restore.payload).toMatchObject({ table: "customers", query: { filters, sorts } });
      mockTabulatorRef.current.getRows = () => [];
      emit({ type: "table.pageLoaded", requestId: restore.requestId, payload: { table: "customers", columns, revision,
        rows: [{ rowKey: "ordinary-row", name: "普通记录" }], offset: 0, limit: 500, totalRows: 1, mode: "remote" } });
      await flushPromises();
      expect(useTableStore().allRows.map(row => row.rowKey)).toEqual(["ordinary-row"]);
      expect(wrapper.find('[data-testid="document-reference-exit"]').exists()).toBe(false);
    }
  });

  function delayedSwitch() {
    let reject!: (reason: Error) => void;
    const pending = new Promise<never>((_, fail) => { reject = fail; });
    setWorkspaceV2UiPort({ request: vi.fn().mockImplementation(({ method }: { method: string }) => {
      if (method === "workspace.switch") return pending;
      if (method === "fileHistory.folders") return Promise.resolve({ folders: ["A", "B"] });
      throw new Error("unexpected request " + method);
    }) });
    return () => reject(new Error("switch cancelled"));
  }

  it.each(["same session", "reopened origin"])("keeps the full browser query when a workspace switch is cancelled (%s)", async outcome => {
    const { session } = configureWorkspaceEpochPair();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const cancel = delayedSwitch();
    useDocumentWorkspaceStore().setQuery("notes");
    useUiStore().navigate("files");
    const wrapper = mountView();
    await flushPromises();
    const lists = () => posted.filter(item => item.type === "document.listRequested");
    const pick = () => wrapper.findAllComponents(NSelect);
    pick().find(item => item.classes().includes("destination-folder"))!.vm.$emit("update:value", "A");
    await flushPromises();
    const filters = wrapper.getComponent({ name: "FileListFilters" });
    filters.vm.$emit("change", [{ field: "extension", operator: "eq", value: "txt" }]);
    filters.vm.$emit("logic", "or");
    pick().find(item => item.attributes("data-testid") === "file-reference-filter")!.vm.$emit("update:value", "linked");
    await flushPromises();
    const before = lists().at(-1)!;
    expect(before.payload).toMatchObject({ query: {
      folder: "A", referenceState: "linked", logic: "or",
      filters: [{ value: "notes" }, { field: "extension", value: "txt" }],
    } });
    const count = lists().length;
    wrapper.getComponent(WorkspaceSwitcher).vm.$emit("switch", session.workspaces[1]!.workspaceId);
    await flushPromises();
    expect(wrapper.find(".file-selection-actions").exists()).toBe(false);
    expect(lists()).toHaveLength(count);
    if (outcome === "reopened origin") {
      expect(session.applySession({
        contractVersion: "2.0", workspaceId: session.workspaces[0]!.workspaceId, sessionEpoch: 2,
        state: "openedWritable", openMode: "writable", writable: true, provisional: false, phase: "idle", errorCode: null,
      })).toBe(true);
    }
    cancel();
    await flushPromises();
    if (wrapper.find('[data-testid="workspace-center"]').exists()) {
      expect(lists()).toHaveLength(count);
      await wrapper.get('.workspace-catalog button[aria-label$="Workspace 1"]').trigger("click");
      await flushPromises();
    } else expect(outcome).toBe("reopened origin");
    expect(lists()).toHaveLength(count + 1);
    expect(lists().at(-1)!.payload).toEqual(before.payload);
    expect(wrapper.get('[data-testid="file-reference-filter"]').text()).toContain("有记录引用");
    expect(wrapper.getComponent({ name: "FileListFilters" }).props("logic")).toBe("or");
  });

  async function searchThirdOrder() {
    const { wrapper, posted, emit, columns } = await mountOrdersForRefresh(false);
    const cancel = delayedSwitch();
    const rows = Array.from({ length: 7 }, (_, i) => ({ rowKey: "row-" + i, name: "0" + (i + 1) }));
    const page = { table: "orders", columns, offset: 0, limit: 500, mode: "remote" as const, totalRows: 7,
      revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 12 } };
    useTableStore().setDatasetReady({ ...page, rows, filteredRows: rows.length });
    await flushPromises();
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "03");
    await flushPromises();
    const latest = () => posted.filter(x => x.type === "table.queryRequested").at(-1)!.payload as TableQueryRequestedPayload;
    const { windowRequestId } = latest();
    expect(latest()).toMatchObject({ query: { keyword: "03" } });
    const receiveSearch = async () => {
      emit({ type: "table.datasetReady", payload: { ...page, windowRequestId, rows: [rows[2]], filteredRows: 1 } });
      await flushPromises();
    };
    const disabled = () => wrapper.getComponent(DataSourceViewBar).props("exportDisabled");
    const checkGuarded = () => {
      expect(disabled()).toBe(true);
      expect(wrapper.getComponent(GridHost).props("suspendRows")).toBe(true);
      expect(wrapper.find('[data-testid="table-summary"]').exists()).toBe(false);
    };
    const switchBack = async () => {
      const session = useWorkspaceSessionStore();
      wrapper.getComponent(WorkspaceSwitcher).vm.$emit("switch", session.workspaces[1]!.workspaceId);
      await flushPromises();
      checkGuarded();
      cancel();
      await flushPromises();
      await wrapper.get('.workspace-catalog button[aria-label$="Workspace 1"]').trigger("click");
      await flushPromises();
    };
    const reconcile = async () => {
      emit({ type: "data.changed", payload: {
        contractVersion: "2.0", topic: "data.changed", eventId: "update", sequence: 1,
        occurredAt: "2026-09-09T01:00:00Z", schemaRevision: "schema_0001", dataRevision: "data_0013",
        changeSetId: "external", tableId: "orders", recordIds: ["row-1"], operation: "update",
      } });
      await flushPromises();
      const reconcile = posted.filter(item => item.type === "events.reconcile").at(-1)!;
      emit({ type: "events.reconcile", requestId: reconcile.requestId, payload: { action: "refresh-data" } });
      await flushPromises();
    };
    return { wrapper, posted, emit, rows, page, latest, windowRequestId, receiveSearch, switchBack, reconcile,
      disabled, checkGuarded };
  }

  function restoreOrders(emit: (message: unknown) => void, posted: Outbound[], grouped = false) {
    const preset = posted.filter(x => x.type === "preset.list").at(-1)!;
    const layout = posted.filter(x => x.type === "gridState.get").at(-1)!;
    const saved: PresetEntry = {
      id: "three", changeSetId: "default", name: "03", collection: "orders", scope: "personal",
      revision: "v1", emittedEvents: [],
      view: { kind: "table", layout: "table", filters: [], sorts: [], visibleFields: ["name"], search: "03", isDefault: true,
        groups: grouped ? [{ field: "name", direction: "asc", bucket: "value" }] : [] },
    };
    emit({ type: "preset.list", requestId: preset.requestId, payload: { collection: "orders", presets: [saved] } });
    emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: null, revision: null, conflict: false } });
  }

  it("guards the remembered table across a new epoch until its preset confirms the export range", async () => {
    const { wrapper, posted, emit, columns } = await mountOrdersForRefresh(false);
    const cancel = delayedSwitch();
    const rows = Array.from({ length: 7 }, (_, i) => ({ rowKey: "row-" + i, name: "0" + (i + 1) }));
    const page = { table: "orders", columns, offset: 0, limit: 500, mode: "remote", totalRows: 7,
      revision: { databaseSessionId: "pocketbase", schemaRevision: "schema_0001", dataRevision: 12 } };
    const selection = () => (posted.filter(x => x.type === "table.selected").at(-1)!.payload as {
      selectionRequestId: string;
    }).selectionRequestId;
    const receiveAll = async () => {
      const selectionRequestId = selection();
      emit({ type: "table.datasetReady", payload: { ...page, selectionRequestId, rows, filteredRows: 7 } });
      emit({ type: "table.editSchemaLoaded", payload: { table: "orders", selectionRequestId,
        schemaRevision: page.revision.schemaRevision, columns: [] } });
      await flushPromises();
      expect(useTableStore().allRows).toEqual(rows);
    };
    const receiveThree = async () => {
      const query = posted.filter(x => x.type === "table.queryRequested").at(-1)!.payload as TableQueryRequestedPayload;
      expect(query.query.keyword).toBe("03");
      expect(query.windowRequestId).toBeTruthy();
      emit({ type: "table.datasetReady", payload: {
        ...page, windowRequestId: query.windowRequestId, rows: [rows[2]], filteredRows: 1,
      } });
      await flushPromises();
      expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 1 行 · 全表 7 行");
      expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(false);
    };
    await wrapper.get('[data-table-id="orders"] .table-select').trigger("click");
    await receiveAll();
    const first = selection();
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "03");
    await flushPromises();
    await receiveThree();

    const session = useWorkspaceSessionStore();
    wrapper.getComponent(WorkspaceSwitcher).vm.$emit("switch", session.workspaces[1]!.workspaceId);
    await flushPromises();
    expect(session.applySession({
      contractVersion: "2.0", workspaceId: session.workspaces[0]!.workspaceId, sessionEpoch: 2,
      state: "openedWritable", openMode: "writable", writable: true, provisional: false, phase: "idle", errorCode: null,
    })).toBe(true);
    emit({ type: "database.opened", payload: { tables: ["orders"], views: [], displayNames: { orders: "订单" } } });
    cancel();
    await flushPromises();
    expect(selection()).not.toBe(first);
    await receiveAll();
    expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(true);
    expect(wrapper.getComponent(GridHost).props("suspendRows")).toBe(true);
    expect(wrapper.find('[data-testid="table-summary"]').exists()).toBe(false);
    restoreOrders(emit, posted);
    await flushPromises();
    expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(true);
    await receiveThree();
  });

  it("withdraws old groups until a restored preset can page the matching groups", async () => {
    const { wrapper, posted, emit, page, latest, receiveSearch, switchBack, checkGuarded, disabled } = await searchThirdOrder();
    await receiveSearch();
    const groups = [{ field: "name", direction: "asc", bucket: "value" }];
    const rows = Array.from({ length: 101 }, (_, i) => ({ rowKey: "id" + i, name: "03-" + String(i + 1).padStart(3, "0") }));
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("change", {
      filters: [], summaries: [], visibleFields: ["name"], groups,
    });
    await flushPromises();
    const receiveGroupPage = async (offset: number) => {
      const request = latest();
      expect(request.query).toMatchObject({ keyword: "03", groups, groupOffset: offset, groupLimit: 100 });
      emit({ type: "table.datasetReady", payload: {
        ...page, rows, totalRows: 102, filteredRows: 101, windowRequestId: request.windowRequestId, groupOffset: offset,
        groupRows: rows.slice(offset, offset + 100).map(row => ({ key: [row.name], count: 1, summaries: [] })),
        hasMoreGroups: offset === 0,
      } });
      await flushPromises();
    };
    await receiveGroupPage(0);
    const more = '[data-testid="view-group-more"]';
    expect(wrapper.find(more).exists()).toBe(true);
    await switchBack();
    checkGuarded();
    expect(wrapper.find(more).exists()).toBe(false);
    expect(wrapper.find('[data-testid="view-group-results"]').exists()).toBe(false);
    restoreOrders(emit, posted, true);
    await flushPromises();
    checkGuarded();
    expect(wrapper.find(more).exists()).toBe(false);
    await receiveGroupPage(0);
    expect(disabled()).toBe(false);
    const panel = () => wrapper.get('[data-testid="view-group-results"]');
    panel().element.scrollTop = 1200;
    await wrapper.get(more).trigger("click");
    await flushPromises();
    expect(disabled()).toBe(true);
    expect(panel().element.scrollTop).toBe(1200);
    expect(wrapper.get<HTMLButtonElement>(more).element.disabled).toBe(true);
    emit({ type: "operation.failed", payload: {
      operation: "query", code: "QUERY_FAILED", message: "读取失败", windowRequestId: latest().windowRequestId,
    } });
    await flushPromises();
    expect(wrapper.get<HTMLButtonElement>(more).element.disabled).toBe(false);
    expect(disabled()).toBe(true);
    const failed = latest().windowRequestId;
    await wrapper.get(more).trigger("click");
    await flushPromises();
    expect(latest().windowRequestId).not.toBe(failed);
    expect(wrapper.get<HTMLButtonElement>(more).element.disabled).toBe(true);
    await receiveGroupPage(100);
    expect(panel().element.scrollTop).toBe(1200);
    expect(disabled()).toBe(false);
    expect(wrapper.findAll(".group-key")).toHaveLength(101);
    expect(wrapper.find(more).exists()).toBe(false);
    expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 101 行 · 全表 102 行");
  });

  it("restarts an interrupted schema refresh before restoring a cancelled switch", async () => {
    const { wrapper, posted, emit, rows, page, latest, receiveSearch, switchBack, reconcile, disabled, checkGuarded }
      = await searchThirdOrder();
    await receiveSearch();
    const editSchema = { table: "orders", schemaRevision: "schema_0001", columns: [
      { name: "name", storageName: "name", dataType: "text", nullable: false, editable: true,
        primaryKey: false, editor: { kind: "text" } },
    ] };
    emit({ type: "table.editSchemaLoaded", payload: editSchema });
    await flushPromises();
    await reconcile();
    const previous = posted.filter(x => x.type === "table.queryRequested").at(-1)!;
    expect(previous.requestId).toBeTruthy();
    expect(previous.payload).toMatchObject({ query: { keyword: "03" }, includeEditSchema: true });
    expect(useTableStore().schema).toBeNull();
    expect(useTableStore().schemaRevision).toBe("schema_0001");
    expect(disabled()).toBe(true);
    await switchBack();
    expect(disabled()).toBe(true);
    const saved: PresetEntry = {
      id: "three", changeSetId: "default", name: "03", collection: "orders", scope: "personal",
      revision: "v1", emittedEvents: [],
      view: { kind: "table", layout: "table", filters: [], sorts: [], visibleFields: ["name"], search: "03", isDefault: true },
    };
    const preset = posted.filter(x => x.type === "preset.list").at(-1)!;
    const layout = posted.filter(x => x.type === "gridState.get").at(-1)!;
    emit({ type: "preset.list", requestId: preset.requestId, payload: { collection: "orders", presets: [saved] } });
    emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: null, revision: null, conflict: false } });
    const filtered = { ...page, revision: { ...page.revision, dataRevision: 13 }, rows: [rows[2]], filteredRows: 1 };
    emit({ type: "table.pageLoaded", requestId: previous.requestId, payload: { ...filtered, editSchema } });
    await flushPromises();
    expect(useTableStore().schema).toBeNull();
    expect(disabled()).toBe(true);
    const selections = posted.filter(x => x.type === "table.selected");
    expect(selections).toHaveLength(1);
    const { selectionRequestId } = selections[0]!.payload as { selectionRequestId: string };
    expect(selectionRequestId).toBeTruthy();
    emit({ type: "table.datasetReady", payload: {
      ...page, revision: filtered.revision, selectionRequestId, rows, filteredRows: rows.length,
    } });
    await flushPromises();
    checkGuarded();
    const restored = latest();
    expect(restored.query.keyword).toBe("03");
    expect(restored.windowRequestId).toBeTruthy();
    emit({ type: "table.datasetReady", payload: { ...filtered, windowRequestId: restored.windowRequestId } });
    await flushPromises();
    expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 1 行 · 全表 7 行");
    expect(disabled()).toBe(false);
  });

  it.each(["before switching", "while reopening", "before a failed restore", "before Ctrl+R", "before reconciliation"])(
    "quarantines the ordinary search page delivered %s until the restored view replies", async arrival => {
      const { wrapper, posted, emit, rows, page, latest, windowRequestId, receiveSearch, switchBack, reconcile,
        disabled, checkGuarded } = await searchThirdOrder();
      if (arrival !== "while reopening") {
        await receiveSearch();
        expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 1 行 · 全表 7 行");
        expect(disabled()).toBe(false);
      }
      await switchBack();
      if (arrival === "while reopening") await receiveSearch();
      checkGuarded();

      if (arrival === "before Ctrl+R" || arrival === "before reconciliation") {
        if (arrival === "before Ctrl+R") fireKey("r", { ctrlKey: true });
        else await reconcile();
        await flushPromises();
        const selection = posted.filter(item => item.type === "table.selected").at(-1)!;
        const { selectionRequestId } = selection.payload as { selectionRequestId: string };
        expect(selectionRequestId).toBeTruthy();
        page.revision.dataRevision = 13;
        emit({ type: "table.datasetReady", payload: { ...page, selectionRequestId, rows, filteredRows: rows.length } });
        await flushPromises();
        expect(useTableStore().allRows).toEqual(rows);
        checkGuarded();
      }

      const preset = () => posted.filter(x => x.type === "preset.list").at(-1)!;
      const layout = posted.filter(x => x.type === "gridState.get").at(-1)!;
      emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: null, revision: null, conflict: false } });
      if (arrival === "while reopening") {
        const failed = preset().requestId;
        emit({ type: "operation.failed", requestId: failed,
          payload: { operation: "preset.list", code: "BACKEND_UNAVAILABLE", message: "预设不可用" } });
        await flushPromises();
        checkGuarded();
        await wrapper.get('[data-testid="view-reload"]').trigger("click");
        await flushPromises();
        expect(preset().requestId).not.toBe(failed);
        checkGuarded();
      }
      emit({ type: "preset.list", requestId: preset().requestId, payload: { collection: "orders", presets: [] } });
      await flushPromises();
      const restore = latest();
      expect(restore.windowRequestId).toBeTruthy();
      expect(restore.windowRequestId).not.toBe(windowRequestId);
      expect(restore.query).toMatchObject({ filters: [], sorts: [] });
      expect(restore.query.keyword).toBeFalsy();
      checkGuarded();
      if (arrival === "before a failed restore") {
        emit({ type: "operation.failed", payload: {
          operation: "query", code: "QUERY_FAILED", message: "读取失败", windowRequestId: restore.windowRequestId,
        } });
        await flushPromises();
        checkGuarded();
        expect(useTableStore().error).toBe("读取失败");
        await wrapper.get(".reference-actions button").trigger("click");
        await flushPromises();
        const retry = posted.filter(x => x.type === "table.selected").at(-1);
        expect(retry).toBeDefined();
        expect(disabled()).toBe(true);
        emit({ type: "table.datasetReady", payload: { ...page, rows, filteredRows: rows.length } });
      } else {
        emit({ type: "table.datasetReady", payload: {
          ...page, windowRequestId: restore.windowRequestId, rows, filteredRows: rows.length,
        } });
      }
      await flushPromises();
      expect(useTableStore().allRows).toEqual(rows);
      expect(wrapper.getComponent(GridHost).props("suspendRows")).toBe(false);
      expect(disabled()).toBe(false);
    },
  );

  it.each(["reselect", "reload-schema", "locate during refresh"])(
    "keeps a displaced page hidden until the preset survives a new load (%s)", async action => {
      const { wrapper, posted, emit, columns, revision, present, filters } = await showFileReferences("customers", true);
      const cancel = delayedSwitch();
      const table = useTableStore();
      const page = { table: "customers", columns, revision, offset: 0, mode: "remote", totalRows: 7, limit: 500 };
      const rows = Array.from({ length: 7 }, (_, i) => ({ rowKey: "row-" + i, name: "0" + (i + 1) }));
      const latest = () => posted.filter(message => message.type === "table.queryRequested").at(-1)!;
      const reconcile = async (reload: boolean) => {
        emit({ type: "data.changed", payload: {
          contractVersion: "2.0", topic: "data.changed", eventId: "external", sequence: 1,
          occurredAt: "2026-09-09T01:00:00Z", schemaRevision: reload ? "s2" : "s", dataRevision: "data_0002",
          changeSetId: "external", tableId: "customers", recordIds: ["ordinary-row"], operation: "update",
        } });
        await flushPromises();
        const message = posted.filter(item => item.type === "events.reconcile").at(-1)!;
        emit({ type: "events.reconcile", requestId: message.requestId, payload: {
          action: reload ? "reload-schema" : "refresh-data",
        } });
        await flushPromises();
      };
      const interrupted = action === "locate during refresh";
      if (interrupted) await reconcile(false);
      await wrapper.get('[data-testid="document-reference-locate"]').trigger("click");
      await flushPromises();
      const prior = latest();
      expect(prior.requestId).toBeTruthy();
      if (interrupted) {
        expect(prior.payload).toMatchObject({ includeEditSchema: true, query: { filters } });
        expect(table.schema).toBeNull();
      } else {
        const target = { rowKey: "target-row", name: "05" };
        mockTabulatorRef.current.getRows = () => [{
          getIndex: () => target.rowKey, getData: () => target, getElement: () => document.createElement("div"),
          scrollTo: async () => {},
        }];
        emit({ type: "table.pageLoaded", requestId: prior.requestId, payload: {
          ...page, rows: [target], filteredRows: 1, limit: 1,
        } });
        await flushPromises();
        expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("定位 1 行 · 全表 7 行");
      }

      const session = useWorkspaceSessionStore();
      wrapper.getComponent(WorkspaceSwitcher).vm.$emit("switch", session.workspaces[1]!.workspaceId);
      await flushPromises();
      cancel();
      await flushPromises();
      await wrapper.get('.workspace-catalog button[aria-label$="Workspace 1"]').trigger("click");
      await flushPromises();
      if (action === "reselect") {
        await wrapper.get('[data-table-id="customers"] .table-select').trigger("click");
        await flushPromises();
      } else if (action === "reload-schema") await reconcile(true);
      else {
        emit({ type: "table.pageLoaded", requestId: prior.requestId, payload: {
          ...page, rows: [{ rowKey: "ordinary-row", name: "普通记录" }], filteredRows: 1,
          editSchema: { table: "customers", schemaRevision: "s", columns: [] },
        } });
        await flushPromises();
        expect(table.schema).toBeNull();
      }
      const selects = posted.filter(message => message.type === "table.selected");
      expect(selects).toHaveLength(1);
      let { selectionRequestId } = selects[0]!.payload as { selectionRequestId: string };
      expect(selectionRequestId).toBeTruthy();
      if (interrupted) {
        emit({ type: "operation.failed", payload: {
          operation: "table.selected", code: "BACKEND_UNAVAILABLE", message: "补读失败", selectionRequestId,
        } });
        await flushPromises();
        expect(table.error).toBe("补读失败");
        expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(true);
        await wrapper.get(".reference-actions button").trigger("click");
        await flushPromises();
        const retry = posted.filter(message => message.type === "table.selected").at(-1)!;
        const payload = retry.payload as { selectionRequestId: string };
        expect(payload.selectionRequestId).toBeTruthy();
        expect(payload.selectionRequestId).not.toBe(selectionRequestId);
        emit({ type: "table.datasetReady", payload: { ...page, selectionRequestId, rows, filteredRows: 7 } });
        await flushPromises();
        expect(table.schema).toBeNull();
        selectionRequestId = payload.selectionRequestId;
      }
      const current = { ...page, revision: {
        ...revision, dataRevision: 2, schemaRevision: action === "reload-schema" ? "s2" : "s",
      } };
      emit({ type: "table.datasetReady", payload: { ...current, selectionRequestId, rows, filteredRows: 7 } });
      await flushPromises();
      const guarded = () => {
        expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(true);
        expect(wrapper.getComponent(GridHost).props("suspendRows")).toBe(true);
        expect(wrapper.find('[data-testid="table-summary"]').exists()).toBe(false);
      };
      expect(table.allRows).toEqual(rows);
      guarded();
      await present("customers", [{
        id: "three", collection: "customers", name: "03", scope: "personal", revision: "v1", emittedEvents: [],
        view: { layout: "table", filters: [], sorts: [], visibleFields: ["name"], search: "03", isDefault: true },
      }]);
      guarded();
      const query = latest().payload as TableQueryRequestedPayload;
      expect(query.query.keyword).toBe("03");
      expect(query.windowRequestId).toBeTruthy();
      emit({ type: "table.datasetReady", payload: {
        ...current, windowRequestId: query.windowRequestId, rows: [rows[2]], filteredRows: 1,
      } });
      await flushPromises();
      expect(table.allRows).toEqual([rows[2]]);
      expect(wrapper.get('[data-testid="table-summary"]').text()).toBe("命中 1 行 · 全表 7 行");
      expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(false);
    },
  );

  it("prefers an explicit result over a file list waiting to resume after cancellation", async () => {
    const { wrapper, posted, emit, columns } = await mountOrdersForRefresh(false);
    useWorkspaceStore().setOpened([{ collection: "orders" }, { collection: "acceptance" }], {
      orders: "订单", acceptance: "验收清单",
    });
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    const cancel = delayedSwitch();
    const lists = () => posted.filter(item => item.type === "document.listRequested");
    const open = async (table: string, keyword: string) => {
      useViewQueryStore().search = keyword;
      await flushPromises();
      useTableStore().setDatasetReady({
        table, columns, mode: "remote", rows: [], offset: 0, limit: 500, totalRows: 2, filteredRows: 0,
        querySnapshot: { snapshotId: "q-" + keyword, digest: "d", table, databaseId: "db",
          schemaRevision: "s", dataRevision: 7, normalizedQuery: { keyword } },
      });
      await flushPromises();
      expect(useViewQueryStore().toQuery().keyword).toBe(keyword);
      const link = wrapper.get('[data-testid="table-result-files"]');
      expect(link.attributes("disabled")).toBeUndefined();
      await link.trigger("click");
      await flushPromises();
      expect(lists().at(-1)?.payload).toMatchObject({ query: { recordScope: { tableId: table, keyword } } });
      expect(wrapper.get('[data-testid="file-record-source"]').text()).toContain(keyword);
    };
    await open("orders", "陈工");
    wrapper.getComponent(WorkspaceSwitcher).vm.$emit("switch", session.workspaces[1]!.workspaceId);
    await flushPromises();
    cancel();
    await flushPromises();
    expect(wrapper.find('[data-testid="workspace-center"]').exists()).toBe(true);
    await wrapper.get('[data-testid="nav-tables"]').trigger("click");
    await flushPromises();
    expect(lists()).toHaveLength(1);
    wrapper.getComponent(AppToolbar).vm.$emit("selectTable", "acceptance");
    await flushPromises();
    const preset = posted.filter(item => item.type === "preset.list").at(-1)!;
    const layout = posted.filter(item => item.type === "gridState.get").at(-1)!;
    emit({ type: "preset.list", requestId: preset.requestId, payload: { collection: "acceptance", presets: [] } });
    emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: null, revision: null, conflict: false } });
    await flushPromises();
    useTableStore().setDatasetReady({
      table: "acceptance", columns, mode: "remote", rows: [], offset: 0, limit: 500, totalRows: 2,
    });
    await flushPromises();
    await open("acceptance", "北馆");
    expect(lists()).toHaveLength(2);
    expect(wrapper.get('[data-testid="file-record-source"]').text()).not.toContain("陈工");
  });

  it("keeps the table predicate when a rejected switch reopens a result file list", async () => {
    const { wrapper, posted, columns } = await mountOrdersForRefresh(false);
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    const cancel = delayedSwitch();
    const view = useViewQueryStore();
    view.search = "项目";
    view.filters = [{ field: "name", operator: "eq", value: "陈工" }];
    await flushPromises();
    useTableStore().setDatasetReady({
      table: "orders", columns, mode: "remote", rows: [], offset: 0, limit: 500, totalRows: 504, filteredRows: 0,
      querySnapshot: { snapshotId: "q", digest: "d", table: "orders", databaseId: "db",
        schemaRevision: "s", dataRevision: 7, normalizedQuery: { keyword: "项目",
          filters: [{ ...view.filters[0], logic: "AND", groupLogic: "AND" }] } },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="table-result-files"]').attributes("disabled")).toBeUndefined();
    await wrapper.get('[data-testid="table-result-files"]').trigger("click");
    await flushPromises();
    const lists = () => posted.filter(item => item.type === "document.listRequested");
    const expected = { query: { recordScope: { tableId: "orders", keyword: "项目", filters: view.toQuery().filters } } };
    expect(lists().at(-1)?.payload).toMatchObject(expected);
    const count = lists().length;
    wrapper.getComponent(WorkspaceSwitcher).vm.$emit("switch", session.workspaces[1]!.workspaceId);
    await flushPromises();
    expect(session.applySession({
      contractVersion: "2.0", workspaceId: session.workspaces[0]!.workspaceId, sessionEpoch: 2,
      state: "openedWritable", openMode: "writable", writable: true, provisional: false, phase: "idle", errorCode: null,
    })).toBe(true);
    cancel();
    await flushPromises();
    expect(lists()).toHaveLength(count + 1);
    expect(lists().at(-1)?.payload).toMatchObject(expected);
    expect(wrapper.get('[data-testid="file-record-source"]').text()).toContain("项目");
  });

  it("keeps a displaced page out of export after a rejected workspace switch", async () => {
    const { wrapper, posted, emit, request, columns, revision, present } = await startFileReference("customers", true);
    const cancel = delayedSwitch();
    const target = { rowKey: "target-row", name: "05" };
    mockTabulatorRef.current.getRows = () => [{
      getIndex: () => target.rowKey, getData: () => target, getElement: () => document.createElement("div"), scrollTo: async () => {},
    }];
    const page = { table: "customers", columns, revision, offset: 0, mode: "remote", totalRows: 7, filteredRows: 1 };
    emit({ type: "table.pageLoaded", requestId: request.requestId, payload: { ...page, rows: [target], limit: 1 } });
    await flushPromises();
    const summary = () => wrapper.get('[data-testid="table-summary"]').text();
    const disabled = () => wrapper.getComponent(DataSourceViewBar).props("exportDisabled");
    expect(summary()).toBe("定位 1 行 · 全表 7 行");
    expect(disabled()).toBe(true);
    const session = useWorkspaceSessionStore();
    wrapper.getComponent(WorkspaceSwitcher).vm.$emit("switch", session.workspaces[1]!.workspaceId);
    await flushPromises();
    expect(wrapper.find('[data-testid="table-summary"]').exists()).toBe(false);
    expect(wrapper.getComponent(GridHost).props("suspendRows")).toBe(true);
    expect(disabled()).toBe(true);
    cancel();
    await flushPromises();
    await wrapper.get('.workspace-catalog button[aria-label$="Workspace 1"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="table-summary"]').exists()).toBe(false);
    expect(wrapper.getComponent(GridHost).props("suspendRows")).toBe(true);
    expect(disabled()).toBe(true);
    await present("customers");
    expect(wrapper.find('[data-testid="table-summary"]').exists()).toBe(false);
    expect(wrapper.getComponent(GridHost).props("suspendRows")).toBe(true);
    expect(disabled()).toBe(true);
    const restore = posted.filter(message => message.type === "table.queryRequested" && message.requestId).at(-1)!;
    expect(restore.requestId).not.toBe(request.requestId);
    expect(restore.payload).toMatchObject({ table: "customers", query: { filters: [], sorts: [] } });
    const rows = Array.from({ length: 7 }, (_, index) => ({ rowKey: "row-" + index, name: String(index) }));
    mockTabulatorRef.current.getRows = () => [];
    emit({ type: "table.pageLoaded", requestId: restore.requestId,
      payload: { ...page, limit: 500, rows, filteredRows: 7 } });
    await flushPromises();
    expect(useTableStore().allRows).toEqual(rows);
    expect(disabled()).toBe(false);
    expect(summary()).not.toContain("定位");
  });

  it.each(["return", "cancelled", "completed"])("opens only the requested file, retries that identity and restores the browser query (%s)", async state => {
    const pair = state === "return" ? null : configureWorkspaceEpochPair();
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const documents = useDocumentWorkspaceStore();
    documents.setQuery("previous");
    useUiStore().navigate("search");
    const wrapper = mountView();
    await flushPromises();
    const documentId = "11111111-1111-4111-8111-111111111111";
    const indexed = {
      contractVersion: "1.0", hitId: "file", kind: "file", canonicalId: documentId, title: "notes.txt",
      snippet: null, highlights: [], sourceRevision: "revision", revisionTime: "2026-08-12T00:00:00Z",
      score: 1, metadata: [],
      openTarget: { kind: "file", tableId: null, recordId: null, fieldId: null, documentId },
    };
    setWorkspaceV2UiPort({ request: vi.fn().mockResolvedValue({ status: "current", hit: indexed }) });
    wrapper.getComponent({ name: "WorkspaceSearchView" }).vm.$emit("open", indexed);
    await flushPromises();
    const reads = () => posted.filter(item => item.type === "document.listRequested");
    expect(reads()).toHaveLength(1);
    const initial = reads()[0]!;
    expect(initial.payload).toMatchObject({
      query: { filters: [{ field: "documentId", operator: "eq", value: documentId }], limit: 1 },
    });
    emit({ type: "document.listLoaded", requestId: initial.requestId, payload: { entries: null } });
    await flushPromises();
    expect(documents.phase).toBe("failed");
    await wrapper.get('[data-testid="file-location-retry"]').trigger("click");
    await flushPromises();
    expect(reads()).toHaveLength(2);
    expect(reads()[1]!.payload).toEqual(initial.payload);
    const entry = {
      documentId, entryHandle: "selected", displayName: "notes.txt", relativePath: "notes.txt", extension: "txt",
      mimeType: "text/plain", sizeBytes: 1, status: "active", availability: "available",
      effectiveRevisionId: indexed.sourceRevision, effectiveRevisionCreatedAt: indexed.revisionTime,
      formalVersion: 1, capabilities: ["history"],
    };
    emit({ type: "document.listLoaded", requestId: reads()[1]!.requestId,
      payload: { entries: [entry], nextCursor: null, topologyRevision: 4 } });
    await flushPromises();
    expect(documents.primaryHandle).toBe("selected");
    expect(wrapper.get('[data-testid="file-location"]').text()).toContain("notes.txt");
    if (pair) {
      const summary = '[data-testid="file-result-summary"]';
      expect(wrapper.find(summary).exists()).toBe(false);
      expect(pair.session.beginSwitch(pair.session.workspaces[1]!.workspaceId)).toBe(true);
      await flushPromises();
      expect(wrapper.find(summary).exists()).toBe(false);
      expect(wrapper.find(".file-selection-actions").exists()).toBe(false);
      expect(reads()).toHaveLength(2);
      if (state === "cancelled") pair.session.failSwitch("cancelled");
      else expect(pair.rotate()).toBe(true);
      await flushPromises();
      expect(wrapper.find(summary).exists()).toBe(false);
      expect(reads()).toHaveLength(3);
      expect(reads()[2]!.payload).toMatchObject({ query: {
        filters: state === "cancelled"
          ? [{ field: "displayName", operator: "contains", value: "previous" }]
          : [{ field: "status", operator: "eq", value: "active" }],
      } });
      emit({ type: "document.listLoaded", requestId: reads()[2]!.requestId,
        payload: { entries: [], nextCursor: null, topologyRevision: 5 } });
      await flushPromises();
      expect(wrapper.get(summary).text()).toBe("已加载 0 项");
      expect(documents.primaryHandle).toBeNull();
      return;
    }
    await wrapper.get('[data-testid="file-location-return"]').trigger("click");
    await flushPromises();
    expect(reads()).toHaveLength(3);
    expect(reads()[2]!.payload).toMatchObject({
      query: { filters: [{ field: "displayName", operator: "contains", value: "previous" }] },
    });
    expect(wrapper.find('[data-testid="file-location"]').exists()).toBe(false);
    emit({ type: "document.listLoaded", requestId: reads()[2]!.requestId,
      payload: { entries: [], nextCursor: null, topologyRevision: 5 } });
    await flushPromises();
    expect(documents.entries).toEqual([]);
    expect(documents.primaryHandle).toBeNull();
    expect(wrapper.find(".file-body[inert]").exists()).toBe(false);
  });

  it("does not redirect after leaving and reopening search during an authority check", async () => {
    const { bridge, posted } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const ui = useUiStore();
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }, { collection: "customers" }], { orders: "订单", customers: "客户" });
    workspace.selectTable("customers");
    ui.navigate("search");
    const wrapper = mountView();
    await flushPromises();
    let answer!: (value: unknown) => void;
    const pending = new Promise(resolve => { answer = resolve; });
    const request = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({
      state: "ready", generation: 1, checkpoint: null, processed: 0, total: 0, errorCode: null,
    });
    setWorkspaceV2UiPort({ request });
    const indexed = {
      contractVersion: "1.0", hitId: "order", kind: "record", canonicalId: "order-1", title: "订单",
      snippet: null, highlights: [], sourceRevision: "v1", revisionTime: "2026-08-12T00:00:00Z", score: 1, metadata: [],
      openTarget: { kind: "record", tableId: "orders", recordId: "row", fieldId: null, documentId: null },
    };
    wrapper.getComponent({ name: "WorkspaceSearchView" }).vm.$emit("open", indexed);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: "workspaceSearch.resolveHit" }));
    ui.navigate("settings");
    ui.navigate("search");
    posted.length = 0;
    answer({ status: "current", hit: indexed });
    await flushPromises();
    expect(ui.activeView).toBe("search");
    expect(workspace.currentTable).toBe("customers");
    expect(posted.filter(item => item.type === "table.selected")).toEqual([]);
    wrapper.unmount();
  });

  it.each([
    { initial: "orders", next: "stay" },
    { initial: "orders", next: "lookup after scroll" },
    { initial: "orders", next: "lookup before scroll" },
    { initial: "orders", next: "field manager" },
    { initial: "orders", next: "delayed initial view" },
    { initial: "orders", next: "layout failure before presets" },
    { initial: "orders", next: "preset list fails" },
    { initial: "orders", next: "second search exits" },
    { initial: "orders", next: "second search fails" },
    { initial: "orders", next: "layout first without prior selection" },
    { initial: "orders", next: "leave before initial view" },
    { initial: "customers", next: "default gallery" },
    { initial: "orders", next: "target removed during scroll" },
    { initial: "orders", next: "fail" },
    { initial: "orders", next: "missing record" },
    { initial: "orders", next: "search" },
    { initial: "customers", next: "stay" },
    { initial: "customers", next: "search" },
    { initial: "customers", next: "switch before schema" },
  ])("opens revalidated search content from $initial only for the active navigation ($next)", async ({ initial, next }) => {
    const withLookup = next.startsWith("lookup");
    const gallery = next === "default gallery";
    const leaveEarly = next === "leave before initial view";
    const layoutFirst = next === "layout first without prior selection";
    const layoutFailure = next === "layout failure before presets";
    const presetFailure = next === "preset list fails";
    const delayed = next === "delayed initial view" || layoutFirst || leaveEarly || layoutFailure || presetFailure;
    if (withLookup || gallery || delayed) {
      configureWorkspaceEpochPair();
      enableGridPresentation();
    }
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }, { collection: "customers" }], { orders: "订单", customers: "客户" });
    workspace.selectTable(initial);
    useUiStore().navigate(initial === "orders" ? "tables" : "search");
    const indexed = {
      contractVersion: "1.0", hitId: "record-hit", kind: "record", canonicalId: "record-1", title: "订单",
      snippet: null, highlights: [], sourceRevision: "old", revisionTime: "2026-08-12T00:00:00Z", score: 1, metadata: [],
      openTarget: { kind: "record", tableId: "orders", recordId: "old-row", fieldId: null, documentId: null },
    };
    const verified = { ...indexed, openTarget: { ...indexed.openTarget, recordId: "current-row" } };
    const request = vi.fn(async (action: { method: string }) =>
      action.method === "workspaceSearch.resolveHit" ? { status: "current", hit: verified } : {});
    const wrapper = mountView();
    await flushPromises();
    setWorkspaceV2UiPort({ request } as unknown as WorkspaceV2UiPort);
    const schema = { collection: "orders", primaryKey: "id", columns: [], normalizedRelations: [],
      schemaRevision: "s", permissionRevision: "p", capabilityHash: "c", lookupRevision: "l" };
    const columns: ColumnSchema[] = [{ name: "name", title: "名称", editable: false, nullable: false, dataType: "text" }];
    const revision = { databaseSessionId: "session-1", schemaRevision: "s", dataRevision: 1 };
    const selectOld = async () => {
      wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "row", rowKey: "prior-order" });
      await flushPromises();
    };
    const originalFilters = [{ field: "name", operator: "eq" as const, value: "原订单" }];
    if (initial === "orders") {
      useRelationLookupStore().schema = schema;
      useTableStore().setDatasetReady({ table: "orders", columns, revision,
        rows: [{ rowKey: "prior-order", name: "原订单" }], offset: 0, limit: 500, totalRows: 1, mode: "remote" });
      await flushPromises();
      if (withLookup) {
        const preset = posted.filter(item => item.type === "preset.list").at(-1)!;
        const layout = posted.filter(item => item.type === "gridState.get").at(-1)!;
        emit({ type: "preset.list", requestId: preset.requestId, payload: { collection: "orders", presets: [] } });
        emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: {}, revision: "layout-1", conflict: false } });
        await flushPromises();
        const relations = useRelationLookupStore();
        relations.acceptContext(relations.generation, schema, [{
          lookupId: "orders.amount", collection: "orders", fieldKey: "amount", displayName: "Amount",
          path: [{ relationId: "orders.contract" }], source: { kind: "target_field", fieldRef: "contracts.amount" },
          outputType: "decimal", revision: 1, state: "valid", diagnostics: [], dependencies: [],
        }], { contract: "vibetable.relation-capabilities.v1", relationReadV1: true,
          relationEditV1: true, lookupQueryV1: true });
        wrapper.getComponent(GridHost).vm.$emit("viewQueryChange", {
          headerFilters: originalFilters, sorts: [], groups: [],
        });
        await flushPromises();
        expect(useViewQueryStore().toQuery().filters).toMatchObject(originalFilters);
      }
      if (!layoutFirst) await selectOld();
      expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(!layoutFirst);
      if (next === "field manager") {
        wrapper.getComponent(AppToolbar).vm.$emit("openFieldManager");
        await flushPromises();
        expect(wrapper.find('[data-testid="field-management-view"]').exists()).toBe(true);
      }
      useUiStore().navigate("search");
      await flushPromises();
    }
    const initialRequests = [...posted];
    posted.length = 0;
    let finishScroll!: () => void;
    const scrolling = new Promise<void>(resolve => { finishScroll = resolve; });
    const slowScroll = next === "lookup before scroll" || next === "target removed during scroll";
    const scrollTo = vi.fn(async () => { if (slowScroll) await scrolling; });
    const selected = vi.fn();
    const row = document.createElement("div");
    mockTabulatorRef.current.getRows = () => [{
      getIndex: () => "current-row", getData: () => ({ rowKey: "current-row" }),
      scrollTo, select: selected, getElement: () => row,
    }];
    wrapper.getComponent({ name: "WorkspaceSearchView" }).vm.$emit("open", indexed);
    await flushPromises();
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: "workspaceSearch.resolveHit" }));
    expect(workspace.currentTable).toBe("orders");
    expect(useUiStore().activeView).toBe("tables");
    expect(posted.filter(item => item.type === "table.selected")).toHaveLength(initial === "orders" ? 0 : 1);
    if (next === "switch before schema") {
      for (const collection of ["customers", "orders"]) {
        wrapper.getComponent(AppToolbar).vm.$emit("selectTable", collection);
        await flushPromises();
        expect(workspace.currentTable).toBe(collection);
      }
    }
    if (delayed) {
      expect(posted.some(item => item.type === "table.queryRequested" && item.requestId)).toBe(false);
      expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(false);
      if (leaveEarly) useUiStore().navigate("files");
      const preset = initialRequests.filter(item => item.type === "preset.list").at(-1)!;
      const layout = initialRequests.filter(item => item.type === "gridState.get").at(-1)!;
      const restorePresets = () => emit({ type: "preset.list", requestId: preset.requestId,
        payload: { collection: "orders", presets: [] } });
      const restoreLayout = () => emit({ type: "gridState.get", requestId: layout.requestId,
        payload: { state: {}, revision: "layout-1", conflict: false } });
      if (layoutFailure) emit({ type: "operation.failed", requestId: layout.requestId,
        payload: { operation: "gridState.get", code: "GRID_STATE_UNAVAILABLE", message: "布局不可用" } });
      else if (layoutFirst || presetFailure) restoreLayout();
      else restorePresets();
      await flushPromises();
      expect(posted.some(item => item.type === "table.queryRequested" && item.requestId)).toBe(false);
      if (presetFailure) emit({ type: "operation.failed", requestId: preset.requestId,
        payload: { operation: "preset.list", code: "BACKEND_UNAVAILABLE", message: "预设不可用" } });
      else if (layoutFirst || layoutFailure) restorePresets();
      else restoreLayout();
      await flushPromises();
      if (leaveEarly) {
        useUiStore().navigate("tables");
        await flushPromises();
        expect(posted.some(item => item.type === "table.queryRequested" && item.requestId)).toBe(false);
        expect(scrollTo).not.toHaveBeenCalled();
        expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(false);
        return;
      }
    }
    if (gallery) {
      columns.push({ name: "cover", title: "封面", editable: false, nullable: true, dataType: "text" });
      useTableStore().setDatasetReady({ table: "orders", columns, revision,
        rows: [{ rowKey: "prior-order", name: "原订单" }], offset: 0, limit: 500, totalRows: 1, mode: "remote" });
      await flushPromises();
      const preset = posted.filter(item => item.type === "preset.list").at(-1)!;
      const layout = posted.filter(item => item.type === "gridState.get").at(-1)!;
      const cards: PresetEntry = {
        id: "cards", collection: "orders", name: "订单卡片", scope: "personal", revision: "p1", emittedEvents: [],
        view: { kind: "gallery", layout: "gallery", filters: [], sorts: [], search: "", visibleFields: ["name", "cover"],
          coverField: "cover", titleField: "name", isDefault: true },
      };
      emit({ type: "preset.list", requestId: preset.requestId, payload: { collection: "orders", presets: [cards] } });
      emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: {}, revision: "layout-1", conflict: false } });
      await flushPromises();
      expect(wrapper.find('[data-testid="record-gallery-view"]').exists()).toBe(true);
    }
    if (initial !== "orders") useRelationLookupStore().schema = schema;
    await flushPromises();
    const lookupRequest = { type: "table.queryRequested", payload: { table: "orders", query: {
      filters: [{ field: "id", operator: "eq", value: "current-row" }], sorts: [], offset: 0, limit: 1,
    } } };
    if (next === "switch before schema") {
      expect(posted).not.toContainEqual(expect.objectContaining(lookupRequest));
      return;
    }
    const page = { table: "orders", columns, revision,
      rows: [{ rowKey: "current-row", name: "订单" }], offset: 0, limit: 1, totalRows: 1, mode: "remote" as const };
    if (initial === "orders") {
      const panel = wrapper.getComponent(ContentRecordPanel);
      const toolbar = wrapper.getComponent(AppToolbar);
      expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
      if (!layoutFirst) await selectOld();
      expect(panel.props("row")).toBeNull();
      const exact = posted.filter(item => item.type === "table.queryRequested").at(-1)!;
      expect(exact).toMatchObject(lookupRequest);
      expect(exact.requestId).toBeTruthy();
      if (next === "fail") {
        emit({ type: "operation.failed", requestId: exact.requestId,
          payload: { operation: "query", code: "query.failed", message: "未读到目标记录" } });
        await flushPromises();
        expect(document.body.textContent).toContain("无法读取目标记录，请重试。");
        expect(document.body.textContent).not.toContain("已筛选出目标记录");
        expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
        await selectOld();
        expect(panel.props("row")).toMatchObject({ rowKey: "prior-order" });
        return;
      }
      if (next === "missing record") {
        emit({ type: "table.pageLoaded", requestId: exact.requestId, payload: { ...page, rows: [], totalRows: 0 } });
        await flushPromises();
        expect(document.body.textContent).toContain("记录已失效或不可用");
        expect(document.body.textContent).not.toContain("已筛选出目标记录");
        expect(panel.props("show")).toBe(false);
        expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
        return;
      }
      if (next === "search") useUiStore().navigate("search");
      emit({ type: "table.pageLoaded", requestId: exact.requestId, payload: page });
    } else {
      const exact = posted.filter(item => item.type === "table.queryRequested").at(-1)!;
      expect(exact).toMatchObject(lookupRequest);
      if (next === "search") useUiStore().navigate("search");
      expect(exact.requestId).toBeTruthy();
      emit({ type: "table.pageLoaded", requestId: exact.requestId, payload: page });
    }
    await flushPromises();
    if (slowScroll) expect(scrollTo).toHaveBeenCalled();
    if (next === "target removed during scroll") {
      useTableStore().setDatasetReady({ ...page, rows: [{ rowKey: "prior-order", name: "原订单" }] });
      finishScroll();
      await flushPromises();
      await selectOld();
      expect(wrapper.getComponent(ContentRecordPanel).props("row")).toMatchObject({ rowKey: "prior-order" });
      expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(true);
      return;
    }
    if (withLookup) {
      const projection = posted.filter(item => item.type === "lookup.query").at(-1);
      expect(projection?.payload).toMatchObject({ query: {
        filters: [{ field: "id", operator: "eq", value: "current-row" }], limit: 1,
      } });
      emit({ type: "lookup.query", requestId: projection!.requestId, payload: {
        contract: "vibetable.lookup-query.v1", collection: "orders", requestGeneration: useRelationLookupStore().generation,
        schemaRevision: "s", permissionRevision: "p", lookupRevision: "l", columns: [], groups: [],
        rows: [{ id: "current-row", name: "最新订单" }], offset: 0, limit: 1, totalRows: 1, filteredRows: 1,
        snapshot: { snapshotId: "snapshot", digest: "digest", databaseId: "db", table: "orders",
          schemaRevision: "s", dataRevision: 1, normalizedQuery: {} },
      } });
      await flushPromises();
      expect(useTableStore().allRows[0]?.name).toBe("最新订单");
      finishScroll();
      await flushPromises();
    }
    expect(selected).not.toHaveBeenCalled();
    if (next === "search") {
      expect(useUiStore().activeView).toBe("search");
      expect(row.matches(".vt-row-selected")).toBe(false);
      expect(document.body.textContent).not.toContain("定位记录");
      return;
    }
    expect(row.matches('.vt-row-selected[aria-selected="true"]')).toBe(true);
    expect(wrapper.find('[data-testid="field-management-view"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="record-gallery-view"]').exists()).toBe(false);
    expect(document.body.textContent).toContain("已在「订单」中定位记录");
    expect(document.body.textContent).not.toContain("orders · current-row");
    expect(wrapper.getComponent(ContentRecordPanel).props()).toMatchObject({ show: true, row: { rowKey: "current-row" } });
    if (next.startsWith("second search")) {
      wrapper.getComponent(ContentRecordPanel).vm.$emit("close");
      posted.length = 0;
      useUiStore().navigate("search");
      await flushPromises();
      const queries = () => posted.filter(item => item.type === "table.queryRequested" && item.requestId);
      const firstRestore = queries()[0]!;
      expect(firstRestore.payload).toMatchObject({ query: { filters: [], limit: 500 } });
      request.mockImplementation(async action => action.method === "workspaceSearch.resolveHit"
        ? { status: "current", hit: { ...verified, openTarget: { ...verified.openTarget, recordId: "next-row" } } } : {});
      wrapper.getComponent({ name: "WorkspaceSearchView" }).vm.$emit("open", indexed);
      await flushPromises();
      const second = queries()[1]!;
      expect(second.payload).toMatchObject({ query: { filters: [{ field: "id", value: "next-row" }], limit: 1 } });
      const exit = '[data-testid="document-reference-exit"]';
      if (next === "second search exits") await wrapper.get(exit).trigger("click");
      emit({ type: "operation.failed", requestId: firstRestore.requestId,
        payload: { operation: "query", code: "QUERY_CANCELLED", message: "查询被接替" } });
      const third = { rowKey: "next-row", name: "第三份" };
      if (next === "second search exits") {
        emit({ type: "table.pageLoaded", requestId: second.requestId, payload: { ...page, rows: [third] } });
      } else {
        emit({ type: "operation.failed", requestId: second.requestId,
          payload: { operation: "query", code: "BACKEND_UNAVAILABLE", message: "读取失败" } });
      }
      await flushPromises();
      expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(true);
      expect(queries()).toHaveLength(3);
      expect(queries()[2]!.payload).toMatchObject({ query: { filters: [], limit: 500 } });
      const rows = [{ rowKey: "prior-order", name: "原订单" }, ...page.rows, third];
      emit({ type: "table.pageLoaded", requestId: queries()[2]!.requestId,
        payload: { ...page, rows, totalRows: rows.length, limit: 500 } });
      await flushPromises();
      expect(useTableStore().allRows.map(row => row.rowKey)).toEqual(rows.map(row => row.rowKey));
      expect(wrapper.find(exit).exists()).toBe(false);
      expect(wrapper.getComponent(DataSourceViewBar).props("exportDisabled")).toBe(false);
      expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(false);
      expect(wrapper.getComponent(ContentRecordPanel).props("row")).toBeNull();
    }
    if (withLookup || gallery) {
      posted.length = 0;
      await wrapper.get('[data-testid="document-reference-exit"]').trigger("click");
      await flushPromises();
      const restore = posted.find(item => item.type === "table.queryRequested")!;
      expect(restore.payload).toMatchObject({ query: { filters: gallery ? [] : originalFilters, limit: 500 } });
      expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(false);
      expect(wrapper.getComponent(ContentRecordPanel).props("row")).toBeNull();
      expect(useRevisionHistoryStore().selection.scope).toBe("table");
      emit({ type: "table.pageLoaded", requestId: restore.requestId, payload: {
        ...page, limit: 500, rows: [{ rowKey: "prior-order", name: "原订单" }],
      } });
      await flushPromises();
      if (gallery) {
        expect(wrapper.find('[data-testid="record-gallery-view"]').exists()).toBe(true);
        expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(false);
      } else {
        expect(posted.filter(item => item.type === "lookup.query").at(-1)?.payload)
          .toMatchObject({ query: { filters: originalFilters, limit: 500 } });
      }
    }
  });

  async function startOrderSearch(waitForSchema = false) {
    configureWorkspaceEpochPair();
    enableGridPresentation();
    const { bridge, posted, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "订单" });
    workspace.selectTable("orders");
    useUiStore().navigate("tables");
    const wrapper = mountView();
    await flushPromises();
    const schema = { collection: "orders", primaryKey: "id", columns: [], normalizedRelations: [],
      schemaRevision: "s", permissionRevision: "p", capabilityHash: "c", lookupRevision: "l" };
    const page = { table: "orders", columns: [{ name: "name", title: "名称", editable: false,
      nullable: false, dataType: "text" as const }], revision: {
      databaseSessionId: "session-1", schemaRevision: "s", dataRevision: 1,
    }, rows: ["C", "B", "A"].map(rowKey => ({ rowKey, name: rowKey })),
    offset: 0, limit: 500, totalRows: 3, mode: "remote" as const };
    if (!waitForSchema) useRelationLookupStore().schema = schema;
    useTableStore().setDatasetReady(page);
    const preset = posted.find(item => item.type === "preset.list")!;
    const layout = posted.find(item => item.type === "gridState.get")!;
    emit({ type: "preset.list", requestId: preset.requestId, payload: { collection: "orders", presets: [] } });
    emit({ type: "gridState.get", requestId: layout.requestId, payload: { state: null, revision: null, conflict: false } });
    await flushPromises();
    const hit = { contractVersion: "1.0", hitId: "hit", kind: "record", canonicalId: "order", title: "订单",
      snippet: null, highlights: [], sourceRevision: "s", revisionTime: "2026-08-12T00:00:00Z", score: 1, metadata: [],
      openTarget: { kind: "record", tableId: "orders", recordId: "B", fieldId: null, documentId: null } };
    setWorkspaceV2UiPort({ request: vi.fn(async () => ({ status: "current", hit })) } as unknown as WorkspaceV2UiPort);
    useUiStore().navigate("search");
    await flushPromises();
    const scrollTo = vi.fn(async (_position: string, _ifVisible: boolean) => undefined);
    mockTabulatorRef.current.getRows = () => [{
      getIndex: () => "B", getData: () => ({ rowKey: "B" }), scrollTo, getElement: () => document.createElement("div"),
    }];
    posted.length = 0;
    wrapper.getComponent({ name: "WorkspaceSearchView" }).vm.$emit("open", hit);
    await flushPromises();
    const queries = () => posted.filter(item => item.type === "table.queryRequested");
    const exact = queries()[0];
    if (waitForSchema) expect(exact).toBeUndefined();
    else {
      expect(exact?.requestId).toBeTruthy();
      expect(exact?.payload).toMatchObject({ query: { filters: [{ field: "id", value: "B" }], limit: 1 } });
    }
    const returnB = async (request = exact!) => {
      emit({ type: "table.pageLoaded", requestId: request.requestId,
        payload: { ...page, rows: [page.rows[1]!], limit: 1, totalRows: 1 } });
      await flushPromises();
    };
    const refreshOrders = async () => {
      emit({ type: "data.changed", payload: {
        contractVersion: "2.0", topic: "data.changed", eventId: "order-update", sequence: 1,
        occurredAt: "2026-09-09T01:00:00Z", schemaRevision: "s", dataRevision: "data_0002",
        changeSetId: "external", tableId: "orders", recordIds: ["A"], operation: "update",
      } });
      await flushPromises();
      const reconcile = posted.filter(item => item.type === "events.reconcile").at(-1)!;
      emit({ type: "events.reconcile", requestId: reconcile.requestId, payload: { action: "refresh-data" } });
      await flushPromises();
      useRelationLookupStore().schema = schema;
      await flushPromises();
    };
    return { wrapper, schema, queries, scrollTo, posted, emit, page, returnB, refreshOrders };
  }

  async function returnToFileReference(origin: "browser" | "pinned" | "visible", history = false, linked = false) {
    const { wrapper, posted, emit, returnB } = await startOrderSearch();
    await returnB();
    const documentId = "11111111-1111-4111-8111-111111111111";
    const first = "33333333-3333-4333-8333-333333333333";
    const next = "44444444-4444-4444-8444-444444444444";
    let failHistory!: (error: Error) => void;
    const request = vi.fn(async (action: { method: string }): Promise<unknown> => action.method === "fileHistory.readTree"
      ? new Promise<never>((_, reject) => { failHistory = reject; }) : { folders: [] });
    setWorkspaceV2UiPort({ request } as unknown as WorkspaceV2UiPort);
    if (origin === "pinned") wrapper.getComponent(ContentRecordPanel).vm.$emit("openDocument", documentId, first);
    else useUiStore().navigate("files");
    await flushPromises();
    const list = () => posted.filter(item => item.type === "document.listRequested").at(-1)!;
    const links = () => posted.filter(item => item.type === "recordDocumentLink.listByDocument");
    const deliver = async (handle: string, revision: string) => {
      emit({ type: "document.listLoaded", requestId: list().requestId, payload: {
        entries: [{ documentId, entryHandle: handle, displayName: "来源.txt", relativePath: "来源.txt",
          extension: "txt", mimeType: "text/plain", sizeBytes: 1, status: "active", availability: "available",
          effectiveRevisionId: revision, effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z",
          formalVersion: 1, capabilities: ["history", "preview"] }], nextCursor: null, topologyRevision: 3,
      } });
      await flushPromises();
    };
    if (linked) {
      const filter = wrapper.findAllComponents(NSelect).find(item => item.attributes("data-testid") === "file-reference-filter")!;
      filter.vm.$emit("update:value", "linked");
      await flushPromises();
    }
    await deliver("original", first);
    if (origin !== "pinned") await wrapper.get('[data-testid="document-row-original"]').trigger("click");
    if (history) await wrapper.findAll(".inspector-tabs button")[1]!.trigger("click");
    const inspector = wrapper.getComponent({ name: "DocumentInspector" });
    const anchor = { workspaceScope: inspector.props("workspaceScope"), documentId,
      tableId: "orders", recordId: "B", linkId: "link-23", offset: 20 };
    inspector.vm.$emit("locateRecord", "orders", "B", anchor);
    await flushPromises();
    await wrapper.get('[data-testid="document-reference-return"]').trigger("click");
    await flushPromises();
    if (origin === "browser") {
      emit({ type: "document.listLoaded", requestId: list().requestId, payload: {
        entries: [], nextCursor: null, topologyRevision: 4,
      } });
      await flushPromises();
    }
    if (origin === "visible") await deliver("rebound", first);
    else expect(list().payload).toMatchObject({ query: { filters: [{ field: "documentId", value: documentId }], limit: 1 } });
    return { wrapper, posted, emit, list, links, anchor, first, request, failHistory: () => failHistory(new Error("read.failed")),
      deliverNext: () => deliver("new", next) };
  }

  it.each([
    "pending", "links-first", "history", "preview", "settled", "collapsed",
  ])("follows a displaced return only until its first actionable page (%s)", async mode => {
    const { wrapper, emit, list, links, anchor, deliverNext } = await returnToFileReference("visible", mode === "preview");
    const firstRead = links()[0]!;
    expect(firstRead.payload).toMatchObject({ documentId: anchor.documentId, offset: 20 });
    const reply = async (requestId: typeof firstRead.requestId, linkId: string) => {
      emit({ type: "recordDocumentLink.listByDocument", requestId, payload: { total: 21,
        items: [{ link: { contractVersion: "1.0", linkId, tableId: "orders", recordId: "B",
          documentId: anchor.documentId, role: "reference", order: 0 }, recordAvailable: true, revision: "rev" }],
      } });
      await flushPromises();
    };
    if (mode === "collapsed") await wrapper.get('[data-testid="document-references-toggle"]').trigger("click");
    if (mode === "settled") await reply(firstRead.requestId, anchor.linkId);
    if (mode === "preview" || mode === "history") {
      expect(useDocumentWorkspaceStore().inspectorTab).not.toBe(mode);
      await wrapper.findAll(".inspector-tabs button")[mode === "history" ? 1 : 0]!.trigger("click");
      expect(useDocumentWorkspaceStore().inspectorTab).toBe(mode);
    }
    emit({ type: "document.workspaceChanged", payload: { reason: "import", affectedCount: 1 } });
    await flushPromises();
    const refresh = list();
    if (mode === "links-first") {
      await reply(firstRead.requestId, anchor.linkId);
      expect(wrapper.get('[data-testid="document-reference"][aria-current="true"]').element.closest("[inert]")).not.toBeNull();
    }
    emit({ type: "document.listLoaded", requestId: refresh.requestId, payload: {
      entries: [], nextCursor: null, topologyRevision: 4,
    } });
    await flushPromises();
    if (mode === "settled" || mode === "collapsed") {
      expect(list().requestId).toBe(refresh.requestId);
      expect(useDocumentWorkspaceStore().primaryEntry).toBeNull();
      return;
    }
    expect(list().payload).toMatchObject({ query: { filters: [{ field: "documentId", value: anchor.documentId }], limit: 1 } });
    await deliverNext();
    expect(useDocumentWorkspaceStore().primaryHandle).toBe("new");
    expect(links().map(item => item.payload)).toEqual([20, 20].map(offset => expect.objectContaining({ offset })));
    await reply(links()[1]!.requestId, anchor.linkId);
    if (mode !== "links-first") await reply(firstRead.requestId, "stale");
    expect(useDocumentWorkspaceStore().inspectorTab).toBe(mode === "history" ? "history" : "preview");
    const marked = wrapper.get('[data-testid="document-reference"][aria-current="true"]');
    expect(marked.attributes("data-link-id")).toBe(anchor.linkId);
    expect(marked.element.closest("[inert]")).toBeNull();
    expect(wrapper.find('[data-link-id="stale"]').exists()).toBe(false);
  });

  it("keeps the reported drop destination when the current folder is different", async () => {
    const { wrapper, posted, emit } = await returnToFileReference("visible");
    emit({ type: "document.operationFailed", payload: {
      message: "导入未完成", retryImport: true, code: "filehistory.path_conflict", importFolder: "原目录",
    } });
    await flushPromises();
    const alert = wrapper.get(".file-error");
    await alert.get("button").trigger("click");
    const imports = posted.filter(item => item.type === "document.importRequested");
    expect(imports.map(item => item.payload)).toEqual([expect.objectContaining({ folder: "原目录" })]);
    expect(imports[0]!.payload).not.toHaveProperty("mode");
    expect(alert.text()).toContain("原目录");
  });

  it.each([
    "folder", "drop", "lookup-failed", "leave", "linked", "linked-retry", "linked-leave",
  ])("preserves an unfinished import across automatic location (%s)", async mode => {
    const linked = mode.startsWith("linked");
    const { wrapper, posted, emit, list, anchor, deliverNext } = await returnToFileReference("visible", false, linked);
    const dropped = mode === "drop";
    const imports = () => posted.filter(item => item.type === "document.importRequested");
    emit({ type: "document.workspaceChanged", payload: { reason: "import", affectedCount: 1 } });
    await flushPromises();
    const refresh = list();
    if (linked) expect(refresh.payload).toMatchObject({ query: { referenceState: "linked" } });
    emit({ type: "document.operationFailed", payload: {
      message: "已导入 1 项，另有一项未完成", retryImport: dropped,
      ...(linked ? { importFolder: "原目录" } : {}),
      code: dropped ? "filehistory.path_conflict" : "DOCUMENT_FOLDER_IMPORT_FAILED",
    } });
    await flushPromises();
    expect(wrapper.get(".file-error").text()).toContain("已导入 1 项");
    emit({ type: "document.listLoaded", requestId: refresh.requestId, payload: {
      entries: [], nextCursor: null, topologyRevision: 4,
    } });
    await flushPromises();
    const directed = list();
    expect(directed.payload).toMatchObject({ query: { filters: [{ field: "documentId", value: anchor.documentId }] } });
    const retryImport = () => wrapper.get<HTMLButtonElement>(".file-error button");
    expect(retryImport().element.disabled).toBe(true);
    if (linked) expect(wrapper.get(".import-target").text()).toContain("原目录");
    if (mode === "lookup-failed" || mode === "linked-retry") {
      emit({ type: "document.listLoaded", requestId: directed.requestId, payload: { entries: null } });
      await flushPromises();
      expect(wrapper.get(".file-error").text()).toContain("已导入 1 项");
      expect(retryImport().text()).toBe("重试导入");
      const retryLocation = wrapper.get('[data-testid="file-location-retry"]');
      expect(retryLocation.text()).toBe("重试定位");
      await retryLocation.trigger("click");
      await flushPromises();
      expect(list().requestId).not.toBe(directed.requestId);
      expect(imports()).toHaveLength(0);
    }
    await deliverNext();
    expect(useDocumentWorkspaceStore().primaryHandle).toBe("new");
    expect(wrapper.get(".file-error").text()).toContain("已导入 1 项");
    expect(wrapper.find('[data-testid="file-location-retry"]').exists()).toBe(false);
    if (mode === "leave" || mode === "linked-leave") {
      await wrapper.get('[data-testid="file-location-return"]').trigger("click");
      await flushPromises();
      expect(wrapper.text()).not.toContain("已导入 1 项");
      expect(imports()).toHaveLength(0);
      return;
    }
    const page = list().requestId;
    expect(retryImport().element.disabled).toBe(false);
    await retryImport().trigger("click");
    expect(imports()).toHaveLength(1);
    if (dropped) expect(imports()[0]!.payload).not.toHaveProperty("mode", "folder");
    else expect(imports()[0]!.payload).toMatchObject({ mode: "folder" });
    if (linked) expect(imports()[0]!.payload).toMatchObject({ folder: "原目录" });
    expect(list().requestId).toBe(page);
  });

  it("retries the confirmed exact query after a renewal failure without exiting to the browser", async () => {
    const { wrapper, emit, list, anchor, deliverNext } = await returnToFileReference("browser");
    await deliverNext();
    emit({ type: "document.workspaceChanged", payload: { reason: "import", affectedCount: 1 } });
    await flushPromises();
    const failed = list();
    emit({ type: "document.listLoaded", requestId: failed.requestId, payload: { entries: null } });
    await flushPromises();
    await wrapper.get('.file-error button').trigger("click");
    await flushPromises();
    expect(list().requestId).not.toBe(failed.requestId);
    expect(list().payload).toMatchObject({ query: { filters: [{ field: "documentId", value: anchor.documentId }], limit: 1 } });
    await deliverNext();
    expect(useDocumentWorkspaceStore().primaryHandle).toBe("new");
    expect(wrapper.find('[data-testid="file-location-return"]').exists()).toBe(true);
  });

  it.each(["browser", "pinned"] as const)("drops a failed exact return before an unrelated refresh and manual selection (%s)", async origin => {
    const { wrapper, emit, list, links, deliverNext, anchor, request } = await returnToFileReference(origin);
    const failed = list();
    emit({ type: "document.listLoaded", requestId: failed.requestId, payload: { entries: null } });
    await flushPromises();
    expect(wrapper.find('[data-testid="file-location-retry"]').exists()).toBe(true);
    emit({ type: "document.workspaceChanged", payload: { reason: "import", affectedCount: 1 } });
    await flushPromises();
    expect(list().requestId).not.toBe(failed.requestId);
    await deliverNext();
    expect(useDocumentWorkspaceStore().primaryHandle).toBeNull();
    await wrapper.get('[data-testid="document-row-new"]').trigger("click");
    await flushPromises();
    expect.soft(links()).toHaveLength(0);
    expect.soft(wrapper.get('[data-testid="document-references-toggle"]').attributes("aria-expanded")).toBe("false");
    expect(request.mock.calls.some(([item]) => item.method === "fileHistory.readTree")).toBe(false);
    const files = wrapper.getComponent(FileWorkspaceView);
    files.getComponent({ name: "DocumentInspector" }).vm.$emit("locateRecord", "orders", "B", { ...anchor, offset: 0 });
    expect(files.emitted("locateRecord")?.at(-1)?.[2]).toMatchObject({ location: null, tab: "preview" });
  });

  it.each(["active", "preview"])("reports only a current history failure after retrying a pinned return (%s)", async mode => {
    const { wrapper, emit, list, links, deliverNext, first, failHistory, request } = await returnToFileReference("pinned");
    emit({ type: "document.listLoaded", requestId: list().requestId, payload: { entries: null } });
    await flushPromises();
    await wrapper.get('[data-testid="file-location-retry"]').trigger("click");
    await flushPromises();
    await deliverNext();
    expect(links().map(link => link.payload)).toEqual([expect.objectContaining({ offset: 20 })]);
    const files = wrapper.getComponent(FileWorkspaceView);
    expect(files.props("requestedRevisionId")).toBe(first);
    expect(request.mock.calls.filter(([item]) => item.method === "fileHistory.readTree")).toHaveLength(1);
    if (mode === "preview") await files.get('.inspector-tabs [role="tab"]').trigger("click");
    failHistory();
    await flushPromises();
    expect(files.find('[data-testid="file-history-read-failed"]').exists()).toBe(mode === "active");
    const warnings = Array.from(document.querySelectorAll(".n-message__content"))
      .filter(item => item.textContent.includes("无法读取修订历史"));
    expect(warnings).toHaveLength(mode === "active" ? 1 : 0);
  });

  it.each(["direct", "renewal"])("keeps a pinned file on its original revision despite a concurrent operation error (%s)", async mode => {
    const { wrapper, posted, emit, returnB } = await startOrderSearch();
    await returnB();
    const documents = useDocumentWorkspaceStore();
    const documentId = "11111111-1111-4111-8111-111111111111";
    const first = "33333333-3333-4333-8333-333333333333";
    const next = "44444444-4444-4444-8444-444444444444";
    const request = vi.fn(async (action: { method: string }) => action.method === "fileHistory.readTree"
      ? { documentId, effectiveRevisionId: next, revisions: [] } : { folders: [] });
    setWorkspaceV2UiPort({ request } as unknown as WorkspaceV2UiPort);
    wrapper.getComponent(ContentRecordPanel).vm.$emit("openDocument", documentId, first);
    await flushPromises();
    const list = () => posted.filter(item => item.type === "document.listRequested").at(-1)!;
    const deliver = async (revision: string) => {
      expect(list().payload).toMatchObject({ query: { filters: [{ field: "documentId", value: documentId }] } });
      emit({ type: "document.listLoaded", requestId: list().requestId, payload: {
        entries: [{ documentId, entryHandle: "handle-" + revision, displayName: "来源.txt", relativePath: "来源.txt",
          extension: "txt", mimeType: "text/plain", sizeBytes: 1, status: "active", availability: "available",
          effectiveRevisionId: revision, effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z",
          formalVersion: 1, capabilities: ["history", "open", "preview"] }], nextCursor: null, topologyRevision: 3,
      } });
      await flushPromises();
    };
    if (mode === "renewal") {
      await deliver(first);
      expect(documents.primaryEntry?.effectiveRevisionId).toBe(first);
      expect(documents.inspectorTab).toBe("preview");
    }
    const old = list();
    emit({ type: "document.workspaceChanged", payload: { reason: "import", affectedCount: 1 } });
    await flushPromises();
    expect(list().requestId).not.toBe(old.requestId);
    emit({ type: "document.operationFailed", payload: { message: "部分导入失败", code: "DOCUMENT_IMPORT_FAILED", retryImport: true } });
    await flushPromises();
    expect(documents.listPending).toBe(true);
    await deliver(next);
    expect(documents.lastError).toBe("部分导入失败");
    expect(documents.primaryEntry?.effectiveRevisionId).toBe(next);
    expect(documents.inspectorTab).toBe("history");
    expect(wrapper.getComponent(FileWorkspaceView).props("requestedRevisionId")).toBe(first);
    expect(request.mock.calls.filter(([item]) => item.method === "fileHistory.readTree")).toHaveLength(1);
  });

  it("opens the originally requested content once when a data refresh supersedes the first search read", async () => {
    const { wrapper, queries, scrollTo, emit, returnB, refreshOrders } = await startOrderSearch();
    await refreshOrders();
    expect(queries()).toHaveLength(2);
    expect(queries()[1]?.payload).toEqual(queries()[0]?.payload);
    emit({ type: "operation.failed", requestId: queries()[0]!.requestId,
      payload: { operation: "query", code: "QUERY_CANCELLED", message: "查询被接替" } });
    await returnB(queries()[1]!);
    expect(wrapper.getComponent(ContentRecordPanel).props()).toMatchObject({ show: true, row: { rowKey: "B" } });
    expect(scrollTo.mock.calls.filter(([position]) => position === "center")).toEqual([["center", true]]);
  });

  it("preserves a multi-field selection without repeating navigation after a background read", async () => {
    const { wrapper, queries, scrollTo, returnB, refreshOrders } = await startOrderSearch();
    await returnB();
    const panel = wrapper.getComponent(ContentRecordPanel);
    panel.vm.$emit("close");
    await flushPromises();
    wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "multiple", rowKey: "B" });
    await flushPromises();
    const toolbar = wrapper.getComponent(AppToolbar);
    expect(toolbar.props("historyDisabled")).toBe(true);
    await refreshOrders();
    expect(queries()).toHaveLength(2);
    await returnB(queries()[1]!);
    expect(useRevisionHistoryStore().selection.scope).toBe("multiple");
    expect(toolbar.props("historyDisabled")).toBe(true);
    expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
    expect(panel.props("show")).toBe(false);
    expect(scrollTo.mock.calls.filter(([position]) => position === "center")).toEqual([["center", true]]);
  });

  it.each(["field manager", "workspace center"])("retires a search when the user enters the %s", async destination => {
    const { wrapper, returnB, scrollTo, posted } = await startOrderSearch();
    if (destination === "field manager") wrapper.getComponent(AppToolbar).vm.$emit("openFieldManager");
    else {
      const center = wrapper.getComponent(WorkspaceSwitcher).getComponent(NDropdown).props("onSelect") as (key: string) => void;
      center("__center__");
    }
    await flushPromises();
    const view = destination === "field manager" ? "field-management-view" : "workspace-center";
    expect(wrapper.get(`[data-testid="${view}"]`).isVisible()).toBe(true);
    await returnB();
    expect(scrollTo).not.toHaveBeenCalled();
    expect(wrapper.getComponent(ContentRecordPanel).props("show")).toBe(false);
    expect(useRevisionHistoryStore().selection.scope).toBe("table");
    expect(useTableStore().allRows).toHaveLength(3);
    expect(posted.some(item => item.type === "recordDocumentLink.list")).toBe(false);
    expect(document.body.textContent).not.toContain("定位记录");
  });

  it("accepts a new manual selection after sorting while search waits for schema", async () => {
    const { wrapper, schema, queries, page, emit } = await startOrderSearch(true);
    const sorts = [{ field: "name", direction: "asc" as const, nullsLast: true }];
    wrapper.getComponent(GridHost).vm.$emit("viewQueryChange", { headerFilters: [], sorts, groups: [] });
    await flushPromises();
    expect(queries()[0]?.payload).toMatchObject({ query: { sorts } });
    emit({ type: "table.pageLoaded", payload: { ...page, rows: [...page.rows].reverse() } });
    await flushPromises();
    wrapper.getComponent(GridHost).vm.$emit("selectionChange", { scope: "row", rowKey: "C" });
    await flushPromises();
    expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(true);
    useRelationLookupStore().schema = schema;
    await flushPromises();
    expect(queries()).toHaveLength(1);
    expect(wrapper.getComponent(ContentRecordPanel).props()).toMatchObject({ show: false, row: { rowKey: "C" } });
    expect(useRevisionHistoryStore().selection).toMatchObject({ scope: "row", itemId: "C" });
  });

  it("retires the previous cell range until a failed ordinary query really restores the page", async () => {
    const { wrapper, queries, returnB, page, posted, emit, refreshOrders } = await startOrderSearch();
    await returnB();
    const panel = wrapper.getComponent(ContentRecordPanel);
    panel.vm.$emit("close");
    await flushPromises();
    const grid = wrapper.getComponent(GridHost);
    const toolbar = wrapper.getComponent(AppToolbar);
    const previous = { scope: "cell" as const, rowKey: "B", field: "name" };
    const range = { remove: () => { mockTabulatorRef.current.getRanges = () => []; } };
    mockTabulatorRef.current.getRanges = () => [range];
    grid.vm.$emit("selectionChange", previous);
    await flushPromises();
    expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
    posted.length = 0;
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "C");
    await flushPromises();
    const failQuery = async () => {
      const query = queries().at(-1)!;
      expect(query.payload).toMatchObject({ query: { keyword: "C", limit: 500 } });
      emit({ type: "operation.failed", requestId: query.requestId,
        payload: { operation: "query", code: "BACKEND_UNAVAILABLE", message: "查询失败" } });
      await flushPromises();
    };
    const copy = wrapper.get('[data-testid="grid-menu-copy"]');
    const paste = wrapper.get('[data-testid="grid-menu-paste"]');
    const exit = wrapper.get('[data-testid="document-reference-exit"]');
    expect(exit.attributes("disabled")).toBeDefined();
    expect(copy.attributes("disabled")).toBeDefined();
    expect(grid.attributes("inert")).toBeDefined();
    await failQuery();
    expect(exit.text()).toContain("重试");
    expect(wrapper.text()).toContain("未能加载当前视图");
    expect(wrapper.find('[data-testid="table-summary"]').exists()).toBe(false);
    expect(exit.attributes("disabled")).toBeUndefined();
    expect(paste.attributes("disabled")).toBeDefined();
    expect(grid.attributes("inert")).toBeDefined();
    expect(panel.props("row")).toBeNull();
    // A column rebuild can replay the previous range before the new data arrives.
    grid.vm.$emit("selectionChange", previous);
    await flushPromises();
    expect(useRevisionHistoryStore().selection.scope).toBe("table");
    expect(mockTabulatorRef.current.getRanges()).toHaveLength(0);
    expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
    await refreshOrders();
    expect(queries()).toHaveLength(2);
    await failQuery();
    expect(grid.attributes("inert")).toBeDefined();
    // Removing the final Tabulator range can leave a default first cell.
    mockTabulatorRef.current.getRanges = () => [{
      getRows: () => [{ getData: () => ({ rowKey: "B", name: "旧目标" }) }],
      getColumns: () => [{ getField: () => "name" }],
    }];
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "v", ctrlKey: true, bubbles: true }));
    await flushPromises();
    expect(posted.some(item => item.type.startsWith("clipboard."))).toBe(false);
    grid.vm.$emit("selectionChange", previous);
    await flushPromises();
    expect(panel.props("row")).toBeNull();
    expect(toolbar.props("recordDocumentsEnabled")).toBe(false);
    expect(useRevisionHistoryStore().selection.scope).toBe("table");
    await wrapper.get('[data-testid="document-reference-exit"]').trigger("click");
    await flushPromises();
    expect(queries()).toHaveLength(3);
    emit({ type: "table.pageLoaded", requestId: queries()[2]!.requestId,
      payload: { ...page, rows: [page.rows[0]!], totalRows: 1 } });
    await flushPromises();
    expect(grid.attributes("inert")).toBeUndefined();
    expect(wrapper.get('[data-testid="table-summary"]').text()).toContain("1");
    expect(copy.attributes("disabled")).toBeDefined();
    expect(paste.attributes("disabled")).toBeDefined();
    const restoredRange = {
      getRows: () => [{ getData: () => page.rows[0]! }],
      getColumns: () => [{ getField: () => "name" }],
    };
    mockTabulatorRef.current.getRanges = () => [restoredRange];
    startCellSelection();
    await flushPromises();
    expect(copy.attributes("disabled")).toBeUndefined();
    expect(paste.attributes("disabled")).toBeUndefined();
    expect(panel.props("row")).toMatchObject({ rowKey: "C" });
    expect(toolbar.props("recordDocumentsEnabled")).toBe(true);
    expect(useRevisionHistoryStore().selection).toMatchObject({ scope: "cell", itemId: "C", field: "name" });
  });

  it.each(["manual", "background"])("guards export until the ordinary keyword page replaces a searched record on %s retry", async retry => {
    const { wrapper, queries, returnB, page, posted, emit, refreshOrders } = await startOrderSearch();
    await returnB();
    const panel = wrapper.getComponent(ContentRecordPanel);
    expect(panel.props()).toMatchObject({ show: true, row: { rowKey: "B" } });
    panel.vm.$emit("close");
    await flushPromises();
    posted.length = 0;
    const exit = '[data-testid="document-reference-exit"]';
    const guarded = () => wrapper.getComponent(DataSourceViewBar).props("exportDisabled");
    wrapper.getComponent({ name: "ViewQueryControls" }).vm.$emit("keywordChange", "C");
    await flushPromises();
    expect(queries()).toHaveLength(1);
    expect(queries()[0]?.payload).toMatchObject({ query: { keyword: "C", limit: 500 } });
    expect(guarded()).toBe(true);
    expect(queries()[0]?.requestId).toBeTruthy();
    expect(panel.props("row")).toBeNull();
    emit({ type: "operation.failed", requestId: queries()[0]!.requestId,
      payload: { operation: "query", code: "BACKEND_UNAVAILABLE", message: "查询失败" } });
    await flushPromises();
    expect(useTableStore().allRows.map(row => row.rowKey)).toEqual(["B"]);
    expect(guarded()).toBe(true);
    if (retry === "background") await refreshOrders();
    else await wrapper.get(exit).trigger("click");
    await flushPromises();
    expect(wrapper.getComponent(AppToolbar).props("recordDocumentsEnabled")).toBe(false);
    expect(queries()[1]?.requestId).toBeTruthy();
    expect(queries()[1]?.payload).toMatchObject({ query: { keyword: "C", limit: 500 } });
    expect(guarded()).toBe(true);
    emit({ type: "table.pageLoaded", requestId: queries()[1]!.requestId,
      payload: { ...page, rows: [page.rows[0]!], totalRows: 1 } });
    await flushPromises();
    expect(useTableStore().allRows.map(row => row.rowKey)).toEqual(["C"]);
    expect(wrapper.find(exit).exists()).toBe(false);
    expect(guarded()).toBe(false);
    expect(useRevisionHistoryStore().selection.scope).toBe("table");
  });

  it("focuses the lookup source dialog through its public grid event", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "items" }], { items: "Items" });
    workspace.selectTable("items");
    useUiStore().navigate("tables");

    const wrapper = mountView({ realTransitions: true });
    await flushPromises();
    const trigger = document.createElement("div");
    trigger.tabIndex = 0;
    trigger.setAttribute("role", "gridcell");
    document.body.append(trigger);
    trigger.focus();

    wrapper.findComponent(GridHost).vm.$emit("lookupSourcePage", {
      fieldRef: "customer-name",
      sourceRecordId: "order-1",
      cell: {
        state: "ok",
        value: "Customer one",
        diagnostic: null,
        provenance: [{
          collection: "customers",
          collectionLabel: "Customers",
          itemId: "customer-1",
          recordLabel: "Customer one",
          fieldId: "name-id",
          fieldLabel: "Name",
          value: "Customer one",
        }],
        provenanceTotal: 1,
        provenanceTotalKnown: true,
        provenanceOffset: 0,
        provenanceLimit: 100,
        provenanceHasMore: false,
      },
    });
    await flushPromises();

    const dialog = document.body.querySelector<HTMLElement>(
      '[data-testid="lookup-sources-panel"]',
    );
    await vi.waitFor(() => {
      expect(dialog?.contains(document.activeElement)).toBe(true);
    });
    expect(document.activeElement?.closest('[aria-hidden="true"]')).toBeNull();
  });

  it("routes managed attachment actions through opaque host commands", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const file = {
      contractVersion: "2.0" as const,
      tableId: "items",
      recordId: "row-1",
      fieldId: "photos-id",
      storedName: "stored.png",
      originalName: "photo.png",
      mimeType: "image/png",
      size: 12,
      sha256: `sha256:${"b".repeat(64)}`,
      attachmentId: "ref-1",
      thumbnails: [],
    };
    const request = vi.fn(async (method: string) => {
      if (method === "file.list") return { attachments: [file] };
      if (method === "file.replaceRequested" || method === "file.uploadRequested") {
        return { status: "applied" };
      }
      if (method === "file.removeRequested") return { status: "applied" };
      if (method === "file.previewRequested") return { outcome: "opened", reason: null };
      if (method === "file.downloadRequested") return { outcome: "saved" };
      throw new Error(`unexpected request: ${method}`);
    });
    const notify = vi.fn();
    setHostBridgeForTesting({
      request,
      notify,
      notifyWithAdditionalObjects: vi.fn(() => false),
      on: vi.fn(() => vi.fn()),
      start: vi.fn(),
      stop: vi.fn(),
    } as unknown as HostBridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "items" }], { items: "Items" });
    workspace.selectTable("items");
    useUiStore().navigate("tables");
    useTableStore().setDatasetReady({
      table: "items",
      columns: [],
      rows: [{ rowKey: "row-1", __vibetableDigest: digest }],
      offset: 0,
      limit: 1,
      totalRows: 1,
      mode: "remote",
      revision: {
        databaseSessionId: "session-1",
        schemaRevision: "schema-1",
        dataRevision: 1,
      },
    });
    const wrapper = mountView();
    await flushPromises();

    const open = async () => {
      wrapper.findComponent(GridHost).vm.$emit("attachmentOpen", {
        rowKey: "row-1",
        column: {
          name: "photos",
          title: "Photos",
          fieldId: "photos-id",
          dataType: "file",
          editable: true,
          nullable: true,
          attachmentPolicy: {
            maxFiles: 3,
            maxBytesPerFile: 1024,
            allowedMimeTypes: ["image/png"],
            thumbnailVariants: [],
          },
        },
      });
      await flushPromises();
      return wrapper.findComponent(ManagedAttachmentCell);
    };

    let panel = await open();
    expect(panel.exists()).toBe(true);
    panel.vm.$emit("preview", "stored.png");
    panel.vm.$emit("download", "stored.png");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("file.previewRequested", expect.objectContaining({
      storedName: "stored.png",
    }));
    expect(request).toHaveBeenCalledWith("file.downloadRequested", expect.objectContaining({
      originalName: "photo.png",
    }));
    expect(notify).not.toHaveBeenCalledWith(
      "file.previewRequested",
      expect.anything(),
    );

    panel.vm.$emit("replace", "stored.png");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("file.replaceRequested", expect.objectContaining({
      expectedDigest: digest,
      schemaRevision: "schema-1",
    }));

    panel = await open();
    panel.vm.$emit("remove", "stored.png");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("file.removeRequested", expect.objectContaining({
      storedName: "stored.png",
    }));

    panel = await open();
    panel.vm.$emit("upload");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("file.uploadRequested", expect.objectContaining({
      recordId: "row-1",
      fieldId: "photos-id",
    }));
  });

  it("commits valid JSON through the table mutation seam and blocks invalid JSON", async () => {
    const notify = vi.fn();
    const request = vi.fn(async (method: string, _payload?: unknown) => {
      if (method === "table.updateCellRequested") return {
        rowKey: "row-1", column: "metadata", storedValue: { approved: false },
        currentRow: { rowKey: "row-1", metadata: { approved: false } },
        revision: { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 2 },
      };
      throw new Error(`unexpected request: ${method}`);
    });
    const requestWithHandle = vi.fn((method: string, payload: unknown) => ({
      requestId: "json-edit-request", sent: true, promise: request(method, payload),
    }));
    setHostBridgeForTesting({
      request,
      requestWithHandle,
      notify,
      notifyWithAdditionalObjects: vi.fn(() => false),
      on: vi.fn(() => vi.fn()),
      start: vi.fn(),
      stop: vi.fn(),
    } as unknown as HostBridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "items" }], { items: "Items" });
    workspace.selectTable("items");
    useUiStore().navigate("tables");
    useTableStore().setDatasetReady({
      table: "items",
      columns: [],
      rows: [{ rowKey: "row-1", metadata: { approved: true } }],
      offset: 0,
      limit: 1,
      totalRows: 1,
      mode: "remote",
      revision: {
        databaseSessionId: "session-1",
        schemaRevision: "schema-1",
        dataRevision: 1,
      },
    });
    const wrapper = mountView();
    await flushPromises();
    wrapper.findComponent(GridHost).vm.$emit("jsonEdit", {
      rowKey: "row-1",
      column: {
        name: "metadata",
        title: "Metadata",
        dataType: "json",
        editable: true,
        nullable: true,
      },
      value: { approved: true },
      expectedDigest: null,
    });
    await flushPromises();

    const input = document.body.querySelector<HTMLTextAreaElement>(
      '[data-testid="json-editor-input"]',
    );
    expect(input).not.toBeNull();
    input!.value = "{";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();
    const save = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="json-editor-save"]',
    );
    expect(save?.disabled).toBe(true);
    expect(requestWithHandle).not.toHaveBeenCalledWith("table.updateCellRequested", expect.anything());

    input!.value = '{"approved":false}';
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();
    const validSave = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="json-editor-save"]',
    );
    expect(validSave?.disabled).toBe(false);
    validSave?.click();
    await flushPromises();
    expect(requestWithHandle).toHaveBeenCalledWith("table.updateCellRequested", expect.objectContaining({
      table: "items",
      rowKey: "row-1",
      column: "metadata",
      oldValue: { approved: true },
      newValue: { approved: false },
      schemaRevision: "schema-1",
    }));
    expect(useTableStore().allRows[0]?.metadata).toEqual({ approved: false });
    expect(useHistoryStore().canUndo).toBe(true);
  });

  // -----------------------------------------------------------------------
  // #465: native clipboard bridge (closed clipboard.readText/writeText).
  // -----------------------------------------------------------------------

  describe("native clipboard bridge", () => {
    function seedTableRange(rows: Array<Record<string, unknown>>, fields: string[], userSelected = true): void {
      const range = {
        getRows: () => rows.map(data => ({ getData: () => data })),
        getColumns: () => fields.map(field => ({ getField: () => field })),
      };
      mockTabulatorRef.current.getRanges = () => [range];
      if (userSelected) startCellSelection();
    }

    async function openTableView(): Promise<ReturnType<typeof mountView>> {
      const workspace = useWorkspaceStore();
      workspace.setOpened([{ collection: "users" }, { collection: "orders" }], {
        users: "用户", orders: "订单",
      });
      workspace.selectTable("users");
      useUiStore().navigate("tables");
      const tableStore = useTableStore();
      tableStore.beginLoad();
      tableStore.appendPage({
        table: "users",
        columns: [
          { name: "title", title: "Title", dataType: "text", editable: true, nullable: true },
          { name: "status", title: "Status", dataType: "text", editable: true, nullable: true },
        ],
        rows: [{ rowKey: 1, title: null, status: null }],
        offset: 0,
        limit: 1,
        totalRows: 1,
        mode: "remote",
        querySnapshot: {
          snapshotId: "snapshot-1",
          digest: "digest-1",
          databaseId: "database-1",
          table: "users",
          schemaRevision: "schema-1",
          dataRevision: 7,
          normalizedQuery: {},
        },
      });
      const wrapper = mountView();
      await flushPromises();
      return wrapper;
    }

    async function openTextSelection(userSelected = true) {
      const io = makeRecordingBridge();
      setHostBridgeForTesting(io.bridge);
      const wrapper = await openTableView();
      const table = useTableStore();
      const revision = { schemaRevision: "schema-1", dataRevision: 7, databaseSessionId: "db-1" };
      const rows = [
        { rowKey: "unselected", title: "  unrelated  ", __vibetableDigest: "ref-1" },
        { rowKey: "done", title: "HT-03", __vibetableDigest: "ref-2" },
        { rowKey: "a", title: " ht-001 ", __vibetableDigest: "ref-3" },
        { rowKey: "blank", title: null, __vibetableDigest: "ref-4" },
        { rowKey: "b", title: " ht-002 ", __vibetableDigest: "ref-5" },
      ];
      table.setDatasetReady({
        ...table.pages[0]!, rows, totalRows: rows.length, revision,
        columns: [{ name: "title", title: "合同编号", fieldId: "f", kind: "scalar",
          dataType: "text", editable: true, nullable: true }],
      });
      table.setEditSchema([{
        name: "title", storageName: "title", dataType: "text", editable: true,
        nullable: true, primaryKey: false, editor: { kind: "text" }, validation: [],
      }], revision);
      mockTabulatorRef.current.getRows = () => rows.map(data => ({ getData: () => data }));
      await flushPromises();
      seedTableRange([rows[4]!, rows[3]!, rows[1]!, rows[2]!], ["title"], userSelected);
      await flushPromises();
      const button = wrapper.get('[data-testid="grid-menu-transform"]');
      const replySchema = async (logicalType = "text") => {
        const read = io.posted.filter(item => item.type === "schema.getTable").at(-1);
        expect(read?.payload).toEqual({ tableId: "users" });
        io.emit({ type: "schema.getTable", requestId: read!.requestId, payload: {
          tableId: "users", schemaRevision: "schema-1",
          fields: [{ identity: { fieldId: "f", physicalName: "title" }, lifecycle: { state: "active" }, logicalType }],
        } });
        await flushPromises();
      };
      const click = (name: string) => document.querySelector<HTMLButtonElement>(`[data-testid="transform-${name}"]`)!.click();
      const previews = () => io.posted.filter(item => item.type === "table.previewPasteRequested");
      const applies = () => io.posted.filter(item => item.type === "table.applyPasteRequested");
      const plan = {
        ...makePlan(), canUndo: true, token: { token: "confirmed", expiresAt: Date.now() / 1000 + 30, consumed: false },
        summary: { ...makePlan().summary, updateRows: 2 },
        rows: [rows[4]!, rows[2]!].map(row => ({
          kind: "update", targetRowKey: row.rowKey, expectedDateUpdated: row.__vibetableDigest,
          changes: { title: { before: row.title, after: row.title!.trim() } }, diagnostics: [],
        })),
      };
      const reply = async (payload: unknown) => {
        io.emit({ type: "table.pastePreviewReady", requestId: previews()[0]!.requestId, payload });
        await flushPromises();
      };
      const open = async (logicalType = "text") => {
        await button.trigger("click");
        await replySchema(logicalType);
      };
      return { table, button, rows, io, click, open, previews, applies, plan, reply, replySchema };
    }

    it("text transform ignores the implicit first cell before any user range", async () => {
      const s = await openTextSelection(false);
      seedTableRange([s.rows[2]!], ["title"], false);
      const start = s.io.posted.length;
      await s.button.trigger("click");
      await flushPromises();
      expect(s.io.posted.slice(start).some(item => item.type === "schema.getTable")).toBe(false);
      expect(s.previews()).toHaveLength(0);
    });

    it("text transform discards a late field check when the user selects a different row", async () => {
      const s = await openTextSelection();
      await s.button.trigger("click");
      seedTableRange([s.rows[0]!, s.rows[3]!, s.rows[1]!, s.rows[2]!], ["title"]);
      await s.replySchema();
      expect(document.querySelector('[data-testid="text-transform-dialog"]')).toBeNull();
      expect(s.previews()).toHaveLength(0);
      expect(s.applies()).toHaveLength(0);
      await s.open();
      const comparison = document.querySelector('[data-testid="transform-changes"]')?.textContent;
      expect(comparison).toContain("unrelated");
      expect(comparison).not.toContain("ht-002");
    });

    it("text transform drops the old command after moving away and back while the field is loading", async () => {
      const s = await openTextSelection();
      await s.button.trigger("click");
      seedTableRange([s.rows[0]!], ["title"]);
      seedTableRange([s.rows[4]!, s.rows[3]!, s.rows[1]!, s.rows[2]!], ["title"]);
      await s.replySchema();
      expect(document.querySelector('[data-testid="text-transform-dialog"]')).toBeNull();
      expect(s.previews()).toHaveLength(0);
      expect(s.applies()).toHaveLength(0);

      await s.open();
      expect(document.querySelector('[data-testid="transform-counts"]')?.textContent).toContain("更改 2 格");
    });


    it("text transform reviews only changed cells in display order and applies the verified plan once", async () => {
      const s = await openTextSelection();
      await s.open();
      expect(document.querySelector('[data-testid="transform-counts"]')?.textContent).toContain("更改 2 格");
      expect(s.previews()).toHaveLength(0);
      expect(s.applies()).toHaveLength(0);
      fireKey("v", { ctrlKey: true });
      s.click("confirm");
      s.click("confirm");
      await flushPromises();
      expect(s.io.posted.some(item => item.type === "clipboard.readText")).toBe(false);
      expect(s.previews()).toHaveLength(1);
      expect(s.previews()[0]!.payload).toMatchObject({
        selection: { rowKeys: ["b", "a"], dataRevision: 7 },
        startCell: { rowKey: "b", column: "title" },
        cells: [[{ column: "title", rawValue: "ht-002" }], [{ column: "title", rawValue: "ht-001" }]],
      });
      expect(s.applies()).toHaveLength(0);
      await s.reply(s.plan);
      expect(s.applies()).toHaveLength(1);
      expect(s.applies()[0]?.payload).toMatchObject({ collection: "users", token: "confirmed" });
      expect(usePasteStore().origin).toBe("transform");
    });

    it.each([
      ["MESSAGE_TOO_LARGE", "整批文本过大"],
      ["PASTE_PREVIEW_FAILED", "若原文或结果较长"],
    ])("text transform explains how to reduce a failed preview for %s", async (code, reason) => {
      const s = await openTextSelection();
      await s.open();
      s.click("confirm");
      await flushPromises();
      expect(s.previews()).toHaveLength(1);
      s.io.emit({
        type: "operation.failed", requestId: s.previews()[0]!.requestId,
        payload: { code, message: "Preview failed." },
      });
      await flushPromises();

      const alert = document.querySelector('[data-testid="text-transform-dialog"] [role="alert"]');
      expect(alert?.textContent).toContain(reason);
      expect(alert?.textContent).toContain("缩小选区或缩短");
      expect(s.applies()).toHaveLength(0);
      expect(usePasteStore().phase).toBe("idle");
      s.click("upper");
      await flushPromises();
      expect(document.querySelector('[data-testid="text-transform-dialog"] [role="alert"]')).toBeNull();
      expect(s.previews()).toHaveLength(1);
      expect(s.applies()).toHaveLength(0);
    });

    it.each(["cancel", "epoch", "table", "refresh"] as const)(
      "text transform discards a late preflight after %s", async reason => {
        const s = await openTextSelection();
        await s.open();
        s.click("confirm");
        if (reason === "cancel") s.click("cancel");
        if (reason === "epoch") useWorkspaceSessionStore().sessionEpoch++;
        if (reason === "table") {
          useWorkspaceStore().selectTable("orders");
          useWorkspaceStore().selectTable("users");
        }
        if (reason === "refresh") s.table.beginLoad();
        await s.reply(s.plan);
        expect(s.applies()).toHaveLength(0);
        expect(document.querySelector('[data-testid="text-transform-dialog"]')).toBeNull();
        expect(usePasteStore().phase).toBe("idle");
      },
    );

    it.each(["conflict", "wrong target", "extra column", "normalization", "expired", "no undo"] as const)(
      "text transform will not apply a plan that differs from the review (%s)", async reason => {
        const s = await openTextSelection();
        await s.open();
        s.click("confirm");
        const first = s.plan.rows[0]!;
        if (reason === "conflict") first.expectedDateUpdated = "changed";
        if (reason === "wrong target") first.targetRowKey = "unselected";
        if (reason === "extra column") Object.assign(first.changes, { notes: { before: "a", after: "b" } });
        if (reason === "normalization") first.changes.title.after = "different";
        if (reason === "expired") s.plan.token.expiresAt = 1;
        if (reason === "no undo") s.plan.canUndo = false;
        await s.reply(s.plan);
        expect(s.applies()).toHaveLength(0);
        expect(document.querySelector('[data-testid="text-transform-dialog"] [role="alert"]')?.textContent).toContain("未写入");
      },
    );

    it("text transform rejects absent, multiple and protected selections and checks the logical field", async () => {
      const s = await openTextSelection();
      const original = mockTabulatorRef.current.getRanges();
      const start = s.io.posted.length;
      for (const ranges of [[], [...original, ...original]]) {
        mockTabulatorRef.current.getRanges = () => ranges;
        await s.button.trigger("click");
      }
      seedTableRange(s.rows, ["title", "other"]);
      await s.button.trigger("click");
      seedTableRange(s.rows, ["title"]);
      const columns = s.table.schema!;
      s.table.schema = [{ ...columns[0]!, editable: false }];
      await s.button.trigger("click");
      expect(s.io.posted.slice(start).some(item => item.type === "schema.getTable")).toBe(false);
      s.table.schema = columns;
      await s.open("email");
      expect(document.querySelector('[data-testid="text-transform-dialog"]')).toBeNull();
      expect(s.previews()).toHaveLength(0);
      expect(s.applies()).toHaveLength(0);
    });

    /** Opens the plugin action panel overlay directly through the store. */
    function openPluginActionPanel(): void {
      const context: PluginCommandContext = {
        contract: "vibetable.command-context.v1",
        projectKey: "local:default",
        collection: "users",
        selectedKeys: [],
        querySnapshot: null,
        locale: "zh-CN",
        theme: "light",
        density: "comfortable",
        user: {},
        hostVersion: "1.0.0",
      };
      const description: WebPluginActionDescription = {
        pluginId: "com.acme.clean",
        actionId: "normalize",
        title: "规范化",
        risk: "write",
        inputSchema: { type: "object", properties: {} },
      };
      usePluginStore().beginAction(description, context);
    }

    it("ignores Tabulator's initial cell until a user actually selects it", async () => {
      const { bridge, posted } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      const element = document.createElement("div");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "vt-cell-checkbox";
      element.append(checkbox);
      const edit = vi.fn();
      const data = { rowKey: 1, title: "首份合同", __vibetableDigest: `sha256:${"a".repeat(64)}` };
      mockTabulatorRef.current.getRanges = () => [{
        getRows: () => [{ getData: () => data }],
        getColumns: () => [{ getField: () => "title" }],
        getCells: () => [[{ getElement: () => element, edit }]],
      }];

      focusGridBody();
      fireKey("Delete");
      fireKey("Backspace");
      fireKey("F2");
      expect.soft(checkbox.checked).toBe(false);
      checkbox.remove();
      fireKey("F2");
      expect.soft(edit).not.toHaveBeenCalled();
      for (const key of ["c", "v"]) fireKey(key, { ctrlKey: true });
      for (const action of ["copy", "paste"]) {
        const button = document.querySelector<HTMLButtonElement>(`[data-testid="grid-menu-${action}"]`)!;
        expect(button.disabled).toBe(true);
        button.click();
      }
      await flushPromises();
      expect(posted.map(item => item.type).filter(type =>
        type === "table.deleteRowsRequested" || type.startsWith("clipboard."))).toEqual([]);

      startCellSelection();
      fireKey("F2");
      expect(edit).toHaveBeenCalledTimes(1);
    });

    async function openStatusFilter(wrapper: ReturnType<typeof mountView>): Promise<void> {
      mockTabulatorRef.current.getRows = () => [];
      wrapper.get(".grid-wrapper").element.dispatchEvent(new CustomEvent("vt-header-menu", {
        bubbles: true, detail: { field: "status" },
      }));
      await flushPromises();
      expect(wrapper.get('[data-testid="vt-header-menu"]').attributes("aria-label")).toContain("Status");
    }

    it("blocks underlying grid commands while a header filter is open", async () => {
      const { bridge, posted } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const wrapper = await openTableView();
      const edit = vi.fn();
      const row = { rowKey: 1, title: "合同", __vibetableDigest: `sha256:${"a".repeat(64)}` };
      mockTabulatorRef.current.getRanges = () => [{
        getRows: () => [{ getData: () => row }],
        getColumns: () => [{ getField: () => "title" }],
        getCells: () => [[{ getElement: () => document.createElement("div"), edit }]],
      }];
      startCellSelection();
      await openStatusFilter(wrapper);
      fireKey("Delete");
      fireKey("F2");
      fireKey("c", { ctrlKey: true });
      fireKey("v", { ctrlKey: true });
      await flushPromises();
      expect.soft(edit).not.toHaveBeenCalled();
      expect.soft(posted.map(item => item.type).filter(type =>
        type === "table.deleteRowsRequested" || type.startsWith("clipboard."))).toEqual([]);
      for (const action of ["copy", "paste"]) {
        expect.soft(wrapper.get(`[data-testid="grid-menu-${action}"]`).attributes("disabled")).toBeDefined();
      }
      await wrapper.get('[data-testid="vt-header-menu-backdrop"]').trigger("click");
      focusGridBody();
      fireKey("F2");
      expect(edit).toHaveBeenCalledTimes(1);
    });

    it("retires a pending paste even if the header filter closes before the reply", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const wrapper = await openTableView();
      seedTableRange([{ rowKey: 1, title: "合同", status: "草稿" }], ["title"]);
      fireKey("v", { ctrlKey: true });
      await flushPromises();
      const read = posted.find(item => item.type === "clipboard.readText")!;
      expect(read).toBeDefined();
      await openStatusFilter(wrapper);
      await wrapper.get('[data-testid="vt-header-menu-backdrop"]').trigger("click");
      emit({ type: "clipboard.readText", requestId: read.requestId, payload: { text: "旧内容" } });
      await flushPromises();
      expect(posted.some(item => item.type === "table.previewPasteRequested")).toBe(false);
    });

    it.each(["move", "return"])("retires a pending paste on a new cell choice (%s)", async path => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      const row = { rowKey: 1, title: "原合同", status: "草稿" };
      seedTableRange([row], ["title"]);
      fireKey("v", { ctrlKey: true });
      await flushPromises();
      const read = posted.find(item => item.type === "clipboard.readText")!;
      expect(read).toBeDefined();
      seedTableRange([row], ["status"]);
      if (path === "return") seedTableRange([row], ["title"]);
      emit({ type: "clipboard.readText", requestId: read.requestId, payload: { text: "新合同" } });
      await flushPromises();
      expect(posted.some(item => item.type === "table.previewPasteRequested")).toBe(false);
    });

    it("Ctrl+C posts clipboard.writeText with TSV-quoted multi-line/quoted cells", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      seedTableRange(
        [{ title: "多\n行", status: "进行中", rowKey: 1 }, { title: '含"引号"', status: "0", rowKey: 2 }],
        ["title", "status"],
      );

      fireKey("c", { ctrlKey: true });
      await flushPromises();

      const write = posted.find(item => item.type === "clipboard.writeText");
      expect(write).toBeDefined();
      expect(write!.payload).toEqual({ text: '"多\n行"\t进行中\n"含""引号"""\t0' });
      emit({ type: "clipboard.writeText", requestId: write!.requestId, payload: { written: true } });
      await flushPromises();
    });

    it("Ctrl+V reads clipboard.readText and posts the paste preview", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      seedTableRange(
        [{ title: null, status: null, rowKey: 1 }],
        ["title", "status"],
      );

      fireKey("v", { ctrlKey: true });
      await flushPromises();
      const read = posted.find(item => item.type === "clipboard.readText");
      expect(read).toBeDefined();

      emit({
        type: "clipboard.readText",
        requestId: read!.requestId,
        payload: { text: "客户\t进行中" },
      });
      await flushPromises();

      const preview = posted.find(item => item.type === "table.previewPasteRequested");
      expect(preview).toBeDefined();
      expect(preview!.payload).toMatchObject({
        collection: "users",
        schemaRevision: "schema-1",
        cells: [[
          { rowIndex: 0, columnIndex: 0, column: "title", rawValue: "客户", parsedValue: "客户" },
          { rowIndex: 0, columnIndex: 1, column: "status", rawValue: "进行中", parsedValue: "进行中" },
        ]],
      });
    });

    it("a busy clipboard reply stops the paste without a preview", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      seedTableRange([{ title: null, status: null, rowKey: 1 }], ["title", "status"]);

      fireKey("v", { ctrlKey: true });
      await flushPromises();
      const read = posted.find(item => item.type === "clipboard.readText")!;

      emit({
        type: "operation.failed",
        requestId: read.requestId,
        payload: { message: "系统剪贴板正被其他程序占用，请重试。", code: "CLIPBOARD_BUSY" },
      });
      await flushPromises();

      expect(posted.some(item => item.type === "table.previewPasteRequested")).toBe(false);
    });

    it("switching tables during the async read drops the stale paste silently", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      seedTableRange([{ title: null, status: null, rowKey: 1 }], ["title", "status"]);

      fireKey("v", { ctrlKey: true });
      await flushPromises();
      const read = posted.find(item => item.type === "clipboard.readText")!;

      useWorkspaceStore().selectTable("orders");
      emit({
        type: "clipboard.readText",
        requestId: read.requestId,
        payload: { text: "旧表\t内容" },
      });
      await flushPromises();

      expect(posted.some(item => item.type === "table.previewPasteRequested")).toBe(false);
    });

    it("Ctrl+C over a plain text selection never posts clipboard.writeText", async () => {
      const { bridge, posted } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      seedTableRange([{ title: "t", status: "s", rowKey: 1 }], ["title", "status"]);

      const paragraph = document.createElement("p");
      paragraph.textContent = "普通文字选择";
      document.body.appendChild(paragraph);
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      fireKey("c", { ctrlKey: true });
      await flushPromises();

      expect(posted.some(item => item.type === "clipboard.writeText")).toBe(false);
      selection.removeAllRanges();
      document.body.removeChild(paragraph);
    });

    it("Ctrl+C with a foreground modal open never posts clipboard.writeText", async () => {
      const { bridge, posted } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      seedTableRange([{ title: "t", status: "s", rowKey: 1 }], ["title", "status"]);

      useUiStore().openShortcuts();
      fireKey("c", { ctrlKey: true });
      await flushPromises();

      expect(posted.some(item => item.type === "clipboard.writeText")).toBe(false);
    });

    it("opening an overlay during the async read retires the stale paste", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      seedTableRange([{ title: null, status: null, rowKey: 1 }], ["title", "status"]);

      fireKey("v", { ctrlKey: true });
      await flushPromises();
      const read = posted.find(item => item.type === "clipboard.readText")!;

      useUiStore().openShortcuts();
      emit({
        type: "clipboard.readText",
        requestId: read.requestId,
        payload: { text: "迟到\t内容" },
      });
      await flushPromises();

      expect(posted.some(item => item.type === "table.previewPasteRequested")).toBe(false);
    });

    /** Opens the export lookup panel through the real toolbar flow. */
    async function openExportLookupPanel(
      wrapper: Awaited<ReturnType<typeof openTableView>>,
      io: Pick<ReturnType<typeof makeRecordingBridge>, "posted" | "emit">,
    ): Promise<void> {
      const { posted, emit } = io;
      useTableStore().revision = {
        databaseSessionId: "session-1",
        schemaRevision: "schema-1",
        dataRevision: 1,
      };
      wrapper.findComponent(DataSourceViewBar).vm.$emit("exportData", "xlsx");
      await flushPromises();
      let catalogRequest = posted.at(-2)!;
      expect(catalogRequest.type).toBe("schema.describe");
      emit({
        type: "schema.describe",
        requestId: catalogRequest.requestId,
        payload: {
          contract: "vibetable.schema-describe.v1",
          collection: "users",
          requestGeneration: (catalogRequest.payload as { requestGeneration: number }).requestGeneration,
          schema: { collection: "users", schemaRevision: "schema-1", columns: [], normalizedRelations: [] },
          capabilities: {},
        },
      });
      catalogRequest = posted.at(-1)!;
      expect(catalogRequest.type).toBe("lookup.list");
      emit({
        type: "lookup.list",
        requestId: catalogRequest.requestId,
        payload: { collection: "users", lookupRevision: "lookup-1", definitions: [] },
      });
      await flushPromises();
      expect(document.body.querySelector('[data-testid="export-lookup-panel"]')).toBeTruthy();
    }

    it("Ctrl+C with the export lookup panel open never posts clipboard.writeText", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const wrapper = await openTableView();
      seedTableRange([{ title: "t", status: "s", rowKey: 1 }], ["title", "status"]);

      await openExportLookupPanel(wrapper, { posted, emit });
      fireKey("c", { ctrlKey: true });
      await flushPromises();

      expect(posted.some(item => item.type === "clipboard.writeText")).toBe(false);
    });

    it("opening the export lookup panel during the async read retires the stale paste", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const wrapper = await openTableView();
      seedTableRange([{ title: null, status: null, rowKey: 1 }], ["title", "status"]);

      fireKey("v", { ctrlKey: true });
      await flushPromises();
      const read = posted.find(item => item.type === "clipboard.readText")!;

      await openExportLookupPanel(wrapper, { posted, emit });
      emit({
        type: "clipboard.readText",
        requestId: read.requestId,
        payload: { text: "迟到\t内容" },
      });
      await flushPromises();

      expect(posted.some(item => item.type === "table.previewPasteRequested")).toBe(false);
    });

    /** Opens the import preview session through the legacy toolbar flow. */
    async function openImportPreviewSession(
      wrapper: Awaited<ReturnType<typeof openTableView>>,
      io: Pick<ReturnType<typeof makeRecordingBridge>, "posted" | "emit">,
    ): Promise<void> {
      const { posted, emit } = io;
      useTableStore().revision = {
        databaseSessionId: "session-1",
        schemaRevision: "schema-1",
        dataRevision: 1,
      };
      posted.length = 0;
      wrapper.findComponent(DataSourceViewBar).vm.$emit("importData");
      await flushPromises();
      let request = posted.find(item => item.type === "data.importSourceRequested")!;
      emit({ type: request.type, requestId: request.requestId, payload: { grantId: "grant-import", displayName: "users.csv" } });
      await flushPromises();
      request = posted.find(item => item.type === "task.create")!;
      expect(request.payload).toMatchObject({ kind: "data.previewImport" });
      emit({
        type: request.type,
        requestId: request.requestId,
        payload: {
          taskId: "task-preview", kind: "data.previewImport", state: "succeeded",
          progress: { done: 0, total: 0, message: "" }, error: null,
          result: {
            collection: "users", schemaRevision: "schema-1", capabilityHash: "cap-1", sourceHash: "source-1",
            token: { token: "import-token", expiresAt: 9999999999, consumed: false },
            summary: { validRows: 1, errorRows: 0, warningRows: 0, totalRows: 1, errorCount: 0, warningCount: 0 },
            rows: [], sourceColumns: ["title"], unmatchedColumns: [], diagnostics: [],
          },
        },
      });
      await flushPromises();
      const describeRequest = posted
        .filter(item => item.type === "schema.describe")
        .at(-1)!;
      emit({
        type: "schema.describe",
        requestId: describeRequest.requestId,
        payload: {
          contract: "vibetable.schema-describe.v1",
          collection: "users",
          requestGeneration: (describeRequest.payload as { requestGeneration: number }).requestGeneration,
          schema: { collection: "users", schemaRevision: "schema-1", columns: [], normalizedRelations: [] },
          capabilities: {},
        },
      });
      await flushPromises();
      expect(document.body.querySelector('[data-testid="import-preview-panel"]')).toBeTruthy();
    }

    it("Ctrl+C with the import preview session open never posts clipboard.writeText", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const wrapper = await openTableView();
      seedTableRange([{ title: "t", status: "s", rowKey: 1 }], ["title", "status"]);

      await openImportPreviewSession(wrapper, { posted, emit });
      fireKey("c", { ctrlKey: true });
      await flushPromises();

      expect(posted.some(item => item.type === "clipboard.writeText")).toBe(false);
    });

    /** Emits importData and leaves the native picker request unanswered (picker open). */
    async function openNativeImportPicker(
      wrapper: Awaited<ReturnType<typeof openTableView>>,
      posted: ReturnType<typeof makeRecordingBridge>["posted"],
    ): Promise<void> {
      useTableStore().revision = {
        databaseSessionId: "session-1",
        schemaRevision: "schema-1",
        dataRevision: 1,
      };
      wrapper.findComponent(DataSourceViewBar).vm.$emit("importData");
      await flushPromises();
      expect(posted.some(item => item.type === "data.importSourceRequested")).toBe(true);
    }

    it("Ctrl+C while the native import picker is open never posts clipboard.writeText", async () => {
      const { bridge, posted } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const wrapper = await openTableView();
      seedTableRange([{ title: "t", status: "s", rowKey: 1 }], ["title", "status"]);

      await openNativeImportPicker(wrapper, posted);
      fireKey("c", { ctrlKey: true });
      await flushPromises();

      expect(posted.some(item => item.type === "clipboard.writeText")).toBe(false);
    });

    it("opening the native import picker during the async read retires the stale paste", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const wrapper = await openTableView();
      seedTableRange([{ title: null, status: null, rowKey: 1 }], ["title", "status"]);

      fireKey("v", { ctrlKey: true });
      await flushPromises();
      const read = posted.find(item => item.type === "clipboard.readText")!;

      await openNativeImportPicker(wrapper, posted);
      emit({
        type: "clipboard.readText",
        requestId: read.requestId,
        payload: { text: "迟到\t内容" },
      });
      await flushPromises();

      expect(posted.some(item => item.type === "table.previewPasteRequested")).toBe(false);
    });

    it("cancelling the native import picker restores grid clipboard commands", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const wrapper = await openTableView();
      seedTableRange([{ title: "t", status: "s", rowKey: 1 }], ["title", "status"]);

      await openNativeImportPicker(wrapper, posted);
      const picker = posted.find(item => item.type === "data.importSourceRequested")!;
      emit({
        type: "operation.failed",
        requestId: picker.requestId,
        payload: { message: "已取消。", code: "CANCELLED" },
      });
      await flushPromises();

      fireKey("c", { ctrlKey: true });
      await flushPromises();
      const write = posted.find(item => item.type === "clipboard.writeText");
      expect(write).toBeDefined();
      emit({ type: "clipboard.writeText", requestId: write!.requestId, payload: { written: true } });
      await flushPromises();
    });

    it("Ctrl+C/Ctrl+V never touch the native clipboard while the plugin action panel is open", async () => {
      const { bridge, posted } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      seedTableRange([{ title: "t", status: "s", rowKey: 1 }], ["title", "status"]);

      openPluginActionPanel();
      fireKey("c", { ctrlKey: true });
      fireKey("v", { ctrlKey: true });
      await flushPromises();

      expect(posted.some(item => item.type === "clipboard.writeText")).toBe(false);
      expect(posted.some(item => item.type === "clipboard.readText")).toBe(false);
    });

    it("opening the plugin action panel during the async read retires the stale paste", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      seedTableRange([{ title: null, status: null, rowKey: 1 }], ["title", "status"]);

      fireKey("v", { ctrlKey: true });
      await flushPromises();
      const read = posted.find(item => item.type === "clipboard.readText")!;

      openPluginActionPanel();
      emit({
        type: "clipboard.readText",
        requestId: read.requestId,
        payload: { text: "迟到\t内容" },
      });
      await flushPromises();

      expect(posted.some(item => item.type === "table.previewPasteRequested")).toBe(false);
    });

    it("the explicit menu copy button posts clipboard.writeText despite button focus", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      seedTableRange(
        [{ title: "多\n行", status: "进行中", rowKey: 1 }],
        ["title", "status"],
      );

      await flushPromises();
      const button = document.body.querySelector<HTMLButtonElement>('[data-testid="grid-menu-copy"]')!;
      expect(button.disabled).toBe(false);
      expect(button).not.toBeNull();
      button.focus();
      button.click();
      await flushPromises();

      const write = posted.find(item => item.type === "clipboard.writeText");
      expect(write).toBeDefined();
      expect(write!.payload).toEqual({ text: '"多\n行"\t进行中' });
      emit({ type: "clipboard.writeText", requestId: write!.requestId, payload: { written: true } });
      await flushPromises();
    });

    it("the menu copy button is inert while a grid editor input holds focus", async () => {
      const { bridge, posted } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      await openTableView();
      seedTableRange([{ title: "t", status: "s", rowKey: 1 }], ["title", "status"]);

      const input = document.createElement("input");
      document.body.appendChild(input);
      input.focus();
      await flushPromises();
      const button = document.body.querySelector<HTMLButtonElement>('[data-testid="grid-menu-copy"]')!;
      expect(button.disabled).toBe(false);
      const down = new Event("pointerdown", { bubbles: true, cancelable: true });
      button.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
      if (!down.defaultPrevented) button.focus();
      button.click();
      await flushPromises();

      expect(posted.some(item => item.type === "clipboard.writeText")).toBe(false);
      document.body.removeChild(input);
    });
  });

  describe("table catalog convergence (#509)", () => {
    it("restores the check after dismissal and refreshes the sidebar without resubmitting or navigating", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const workspace = useWorkspaceStore();
      workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "订单" });
      useUiStore().navigate("tables");
      mountView();
      await flushPromises();
      const button = (id: string) => document.body.querySelector<HTMLElement>(`[data-testid='${id}']`)!;
      button("sidebar-new-table").click();
      await flushPromises();
      useTableAdminStore().form.name = "合同";
      await flushPromises();
      button("create-table-submit").click();
      await flushPromises();
      const write = posted.find(item => item.type === "tableAdmin.createRequested")!;
      emit({
        type: "operation.failed", requestId: write.requestId,
        payload: { code: "TABLE_CREATE_UNCONFIRMED", message: "请先核实" },
      });
      await flushPromises();
      expect(button("table-create-receipt").textContent).toContain("合同");
      expect(button("create-table-submit")).toBeNull();
      button("create-table-cancel").click();
      await flushPromises();
      expect(useUiStore().createModalOpen).toBe(false);
      const current = workspace.currentTable;
      button("sidebar-verify-table").click();
      await flushPromises();
      button("table-create-verify").click();
      await flushPromises();
      const read = posted.find(item => item.type === "tableAdmin.verifyCreateRequested")!;
      expect(read.payload).toEqual({ createRequestId: write.requestId });
      emit({
        type: "database.collectionsChanged", requestId: read.requestId,
        payload: {
          tables: ["orders", "contracts"], displayNames: { orders: "订单", contracts: "合同" },
          createdTableId: "contracts",
        },
      });
      await flushPromises();
      expect(button("sidebar-table-list").textContent).toContain("合同");
      expect(button("sidebar-verify-table")).toBeNull();
      expect(useUiStore().createModalOpen).toBe(false);
      expect(workspace.currentTable).toBe(current);
      expect(posted.filter(item => item.type === "tableAdmin.createRequested")).toHaveLength(1);
    });

    it("creates, selects, and opens field settings from the correlated response before any broadcast", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const workspace = useWorkspaceStore();
      workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "Orders" });
      useUiStore().navigate("tables");
      mountView();
      await flushPromises();

      document.body.querySelector<HTMLElement>("[data-testid='sidebar-new-table']")!.click();
      await flushPromises();
      useTableAdminStore().form.name = "订单";
      // The submit button's disabled binding needs a tick to catch up with
      // the store write before the click.
      await flushPromises();
      document.body.querySelector<HTMLElement>("[data-testid='create-table-submit']")!.click();
      await flushPromises();

      const create = posted.find((item) => item.type === "tableAdmin.createRequested")!;
      expect(create.payload).toEqual({ displayName: "订单" });

      // Response-first: the correlated reply alone must land the new table
      // (and any views) in the single catalog before the broadcast repeats.
      emit({
        type: "database.collectionsChanged",
        requestId: create.requestId,
        payload: {
          tables: ["orders", "tbl_new"],
          views: ["view_recent"],
          displayNames: { orders: "Orders", tbl_new: "订单", view_recent: "近期订单" },
          capabilityHashes: { view_recent: "view-capability" },
          createdTableId: "tbl_new",
        },
      });
      await flushPromises();

      expect(workspace.collections).toEqual([
        { collection: "orders", metadata: {} },
        { collection: "tbl_new", metadata: {} },
        { collection: "view_recent", metadata: { kind: "view", capabilityHash: "view-capability" } },
      ]);
      expect(workspace.currentTable).toBe("tbl_new");
      expect(useUiStore().createModalOpen).toBe(false);
      // The composition-root created callback ran against the valid catalog.
      expect(posted.some((item) => item.type === "field.settings.describe"
        && (item.payload as { tableId?: string }).tableId === "tbl_new")).toBe(true);

      // The host's duplicate broadcast (same payload, no requestId) must not
      // re-run the callback or churn the catalog reference.
      const describes = posted.filter((item) => item.type === "field.settings.describe").length;
      const catalogAfterResponse = workspace.collections;
      emit({
        type: "database.collectionsChanged",
        payload: {
          tables: ["orders", "tbl_new"],
          views: ["view_recent"],
          displayNames: { orders: "Orders", tbl_new: "订单", view_recent: "近期订单" },
          capabilityHashes: { view_recent: "view-capability" },
        },
      });
      await flushPromises();

      expect(workspace.collections).toBe(catalogAfterResponse);
      expect(posted.filter((item) => item.type === "field.settings.describe")).toHaveLength(describes);
      expect(workspace.currentTable).toBe("tbl_new");
    });

    it("deletes through the correlated response and updates the single catalog once", async () => {
      const { bridge, posted, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      const workspace = useWorkspaceStore();
      workspace.setOpened(
        [{ collection: "orders" }, { collection: "users" }],
        { orders: "Orders", users: "Users" },
      );
      const ui = useUiStore();
      ui.openDelete("orders");
      mountView();
      await flushPromises();

      document.body.querySelector<HTMLElement>("[data-testid='delete-confirm-ok']")!.click();
      await flushPromises();

      const del = posted.find((item) => item.type === "tableAdmin.deleteRequested")!;
      emit({
        type: "database.collectionsChanged",
        requestId: del.requestId,
        payload: {
          tables: ["users"],
          displayNames: { users: "Users" },
          deletedTableId: "orders",
        },
      });
      await flushPromises();

      expect(workspace.collections.map((item) => item.collection)).toEqual(["users"]);
      expect(workspace.displayNames).toEqual({ users: "Users" });
      expect(ui.deleteModalOpen).toBe(false);
      expect(useTableAdminStore().phase).toBe("idle");

      const catalogAfterResponse = workspace.collections;
      emit({
        type: "database.collectionsChanged",
        payload: {
          tables: ["users"],
          displayNames: { users: "Users" },
        },
      });
      await flushPromises();

      expect(workspace.collections).toBe(catalogAfterResponse);
      expect(ui.deleteModalOpen).toBe(false);
    });
  });

  describe("business consumer lifecycle across remounts", () => {
    it("lets only the current view consume one collectionsChanged after mount-unmount-mount on one bridge and pinia", async () => {
      const { bridge, emit, posted } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      configureWorkspaceEpochPair();
      const workspace = useWorkspaceStore();
      workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
      workspace.selectTable("orders");

      const first = mountView();
      await flushPromises();
      expect(posted.some((message) => message.type === "app.ready"
        && (message.payload as { phase?: string }).phase === "business")).toBe(true);
      first.unmount();
      mountedViews.splice(mountedViews.indexOf(first), 1);

      mountView();
      await flushPromises();

      const workspaceSetCollections = vi.spyOn(workspace, "setCollections");
      emit({
        type: "database.collectionsChanged",
        payload: { tables: ["orders", "tbl_new"], displayNames: { orders: "Orders", tbl_new: "New" } },
      });
      await flushPromises();

      expect(workspaceSetCollections).toHaveBeenCalledTimes(1);
      expect(workspace.collections.map((item) => item.collection)).toEqual(["orders", "tbl_new"]);
    });

    it("routes operation.failed to the table store once after mount-unmount-mount", async () => {
      const { bridge, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      configureWorkspaceEpochPair();
      const workspace = useWorkspaceStore();
      workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
      workspace.selectTable("orders");

      const first = mountView();
      await flushPromises();
      first.unmount();
      mountedViews.splice(mountedViews.indexOf(first), 1);
      mountView();
      await flushPromises();

      const table = useTableStore();
      const setError = vi.spyOn(table, "setError");
      emit({ type: "operation.failed", payload: { message: "only the current owner may route me", code: "X" } });
      await flushPromises();

      expect(setError).toHaveBeenCalledTimes(1);
      expect(table.error).toBe("only the current owner may route me");
    });

    it("projects no catalog broadcast between unmount and remount", async () => {
      const { bridge, emit } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      configureWorkspaceEpochPair();
      const workspace = useWorkspaceStore();
      workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
      workspace.selectTable("orders");

      const first = mountView();
      await flushPromises();
      first.unmount();
      mountedViews.splice(mountedViews.indexOf(first), 1);

      const workspaceSetCollections = vi.spyOn(workspace, "setCollections");
      emit({
        type: "database.collectionsChanged",
        payload: { tables: ["tbl_retired"], displayNames: { tbl_retired: "Retired" } },
      });
      await flushPromises();

      expect(workspaceSetCollections).not.toHaveBeenCalled();
      expect(workspace.collections.map((item) => item.collection)).toEqual(["orders"]);

      mountView();
      await flushPromises();
      emit({
        type: "database.collectionsChanged",
        payload: { tables: ["tbl_live"], displayNames: { tbl_live: "Live" } },
      });
      await flushPromises();
      expect(workspace.collections.map((item) => item.collection)).toEqual(["tbl_live"]);
    });

    it("commits one real edit through the remounted owner with balanced bridge subscriptions", async () => {
      const { bridge, emit, posted } = makeRecordingBridge();
      setHostBridgeForTesting(bridge);
      // Keep the real Set semantics and observe registration/unregistration
      // balance instead of replacing handlers with a Map.
      const realOn = bridge.on.bind(bridge);
      let activeSubscriptions = 0;
      let registered = 0;
      let released = 0;
      vi.spyOn(bridge, "on").mockImplementation(((type: never, handler: never) => {
        registered += 1;
        activeSubscriptions += 1;
        const stop = realOn(type, handler);
        return () => {
          released += 1;
          activeSubscriptions -= 1;
          stop();
        };
      }) as typeof bridge.on);

      configureWorkspaceEpochPair();
      const workspace = useWorkspaceStore();
      workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
      workspace.selectTable("orders");
      const table = useTableStore();
      table.setEditSchema(
        [{ name: "name", storageName: "name", dataType: "text", editable: true,
          nullable: true, primaryKey: false, editor: { kind: "text" }, validation: [] }],
        { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 1 },
      );

      const first = mountView();
      await flushPromises();
      const baselineActive = activeSubscriptions;
      const baselineRegistered = registered;
      expect(baselineActive).toBeGreaterThan(0);

      first.unmount();
      mountedViews.splice(mountedViews.indexOf(first), 1);
      expect(activeSubscriptions).toBe(0);
      expect(released).toBe(baselineRegistered);

      const second = mountView();
      await flushPromises();
      expect(activeSubscriptions).toBe(baselineActive);
      expect(registered - baselineRegistered).toBe(baselineActive);

      // One real edit through the surviving owner's UI seam.
      const applyCellEdit = vi.spyOn(table, "applyCellEdit");
      second.findComponent(GridHost).props("onCellEdited")!(1, "name", "old", "new", null);
      await flushPromises();
      const updates = posted.filter((message) => message.type === "table.updateCellRequested");
      expect(updates).toHaveLength(1);

      emit({
        type: "table.editCommitted",
        requestId: updates[0]!.requestId,
        payload: {
          rowKey: 1, column: "name", storedValue: "new",
          currentRow: { rowKey: 1, name: "new", __vibetableDigest: `sha256:${"b".repeat(64)}` },
          revision: { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 2 },
        },
      });
      await flushPromises();

      expect(applyCellEdit).toHaveBeenCalledTimes(1);
      expect(useHistoryStore().undoStackSize).toBe(1);
      expect(useHistoryStore().writeUncertain).toBe(false);
      expect(activeSubscriptions).toBe(baselineActive);
    });
  });

  it("deep-links a settings section request onto the settings navigation", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    const ui = useUiStore();
    mountView();
    await flushPromises();

    // 首页“查看恢复时间线”直达“版本与恢复”分区：意图由 SettingsView 直接
    // 消费（ui.requestedSettingsSection），本集成用例验证真实入口语义。
    ui.openSettings("versions");
    await flushPromises();
    const versions = document.body.querySelector<HTMLElement>(
      '[data-testid="settings-nav-versions"]',
    );
    expect(versions?.classList.contains("active")).toBe(true);
    expect(
      document.body
        .querySelector<HTMLElement>('[data-testid="settings-nav-general"]')
        ?.classList.contains("active"),
    ).toBe(false);
    // 意图已消费，后续普通导航不再触发分区跳转。
    expect(ui.requestedSettingsSection).toBeNull();
  });

  it("binds the import management entry to the current table and returns in one click", async () => {
    const { bridge } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened(
      [{ collection: "orders" }, { collection: "invoices" }],
      { orders: "订单", invoices: "发票" },
    );
    workspace.selectTable("orders");
    const ui = useUiStore();
    ui.navigate("tables");
    const wrapper = mountView();
    await flushPromises();

    // 从数据表视图栏进入导入管理：页内展示来源表并一键返回。
    await wrapper.get('[data-testid="table-import-management"]').trigger("click");
    await flushPromises();
    expect(ui.activeView).toBe("imports");
    const strip = wrapper.get('[data-testid="imports-context-strip"]');
    expect(strip.text()).toContain("订单");

    await wrapper.get('[data-testid="imports-return-table"]').trigger("click");
    await flushPromises();
    expect(ui.activeView).toBe("tables");
    expect(workspace.currentTable).toBe("orders");
    // 返回后解除绑定；再次进入重新绑定当前表。
    expect(wrapper.find('[data-testid="imports-context-strip"]').exists()).toBe(false);
    workspace.selectTable("invoices");
    await wrapper.get('[data-testid="table-import-management"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-testid="imports-context-strip"]').text()).toContain("发票");
  });

  it("records the local last-modified time whenever authoritative data changes", async () => {
    const { bridge, emit } = makeRecordingBridge();
    setHostBridgeForTesting(bridge);
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders" }], { orders: "Orders" });
    workspace.selectTable("orders");
    // 隔离：同文件既有用例也会发 data.changed（tableId=orders），残留的本地
    // 修改时间不得影响本用例的前置断言。
    localStorage.removeItem("vt:table-modified");
    const ui = useUiStore();
    mountView();
    await flushPromises();
    expect(ui.tableModified["orders"]).toBeUndefined();

    emit({
      type: "data.changed",
      payload: {
        contractVersion: "2.0",
        topic: "data.changed",
        eventId: "event-1",
        sequence: 1,
        occurredAt: "2026-10-04T08:00:00Z",
        schemaRevision: "schema-1",
        dataRevision: "2",
        changeSetId: "changeset-1",
        tableId: "orders",
        recordIds: ["record-1"],
        operation: "update",
      },
    });
    await flushPromises();

    expect(typeof ui.tableModified["orders"]).toBe("number");
    expect(ui.tableModified["orders"]).toBeGreaterThan(0);
  });
});
