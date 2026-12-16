import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createHostBridge } from "@/bridge/hostBridge";
import { setHostBridgeForTesting } from "./bridgeContext";
import { useRevisionHistoryService as createRevisionHistoryService } from "./revisionHistoryService";
import {
  setWorkspaceV2UiPort,
  type WorkspaceV2UiPort,
} from "./workspaceV2UiPort";
import { useRevisionHistoryStore } from "@/stores/revisionHistoryStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import type { BridgeMessage, HistoryPage, RestorePreview, RestoreResult } from "@/contracts";
import type { WorkspaceRegistryEntryV2 } from "@/contracts/workspaceV2";

function setupBridge() {
  const posted: BridgeMessage[] = [];
  const listeners: Array<(event: { data: unknown }) => void> = [];
  const webview = {
    postMessage: (message: unknown) => posted.push(message as BridgeMessage),
    addEventListener: (_type: "message", listener: (event: { data: unknown }) => void) => listeners.push(listener),
    removeEventListener: (_type: "message", listener: (event: { data: unknown }) => void) => {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    },
  };
  const bridge = createHostBridge({ webview, timeoutMs: 1_000 });
  bridge.start();
  activeBridges.push(bridge);
  return {
    bridge,
    posted,
    emit: (message: unknown) => listeners.forEach((listener) => listener({ data: message })),
  };
}

const activeBridges: ReturnType<typeof createHostBridge>[] = [];
const activeServices: ReturnType<typeof createRevisionHistoryService>[] = [];
const workspaceEntry: WorkspaceRegistryEntryV2 = {
  contractVersion: "2.0",
  workspaceId: "11111111-1111-4111-8111-111111111111",
  displayName: "项目 A",
  selectedRoot: "D:\\Workspaces\\A",
  activityRoot: null,
  storageKind: "fixed",
  coordinationStrength: "strong",
  lastOpenedAt: null,
  lastKnownHealth: "healthy",
  lastSnapshotAt: null,
  lastSyncAt: null,
  pendingSync: false,
};

function useRevisionHistoryService(): ReturnType<typeof createRevisionHistoryService> {
  const service = createRevisionHistoryService();
  activeServices.push(service);
  return service;
}

function replyToLast(
  harness: ReturnType<typeof setupBridge>,
  type: string,
  payload: unknown,
): void {
  const requestId = harness.posted.at(-1)?.requestId;
  expect(typeof requestId).toBe("string");
  harness.emit({ type, requestId, payload });
}

describe("revisionHistoryService", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    for (const service of activeServices.splice(0)) service.dispose();
    for (const bridge of activeBridges.splice(0)) bridge.stop();
    setHostBridgeForTesting(null);
    setWorkspaceV2UiPort(null);
  });

  it("opens the selected cell scope and posts a server-side filtered query", () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    const workspace = useWorkspaceStore();
    workspace.selectTable("orders");
    const store = useRevisionHistoryStore();
    store.updateQuery({ search: "客户 A", actions: ["update"], actorId: "u1" });
    const service = useRevisionHistoryService();

    service.open({ scope: "cell", itemId: "42", field: "status" });

    expect(harness.posted.at(-1)).toMatchObject({
      type: "history.queryRequested",
      requestId: expect.any(String),
      payload: {
        collection: "orders",
        scope: "cell",
        itemId: "42",
        field: "status",
        search: "客户 A",
        actorId: "u1",
        actions: ["update"],
        limit: 50,
        offset: 0,
      },
    });
    expect(store.phase).toBe("loading");
  });

  it("receives a page and requests the next offset without replacing prior entries", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceStore().selectTable("orders");
    const store = useRevisionHistoryStore();
    const service = useRevisionHistoryService();
    service.open({ scope: "table" });
    const payload: HistoryPage = {
      collection: "orders",
      scope: "table",
      changeSets: [{
        rootRevisionId: "r2",
        changeSetId: "change-2",
        activityId: "a2",
        itemId: "42",
        action: "update",
        timestamp: "2026-07-22T08:00:00Z",
        actor: { userId: null, displayName: null },
        scalarChanges: [],
        relationChanges: [],
      }],
      total: 2,
      hasMore: true,
      capabilityHash: "cap",
      schemaRevision: "schema",
    };
    replyToLast(harness, "history.pageLoaded", payload);
    await vi.waitFor(() => expect(store.changeSets).toHaveLength(1));

    service.loadMore();
    expect(harness.posted.at(-1)).toMatchObject({
      type: "history.queryRequested",
      payload: { offset: 1 },
    });
  });

  it("runs preview then apply with the short-lived token", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceStore().selectTable("orders");
    const store = useRevisionHistoryStore();
    const service = useRevisionHistoryService();
    service.open({ scope: "cell", itemId: "42", field: "status" });
    service.previewRestore({ itemId: "42", revisionId: "r1", field: "status" });
    expect(harness.posted.at(-1)).toMatchObject({
      type: "history.previewRestoreRequested",
      payload: { collection: "orders", itemId: "42", scope: "cell", field: "status", targetRevision: "r1" },
    });

    const preview: RestorePreview = {
      collection: "orders",
      itemId: "42",
      scope: "cell",
      field: "status",
      targetRevision: "r1",
      currentHash: "hash",
      schemaRevision: "schema",
      scalarChanges: [{ field: "status", before: "done", after: "new" }],
      relationChanges: [],
      diagnostics: [],
      canApply: true,
      token: "token-1",
      expiresAt: "2026-07-22T09:00:00Z",
    };
    replyToLast(harness, "history.restorePreviewReady", preview);
    await vi.waitFor(() => expect(store.restorePhase).toBe("ready"));
    service.applyRestore();
    expect(harness.posted.at(-1)).toMatchObject({
      type: "history.applyRestoreRequested",
      payload: { collection: "orders", itemId: "42", token: "token-1" },
    });
    expect(store.restorePhase).toBe("applying");
  });

  it("uses Workspace V2 restore RPCs when the dedicated capability is active", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceStore().selectTable("orders");
    const sessionStore = useWorkspaceSessionStore();
    const workspaceEntry: WorkspaceRegistryEntryV2 = {
      contractVersion: "2.0",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      displayName: "项目 A",
      selectedRoot: "D:\\Workspaces\\A",
      activityRoot: null,
      storageKind: "fixed",
      coordinationStrength: "strong",
      lastOpenedAt: null,
      lastKnownHealth: "healthy",
      lastSnapshotAt: null,
      lastSyncAt: null,
      pendingSync: false,
    };
    sessionStore.configureCapabilities([
      "workspace.session.v2",
      "history.restore.v2",
    ]);
    sessionStore.setWorkspaces([workspaceEntry]);
    sessionStore.applySession({
      contractVersion: "2.0",
      workspaceId: workspaceEntry.workspaceId,
      sessionEpoch: 7,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    });
    const preview: RestorePreview = {
      collection: "orders",
      itemId: "42",
      scope: "cell",
      field: "status",
      targetRevision: "r1",
      currentHash: "hash",
      schemaRevision: "schema",
      scalarChanges: [{ field: "status", before: "done", after: "new" }],
      relationChanges: [],
      diagnostics: [],
      canApply: true,
      restorableFields: ["status"],
      token: "token-v2",
      expiresAt: "2026-07-22T09:00:00Z",
    };
    const applied: RestoreResult & { mutationRevision: number } = {
      collection: "orders",
      itemId: "42",
      restoredToRevision: "r1",
      newRevisionId: "r2",
      item: { id: "42", status: "new" },
      mutationRevision: 1,
    };
    const page: HistoryPage = {
      collection: "orders",
      scope: "cell",
      itemId: "42",
      field: "status",
      changeSets: [],
      total: 0,
      hasMore: false,
      capabilityHash: "sha256:capability",
      schemaRevision: "schema:1",
      archivedDefaultRevisionIds: {},
    };
    const request = vi.fn(async (action: { method: string }) => {
      if (action.method === "history.query") return page;
      return action.method === "history.previewRestore" ? preview : applied;
    });
    setWorkspaceV2UiPort({ request } as unknown as WorkspaceV2UiPort);
    const store = useRevisionHistoryStore();
    const service = useRevisionHistoryService();
    store.updateQuery({ recordId: "previous-row" });
    service.open({ scope: "cell", itemId: "42", field: "status" });
    await vi.waitFor(() => expect(store.phase).toBe("empty"));
    expect(request).toHaveBeenCalledWith({
      method: "history.query",
      params: {
        collection: "orders",
        scope: "cell",
        itemId: "42",
        field: "status",
        search: "",
        dateFrom: null,
        dateTo: null,
        actorId: null,
        actions: [],
        recordId: null,
        limit: 50,
        offset: 0,
      },
    });
    expect(harness.posted).toHaveLength(0);
    const legacyMessagesBeforePreview = harness.posted.length;

    service.previewRestore({ itemId: "42", revisionId: "r1", field: "status" });
    await vi.waitFor(() => expect(store.restorePhase).toBe("ready"));
    expect(request).toHaveBeenLastCalledWith({
      method: "history.previewRestore",
      params: {
        collection: "orders",
        itemId: "42",
        targetRevision: "r1",
        scope: "cell",
        field: "status",
      },
    });
    expect(harness.posted).toHaveLength(legacyMessagesBeforePreview);

    service.applyRestore();
    await vi.waitFor(() => expect(store.restorePhase).toBe("idle"));
    expect(request).toHaveBeenLastCalledWith({
      method: "history.applyRestore",
      params: {
        collection: "orders",
        itemId: "42",
        token: "token-v2",
      },
    });
    expect(store.lastApplied?.item.status).toBe("new");
  });

  it("recovers a retired cell field as one authoritative table-history query", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceStore().selectTable("orders");
    const sessionStore = useWorkspaceSessionStore();
    sessionStore.configureCapabilities([
      "workspace.session.v2",
      "history.restore.v2",
    ]);
    sessionStore.setWorkspaces([workspaceEntry]);
    sessionStore.applySession({
      contractVersion: "2.0",
      workspaceId: workspaceEntry.workspaceId,
      sessionEpoch: 7,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    });
    const fieldNotFound = Object.assign(new Error("workspace v2 request failed"), {
      code: "history.field_not_found",
    });
    const tablePage: HistoryPage = {
      collection: "orders",
      scope: "table",
      changeSets: [],
      total: 0,
      hasMore: false,
      capabilityHash: "sha256:capability",
      schemaRevision: "schema:restored",
      archivedDefaultRevisionIds: {},
    };
    const request = vi.fn()
      .mockRejectedValueOnce(fieldNotFound)
      .mockResolvedValueOnce(tablePage);
    setWorkspaceV2UiPort({ request } as unknown as WorkspaceV2UiPort);
    const store = useRevisionHistoryStore();
    store.updateQuery({ field: "retired_status" });

    useRevisionHistoryService().open({
      scope: "cell",
      itemId: "42",
      field: "retired_status",
    });

    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(request).toHaveBeenLastCalledWith({
      method: "history.query",
      params: expect.objectContaining({
        collection: "orders",
        scope: "table",
        itemId: null,
        field: null,
      }),
    });
    expect(store.selection).toEqual({ scope: "table" });
    expect(store.query.field).toBe("");
    await vi.waitFor(() => expect(store.phase).toBe("empty"));
  });

  it("keeps an open history intent and requeries after the same workspace rotates epoch", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    const workspace = useWorkspaceStore();
    workspace.selectTable("orders");
    const sessionStore = useWorkspaceSessionStore();
    sessionStore.configureCapabilities([
      "workspace.session.v2",
      "history.restore.v2",
    ]);
    sessionStore.setWorkspaces([workspaceEntry]);
    sessionStore.applySession({
      contractVersion: "2.0",
      workspaceId: workspaceEntry.workspaceId,
      sessionEpoch: 7,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    });
    const page: HistoryPage = {
      collection: "orders",
      scope: "table",
      changeSets: [],
      total: 0,
      hasMore: false,
      capabilityHash: "sha256:capability",
      schemaRevision: "schema:1",
      archivedDefaultRevisionIds: {},
    };
    const request = vi.fn()
      .mockImplementationOnce(() => new Promise<HistoryPage>(() => undefined))
      .mockResolvedValueOnce(page);
    setWorkspaceV2UiPort({ request } as unknown as WorkspaceV2UiPort);
    const store = useRevisionHistoryStore();
    const service = useRevisionHistoryService();

    service.open({ scope: "table" });
    expect(request).toHaveBeenCalledTimes(1);
    sessionStore.applySession({
      contractVersion: "2.0",
      workspaceId: workspaceEntry.workspaceId,
      sessionEpoch: 8,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    });

    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(store.phase).toBe("empty"));
    expect(store.panelOpen).toBe(true);
  });

  it("defers a user history query until a transitioning workspace becomes ready", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceStore().selectTable("orders");
    const sessionStore = useWorkspaceSessionStore();
    sessionStore.configureCapabilities([
      "workspace.session.v2",
      "history.restore.v2",
    ]);
    sessionStore.setWorkspaces([workspaceEntry]);
    sessionStore.applySession({
      contractVersion: "2.0",
      workspaceId: workspaceEntry.workspaceId,
      sessionEpoch: 7,
      state: "switching",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "verifying",
      errorCode: null,
    });
    const page: HistoryPage = {
      collection: "orders",
      scope: "table",
      changeSets: [],
      total: 0,
      hasMore: false,
      capabilityHash: "sha256:capability",
      schemaRevision: "schema:1",
      archivedDefaultRevisionIds: {},
    };
    const request = vi.fn().mockResolvedValue(page);
    setWorkspaceV2UiPort({ request } as unknown as WorkspaceV2UiPort);
    const store = useRevisionHistoryStore();
    const service = useRevisionHistoryService();

    service.open({ scope: "table" });
    expect(request).not.toHaveBeenCalled();
    expect(store.panelOpen).toBe(true);
    sessionStore.applySession({
      contractVersion: "2.0",
      workspaceId: workspaceEntry.workspaceId,
      sessionEpoch: 8,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    });

    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(store.phase).toBe("empty"));
  });

  it("fails V2 history queries closed without falling back to legacy history", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceStore().selectTable("orders");
    const sessionStore = useWorkspaceSessionStore();
    const workspaceEntry: WorkspaceRegistryEntryV2 = {
      contractVersion: "2.0",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      displayName: "项目 A",
      selectedRoot: "D:\\Workspaces\\A",
      activityRoot: null,
      storageKind: "fixed",
      coordinationStrength: "strong",
      lastOpenedAt: null,
      lastKnownHealth: "healthy",
      lastSnapshotAt: null,
      lastSyncAt: null,
      pendingSync: false,
    };
    sessionStore.configureCapabilities(["workspace.session.v2"]);
    sessionStore.setWorkspaces([workspaceEntry]);
    sessionStore.applySession({
      contractVersion: "2.0",
      workspaceId: workspaceEntry.workspaceId,
      sessionEpoch: 7,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    });

    const store = useRevisionHistoryStore();
    useRevisionHistoryService().open({ scope: "table" });

    await vi.waitFor(() => expect(store.phase).toBe("failed"));
    expect(store.lastError).toContain("workspace.history_restore_unavailable");
    expect(harness.posted).toHaveLength(0);
  });

  it("fails closed when V2 history capability is absent or its method is rejected", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceStore().selectTable("orders");
    const sessionStore = useWorkspaceSessionStore();
    const workspaceEntry: WorkspaceRegistryEntryV2 = {
      contractVersion: "2.0",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      displayName: "项目 A",
      selectedRoot: "D:\\Workspaces\\A",
      activityRoot: null,
      storageKind: "fixed",
      coordinationStrength: "strong",
      lastOpenedAt: null,
      lastKnownHealth: "healthy",
      lastSnapshotAt: null,
      lastSyncAt: null,
      pendingSync: false,
    };
    sessionStore.configureCapabilities(["workspace.session.v2"]);
    sessionStore.setWorkspaces([workspaceEntry]);
    sessionStore.applySession({
      contractVersion: "2.0",
      workspaceId: workspaceEntry.workspaceId,
      sessionEpoch: 7,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    });
    const store = useRevisionHistoryStore();
    const service = useRevisionHistoryService();
    service.open({ scope: "row", itemId: "42" });
    const legacyMessagesBeforePreview = harness.posted.length;
    service.previewRestore({ itemId: "42", revisionId: "r1" });
    await vi.waitFor(() => expect(store.restorePhase).toBe("failed"));
    expect(store.restoreError).toContain("workspace.history_restore_unavailable");
    expect(harness.posted).toHaveLength(legacyMessagesBeforePreview);

    sessionStore.configureCapabilities([
      "workspace.session.v2",
      "history.restore.v2",
    ]);
    const request = vi.fn().mockRejectedValue(
      new Error("workspace.method_not_found"),
    );
    setWorkspaceV2UiPort({ request } as unknown as WorkspaceV2UiPort);
    service.previewRestore({ itemId: "42", revisionId: "r1" });
    await vi.waitFor(() =>
      expect(store.restoreError).toContain("workspace.method_not_found"));
    expect(request).toHaveBeenCalledOnce();
    expect(harness.posted).toHaveLength(legacyMessagesBeforePreview);
  });

  it("surfaces capability and optimistic-lock failures in distinct states", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceStore().selectTable("orders");
    const store = useRevisionHistoryStore();
    const service = useRevisionHistoryService();
    service.open({ scope: "table" });
    replyToLast(harness, "operation.failed", { message: "disabled", code: "history_not_allowed" });
    await vi.waitFor(() => expect(store.phase).toBe("unavailable"));

    service.open({ scope: "row", itemId: "42" });
    service.previewRestore({ itemId: "42", revisionId: "r1" });
    replyToLast(harness, "operation.failed", { message: "changed", code: "restore_conflict" });
    await vi.waitFor(() => expect(store.restorePhase).toBe("failed"));
    expect(store.restoreErrorCode).toBe("restore_conflict");
  });

  it("does not request another page while one is already loading", () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceStore().selectTable("orders");
    const store = useRevisionHistoryStore();
    const service = useRevisionHistoryService();
    store.hasMore = true;
    store.phase = "loadingMore";
    const before = harness.posted.length;
    service.loadMore();
    expect(harness.posted).toHaveLength(before);
    expect(vi.isMockFunction(harness.bridge.request)).toBe(false);
  });

  it("ignores an older query response after a newer refresh completes", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceStore().selectTable("orders");
    const store = useRevisionHistoryStore();
    const service = useRevisionHistoryService();
    service.open({ scope: "table" });
    const oldRequestId = harness.posted.at(-1)?.requestId;
    service.refresh();
    const newRequestId = harness.posted.at(-1)?.requestId;
    const freshPage: HistoryPage = {
      collection: "orders",
      scope: "table",
      changeSets: [],
      total: 0,
      hasMore: false,
      capabilityHash: "fresh",
      schemaRevision: "schema",
    };
    harness.emit({ type: "history.pageLoaded", requestId: newRequestId, payload: freshPage });
    await vi.waitFor(() => expect(store.capabilityHash).toBe("fresh"));
    harness.emit({
      type: "history.pageLoaded",
      requestId: oldRequestId,
      payload: { ...freshPage, capabilityHash: "stale" },
    });
    await Promise.resolve();
    expect(store.capabilityHash).toBe("fresh");
  });

  it("ignores a response after invalidation even when the same table is reselected", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    const workspace = useWorkspaceStore();
    workspace.selectTable("orders");
    const store = useRevisionHistoryStore();
    const service = useRevisionHistoryService();
    service.open({ scope: "table" });
    const requestId = harness.posted.at(-1)?.requestId;

    service.invalidate();
    workspace.selectTable("orders");
    store.reset();
    harness.emit({
      type: "history.pageLoaded",
      requestId,
      payload: {
        collection: "orders",
        changeSets: [],
        total: 0,
        capabilityHash: "stale",
        schemaRevision: "schema",
      },
    });
    await Promise.resolve();

    expect(store.phase).toBe("idle");
    expect(store.capabilityHash).toBe("");
  });

  it("settles the store for an unknown correlated error code", async () => {
    const harness = setupBridge();
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceStore().selectTable("orders");
    const store = useRevisionHistoryStore();
    useRevisionHistoryService().open({ scope: "table" });

    replyToLast(harness, "operation.failed", { message: "unexpected", code: "future_code" });
    await vi.waitFor(() => expect(store.phase).toBe("failed"));
    expect(store.lastErrorCode).toBe("future_code");
  });
});
