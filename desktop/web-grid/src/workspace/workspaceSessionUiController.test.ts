import { createPinia, setActivePinia } from "pinia";
import { ref } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createHostBridge } from "@/bridge/hostBridge";
import { createWorkspaceV2HostAdapter } from "@/services/workspaceV2HostAdapter";
import { useFileExportStore } from "@/composables/useFileTransfers";
import type { WorkspaceV2UiAction } from "@/services/workspaceV2UiPort";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import type { WorkspaceRegistryEntryV2, WorkspaceSessionV2 } from "@/contracts/workspaceV2";
import { createWorkspaceSessionUiController } from "./workspaceSessionUiController";

describe("workspaceSessionUiController", () => {
  beforeEach(() => setActivePinia(createPinia()));

  function openFileSession() {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    session.setWorkspaces([{
      contractVersion: "2.0", workspaceId, displayName: "Workspace",
      selectedRoot: "D:\\Workspaces\\Two", activityRoot: null, storageKind: "fixed",
      coordinationStrength: "strong", lastOpenedAt: null, lastKnownHealth: "healthy",
      lastSnapshotAt: null, lastSyncAt: null, pendingSync: false,
    }]);
    session.applySession({
      contractVersion: "2.0", workspaceId, sessionEpoch: 7, state: "openedWritable",
      openMode: "writable", phase: "idle", writable: true, provisional: false, errorCode: null,
    });
    const postMessage = vi.fn();
    let receive!: (event: { data: unknown }) => void;
    const bridge = createHostBridge({ timeoutMs: 30_000, webview: {
      postMessage, addEventListener: (_, listener) => { receive = listener; }, removeEventListener: vi.fn(),
    } });
    bridge.start();
    setHostBridgeForTesting(bridge);
    return { session, bridge, workspaceId, receive, postMessage };
  }

  it.each([
    ["close", "export"],
    ["switch", "export"],
    ["close", "exportFolders"],
    ["switch", "exportFolders"],
  ] as const)("preserves an unfinished batch before a rejected %s for %s", async (action, mode) => {
    const { session, bridge, workspaceId, receive, postMessage } = openFileSession();
    try {
      const exports = useFileExportStore();
      const request = vi.fn().mockRejectedValue(Error("protection failed"));
      const protection = useWorkspaceProtectionStore();
      const dependencies = {
        session, protection, documents: useDocumentWorkspaceStore(), showCenter: ref(false),
        request, errorMessage: () => "protection failed", initializeConsumers: vi.fn(),
        canLeaveWorkspace: () => exports.pendingCount === 0,
      };
      const controller = createWorkspaceSessionUiController(dependencies);
      const leave = () => action === "close"
        ? controller.execute({ method: "workspace.close", params: { reason: "user" } })
        : controller.open("22222222-2222-4222-8222-222222222222");
      const delivery = exports.submit(mode, ["a", "b"], "");
      const { requestId } = postMessage.mock.lastCall![0];
      await expect(leave()).resolves.toBe(false);
      expect.soft(request).not.toHaveBeenCalled();
      expect.soft(exports.pendingCount).toBe(2);
      expect(session.isTransitioning).toBe(false);
      expect(protection.busyOperation).toBeNull();
      void exports.submit(mode === "export" ? "exportFolders" : "export", ["c"], "");
      expect.soft(postMessage).toHaveBeenCalledTimes(1);
      receive({ data: { type: "operation.failed", requestId,
        payload: { code: "DOCUMENT_EXPORT_INTERRUPTED", message: "host-private" } } });
      await delivery;
      expect(exports.message).toContain("核对目标文件夹");
      expect(exports.pendingCount).toBe(0);

      await expect(leave()).resolves.toBe(false);
      expect(request).toHaveBeenCalledOnce();
      expect(session.activeWorkspaceId).toBe(workspaceId);
      expect(session.sessionEpoch).toBe(7);
      expect(session.isTransitioning).toBe(false);
      expect(exports.message).toContain("核对目标文件夹");
    } finally {
      bridge.stop();
      setHostBridgeForTesting(null);
    }
  });

  const switchingActions: WorkspaceV2UiAction[] = [
    { method: "snapshot.import", params: {
      planId: "restore", targetMode: "newWorkspace", credential: null, targetWorkspaceId: null,
    } },
    { method: "snapshot.openAsNewWorkspace", params: { snapshotId: "source" } },
    { method: "snapshot.applyRestore", params: { planId: "replace", confirmed: true } },
    { method: "workspace.storage.apply", params: { planId: "relocate", confirmation: "Workspace" } },
    { method: "repository.applyKeyRotation", params: { planId: "rotate", confirmed: true, targetMode: "protected" } },
  ];

  it.each(switchingActions)("holds exports until a slow $method reaches a host terminal", async action => {
    vi.useFakeTimers();
    const { session, bridge, postMessage, receive } = openFileSession();
    session.configureCapabilities(["workspace.session.v2", "snapshot.timeline.v2", "snapshot.package.v2",
      "snapshot.open-as-new.v2", "repository.key-rotation.v2"]);
    const adapter = createWorkspaceV2HostAdapter(bridge);
    try {
      const protection = useWorkspaceProtectionStore();
      const exports = useFileExportStore();
      const controller = createWorkspaceSessionUiController({
        session, protection, documents: useDocumentWorkspaceStore(), showCenter: ref(false),
        canLeaveWorkspace: () => exports.pendingCount === 0, request: adapter.port.request,
        errorMessage: () => "host rejected", initializeConsumers: vi.fn(),
      });
      const current = controller.execute(action);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(postMessage).toHaveBeenCalledTimes(1);
      const { requestId, payload } = postMessage.mock.calls[0][0];
      expect(payload.method).toBe(action.method);
      expect(protection.busyOperation).toBe(action.method);
      expect(exports.workspaceChanging).toBe(true);
      receive({ data: { type: "operation.failed", requestId,
        payload: { code: "workspace.operation_failed", message: "host rejected" } } });
      await expect(current).resolves.toBe(false);
      expect(protection.busyOperation).toBeNull();
      expect(exports.workspaceChanging).toBe(false);
    } finally {
      adapter.dispose();
      bridge.stop();
      setHostBridgeForTesting(null);
      vi.useRealTimers();
    }
  });

  it.each(switchingActions)("waits for file export before $method without owning its transition", async action => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const failSwitch = vi.spyOn(session, "failSwitch");
    const protection = useWorkspaceProtectionStore();
    const request = vi.fn().mockResolvedValueOnce({}).mockRejectedValue(Error("request rejected"));
    const canLeaveWorkspace = vi.fn().mockReturnValue(false);
    const controller = createWorkspaceSessionUiController({
      session, protection, canLeaveWorkspace, documents: useDocumentWorkspaceStore(), showCenter: ref(false),
      request, errorMessage: () => "request rejected", initializeConsumers: vi.fn(),
    });

    await expect(controller.execute({ method: "snapshot.inspectPackage", params: {
      pathGrant: "host-picker://snapshot-import", credential: null,
    } })).resolves.toBe(true);
    expect(canLeaveWorkspace).not.toHaveBeenCalled();
    await expect(controller.execute(action)).resolves.toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(protection.operationError).toBeNull();

    canLeaveWorkspace.mockReturnValue(true);
    await expect(controller.execute(action)).resolves.toBe(false);
    expect(request).toHaveBeenLastCalledWith(action);
    expect(request).toHaveBeenCalledTimes(2);
    expect(protection.operationError).toBe("request rejected");
    expect(failSwitch).not.toHaveBeenCalled();
    expect(session.isTransitioning).toBe(false);
  });

  it.each(["success", "failure"] as const)("关闭在请求发出前退役读取并按结果结算：%s", async (outcome) => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const workspaceId = "22222222-2222-4222-8222-222222222222";
    session.setWorkspaces([{
      contractVersion: "2.0", workspaceId, displayName: "Workspace",
      selectedRoot: "D:\\Workspaces\\Two", activityRoot: null, storageKind: "fixed",
      coordinationStrength: "strong", lastOpenedAt: null, lastKnownHealth: "healthy",
      lastSnapshotAt: null, lastSyncAt: null, pendingSync: false,
    }]);
    const opened: WorkspaceSessionV2 = {
      contractVersion: "2.0", workspaceId, sessionEpoch: 7, state: "openedWritable",
      openMode: "writable", writable: true, provisional: false, phase: "idle", errorCode: null,
    };
    session.applySession(opened);
    const protection = useWorkspaceProtectionStore();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let transitioningAtSend = false;
    const controller = createWorkspaceSessionUiController({
      canLeaveWorkspace: () => true,
      session, protection, documents: useDocumentWorkspaceStore(), showCenter: ref(false),
      request: async () => {
        transitioningAtSend = session.isTransitioning;
        await pending;
        if (outcome === "failure") throw new Error("close rejected");
        session.closeSession();
      },
      errorMessage: error => error instanceof Error ? error.message : String(error),
      initializeConsumers: vi.fn(),
    });
    const closing = controller.execute({ method: "workspace.close", params: { reason: "user" } });
    const staleReadyAccepted = session.applySession(opened);
    const transitioningAfterReady = session.isTransitioning;
    finish();
    await expect(closing).resolves.toBe(outcome === "success");
    expect(transitioningAtSend).toBe(true);
    expect(staleReadyAccepted).toBe(false);
    expect(transitioningAfterReady).toBe(true);
    expect(session.isTransitioning).toBe(false);
    expect(session.targetWorkspaceId).toBeNull();
    expect(protection.busyOperation).toBeNull();
    expect(session.hasOpenWorkspace).toBe(outcome === "failure");
    expect(session.errorCode).toBe(outcome === "failure" ? "close rejected" : null);
  });
  it("workspace.open 失败时清理 operation 并把错误投射到 session", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const protection = useWorkspaceProtectionStore();
    const showCenter = ref(false);
    const initializeConsumers = vi.fn();
    const controller = createWorkspaceSessionUiController({
      canLeaveWorkspace: () => true,
      session,
      protection,
      documents: useDocumentWorkspaceStore(),
      showCenter,
      request: vi.fn(async () => { throw new Error("open failed"); }),
      errorMessage: error => error instanceof Error ? error.message : String(error),
      initializeConsumers,
    });

    await expect(controller.open("workspace-2")).resolves.toBe(false);

    expect(controller.activationPending.value).toBe(false);
    expect(protection.busyOperation).toBeNull();
    expect(protection.operationError).toBe("open failed");
    expect(session.errorCode).toBe("open failed");
    expect(showCenter.value).toBe(true);
    expect(initializeConsumers).not.toHaveBeenCalled();
  });

  it("workspace.open 成功后先清除 activation pending 再初始化业务消费者", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const workspace: WorkspaceRegistryEntryV2 = {
      contractVersion: "2.0",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      displayName: "Workspace 2",
      selectedRoot: "D:\\Workspaces\\Two",
      activityRoot: null,
      storageKind: "fixed",
      coordinationStrength: "strong",
      lastOpenedAt: null,
      lastKnownHealth: "healthy",
      lastSnapshotAt: null,
      lastSyncAt: null,
      pendingSync: false,
    };
    session.setWorkspaces([workspace]);
    const protection = useWorkspaceProtectionStore();
    const showCenter = ref(true);
    let pendingWhenInitialized: boolean | null = null;
    let controller!: ReturnType<typeof createWorkspaceSessionUiController>;
    controller = createWorkspaceSessionUiController({
      canLeaveWorkspace: () => true,
      session,
      protection,
      documents: useDocumentWorkspaceStore(),
      showCenter,
      request: vi.fn(async () => {
        const opened: WorkspaceSessionV2 = {
          contractVersion: "2.0",
          workspaceId: workspace.workspaceId,
          sessionEpoch: 1,
          state: "openedWritable",
          openMode: "writable",
          writable: true,
          provisional: false,
          phase: "idle",
          errorCode: null,
        };
        session.applySession(opened);
      }),
      errorMessage: error => error instanceof Error ? error.message : String(error),
      initializeConsumers: () => {
        pendingWhenInitialized = controller.activationPending.value;
      },
    });

    await expect(controller.open(workspace.workspaceId)).resolves.toBe(true);

    expect(pendingWhenInitialized).toBe(false);
    expect(showCenter.value).toBe(false);
  });

  it("已有保护操作时拒绝切换且不污染 session 状态", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const protection = useWorkspaceProtectionStore();
    const activeLease = protection.beginOperation("retention.get");
    const request = vi.fn();
    const controller = createWorkspaceSessionUiController({
      canLeaveWorkspace: () => true,
      session,
      protection,
      documents: useDocumentWorkspaceStore(),
      showCenter: ref(false),
      request,
      errorMessage: error => String(error),
      initializeConsumers: vi.fn(),
    });

    await expect(controller.open("workspace-2")).resolves.toBe(false);

    expect(activeLease).not.toBeNull();
    expect(session.isTransitioning).toBe(false);
    expect(session.targetWorkspaceId).toBeNull();
    expect(protection.busyOperation).toBe("retention.get");
    expect(request).not.toHaveBeenCalled();
  });

  it("session 拒绝进入切换时释放刚取得的操作租约", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    vi.spyOn(session, "beginSwitch").mockReturnValue(false);
    const protection = useWorkspaceProtectionStore();
    const request = vi.fn();
    const controller = createWorkspaceSessionUiController({
      canLeaveWorkspace: () => true,
      session,
      protection,
      documents: useDocumentWorkspaceStore(),
      showCenter: ref(false),
      request,
      errorMessage: error => String(error),
      initializeConsumers: vi.fn(),
    });

    await expect(controller.open("workspace-2")).resolves.toBe(false);

    expect(protection.busyOperation).toBeNull();
    expect(protection.operationError).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("新的 epoch 使旧失败失效且不会清除新操作或破坏新 session", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const protection = useWorkspaceProtectionStore();
    const workspaceId = "workspace-2";
    const openedSession: WorkspaceSessionV2 = {
      contractVersion: "2.0",
      workspaceId,
      sessionEpoch: 2,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    };
    let currentLease: ReturnType<typeof protection.beginOperation> = null;
    const showCenter = ref(false);
    const initializeConsumers = vi.fn();
    const controller = createWorkspaceSessionUiController({
      canLeaveWorkspace: () => true,
      session,
      protection,
      documents: useDocumentWorkspaceStore(),
      showCenter,
      request: vi.fn(async () => {
        session.applySession(openedSession);
        currentLease = protection.beginOperation("retention.get");
        throw new Error("stale open failure");
      }),
      errorMessage: error => error instanceof Error ? error.message : String(error),
      initializeConsumers,
    });

    await expect(controller.open(workspaceId)).resolves.toBe(true);

    expect(controller.activationPending.value).toBe(false);
    expect(currentLease).not.toBeNull();
    expect(protection.busyOperation).toBe("retention.get");
    expect(protection.operationError).toBeNull();
    expect(session.activeWorkspaceId).toBe(workspaceId);
    expect(session.errorCode).toBeNull();
    expect(session.isTransitioning).toBe(false);
    expect(showCenter.value).toBe(false);
    expect(initializeConsumers).toHaveBeenCalledTimes(1);
  });
});
