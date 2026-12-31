import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createHostBridge } from "@/bridge/hostBridge";
import type { HostBridge } from "@/bridge/hostBridge";
import { useTableAdminStore } from "@/stores/tableAdminStore";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { setHostBridgeForTesting } from "./bridgeContext";
import { useTableAdminService } from "./tableAdminService";
import { useWorkspaceService } from "./workspaceService";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function bridgeHarness(): {
  bridge: HostBridge;
  notify: ReturnType<typeof vi.fn>;
  request: ReturnType<typeof vi.fn>;
  emit: (type: string, payload: unknown) => void;
} {
  // Mirror hostBridge's real Set semantics: multiple legal consumers may
  // subscribe to the same event type, and every subscription is dispatched.
  // A Map keyed by type would silently mask duplicate subscriptions.
  const handlers = new Map<string, Set<(payload: any) => void>>();
  const notify = vi.fn();
  const request = vi.fn(async (_type: string, _payload: unknown) => ({
    tables: ["tbl_opaque"],
    displayNames: { tbl_opaque: "订单" },
    createdTableId: "tbl_opaque",
    deletedTableId: "tbl_orders",
  }));
  return {
    bridge: {
      notify,
      request,
      requestWithHandle: (type: string, payload: unknown) => ({
        requestId: "admin-create-test", sent: true, promise: request(type, payload),
      }),
      on: vi.fn((type: string, handler: (payload: any) => void) => {
        let set = handlers.get(type);
        if (!set) {
          set = new Set();
          handlers.set(type, set);
        }
        set.add(handler);
        return () => { set.delete(handler); };
      }),
    } as unknown as HostBridge,
    notify,
    request,
    emit: (type, payload) => {
      for (const handler of handlers.get(type) ?? []) handler(payload);
    },
  };
}

describe("tableAdminService Schema v2 bootstrap", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("copies a table through the typed host request and accepts only a new authority identity", async () => {
    const harness = bridgeHarness();
    setHostBridgeForTesting(harness.bridge);
    await useTableAdminService().duplicateTable("tbl_source", " 订单 ");
    expect(harness.request).toHaveBeenCalledWith("tableAdmin.duplicateRequested", {
      collection: "tbl_source", displayName: "订单", copyRecords: true, copyViews: true,
    });
    expect(useWorkspaceStore().collections.map((item) => item.collection)).toEqual(["tbl_opaque"]);
  });

  it("does not report an unsupported copy as completed", async () => {
    const harness = bridgeHarness();
    harness.request.mockRejectedValueOnce(new Error("此表暂不支持完整复制。"));
    setHostBridgeForTesting(harness.bridge);
    await expect(useTableAdminService().duplicateTable("tbl_source", "副本"))
      .rejects.toThrow("此表暂不支持完整复制。");
    expect(useWorkspaceStore().collections).toEqual([]);
  });

  it("forwards the selected copy scope without changing the default", async () => {
    const harness=bridgeHarness();
    setHostBridgeForTesting(harness.bridge);
    await useTableAdminService().duplicateTable("tbl_source","订单",{copyRecords:false,copyViews:false});
    expect(harness.request).toHaveBeenCalledWith("tableAdmin.duplicateRequested",{
      collection:"tbl_source",displayName:"订单",copyRecords:false,copyViews:false,
    });
  });

  it("rejects a reused copy identity before replacing the catalog", async () => {
    const harness = bridgeHarness();
    setHostBridgeForTesting(harness.bridge);
    const workspace = useWorkspaceStore();
    workspace.setCollections([{ collection: "tbl_opaque", metadata: {} }], { tbl_opaque: "来源" });
    await expect(useTableAdminService().duplicateTable("tbl_opaque", "订单"))
      .rejects.toThrow("主机未返回复制数据表的权威标识。");
    expect(workspace.displayNames.tbl_opaque).toBe("来源");
  });

  it("submits only a display name, never renderer-generated schema identities", async () => {
    const harness = bridgeHarness();
    setHostBridgeForTesting(harness.bridge);
    const admin = useTableAdminStore();
    admin.openCreate();
    admin.form.name = " 订单 ";

    await useTableAdminService().createTable();

    expect(harness.request).toHaveBeenCalledWith(
      "tableAdmin.createRequested",
      { displayName: "订单" },
    );
    expect(harness.notify).not.toHaveBeenCalled();
    const wire = JSON.stringify(harness.request.mock.calls[0]?.[1]);
    expect(wire).not.toMatch(/fieldId|physicalName|providerFieldId|schema\.apply/);
    expect(admin.phase).toBe("idle");
  });

  it("correlates create completion with the matching host request", async () => {
    const harness = bridgeHarness();
    setHostBridgeForTesting(harness.bridge);
    const opened: string[] = [];
    const service = useTableAdminService();
    service.init((tableId) => { opened.push(tableId); });
    const admin = useTableAdminStore();
    const ui = useUiStore();
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "订单";

    await service.createTable();

    expect(harness.request).toHaveBeenCalledWith(
      "tableAdmin.createRequested",
      { displayName: "订单" },
    );
    expect(harness.notify).not.toHaveBeenCalled();
    expect(opened).toEqual(["tbl_opaque"]);
    expect(admin.phase).toBe("idle");
    expect(ui.createModalOpen).toBe(false);
  });

  it("fails create only when its correlated host request rejects", async () => {
    const harness = bridgeHarness();
    harness.request.mockRejectedValueOnce(new Error("name already exists"));
    setHostBridgeForTesting(harness.bridge);
    const admin = useTableAdminStore();
    const ui = useUiStore();
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "订单";

    await useTableAdminService().createTable();

    expect(admin.phase).toBe("failed");
    expect(admin.error).toBe("name already exists");
    expect(ui.createModalOpen).toBe(true);
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("does not revive a closed create flow when its request fails late", async () => {
    const harness = bridgeHarness();
    const response = deferred<never>();
    harness.request.mockImplementationOnce(() => response.promise);
    setHostBridgeForTesting(harness.bridge);
    const admin = useTableAdminStore();
    const ui = useUiStore();
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "订单";

    const pending = useTableAdminService().createTable();
    await Promise.resolve();
    admin.close();
    ui.closeCreate();
    response.reject(new Error("late failure"));
    await pending;

    expect(admin.phase).toBe("idle");
    expect(admin.error).toBeNull();
    expect(ui.createModalOpen).toBe(false);
  });

  it("does not let collection broadcasts settle a pending create request", async () => {
    const harness = bridgeHarness();
    const response = deferred<{
      tables: string[];
      displayNames: Record<string, string>;
      createdTableId: string;
    }>();
    harness.request.mockImplementationOnce(() => response.promise);
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceService().init();
    const opened: string[] = [];
    const service = useTableAdminService();
    service.init((tableId) => { opened.push(tableId); });
    const admin = useTableAdminStore();
    const ui = useUiStore();
    const workspace = useWorkspaceStore();
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "订单";

    const pending = service.createTable();
    await Promise.resolve();
    harness.emit("database.opened", {
      tables: ["tbl_unrelated"],
      views: [],
      displayNames: { tbl_unrelated: "订单" },
    });
    harness.emit("database.collectionsChanged", {
      tables: ["tbl_unrelated"],
      displayNames: { tbl_unrelated: "订单" },
    });

    expect(admin.phase).toBe("submitting");
    expect(ui.createModalOpen).toBe(true);
    expect(opened).toEqual([]);
    // The broadcasts did land in the single shared catalog (subscription
    // owner), yet they never settle the correlated create request.
    expect(workspace.collections.map((item) => item.collection)).toEqual(["tbl_unrelated"]);

    response.resolve({
      tables: ["tbl_unrelated", "tbl_created"],
      displayNames: {
        tbl_unrelated: "订单",
        tbl_created: "订单",
      },
      createdTableId: "tbl_created",
    });
    await pending;
    harness.emit("database.collectionsChanged", {
      tables: ["tbl_unrelated", "tbl_created"],
      displayNames: {
        tbl_unrelated: "订单",
        tbl_created: "订单",
      },
    });

    expect(admin.phase).toBe("idle");
    expect(ui.createModalOpen).toBe(false);
    expect(opened).toEqual(["tbl_created"]);
  });

  it("opens the unified field drawer callback after the new table appears", async () => {
    const harness = bridgeHarness();
    setHostBridgeForTesting(harness.bridge);
    const opened: string[] = [];
    const service = useTableAdminService();
    service.init((tableId) => { opened.push(tableId); });
    const admin = useTableAdminStore();
    const ui = useUiStore();
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "订单";
    await service.createTable();

    harness.emit("database.collectionsChanged", {
      tables: ["tbl_opaque"],
      displayNames: { tbl_opaque: "订单" },
    });

    expect(opened).toEqual(["tbl_opaque"]);
    expect(admin.phase).toBe("idle");
    expect(ui.createModalOpen).toBe(false);
  });

  it("fails closed when a correlated create response lacks a new identity", async () => {
    const harness = bridgeHarness();
    setHostBridgeForTesting(harness.bridge);
    const opened: string[] = [];
    const service = useTableAdminService();
    service.init((tableId) => { opened.push(tableId); });
    const workspace = useWorkspaceStore();
    workspace.setCollections([{ collection: "tbl_existing", metadata: {} }], { tbl_existing: "订单" });
    const admin = useTableAdminStore();
    admin.openCreate();
    admin.form.name = "订单";
    harness.request.mockResolvedValueOnce({
      tables: ["tbl_existing"],
      displayNames: { tbl_existing: "订单" },
    });
    await service.createTable();
    harness.emit("database.collectionsChanged", {
      tables: ["tbl_existing"],
      displayNames: { tbl_existing: "订单" },
    });

    expect(opened).toEqual([]);
    expect(admin.phase).toBe("failed");
    expect(admin.error).toBe("主机未返回新建数据表的权威标识。");
  });

  it("keeps table deletion on the separate correlated host-owned lifecycle", async () => {
    const harness = bridgeHarness();
    setHostBridgeForTesting(harness.bridge);
    await useTableAdminService().deleteTable("tbl_orders");
    expect(harness.request).toHaveBeenCalledWith(
      "tableAdmin.deleteRequested",
      { collection: "tbl_orders" },
    );
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("fails delete only when its correlated host request rejects", async () => {
    const harness = bridgeHarness();
    harness.request.mockRejectedValueOnce(new Error("table is protected"));
    setHostBridgeForTesting(harness.bridge);
    const admin = useTableAdminStore();

    await useTableAdminService().deleteTable("tbl_orders");

    expect(admin.phase).toBe("failed");
    expect(admin.error).toBe("table is protected");
    expect(harness.notify).not.toHaveBeenCalled();
  });

  it("does not let unrelated broadcasts settle or mask a pending delete failure", async () => {
    const harness = bridgeHarness();
    const response = deferred<never>();
    harness.request.mockImplementationOnce(() => response.promise);
    setHostBridgeForTesting(harness.bridge);
    const service = useTableAdminService();
    service.init();
    const admin = useTableAdminStore();
    const ui = useUiStore();
    useWorkspaceStore().setCollections([
      { collection: "tbl_orders", metadata: {} },
    ], { tbl_orders: "订单" });
    ui.openDelete("tbl_orders");

    const pending = service.deleteTable("tbl_orders");
    await Promise.resolve();
    harness.emit("database.collectionsChanged", {
      tables: ["tbl_orders", "tbl_unrelated"],
      displayNames: {
        tbl_orders: "订单",
        tbl_unrelated: "其他",
      },
    });

    expect(admin.phase).toBe("deleting");
    expect(ui.deleteModalOpen).toBe(true);

    response.reject(new Error("table is protected"));
    await pending;

    expect(admin.phase).toBe("failed");
    expect(admin.error).toBe("table is protected");
    expect(ui.deleteModalOpen).toBe(true);
  });
});

describe("tableAdminService lifecycle ownership", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it("adds no catalog subscription of its own across repeated init", () => {
    const harness = bridgeHarness();
    setHostBridgeForTesting(harness.bridge);
    const service = useTableAdminService();
    service.init();
    service.init();
    const workspace = useWorkspaceStore();

    // The workspace service owns the catalog broadcasts; emitting them with
    // only the admin service initialized must leave the shared catalog
    // untouched (no second writer, even across repeated init).
    harness.emit("database.collectionsChanged", {
      tables: ["tbl_a"],
      displayNames: { tbl_a: "A" },
    });
    harness.emit("database.opened", {
      tables: ["tbl_a"],
      views: [],
      displayNames: {},
    });

    expect(workspace.collections).toEqual([]);
  });

  it("never consumes broadcasts after dispose and never revives a disposed instance", () => {
    const harness = bridgeHarness();
    setHostBridgeForTesting(harness.bridge);
    const opened: string[] = [];
    const service = useTableAdminService();
    service.init((tableId) => { opened.push(tableId); });
    service.dispose();
    service.dispose();
    service.init((tableId) => { opened.push(`revived:${tableId}`); });
    const workspace = useWorkspaceStore();

    harness.emit("database.collectionsChanged", {
      tables: ["tbl_retired"],
      displayNames: {},
    });
    harness.emit("database.opened", {
      tables: ["tbl_retired"],
      views: [],
      displayNames: {},
    });

    expect(workspace.collections).toEqual([]);
    expect(opened).toEqual([]);
  });

  it("retires a pending create continuation without touching the shared owner or created callback", async () => {
    const harness = bridgeHarness();
    const response = deferred<{
      tables: string[];
      displayNames: Record<string, string>;
      createdTableId: string;
    }>();
    harness.request.mockImplementationOnce(() => response.promise);
    setHostBridgeForTesting(harness.bridge);
    const opened: string[] = [];
    const service = useTableAdminService();
    service.init((tableId) => { opened.push(tableId); });
    const admin = useTableAdminStore();
    const ui = useUiStore();
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "订单";

    const pending = service.createTable();
    await Promise.resolve();
    expect(admin.phase).toBe("submitting");
    service.dispose();

    response.resolve({
      tables: ["tbl_created"],
      displayNames: { tbl_created: "订单" },
      createdTableId: "tbl_created",
    });
    await pending;

    // The disposed instance's continuation must not settle the shared store,
    // close the modal on behalf of a new owner, or fire the retired callback.
    expect(admin.phase).toBe("submitting");
    expect(ui.createModalOpen).toBe(true);
    expect(opened).toEqual([]);
    expect(useWorkspaceStore().collections).toEqual([]);
  });

  it("ignores an already-resolved create continuation that resumes only after dispose", async () => {
    const harness = bridgeHarness();
    const response = deferred<{
      tables: string[];
      displayNames: Record<string, string>;
      createdTableId: string;
    }>();
    harness.request.mockImplementationOnce(() => response.promise);
    setHostBridgeForTesting(harness.bridge);
    const opened: string[] = [];
    const service = useTableAdminService();
    service.init((tableId) => { opened.push(tableId); });
    const admin = useTableAdminStore();
    const ui = useUiStore();
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "订单";

    const pending = service.createTable();
    await Promise.resolve();
    // The response is resolved but its awaiting continuation has not resumed
    // yet; dispose must retire that resumption, not just unsent requests.
    response.resolve({
      tables: ["tbl_created"],
      displayNames: { tbl_created: "订单" },
      createdTableId: "tbl_created",
    });
    service.dispose();
    // A replacement owner takes over the shared store and modal immediately.
    admin.openCreate();
    ui.openCreate();

    await pending;
    for (let i = 0; i < 8; i += 1) await Promise.resolve();

    expect(admin.phase).toBe("creating");
    expect(ui.createModalOpen).toBe(true);
    expect(opened).toEqual([]);
    expect(useWorkspaceStore().collections).toEqual([]);
  });

  it("ignores public operations from a disposed instance", async () => {
    const harness = bridgeHarness();
    setHostBridgeForTesting(harness.bridge);
    const admin = useTableAdminStore();
    const ui = useUiStore();
    const service = useTableAdminService();
    service.dispose();
    admin.openCreate();
    admin.form.name = "订单";

    await service.createTable();
    await service.deleteTable("tbl_orders");
    service.openAdmin();

    expect(harness.request).not.toHaveBeenCalled();
    expect(harness.notify).not.toHaveBeenCalled();
    expect(admin.phase).toBe("creating");
    expect(ui.createModalOpen).toBe(false);
  });
});

describe("tableAdminService workspace/session retirement", () => {
  const workspaceA = "11111111-1111-4111-8111-111111111111";
  const workspaceB = "22222222-2222-4222-8222-222222222222";

  function sessionBridgeHarness(): {
    posted: Array<{ type: string; requestId: string; payload?: unknown }>;
    reply: (requestId: string, payload: unknown) => void;
    fail: (requestId: string, message: string, code?: string) => void;
  } {
    const posted: Array<{ type: string; requestId: string; payload?: unknown }> = [];
    let listener: ((event: { data: unknown }) => void) | null = null;
    let sequence = 0;
    const bridge = createHostBridge({
      generateRequestId: () => `admin-session-r${++sequence}`,
      webview: {
        addEventListener: (_: string, fn: (event: { data: unknown }) => void) => { listener = fn; },
        removeEventListener: () => { listener = null; },
        postMessage: (message: unknown) => { posted.push(message as { type: string; requestId: string }); },
      },
    });
    bridge.start();
    setHostBridgeForTesting(bridge);
    return {
      posted,
      reply: (requestId, payload) => listener?.({
        data: { type: "database.collectionsChanged", requestId, payload },
      }),
      fail: (requestId, message, code = "X") => listener?.({
        data: { type: "operation.failed", requestId, payload: { message, code } },
      }),
    };
  }

  function applySession(workspaceId: string, sessionEpoch: number): void {
    useWorkspaceSessionStore().applySession({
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
  }

  function openSessionA(): void {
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
    applySession(workspaceA, 1);
  }

  beforeEach(() => {
    setActivePinia(createPinia());
  });
  afterEach(() => setHostBridgeForTesting(null));

  it.each(["create", "duplicate"] as const)(
    "keeps an uncertain %s across dismiss, then verifies once without a second write or navigation",
    async kind => {
      const h = sessionBridgeHarness();
      openSessionA();
      const created = vi.fn();
      const service = useTableAdminService();
      service.init(created);
      const admin = useTableAdminStore();
      const workspace = useWorkspaceStore();
      workspace.setCollections([{ collection: "src", metadata: {} }], { src: "原件" });
      if (kind === "create") {
        admin.openCreate();
        admin.form.name = "订单";
      }
      const sent = kind === "create" ? service.createTable() : service.duplicateTable("src", "订单");
      const write = h.posted[0]!;
      h.fail(write.requestId, "目录刷新失败", "SCHEMA_APPLY_FAILED");
      await Promise.allSettled([sent]);
      admin.close();
      admin.openCreate();
      admin.form.name = "订单 2";
      expect(admin.creation).toMatchObject({ kind, name: "订单", state: "unknown" });
      expect(admin.canSubmit).toBe(false);
      await service.createTable();
      await service.duplicateTable("src", "订单 2");
      expect(h.posted).toHaveLength(1);
      const check = service.verifyCreation();
      const again = service.verifyCreation();
      expect(h.posted).toHaveLength(2);
      expect(h.posted[1]).toMatchObject({
        type: "tableAdmin.verifyCreateRequested", payload: { createRequestId: write.requestId },
      });
      h.reply(h.posted[1]!.requestId, {
        tables: ["src", "added"], displayNames: { src: "原件", added: "订单" }, createdTableId: "added",
      });
      await Promise.all([check, again]);
      expect(admin.creation).toBeNull();
      expect(workspace.collections.map(t => t.collection)).toEqual(["src", "added"]);
      expect(created).not.toHaveBeenCalled();
      expect(h.posted).toHaveLength(2);
    },
  );

  it("never infers creation from a name, a missing result or a pre-existing id", async () => {
    const h = sessionBridgeHarness();
    openSessionA();
    const service = useTableAdminService();
    const admin = useTableAdminStore();
    const workspace = useWorkspaceStore();
    workspace.setCollections([{ collection: "src", metadata: {} }], { src: "原表" });
    admin.openCreate();
    admin.form.name = "新表";
    const write = service.createTable();
    h.reply(h.posted[0]!.requestId, { tables: ["src"], displayNames: { src: "原表" } });
    await write;
    const lookup = service.verifyCreation();
    h.reply(h.posted[1]!.requestId, { tables: ["other"], displayNames: { other: "新表" } });
    await lookup;
    expect(admin.creation?.state).toBe("unverified");
    expect(workspace.displayNames.other).toBe("新表");
    const next = service.verifyCreation();
    h.reply(h.posted[2]!.requestId, {
      tables: ["src"], displayNames: { src: "新表" }, createdTableId: "src",
    });
    await next;
    expect(admin.creation?.state).toBe("unverified");
    expect(admin.canSubmit).toBe(false);
  });

  it("retains the request while pending or unavailable and only allows dismissal after a fresh read", async () => {
    const h = sessionBridgeHarness();
    openSessionA();
    const service = useTableAdminService();
    const admin = useTableAdminStore();
    const write = service.duplicateTable("src", "副本");
    const pending = service.verifyCreation();
    h.fail(h.posted[1]!.requestId, "仍在处理", "TABLE_CREATE_PENDING");
    await pending;
    expect(admin.creation?.state).toBe("pending");
    h.fail(h.posted[0]!.requestId, "核实建表结果", "TABLE_CREATE_UNCONFIRMED");
    await expect(write).rejects.toThrow("核实建表结果");
    const failed = service.verifyCreation();
    h.fail(h.posted[2]!.requestId, "暂不可用", "TABLE_CATALOG_UNAVAILABLE");
    await failed;
    admin.acknowledgeCreation();
    expect(admin.creation).toMatchObject({ state: "unavailable", checking: false });
    const retry = service.verifyCreation();
    h.reply(h.posted[3]!.requestId, { tables: ["src"], displayNames: { src: "原表" } });
    await retry;
    expect(admin.creation?.state).toBe("unverified");
    admin.acknowledgeCreation();
    expect(admin.creation).toBeNull();
    expect(h.posted.filter(r => r.type === "tableAdmin.duplicateRequested")).toHaveLength(1);
  });

  it("retires the original reply after a cancelled switch even if the same session resumes", async () => {
    const h = sessionBridgeHarness();
    openSessionA();
    const service = useTableAdminService();
    const admin = useTableAdminStore();
    const write = service.duplicateTable("src", "副本");
    expect(useWorkspaceSessionStore().beginSwitch(workspaceB)).toBe(true);
    applySession(workspaceA, 1);
    h.reply(h.posted[0]!.requestId, {
      tables: ["old"], displayNames: { old: "副本" }, createdTableId: "old",
    });
    await expect(write).resolves.toBe(false);
    expect(admin.creation?.state).toBe("unknown");
    expect(useWorkspaceStore().collections).toEqual([]);
  });

  it.each(["create", "duplicate"] as const)(
    "settles the reopened %s receipt on success without navigating or offering another create",
    async kind => {
      const h = sessionBridgeHarness();
      openSessionA();
      const service = useTableAdminService();
      const admin = useTableAdminStore();
      const ui = useUiStore();
      const created = vi.fn();
      service.init(created);
      if (kind === "create") {
        admin.openCreate();
        ui.openCreate();
        admin.form.name = "订单";
      }
      const write = kind === "create" ? service.createTable() : service.duplicateTable("src", "订单");
      ui.closeCreate();
      admin.close();
      admin.openCreate();
      ui.openCreate();
      expect(admin.canSubmit).toBe(false);
      h.reply(h.posted[0]!.requestId, {
        tables: ["src", "new"], displayNames: { src: "来源", new: "订单" }, createdTableId: "new",
      });
      await write;
      expect(ui.createModalOpen).toBe(false);
      expect(admin.phase).toBe("idle");
      expect(admin.creation).toBeNull();
      expect(useWorkspaceStore().displayNames.new).toBe("订单");
      expect(created).not.toHaveBeenCalled();
      expect(h.posted).toHaveLength(1);
    },
  );

  it("restores the rejected name and reason when the pending create receipt was reopened", async () => {
    const h = sessionBridgeHarness();
    openSessionA();
    const service = useTableAdminService();
    const admin = useTableAdminStore();
    const ui = useUiStore();
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "订单";
    const write = service.createTable();
    ui.closeCreate();
    admin.close();
    admin.openCreate();
    ui.openCreate();
    h.fail(h.posted[0]!.requestId, "表名重复", "TABLE_NAME_DUPLICATE");
    await write;
    expect(ui.createModalOpen).toBe(true);
    expect(admin.creation).toBeNull();
    expect(admin.form.name).toBe("订单");
    expect(admin.error).toBe("表名重复");
    admin.form.name = "订单 2";
    expect(admin.canSubmit).toBe(true);
    expect(h.posted).toHaveLength(1);
  });

  it("closes a rejected pending duplicate receipt without turning it into a blank create", async () => {
    const h = sessionBridgeHarness();
    openSessionA();
    const service = useTableAdminService();
    const admin = useTableAdminStore();
    const ui = useUiStore();
    const write = service.duplicateTable("src", "订单");
    admin.openCreate();
    ui.openCreate();
    h.fail(h.posted[0]!.requestId, "不支持复制", "TABLE_DUPLICATE_UNSUPPORTED");
    await expect(write).rejects.toThrow("不支持复制");
    expect(ui.createModalOpen).toBe(false);
    expect(admin.creation).toBeNull();
    expect(admin.phase).toBe("idle");
    expect(h.posted).toHaveLength(1);
  });

  it("ignores a late result after a successful read and does not open the field drawer", async () => {
    const h = sessionBridgeHarness();
    openSessionA();
    const service = useTableAdminService();
    const admin = useTableAdminStore();
    const created = vi.fn();
    service.init(created);
    admin.openCreate();
    useUiStore().openCreate();
    admin.form.name = "订单";
    const write = service.createTable();
    const check = service.verifyCreation();
    h.reply(h.posted[1]!.requestId, {
      tables: ["new"], displayNames: { new: "订单" }, createdTableId: "new",
    });
    await expect(check).resolves.toBe("new");
    h.reply(h.posted[0]!.requestId, {
      tables: ["late"], displayNames: { late: "订单" }, createdTableId: "late",
    });
    await write;
    expect(created).not.toHaveBeenCalled();
    expect(useWorkspaceStore().displayNames).toEqual({ new: "订单" });
    expect(useUiStore().createModalOpen).toBe(false);
    expect(admin.phase).toBe("idle");
  });

  it("lets a new owner check again without applying the disposed owner's result", async () => {
    const h = sessionBridgeHarness();
    openSessionA();
    const service = useTableAdminService();
    const admin = useTableAdminStore();
    const write = service.duplicateTable("src", "副本");
    h.fail(h.posted[0]!.requestId, "超时", "SCHEMA_LIFECYCLE_TIMEOUT");
    await expect(write).rejects.toThrow("超时");
    const check = service.verifyCreation();
    service.dispose();
    h.reply(h.posted[1]!.requestId, {
      tables: ["late"], displayNames: { late: "副本" }, createdTableId: "late",
    });
    expect(await check).toBeNull();
    expect(admin.creation?.checking).toBe(false);
    expect(useWorkspaceStore().collections).toEqual([]);
    const next = useTableAdminService().verifyCreation();
    h.reply(h.posted[2]!.requestId, {
      tables: ["new"], displayNames: { new: "副本" }, createdTableId: "new",
    });
    expect(await next).toBe("new");
  });

  it("never applies a stale verification to a different workspace", async () => {
    const h = sessionBridgeHarness();
    openSessionA();
    const service = useTableAdminService();
    const admin = useTableAdminStore();
    admin.openCreate();
    admin.form.name = "订单";
    const write = service.createTable();
    h.fail(h.posted[0]!.requestId, "状态未确认", "SCHEMA_LIFECYCLE_TIMEOUT");
    await write;
    const check = service.verifyCreation();
    applySession(workspaceB, 2);
    h.reply(h.posted[1]!.requestId, {
      tables: ["old"], displayNames: { old: "订单" }, createdTableId: "old",
    });
    await check;
    expect(admin.creation).toBeNull();
    expect(useWorkspaceStore().collections).toEqual([]);
  });

  it.each([
    ["TABLE_NAME_DUPLICATE", "表名重复"],
    ["BAD_WORKSPACE_SCOPE", "工作区已切换"],
  ])("keeps a definite %s rejection editable without a verification", async (code, reason) => {
    const h = sessionBridgeHarness();
    openSessionA();
    const service = useTableAdminService();
    const admin = useTableAdminStore();
    admin.openCreate();
    admin.form.name = "订单";
    const write = service.createTable();
    h.fail(h.posted[0]!.requestId, reason, code);
    await write;
    expect(admin.creation).toBeNull();
    expect(admin.error).toBe(reason);
    expect(await service.verifyCreation()).toBeNull();
    expect(h.posted).toHaveLength(1);
    admin.form.name = "新订单";
    expect(admin.canSubmit).toBe(true);
  });

  it("retires an already-resolved create continuation when the session rotates before it resumes", async () => {
    const harness = sessionBridgeHarness();
    openSessionA();
    const created = vi.fn();
    const service = useTableAdminService();
    service.init(created);
    const admin = useTableAdminStore();
    const ui = useUiStore();
    useWorkspaceStore().setCollections(
      [{ collection: "tbl_old", metadata: {} }],
      { tbl_old: "旧表" },
    );
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "订单";

    const pending = service.createTable();
    await Promise.resolve();
    const request = harness.posted.find((item) => item.type === "tableAdmin.createRequested")!;
    // The reply resolves first; the session rotates synchronously before the
    // awaiting continuation resumes.
    harness.reply(request.requestId, {
      tables: ["tbl_old", "tbl_new"],
      displayNames: { tbl_old: "旧表", tbl_new: "订单" },
      createdTableId: "tbl_new",
    });
    applySession(workspaceB, 2);
    await pending;
    for (let i = 0; i < 8; i += 1) await Promise.resolve();

    expect(useWorkspaceStore().collections.map((item) => item.collection)).toEqual(["tbl_old"]);
    expect(admin.phase).toBe("submitting");
    expect(ui.createModalOpen).toBe(true);
    expect(created).not.toHaveBeenCalled();
  });

  it("retires a create continuation whose failure arrives after the session rotated", async () => {
    const harness = sessionBridgeHarness();
    openSessionA();
    const service = useTableAdminService();
    const admin = useTableAdminStore();
    const ui = useUiStore();
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "订单";

    const pending = service.createTable();
    await Promise.resolve();
    const request = harness.posted.find((item) => item.type === "tableAdmin.createRequested")!;
    applySession(workspaceB, 2);
    harness.fail(request.requestId, "host rejected the create");
    await pending;
    for (let i = 0; i < 8; i += 1) await Promise.resolve();

    expect(admin.phase).toBe("submitting");
    expect(admin.error).toBeNull();
    expect(ui.createModalOpen).toBe(true);
  });

  it("retires a delete continuation whose reply arrives after the session rotated", async () => {
    const harness = sessionBridgeHarness();
    openSessionA();
    const service = useTableAdminService();
    const admin = useTableAdminStore();
    const ui = useUiStore();
    useWorkspaceStore().setCollections(
      [{ collection: "tbl_orders", metadata: {} }],
      { tbl_orders: "订单" },
    );
    ui.openDelete("tbl_orders");

    const pending = service.deleteTable("tbl_orders");
    await Promise.resolve();
    const request = harness.posted.find((item) => item.type === "tableAdmin.deleteRequested")!;
    applySession(workspaceB, 2);
    harness.reply(request.requestId, {
      tables: [],
      displayNames: {},
      deletedTableId: "tbl_orders",
    });
    await pending;
    for (let i = 0; i < 8; i += 1) await Promise.resolve();

    expect(useWorkspaceStore().collections.map((item) => item.collection)).toEqual(["tbl_orders"]);
    expect(admin.phase).toBe("deleting");
    expect(ui.deleteModalOpen).toBe(true);
  });

  it("keeps the normal create flow while the session stays on one workspace and epoch", async () => {
    const harness = sessionBridgeHarness();
    openSessionA();
    const created = vi.fn();
    const service = useTableAdminService();
    service.init((tableId) => { created(tableId); });
    const admin = useTableAdminStore();
    const ui = useUiStore();
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "订单";

    const pending = service.createTable();
    await Promise.resolve();
    const request = harness.posted.find((item) => item.type === "tableAdmin.createRequested")!;
    harness.reply(request.requestId, {
      tables: ["tbl_new"],
      displayNames: { tbl_new: "订单" },
      createdTableId: "tbl_new",
    });
    await pending;

    expect(admin.phase).toBe("idle");
    expect(ui.createModalOpen).toBe(false);
    expect(created).toHaveBeenCalledWith("tbl_new");
    expect(useWorkspaceStore().collections.map((item) => item.collection)).toEqual(["tbl_new"]);
  });
});

describe("tableAdminService catalog convergence (#509)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });
  afterEach(() => setHostBridgeForTesting(null));

  it("projects the correlated create response into the shared workspace catalog with views intact", async () => {
    const harness = bridgeHarness();
    harness.request.mockResolvedValueOnce({
      tables: ["tbl_existing", "tbl_created"],
      views: ["view_recent"],
      displayNames: { tbl_existing: "订单", tbl_created: "新表", view_recent: "近期订单" },
      capabilityHashes: { tbl_created: "cap-table", view_recent: "cap-view" },
      createdTableId: "tbl_created",
    });
    setHostBridgeForTesting(harness.bridge);
    const service = useTableAdminService();
    service.init();
    const admin = useTableAdminStore();
    const workspace = useWorkspaceStore();
    workspace.setCollections([{ collection: "tbl_existing", metadata: {} }], { tbl_existing: "订单" });
    admin.openCreate();
    admin.form.name = "新表";

    await service.createTable();

    expect(workspace.collections).toEqual([
      { collection: "tbl_existing", metadata: {} },
      { collection: "tbl_created", metadata: { capabilityHash: "cap-table" } },
      { collection: "view_recent", metadata: { kind: "view", capabilityHash: "cap-view" } },
    ]);
    expect(workspace.displayNames).toEqual({
      tbl_existing: "订单",
      tbl_created: "新表",
      view_recent: "近期订单",
    });
  });

  it("projects the correlated delete response into the shared workspace catalog", async () => {
    const harness = bridgeHarness();
    harness.request.mockResolvedValueOnce({
      tables: ["tbl_remaining"],
      views: [],
      displayNames: { tbl_remaining: "剩余" },
      deletedTableId: "tbl_orders",
    });
    setHostBridgeForTesting(harness.bridge);
    const service = useTableAdminService();
    const workspace = useWorkspaceStore();
    workspace.setCollections(
      [{ collection: "tbl_orders" }, { collection: "tbl_remaining" }],
      { tbl_orders: "订单", tbl_remaining: "剩余" },
    );

    await service.deleteTable("tbl_orders");

    expect(workspace.collections.map((item) => item.collection)).toEqual(["tbl_remaining"]);
    expect(workspace.displayNames).toEqual({ tbl_remaining: "剩余" });
  });

  it("keeps the response-applied catalog reference when the duplicate broadcast replays identical content", async () => {
    const harness = bridgeHarness();
    const catalog = {
      tables: ["tbl_opaque", "tbl_created"],
      views: ["view_recent"],
      displayNames: { tbl_opaque: "订单", tbl_created: "新表", view_recent: "近期订单" },
      capabilityHashes: { view_recent: "cap-view" },
    };
    harness.request.mockResolvedValueOnce({ ...catalog, createdTableId: "tbl_created" });
    setHostBridgeForTesting(harness.bridge);
    const opened: string[] = [];
    useWorkspaceService().init();
    const service = useTableAdminService();
    service.init((tableId) => { opened.push(tableId); });
    const admin = useTableAdminStore();
    const workspace = useWorkspaceStore();
    admin.openCreate();
    admin.form.name = "新表";

    await service.createTable();
    const afterResponse = workspace.collections;
    const namesAfterResponse = workspace.displayNames;

    harness.emit("database.collectionsChanged", catalog);

    expect(workspace.collections).toBe(afterResponse);
    expect(workspace.displayNames).toBe(namesAfterResponse);
    expect(opened).toEqual(["tbl_created"]);
  });

  it("holds a pending create through a broadcast-first interleave and settles exactly once on the response", async () => {
    const harness = bridgeHarness();
    const response = deferred<{
      tables: string[];
      displayNames: Record<string, string>;
      createdTableId: string;
    }>();
    harness.request.mockImplementationOnce(() => response.promise);
    setHostBridgeForTesting(harness.bridge);
    useWorkspaceService().init();
    const opened: string[] = [];
    const service = useTableAdminService();
    service.init((tableId) => { opened.push(tableId); });
    const admin = useTableAdminStore();
    const ui = useUiStore();
    const workspace = useWorkspaceStore();
    admin.openCreate();
    ui.openCreate();
    admin.form.name = "新表";

    const pending = service.createTable();
    await Promise.resolve();
    harness.emit("database.collectionsChanged", {
      tables: ["tbl_imported"],
      displayNames: { tbl_imported: "导入" },
    });

    expect(admin.phase).toBe("submitting");
    expect(ui.createModalOpen).toBe(true);
    expect(opened).toEqual([]);

    response.resolve({
      tables: ["tbl_imported", "tbl_created"],
      displayNames: { tbl_imported: "导入", tbl_created: "新表" },
      createdTableId: "tbl_created",
    });
    await pending;

    expect(admin.phase).toBe("idle");
    expect(ui.createModalOpen).toBe(false);
    expect(opened).toEqual(["tbl_created"]);
    expect(workspace.collections.map((item) => item.collection)).toEqual(["tbl_imported", "tbl_created"]);
  });
});
