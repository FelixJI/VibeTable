import { describe, expect, it, vi, beforeEach, afterEach, type Mock } from "vitest";
import { createPinia, setActivePinia } from "pinia";

import { BridgeOperationError, BridgeRequestNotSentError, createHostBridge } from "./hostBridge";
import { AppSettingsProtocolError } from "@/contracts/appPreferencesContracts";
import { parseGridStateJson } from "@/contracts/gridStateJson";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { useTableStore } from "@/stores/tableStore";
import { recordFileSource } from "@/content/recordFileSource";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import { useHeaderFilterValuesService } from "@/services/headerFilterValues";
import type {
  BridgeMessage,
  DatabaseOpenedPayload,
  InsertRowResult,
  LookupQueryParams,
  LookupQueryResult,
  LookupValuePageParams,
  RealtimeRecoverySnapshot,
  TablePage,
  UpdateCellResult,
} from "@/contracts";
import type { WorkspaceV2RequestPayload } from "@/contracts/workspaceV2Bridge";

/**
 * Minimal shape of `window.chrome.webview` used by HostBridge. Only the
 * members the bridge touches are surfaced; the real WebView2 object exposes
 * more, but the bridge is intentionally narrow.
 */
interface WebViewShim {
  postMessage: (msg: unknown) => void;
  addEventListener: (
    type: string,
    listener: (ev: { readonly data: unknown }) => void,
  ) => void;
  removeEventListener: (
    type: string,
    listener: (ev: { readonly data: unknown }) => void,
  ) => void;
}

/** Builds a fresh webview shim with a `postMessage` spy and a real listener list. */
function makeWebview(): WebViewShim & {
  postMessage: Mock;
  listeners: Array<(ev: { readonly data: unknown }) => void>;
  emit: (data: unknown) => void;
} {
  const listeners: Array<(ev: { readonly data: unknown }) => void> = [];
  return {
    listeners,
    postMessage: vi.fn((_msg: unknown) => undefined) as Mock,
    addEventListener: (_type, listener) => {
      listeners.push(listener);
    },
    removeEventListener: (_type, listener) => {
      const i = listeners.indexOf(listener);
      if (i >= 0) listeners.splice(i, 1);
    },
    emit: (data: unknown) => {
      for (const l of listeners) l({ data });
    },
  };
}

function queryPayload(table: string, limit: number) {
  return {
    table,
    query: { keyword: "", filters: [], sorts: [], offset: 0, limit },
  };
}

/** Minimal readonly `lookup.query` payload matching the closed contract. */
function lookupQueryPayload(): LookupQueryParams {
  return {
    contract: "vibetable.lookup-query.v1",
    collection: "orders",
    fieldRefs: ["customer_id"],
    query: { filters: [], sorts: [], groups: [], offset: 0, limit: 200 },
    requestGeneration: 1,
    schemaRevision: "schema-rev-1",
    permissionRevision: "permission-rev-1",
    lookupRevision: "lookup-rev-1",
  };
}

function lookupValuePagePayload(): LookupValuePageParams {
  return {
    collection: "orders", fieldRef: "customer_name", sourceRecordId: "order-1",
    offset: 0, limit: 20,
    schemaRevision: "schema-rev-1", permissionRevision: "permission-rev-1",
    lookupRevision: "lookup-rev-1",
  };
}

/** Opens an active workspace session (epoch 7) so scoped envelopes attach. */
function openWorkspaceSessionFixture(
  session: ReturnType<typeof useWorkspaceSessionStore>,
): void {
  session.configureCapabilities(["workspace.session.v2"]);
  session.setWorkspaces([{
    contractVersion: "2.0",
    workspaceId: "11111111-1111-4111-8111-111111111111",
    displayName: "E2E",
    selectedRoot: "D:\\E2E",
    activityRoot: null,
    storageKind: "fixed",
    coordinationStrength: "strong",
    lastOpenedAt: null,
    lastKnownHealth: "healthy",
    lastSnapshotAt: null,
    lastSyncAt: null,
    pendingSync: false,
  }]);
  session.applySession({
    contractVersion: "2.0",
    workspaceId: "11111111-1111-4111-8111-111111111111",
    sessionEpoch: 7,
    state: "openedWritable",
    openMode: "writable",
    writable: true,
    provisional: false,
    phase: "idle",
    errorCode: null,
  });
}

describe("HostBridge", () => {
  let webview: ReturnType<typeof makeWebview>;

  beforeEach(() => {
    setActivePinia(createPinia());
    webview = makeWebview();
  });

  afterEach(() => {
    setHostBridgeForTesting(null);
    vi.useRealTimers();
  });

  it.each(["string", "object"] as const)(
    "routes query.view from the real value service through both allowlists and a %s host reply",
    async (encoding) => {
      openWorkspaceSessionFixture(useWorkspaceSessionStore());
      const diagnostic = vi.fn();
      const bridge = createHostBridge({webview, generateRequestId:()=>"header-values", onDiagnostic:diagnostic});
      bridge.start();
      setHostBridgeForTesting(bridge);
      try {
        const result = useHeaderFilterValuesService().loadFieldValues("tbl_projects", "project_name", 0);
        void result.catch(() => undefined); // Cleanup may retire a pending request after a wire assertion fails.
        expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
          type:"query.view",requestId:"header-values",
          payload:{tableId:"tbl_projects",view:{query:{limit:1,offset:0},groups:[{field:"project_name",direction:"asc",bucket:"value"}],groupOffset:0,groupLimit:100}},
          scope:expect.objectContaining({workspaceId:"11111111-1111-4111-8111-111111111111",sessionEpoch:7}),
        }));
        const reply = {type:"query.view",requestId:"header-values",payload:{
          page:{rows:[],snapshot:{table:"tbl_projects"}},
          groupRows:[{key:["上海项目"],count:1,summaries:[]},{key:[null],count:2,summaries:[]}],
          groupOffset:0,hasMoreGroups:false,
        }};
        webview.emit(encoding==="string"?JSON.stringify(reply):reply);
        await expect(result).resolves.toEqual({
          options:[{key:"s:上海项目",label:"上海项目",rawValue:"上海项目",count:1},{key:"null",label:"（空白）",rawValue:null,count:2}],
          hasMore:false,nextOffset:2,snapshotTable:"tbl_projects",
        });
        expect(diagnostic).not.toHaveBeenCalled();
      } finally { bridge.stop(); }
    },
  );

  it("round-trips native clipboard text through the closed bridge", async () => {
    const bridge = createHostBridge({ webview, generateRequestId: () => "clipboard-read" });
    bridge.start();
    const result = bridge.request("clipboard.readText", {});
    webview.emit({ type: "clipboard.readText", requestId: "clipboard-read", payload: { text: "中文\t😀" } });
    await expect(result).resolves.toEqual({ text: "中文\t😀" });
    bridge.stop();
  });

  it("a sent handle remains sent when the correlated request later times out", async () => {
    vi.useFakeTimers(); const bridge = createHostBridge({ webview, timeoutMs: 100 }); bridge.start();
    const handle = bridge.requestWithHandle("table.updateCellRequested", {
      table: "u", rowKey: 1, column: "name", oldValue: "old", newValue: "new", expectedDigest: null, schemaRevision: "sr",
    });
    expect(handle.sent).toBe(true); const failure = handle.promise.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100); expect(await failure).toMatchObject({ name: "BridgeTimeoutError" });
    expect(handle.sent).toBe(true); bridge.stop();
  });

  it("identifies synchronous transport rejection as not sent and retires its response id", async () => {
    vi.useFakeTimers();
    const diagnostics = vi.fn();
    const bridge = createHostBridge({ webview, generateRequestId: () => "not-sent", onDiagnostic: diagnostics });
    const callback = vi.fn();
    bridge.start(); bridge.on("table.editCommitted", callback);
    const cause = new Error("transport unavailable");
    webview.postMessage.mockImplementationOnce(() => { throw cause; });
    const handle = bridge.requestWithHandle("table.updateCellRequested", {
      table: "u", rowKey: 1, column: "name", oldValue: "old", newValue: "new", expectedDigest: null, schemaRevision: "sr",
    });
    expect(handle.sent).toBe(false);
    const failure = await handle.promise.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BridgeRequestNotSentError);
    expect(failure).toMatchObject({ requestId: "not-sent", messageType: "table.updateCellRequested", cause });
    expect(vi.getTimerCount()).toBe(0);
    webview.emit({ type: "table.editCommitted", requestId: "not-sent", payload: {} });
    expect(callback).not.toHaveBeenCalled();
    expect(diagnostics).toHaveBeenCalledWith(expect.objectContaining({ kind: "orphaned-response" }));
    bridge.stop();
  });

  it("rejects clipboard writes by full UTF-8 envelope size before posting", async () => {
    const bridge = createHostBridge({ webview, generateRequestId: () => "x".repeat(1024) });
    bridge.start();
    const text = "中".repeat(Math.floor((4 * 1024 * 1024 - 512) / 3));
    await expect(bridge.request("clipboard.writeText", { text })).rejects.toMatchObject({ reason: "tooLarge" });
    expect(webview.postMessage).not.toHaveBeenCalled();
    bridge.stop();
  });

  for (const retirementTrigger of ["closeSession", "beginClose", "epochRotate"] as const) {
    it(`settles scoped controller requests on ${retirementTrigger} retirement without waiting for timeout`, async () => {
      vi.useFakeTimers();
      const session = useWorkspaceSessionStore();
      openWorkspaceSessionFixture(session);
      const bridge = createHostBridge({ webview, timeoutMs: 1000 });
      bridge.start();
      const retired = vi.fn();
      window.addEventListener("vibetable:bridge-request-retired", retired);
      const pluginProjectKey = "local:1111111111114111811111111111111";
      const requests = [
        bridge.request("clipboard.readText", {}),
        bridge.request("clipboard.writeText", { text: "copied" }),
        bridge.request("legacyLayout.reportRequested", {}),
        bridge.request("legacyLayout.exportRequested", {}),
        bridge.request("document.transferRequested", { action: "export", handles: ["a"] }),
        bridge.request("document.diffRequested", {
          entryHandle: "entry-1", operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          historicalRevisionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          expectedEffectiveRevisionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        }),
        bridge.request("settings.readWorkCalendar", {}),
        bridge.request("gridState.get", { table: "orders" }),
        bridge.request("lookup.query", lookupQueryPayload()),
        bridge.request("lookup.valuePage", lookupValuePagePayload()),
        bridge.request("plugin.catalog.list", { projectKey: pluginProjectKey }),
        bridge.request("plugin.audit.list", { projectKey: pluginProjectKey, pluginId: "com.acme.clean" }),
        bridge.request("plugin.audit.page", { projectKey: pluginProjectKey, pluginId: "com.acme.clean", cursor: null }),
        bridge.request("plugin.cleanup.listPending", { projectKey: pluginProjectKey }),
      ].map(promise => promise.catch(error => error));
      if (retirementTrigger === "closeSession") {
        session.closeSession();
      } else if (retirementTrigger === "beginClose") {
        expect(session.beginClose()).toBe(true);
      } else {
        session.applySession({
          contractVersion: "2.0",
          workspaceId: "11111111-1111-4111-8111-111111111111",
          sessionEpoch: 8,
          state: "openedWritable",
          openMode: "writable",
          writable: true,
          provisional: false,
          phase: "idle",
          errorCode: null,
        });
      }
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(0);
      for (const result of await Promise.all(requests)) expect(result).toMatchObject({ name: "AbortError" });
      expect(retired).toHaveBeenCalledTimes(14);
      const lookupEnvelope = webview.postMessage.mock.calls
        .map(call => call[0] as BridgeMessage)
        .find(message => message.type === "lookup.query");
      expect(lookupEnvelope?.requestId).toEqual(expect.any(String));
      expect(retired).toHaveBeenCalledWith(expect.objectContaining({
        detail: {
          requestId: lookupEnvelope!.requestId,
          requestType: "lookup.query",
          workspaceId: "11111111-1111-4111-8111-111111111111",
          sessionEpoch: 7,
        },
      }));
      const catalogEnvelope = webview.postMessage.mock.calls
        .map(call => call[0] as BridgeMessage)
        .find(message => message.type === "plugin.catalog.list");
      expect(catalogEnvelope?.requestId).toEqual(expect.any(String));
      expect(retired).toHaveBeenCalledWith(expect.objectContaining({
        detail: {
          requestId: catalogEnvelope!.requestId,
          requestType: "plugin.catalog.list",
          workspaceId: "11111111-1111-4111-8111-111111111111",
          sessionEpoch: 7,
        },
      }));
      await vi.advanceTimersByTimeAsync(1001);
      window.removeEventListener("vibetable:bridge-request-retired", retired);
      bridge.stop();
    });
  }

  for (const state of ["closing", "switching", "closed"] as const) {
    it(`does not post new scoped controller requests while the workspace is ${state}`, async () => {
      vi.useFakeTimers();
      const session = useWorkspaceSessionStore();
      openWorkspaceSessionFixture(session);
      const bridge = createHostBridge({ webview, timeoutMs: 1000 });
      bridge.start();
      if (state === "closing") expect(session.beginClose()).toBe(true);
      else if (state === "switching") expect(session.beginSwitch("workspace-b")).toBe(true);
      else session.closeSession();
      const pluginProjectKey = "local:1111111111114111811111111111111";
      const requests = [
        bridge.request("lookup.query", lookupQueryPayload()),
        bridge.request("lookup.valuePage", lookupValuePagePayload()),
        bridge.request("clipboard.readText", {}),
        bridge.request("clipboard.writeText", { text: "copied" }),
        bridge.request("legacyLayout.reportRequested", {}),
        bridge.request("settings.readWorkCalendar", {}),
        bridge.request("gridState.get", { table: "orders" }),
        bridge.request("plugin.catalog.list", { projectKey: pluginProjectKey }),
        bridge.request("plugin.audit.list", { projectKey: pluginProjectKey, pluginId: "com.acme.clean" }),
        bridge.request("plugin.audit.page", { projectKey: pluginProjectKey, pluginId: "com.acme.clean", cursor: null }),
        bridge.request("plugin.cleanup.listPending", { projectKey: pluginProjectKey }),
      ].map(promise => promise.catch(error => error));
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1001);
      const results = await Promise.all(requests);
      bridge.stop();
      expect(webview.postMessage).not.toHaveBeenCalled();
      for (const result of results) expect(result).toMatchObject({ name: "AbortError" });
    });
  }

  for (const [type, payload] of [
    ["gridState.get", { table: "orders" }],
    ["lookup.query", lookupQueryPayload()],
    ["lookup.valuePage", lookupValuePagePayload()],
  ] as const) {
    it(`resumes ${type} when a failed close restores the session`, async () => {
      const session = useWorkspaceSessionStore();
      openWorkspaceSessionFixture(session);
      const bridge = createHostBridge({ webview });
      bridge.start();
      expect(session.beginClose()).toBe(true);
      await expect(bridge.request(type, payload)).rejects.toMatchObject({ name: "AbortError" });
      session.failSwitch("close failed");
      const pending = bridge.requestWithHandle(type, payload);
      expect(webview.postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        type, requestId: pending.requestId,
        scope: expect.objectContaining({ sessionEpoch: 7 }),
      }));
      webview.emit({ type, requestId: pending.requestId, payload: { rows: [] } });
      await expect(pending.promise).resolves.toEqual({ rows: [] });
      bridge.stop();
    });

    it(`rejects a current-epoch ${type} operation.failed instead of swallowing it`, async () => {
      openWorkspaceSessionFixture(useWorkspaceSessionStore());
      const bridge = createHostBridge({
        webview,
        timeoutMs: 1000,
        generateRequestId: () => "lookup-current-1",
      });
      bridge.start();
      const pending = bridge.request(type, payload);
      webview.emit({
        type: "operation.failed",
        requestId: "lookup-current-1",
        payload: {
          code: "workspace.session_stale",
          message: "session stale",
          operation: type,
        },
      });
      await expect(pending).rejects.toBeInstanceOf(BridgeOperationError);
      await expect(pending).rejects.toMatchObject({
        code: "workspace.session_stale",
        operation: type,
      });
      bridge.stop();
    });
  }

  for (const retirementTrigger of ["beginSwitch", "epochRotate"] as const) {
    it(`retires scoped product data requests on ${retirementTrigger} instead of waiting for their timeout`, async () => {
      vi.useFakeTimers();
      const session = useWorkspaceSessionStore();
      openWorkspaceSessionFixture(session);
      let counter = 0;
      const bridge = createHostBridge({
        webview,
        timeoutMs: 10_000,
        generateRequestId: () => `scoped-product-${++counter}`,
      });
      bridge.start();
      const retired = vi.fn();
      window.addEventListener("vibetable:bridge-request-retired", retired);
      const requests = [
        bridge.request("document.recordSelectionVersionRequested", { tableId: "tbl_orders", filters: [], keyword: "" }),
        bridge.request("document.unlinkedRecordsRequested", {
          recordScope: { tableId: "tbl_orders", filters: [], keyword: "" }, offset: 0, limit: 50, labelFields: [],
        }),
        bridge.request("document.recordPinsRequested", {
          recordScope: { tableId: "tbl_orders", filters: [], keyword: "" }, offset: 0, limit: 50, labelFields: [],
        }),
        bridge.request("query.page", { tableId: "tbl_orders", query: { offset: 0, limit: 100 } }),
        bridge.request("mutation.apply", { tableId: "tbl_orders", operations: [] }),
        bridge.request("file.list", {
          tableId: "tbl_files", recordId: "row-1", fieldId: "tbl_files.attachments",
        }),
        bridge.request("schema.describe", {
          collection: "orders",
          requestGeneration: 1,
          accepts: ["vibetable.relation-capabilities.v1", "vibetable.lookup-query.v1"],
        }),
      ].map(promise => promise.catch(error => error));
      for (const call of webview.postMessage.mock.calls) {
        expect((call[0] as BridgeMessage).scope).toMatchObject({ sessionEpoch: 7 });
      }
      if (retirementTrigger === "beginSwitch") {
        expect(session.beginSwitch("workspace-b")).toBe(true);
      } else {
        session.applySession({
          contractVersion: "2.0",
          workspaceId: "11111111-1111-4111-8111-111111111111",
          sessionEpoch: 8,
          state: "openedWritable",
          openMode: "writable",
          writable: true,
          provisional: false,
          phase: "idle",
          errorCode: null,
        });
      }
      await Promise.resolve();
      // Regression: the host drops stale-epoch replies after drain, so these
      // used to sit on their 10s wall-clock timers until BridgeTimeoutError.
      expect(vi.getTimerCount()).toBe(0);
      const results = await Promise.all(requests);
      for (const result of results) {
        expect(result).toMatchObject({ name: "AbortError" });
        expect(result).not.toBeInstanceOf(BridgeOperationError);
      }
      expect(retired).toHaveBeenCalledTimes(requests.length);
      if (retirementTrigger === "beginSwitch") {
        await expect(bridge.request("mutation.apply", {
          tableId: "tbl_orders", operations: [],
        })).rejects.toMatchObject({ name: "AbortError" });
        expect(webview.postMessage).toHaveBeenCalledTimes(requests.length);
      }
      window.removeEventListener("vibetable:bridge-request-retired", retired);
      bridge.stop();
    });
  }

  it("settles a drained scoped mutation as an unknown-outcome abort and keeps its late host reply orphaned", async () => {
    vi.useFakeTimers();
    const session = useWorkspaceSessionStore();
    openWorkspaceSessionFixture(session);
    const bridge = createHostBridge({
      webview,
      timeoutMs: 10_000,
      generateRequestId: () => "scoped-mutation-1",
    });
    bridge.start();
    const handle = bridge.requestWithHandle("mutation.apply", {
      tableId: "tbl_orders",
      operations: [],
    });
    expect(session.beginSwitch("workspace-b")).toBe(true);
    const settled = handle.promise.catch(error => error);
    // The abort reports an UNKNOWN write outcome (commit-unknown); the host
    // may still commit the drained change, so this must never read as a
    // definite failure such as BridgeOperationError.
    await expect(settled).resolves.toMatchObject({ name: "AbortError" });
    // Late host settlements stay orphaned and cannot flip the retired promise
    // into a definite success or failure.
    webview.emit({
      type: "mutation.apply",
      requestId: handle.requestId,
      payload: { status: "applied" },
    });
    webview.emit({
      type: "operation.failed",
      requestId: handle.requestId,
      payload: { message: "stale session", code: "workspace.session_stale" },
    });
    await expect(settled).resolves.toMatchObject({ name: "AbortError" });
    bridge.stop();
  });

  it.each([
    ["tableAdmin.createRequested", { displayName: "Orders" }],
    ["tableAdmin.createFromDocumentsRequested", { displayName: "Orders", documentSource: {
      language: "en-US", items: [{ documentId: "document", expectedRevisionId: "revision", expectedPath: "001.txt", versionLabel: "V1" }],
    } }],
    ["tableAdmin.duplicateRequested", { collection: "tbl_source", displayName: "Orders copy" }],
    ["tableAdmin.deleteRequested", { collection: "tbl_orders" }],
  ] as const)(
    "keeps %s on its host-owned schema lifecycle terminal state across a transition",
    async (type, payload) => {
      vi.useFakeTimers();
      const session = useWorkspaceSessionStore();
      openWorkspaceSessionFixture(session);
      const bridge = createHostBridge({
        webview,
        timeoutMs: 1_000,
        generateRequestId: () => `schema-lifecycle-${type}`,
      });
      bridge.start();
      const retired = vi.fn();
      window.addEventListener("vibetable:bridge-request-retired", retired);
      const pending = bridge.request(type, payload);
      // The request IS scoped, yet its epoch-changing host work must finish
      // with the host terminal state — never a local retirement.
      expect((webview.postMessage.mock.calls[0]![0] as BridgeMessage).scope)
        .toMatchObject({
          workspaceId: "11111111-1111-4111-8111-111111111111",
          sessionEpoch: 7,
        });
      expect(session.beginSwitch("workspace-b")).toBe(true);
      let settled = false;
      void pending.then(
        () => { settled = true; },
        () => { settled = true; },
      );
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(settled).toBe(false);
      expect(retired).not.toHaveBeenCalled();
      webview.emit({
        type: "database.collectionsChanged",
        requestId: `schema-lifecycle-${type}`,
        payload: {},
      });
      await expect(pending).resolves.toEqual({});
      window.removeEventListener("vibetable:bridge-request-retired", retired);
      bridge.stop();
    },
  );

  it("does not retire the pending workspace.switch lifecycle while its own transition is in flight", async () => {
    vi.useFakeTimers();
    const session = useWorkspaceSessionStore();
    openWorkspaceSessionFixture(session);
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1_000,
      generateRequestId: () => "switch-lifecycle-1",
    });
    bridge.start();
    const pending = bridge.request("workspace.v2.request", {
      method: "workspace.switch",
      params: { targetWorkspaceId: "22222222-2222-4222-8222-222222222222", openMode: "writable" },
      wire: {
        scope: "workspace",
        workspaceId: "11111111-1111-4111-8111-111111111111",
        sessionEpoch: 7,
        operationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        sequence: 5,
      },
    });
    // Lifecycle envelopes carry their scope on `wire`, never on `env.scope`,
    // so the transition they drive cannot retire the request that owns it.
    expect((webview.postMessage.mock.calls[0]![0] as BridgeMessage).scope).toBeUndefined();
    expect(session.beginSwitch("22222222-2222-4222-8222-222222222222")).toBe(true);
    let settled = false;
    void pending.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(settled).toBe(false);
    const reply = {
      method: "workspace.switch",
      wire: null,
      ok: true,
      result: { session: null },
      error: null,
    };
    webview.emit({
      type: "workspace.v2.response",
      requestId: "switch-lifecycle-1",
      payload: reply,
    });
    await expect(pending).resolves.toEqual(reply);
    bridge.stop();
  });

  it.each(["update.check", "appPreferences.get"] as const)("keeps global %s pending while scoped workspace requests retire", async (type) => {
    const session = useWorkspaceSessionStore();
    openWorkspaceSessionFixture(session);
    let counter = 0;
    const bridge = createHostBridge({ webview, generateRequestId: () => `global-${++counter}` });
    bridge.start();
    const update = type === "update.check"
      ? bridge.request("update.check", {})
      : bridge.request("appPreferences.get", {});
    expect((webview.postMessage.mock.calls[0]![0] as BridgeMessage).scope)
      .toMatchObject({ sessionEpoch: 7 });
    const scoped = bridge.requestWithHandle("lookup.query", lookupQueryPayload());
    expect(session.beginSwitch("workspace-b")).toBe(true);
    await expect(scoped.promise).rejects.toMatchObject({ name: "AbortError" });
    const globalReply = type === "update.check"
      ? { updateAvailable: false }
      : {
          minimizeToTrayOnClose: false,
          startWithWindows: false,          portableMode: false,
          updateProxy: "direct",
          customUpdateProxyUrl: "",
          theme: null,
          effectiveTheme: "light",
          highContrast: false,
        };
    webview.emit({ type, requestId: "global-1", payload: globalReply });
    await expect(update).resolves.toEqual(globalReply);
    bridge.stop();
  });

  it("does not fan out a late database projection while its workspace is switching", () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    session.activeWorkspaceId = "workspace-a";
    session.sessionEpoch = 2;
    session.sessionState = "openedWritable";
    const bridge = createHostBridge({ webview });
    bridge.start();
    const opened = vi.fn();
    bridge.on("database.opened", opened);
    expect(session.beginSwitch("workspace-b")).toBe(true);
    webview.emit({ type: "database.opened", payload: { tables: [], views: [] } });
    expect(opened).not.toHaveBeenCalled();
    session.sessionState = "openedWritable";
    session.sessionPhase = "idle";
    webview.emit({ type: "database.opened", payload: { tables: ["current"], views: [] } });
    expect(opened).toHaveBeenCalledExactlyOnceWith({ tables: ["current"], views: [] });
    bridge.stop();
  });

  it("posts a request envelope with a unique requestId and resolves on the matching response", async () => {
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      // Deterministic IDs so the test can assert and synthesize the reply.
      generateRequestId: () => "req-1",
    });
    bridge.start();

    const payload = queryPayload("contracts", 50);
    const pending = bridge.request("table.queryRequested", payload);

    // Outbound envelope shape.
    expect(webview.postMessage).toHaveBeenCalledTimes(1);
    const posted = webview.postMessage.mock.calls[0]![0] as BridgeMessage;
    expect(posted.type).toBe("table.queryRequested");
    expect(posted.requestId).toBe("req-1");
    expect(posted.payload).toEqual(payload);

    // Resolves ONLY on the matching requestId.
    const page: TablePage = {
      table: "contracts",
      columns: [
        { name: "id", title: "Id", dataType: "integer", editable: false, nullable: false },
      ],
      rows: [{ rowKey: 1, id: 1 }],
      offset: 0,
      limit: 50,
      totalRows: 1,
      mode: "remote",
    };
    webview.emit({ type: "table.pageLoaded", requestId: "req-1", payload: page });

    await expect(pending).resolves.toEqual(page);

    bridge.stop();
  });

  it("resolves a document diff cancellation from the serialized Host response", async () => {
    const diagnostic = vi.fn();
    const bridge = createHostBridge({
      webview, timeoutMs: 1000, generateRequestId: () => "diff-cancel",
      onDiagnostic: diagnostic,
    });
    bridge.start();
    const pending = bridge.request("document.diffCancelRequested", {
      entryHandle: "entry-1", operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    const payload = { entryHandle: "entry-1", cancelled: true };
    webview.emit(JSON.stringify({
      type: "document.diffCancelCompleted", requestId: "diff-cancel", payload,
    }));
    try {
      await expect(pending).resolves.toEqual(payload);
      expect(diagnostic).not.toHaveBeenCalled();
    } finally {
      bridge.stop();
    }
  });
  it("fans out appearance.changed snapshots without a requestId", () => {
    const bridge = createHostBridge({ webview, timeoutMs: 1000 });
    bridge.start();
    const received: unknown[] = [];
    const unsubscribe = bridge.on("appearance.changed", (payload) =>
      received.push(payload));

    webview.emit(JSON.stringify({
      type: "appearance.changed",
      payload: { preference: null, effective: "dark", highContrast: false },
    }));

    expect(received).toEqual([
      { preference: null, effective: "dark", highContrast: false },
    ]);
    unsubscribe();
    bridge.stop();
  });

  it("round-trips the closed application preferences RPC types", async () => {
    const ids = ["preferences-get", "preferences-update"];
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => ids.shift()!,
    });
    bridge.start();

    const get = bridge.request("appPreferences.get", {});
    expect(webview.postMessage).toHaveBeenLastCalledWith({
      type: "appPreferences.get",
      requestId: "preferences-get",
      payload: {},
    });
    webview.emit({
      type: "appPreferences.get",
      requestId: "preferences-get",
      payload: {
        minimizeToTrayOnClose: false,
        startWithWindows: false,        portableMode: false,
        updateProxy: "direct",
        customUpdateProxyUrl: "",
        theme: null,
        effectiveTheme: "light",
        highContrast: false,
      },
    });
    await expect(get).resolves.toEqual({
      minimizeToTrayOnClose: false,
      startWithWindows: false,      portableMode: false,
      updateProxy: "direct",
      customUpdateProxyUrl: "",
      theme: null,
      effectiveTheme: "light",
      highContrast: false,
    });

    const update = bridge.request("appPreferences.update", {
      minimizeToTrayOnClose: true,
    });
    expect(webview.postMessage).toHaveBeenLastCalledWith({
      type: "appPreferences.update",
      requestId: "preferences-update",
      payload: { minimizeToTrayOnClose: true },
    });
    webview.emit({
      type: "appPreferences.update",
      requestId: "preferences-update",
      payload: {
        minimizeToTrayOnClose: true,
        startWithWindows: false,        portableMode: false,
        updateProxy: "direct",
        customUpdateProxyUrl: "",
        theme: null,
        effectiveTheme: "light",
        highContrast: false,
      },
    });
    await expect(update).resolves.toEqual({
      minimizeToTrayOnClose: true,
      startWithWindows: false,      portableMode: false,
      updateProxy: "direct",
      customUpdateProxyUrl: "",
      theme: null,
      effectiveTheme: "light",
      highContrast: false,
    });

    bridge.stop();
  });

  it("rejects a malformed settings success as a protocol error with an unknown outcome", async () => {
    const diagnostics: unknown[] = [];
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "malformed-update",
      onDiagnostic: (d) => diagnostics.push(d),
    });
    bridge.start();

    const update = bridge.request("appPreferences.update", { theme: "dark" });
    // Malformed success: theme is missing entirely (present-null is legal,
    // absent is not).
    webview.emit({
      type: "appPreferences.update",
      requestId: "malformed-update",
      payload: {
        minimizeToTrayOnClose: false,
        startWithWindows: false,        portableMode: false,
        updateProxy: "direct",
        customUpdateProxyUrl: "",
        effectiveTheme: "dark",
        highContrast: false,
      },
    });

    const error = await update.then(
      () => { throw new Error("must not resolve"); },
      (e) => e,
    );
    expect(error).toBeInstanceOf(AppSettingsProtocolError);
    expect(error.messageType).toBe("appPreferences.update");
    expect(error.requestId).toBe("malformed-update");
    // The failure must never be read as "the update was not committed".
    expect(error.message).toContain("outcome is unknown");
    expect(error.message).not.toMatch(/not committed|rolled back/i);
    // A late operation.failed for the settled request stays an orphan.
    webview.emit({
      type: "operation.failed",
      requestId: "malformed-update",
      payload: { message: "late failure", code: "LATE" },
    });
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ kind: "orphaned-response" }),
    );
    bridge.stop();
  });

  it("drops malformed appearance.changed pushes without fanning out", () => {
    const diagnostics: unknown[] = [];
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      onDiagnostic: (d) => diagnostics.push(d),
    });
    bridge.start();
    const received: unknown[] = [];
    const unsubscribe = bridge.on("appearance.changed", (payload) =>
      received.push(payload));

    webview.emit(JSON.stringify({
      type: "appearance.changed",
      payload: { preference: null, highContrast: false },
    }));
    expect(received).toEqual([]);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({ kind: "malformed", type: "appearance.changed" }),
    );

    webview.emit(JSON.stringify({
      type: "appearance.changed",
      payload: { preference: "dark", effective: "dark", highContrast: false },
    }));
    expect(received).toEqual([
      { preference: "dark", effective: "dark", highContrast: false },
    ]);
    unsubscribe();
    bridge.stop();
  });

  it("preserves unknown settings-family failure codes on operation.failed", async () => {
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "future-code",
    });
    bridge.start();

    const update = bridge.request("appPreferences.update", { theme: "dark" });
    webview.emit({
      type: "operation.failed",
      requestId: "future-code",
      payload: { message: "future failure shape", code: "APP_PREFERENCES_FUTURE_CODE" },
    });

    const error = await update.then(
      () => { throw new Error("must not resolve"); },
      (e) => e,
    );
    expect(error).toBeInstanceOf(BridgeOperationError);
    expect(error.code).toBe("APP_PREFERENCES_FUTURE_CODE");
    expect(error.message).toContain("future failure shape");
    bridge.stop();
  });

  it("accepts the host's null failure metadata as a legal business failure", async () => {
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "null-metadata",
    });
    bridge.start();

    const update = bridge.request("appPreferences.update", { theme: "dark" });
    // The host serializes unset metadata as null (no WhenWritingNull).
    webview.emit({
      type: "operation.failed",
      requestId: "null-metadata",
      payload: { message: "无法保存桌面应用设置。", code: null, operation: null, operationId: null },
    });

    const error = await update.then(
      () => { throw new Error("must not resolve"); },
      (e) => e,
    );
    expect(error).toBeInstanceOf(BridgeOperationError);
    expect(error.message).toContain("无法保存桌面应用设置。");
    expect(error.code).toBeUndefined();
    bridge.stop();
  });

  it.each([
    ["missing message", { code: "APP_PREFERENCES_BAD_PAYLOAD" }],
    ["null message", { message: null }],
    ["number code", { message: "m", code: 7 }],
    ["object code", { message: "m", code: {} }],
    ["array payload", ["m"]],
    ["null payload", null],
  ])("rejects a malformed settings failure (%s) as a protocol error", async (_label, payload) => {
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "malformed-failure",
    });
    bridge.start();

    const update = bridge.request("appPreferences.update", { theme: "dark" });
    webview.emit({
      type: "operation.failed",
      requestId: "malformed-failure",
      payload,
    });

    const error = await update.then(
      () => { throw new Error("must not resolve"); },
      (e) => e,
    );
    expect(error).toBeInstanceOf(AppSettingsProtocolError);
    expect(error.message).toContain("outcome is unknown");
    bridge.stop();
  });

  it("keeps the generic failure path for other message families", async () => {
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "non-settings",
    });
    bridge.start();

    const check = bridge.request("update.check", {});
    // A payload without a string message degrades to the generic safe
    // failure for non-settings families — unchanged semantics.
    webview.emit({
      type: "operation.failed",
      requestId: "non-settings",
      payload: { code: "UPDATE_CHECK_FAILED" },
    });

    const error = await check.then(
      () => { throw new Error("must not resolve"); },
      (e) => e,
    );
    expect(error).toBeInstanceOf(BridgeOperationError);
    expect(error.message).toContain("host reported operation.failed with no message");
    bridge.stop();
  });

  it("correlates update RPCs and keeps installation beyond the ordinary timeout", async () => {
    vi.useFakeTimers();
    const ids = ["update-check", "update-install"];
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => ids.shift()!,
    });
    bridge.start();

    const check = bridge.request("update.check", {});
    webview.emit({
      type: "update.check",
      requestId: "update-check",
      payload: {
        currentVersion: "1.0.0",
        latestVersion: "1.1.0",
        updateAvailable: true,
        canInstall: true,
        installUnavailableReason: null,
        downloadBytes: 1024,
        releaseUrl: "https://github.com/FelixJI/VibeTable/releases/tag/v1.1.0",
        notesTruncated: false,
        releases: [],
      },
    });
    await expect(check).resolves.toMatchObject({ latestVersion: "1.1.0" });

    const install = bridge.request("update.install", {});
    let settled = false;
    void install.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(settled).toBe(false);
    expect(webview.postMessage).toHaveBeenLastCalledWith({
      type: "update.install",
      requestId: "update-install",
      payload: {},
    });
    webview.emit({
      type: "update.install",
      requestId: "update-install",
      payload: { status: "restarting" },
    });
    await expect(install).resolves.toEqual({ status: "restarting" });

    bridge.stop();
  });

  it("keeps a remote plugin Release inspection pending for the native budget and delivers its late plan", async () => {
    vi.useFakeTimers();
    const bridge = createHostBridge({
      webview,
      timeoutMs: 30_000,
      generateRequestId: () => "plugin-inspect-remote",
    });
    bridge.start();

    const pending = bridge.request("plugin.install.github.inspect", {
      projectKey: "local:default",
      projectRevision: "r2",
      repository: "FelixJI/repo",
    });
    let settled = false;
    void pending.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    // The native host bounds download + inspection at 120 s and always replies;
    // a slow but healthy network must not lose the plan id at the ordinary 30 s.
    await vi.advanceTimersByTimeAsync(100_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(34_999);
    expect(settled).toBe(false);
    webview.emit({
      type: "plugin.install.github.inspect",
      requestId: "plugin-inspect-remote",
      payload: {
        planId: "plan-slow-network",
        projectKey: "local:default",
        projectRevision: "r2",
        sourceType: "package",
        sourceLocation: "host-managed",
        packageHash: "sha256:slow",
        manifest: { pluginId: "weread", version: "1.3.0", apiVersion: "3.0", permissions: [] },
        schemas: {},
      },
    });
    await expect(pending).resolves.toMatchObject({ planId: "plan-slow-network" });

    // Beyond the native budget the renderer still stops waiting on its own.
    const abandoned = bridge.request("plugin.install.github.inspect", {
      projectKey: "local:default",
      projectRevision: "r2",
      repository: "FelixJI/repo",
    });
    void abandoned.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(135_001);
    await expect(abandoned).rejects.toMatchObject({ name: "BridgeTimeoutError" });

    bridge.stop();
  });

  it("allows only the closed workspace v2 request type and correlates its reply", async () => {
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "workspace-v2-1",
    });
    bridge.start();
    const wire = {
      scope: "global" as const,
      operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      sequence: 1,
    };
    const pending = bridge.request("workspace.v2.request", {
      method: "workspace.list",
      params: {},
      wire,
    });
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "workspace.v2.request",
      requestId: "workspace-v2-1",
      wire,
      payload: {
        method: "workspace.list",
        params: {},
        wire,
      },
    });

    const reply = {
      method: "workspace.list",
      wire,
      ok: true,
      result: { workspaces: [] },
      error: null,
    };
    webview.emit({
      type: "workspace.v2.response",
      requestId: "workspace-v2-1",
      payload: reply,
    });
    await expect(pending).resolves.toEqual(reply);
    bridge.stop();
  });
  it("accepts verification after the ordinary timeout, bounds a missing reply and retires on close", async () => {
    vi.useFakeTimers();
    const session = useWorkspaceSessionStore();
    openWorkspaceSessionFixture(session);
    const bridge = createHostBridge({ webview, timeoutMs: 30_000 });
    bridge.start();
    const verify = () => bridge.requestWithHandle("tableAdmin.verifyCreateRequested", {
      createRequestId: "write-1",
    });
    try {
      const { requestId, promise } = verify();
      const settled = vi.fn();
      void promise.then(settled, settled);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(settled).not.toHaveBeenCalled();
      const payload = { tables: ["new"], displayNames: { new: "订单" }, createdTableId: "new" };
      webview.emit({ type: "database.collectionsChanged", requestId, payload });
      await expect(promise).resolves.toEqual(payload);
      const missing = verify().promise.catch(error => error);
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await missing).toMatchObject({ name: "BridgeTimeoutError" });
      const retired = verify().promise.catch(error => error);
      session.closeSession();
      expect(await retired).toMatchObject({ name: "AbortError" });
    } finally { bridge.stop(); }
  });


  it.each([
    ["export", "complete"],
    ["export", "cancel"],
    ["export", "DOCUMENT_EXPORT_OCCUPIED"],
    ["export", "DOCUMENT_EXPORT_INTERRUPTED"],
    ["exportFolders", "complete"],
    ["exportFolders", "DOCUMENT_EXPORT_OCCUPIED"],
    ["exportRevision", "complete"],
  ] as const)(
    "keeps a slow file export pending for its matching host result (%s, %s)", async (action, outcome) => {
      vi.useFakeTimers();
      openWorkspaceSessionFixture(useWorkspaceSessionStore());
      const bridge = createHostBridge({ webview, timeoutMs: 30_000 });
      bridge.start();
      try {
        const { requestId, promise } = bridge.requestWithHandle("document.transferRequested", action === "exportRevision"
          ? { action, entryHandle: "a", documentId: "doc", revisionId: "rev" }
          : { action, handles: ["a", "b"] });
        const settled = vi.fn();
        void promise.then(settled, settled);
        await vi.advanceTimersByTimeAsync(31_000);
        expect(settled).not.toHaveBeenCalled();
        if (outcome === "complete" || outcome === "cancel") {
          const payload = action === "exportRevision"
            ? { action, count: 1, entryHandle: "a", revisionId: "rev", fileName: "sample (V1).json" }
            : { action, count: outcome === "cancel" ? 0 : 2 };
          webview.emit({ type: "document.actionCompleted", requestId, payload });
          await expect(promise).resolves.toEqual(payload);
        } else {
          webview.emit({ type: "operation.failed", requestId, payload: { code: outcome, message: "failed" } });
          await expect(promise).rejects.toMatchObject({ code: outcome });
        }
        expect(settled).toHaveBeenCalledOnce();
      } finally { bridge.stop(); }
    },
  );

  it("keeps a pending fixed-copy picker alive until the workspace retires", async () => {
    vi.useFakeTimers();
    const session = useWorkspaceSessionStore();
    openWorkspaceSessionFixture(session);
    const bridge = createHostBridge({ webview, timeoutMs: 30_000 });
    bridge.start();
    try {
      const pending = bridge.request("document.transferRequested", {
        action: "exportRevisions", version: "set-a", topologyRevision: 9,
        query: { recordScope: { tableId: "orders", keyword: "", filters: [] }, labelFields: [], offset: 0, limit: 50 },
        selections: [{ entryHandle: "a", pin: {
          linkId: "link", recordId: "row", role: "source", title: null, summary: null, documentId: "doc", revisionId: "one",
          versions: {
            relativePath: "a.json",
            pinned: { revisionId: "one", kind: "formal", formalVersion: 1, revisionOrdinal: 1, localSequence: null },
            effective: { revisionId: "two", kind: "formal", formalVersion: 2, revisionOrdinal: 2, localSequence: null },
          },
        } }],
      }).catch(error => error);
      await vi.advanceTimersByTimeAsync(31_000);
      session.closeSession();
      expect(await pending).toMatchObject({ name: "AbortError" });
    } finally { bridge.stop(); }
  });

  it("keeps ordinary clipboard timeouts and settles outstanding exports on stop", async () => {
    vi.useFakeTimers();
    openWorkspaceSessionFixture(useWorkspaceSessionStore());
    const bridge = createHostBridge({ webview, timeoutMs: 30_000 });
    bridge.start();
    try {
      const transfer = (action: "copy" | "export") =>
        bridge.request("document.transferRequested", { action, handles: ["file"] }).catch(error => error);
      const copy = transfer("copy");
      const exporting = transfer("export");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await copy).toMatchObject({ name: "BridgeTimeoutError" });
      bridge.stop();
      expect(await exporting).toMatchObject({ name: "BridgeTimeoutError", message: expect.stringContaining("bridge stopped") });
    } finally { bridge.stop(); }
  });

  it("keeps a native-picker workspace request beyond the ordinary RPC timeout", async () => {
    vi.useFakeTimers();
    const bridge = createHostBridge({
      webview,
      timeoutMs: 30_000,
      generateRequestId: () => "workspace-picker-1",
    });
    bridge.start();
    const wire = {
      scope: "global" as const,
      operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      sequence: 1,
    };

    const pending = bridge.request("workspace.v2.request", {
      method: "workspace.create",
      params: {
        displayName: "自选位置",
        locationPolicy: "other",
        selectedRootGrant: "host-picker://workspace-root",
        storageMode: "direct",
        encryptionMode: "convenient",
        userMarkedSync: false,
      },
      wire,
    });
    let settled = false;
    void pending.then(
      () => { settled = true; },
      () => { settled = true; },
    );

    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);

    const reply = {
      method: "workspace.create",
      wire,
      ok: true,
      result: { workspaceId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", status: "created" },
      error: null,
    };
    webview.emit({
      type: "workspace.v2.response",
      requestId: "workspace-picker-1",
      payload: reply,
    });
    await expect(pending).resolves.toEqual(reply);
    bridge.stop();
  });

  it("gives cold workspace creation a full bootstrap budget", async () => {
    vi.useFakeTimers();
    const bridge = createHostBridge({
      webview,
      timeoutMs: 30_000,
      generateRequestId: () => "workspace-create-1",
    });
    bridge.start();
    const wire = {
      scope: "global" as const,
      operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      sequence: 1,
    };

    const pending = bridge.request("workspace.v2.request", {
      method: "workspace.create",
      params: {
        displayName: "冷启动工作区",
        locationPolicy: "managedDefault",
        selectedRootGrant: null,
        storageMode: "direct",
        encryptionMode: "convenient",
        userMarkedSync: false,
      },
      wire,
    });
    let settled = false;
    void pending.then(
      () => { settled = true; },
      () => { settled = true; },
    );

    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);

    webview.emit({
      type: "workspace.v2.response",
      requestId: "workspace-create-1",
      payload: {
        method: "workspace.create",
        wire,
        ok: true,
        result: { workspaceId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", status: "created" },
        error: null,
      },
    });
    await expect(pending).resolves.toMatchObject({ method: "workspace.create", ok: true });
    bridge.stop();
  });

  it.each([
    {
      method: "workspace.open",
      params: {
        workspaceId: "11111111-1111-4111-8111-111111111111",
        openMode: "writable",
      },
      wire: {
        scope: "global",
        operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        sequence: 1,
      },
    },
    {
      method: "workspace.switch",
      params: {
        targetWorkspaceId: "22222222-2222-4222-8222-222222222222",
        openMode: "writable",
      },
      wire: {
        scope: "workspace",
        workspaceId: "11111111-1111-4111-8111-111111111111",
        sessionEpoch: 7,
        operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        sequence: 2,
      },
    },
    {
      method: "workspace.close",
      params: { reason: "user" },
      wire: {
        scope: "workspace",
        workspaceId: "11111111-1111-4111-8111-111111111111",
        sessionEpoch: 7,
        operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        sequence: 3,
      },
    },
    {
      method: "snapshot.openAsNewWorkspace",
      params: {
        snapshotId: "33333333-3333-4333-8333-333333333333",
      },
      wire: {
        scope: "workspace",
        workspaceId: "11111111-1111-4111-8111-111111111111",
        sessionEpoch: 7,
        operationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        sequence: 4,
      },
    },
  ] satisfies readonly WorkspaceV2RequestPayload<
    | "workspace.open"
    | "workspace.switch"
    | "workspace.close"
    | "snapshot.openAsNewWorkspace"
  >[])(
    "leaves $method lifecycle deadline ownership to the native host",
    async (payload) => {
      vi.useFakeTimers();
      const bridge = createHostBridge({
        webview,
        timeoutMs: 1_000,
        generateRequestId: () => `activation-${payload.method}`,
      });
      bridge.start();
      const pending = bridge.request("workspace.v2.request", payload);
      let settled = false;
      void pending.then(
        () => { settled = true; },
        () => { settled = true; },
      );

      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(settled).toBe(false);
      bridge.stop();
    },
  );

  it.each([
    ["tableAdmin.createRequested", { displayName: "Orders" }],
    ["tableAdmin.createFromDocumentsRequested", { displayName: "Orders", documentSource: {
      language: "en-US", items: [{ documentId: "document", expectedRevisionId: "revision", expectedPath: "001.txt", versionLabel: "V1" }],
    } }],
    ["tableAdmin.duplicateRequested", { collection: "tbl_source", displayName: "Orders copy" }],
    ["tableAdmin.deleteRequested", { collection: "tbl_orders" }],
  ] as const)(
    "leaves %s schema lifecycle deadline ownership to the native host",
    async (type, payload) => {
      vi.useFakeTimers();
      const bridge = createHostBridge({
        webview,
        timeoutMs: 1_000,
        generateRequestId: () => `schema-${type}`,
      });
      bridge.start();
      const pending = bridge.request(type, payload);
      let settled = false;
      void pending.then(
        () => { settled = true; },
        () => { settled = true; },
      );

      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(settled).toBe(false);
      bridge.stop();
    },
  );

  it("adds a strictly scoped workspace envelope to product requests", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    session.setWorkspaces([{
      contractVersion: "2.0",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      displayName: "E2E",
      selectedRoot: "D:\\E2E",
      activityRoot: null,
      storageKind: "fixed",
      coordinationStrength: "strong",
      lastOpenedAt: null,
      lastKnownHealth: "healthy",
      lastSnapshotAt: null,
      lastSyncAt: null,
      pendingSync: false,
    }]);
    session.applySession({
      contractVersion: "2.0",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionEpoch: 7,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    });
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "scoped-legacy-1",
    });
    bridge.start();
    const pending = bridge.request("table.queryRequested", queryPayload("contracts", 50));
    const posted = webview.postMessage.mock.calls[0]![0] as BridgeMessage;
    expect(posted).toMatchObject({
      type: "table.queryRequested",
      requestId: "scoped-legacy-1",
      scope: {
        scope: "workspace",
        workspaceId: "11111111-1111-4111-8111-111111111111",
        sessionEpoch: 7,
      },
    });
    expect((posted.scope as { sequence: number }).sequence).toBeGreaterThan(0);

    webview.emit({
      type: "table.pageLoaded",
      requestId: "scoped-legacy-1",
      payload: {
        table: "contracts",
        columns: [],
        rows: [],
        offset: 0,
        limit: 50,
        totalRows: 0,
        mode: "remote",
      },
    });
    await expect(pending).resolves.toMatchObject({ table: "contracts" });
    bridge.stop();
  });

  it("uses a fresh requestId per request and does NOT cross-resolve a sibling", async () => {
    let counter = 0;
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => `req-${++counter}`,
    });
    bridge.start();

    const a = bridge.request("table.queryRequested", queryPayload("a", 10));
    const b = bridge.request("table.queryRequested", queryPayload("b", 10));

    const postedA = webview.postMessage.mock.calls[0]![0] as BridgeMessage;
    const postedB = webview.postMessage.mock.calls[1]![0] as BridgeMessage;
    expect(postedA.requestId).toBe("req-1");
    expect(postedB.requestId).toBe("req-2");
    expect(postedA.requestId).not.toBe(postedB.requestId);

    // Reply for B only. A must remain pending. Attach a no-op catch so that
    // stop()'s rejection of A later doesn't surface as an unhandled rejection.
    let aResolved = false;
    a.then(
      () => {
        aResolved = true;
      },
      () => {
        /* expected: A is rejected by stop() at end of test */
      },
    );

    webview.emit({
      type: "table.pageLoaded",
      requestId: "req-2",
      payload: { table: "b", columns: [], rows: [], offset: 0, limit: 10, totalRows: 0, mode: "remote" },
    });

    await expect(b).resolves.toBeTruthy();
    // Yield a microtask; A should still be pending.
    await Promise.resolve();
    expect(aResolved).toBe(false);

    bridge.stop();
  });

  it("rejects on operation.failed with the matching requestId", async () => {
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "req-fail",
    });
    bridge.start();

    const pending = bridge.request("table.queryRequested", queryPayload("x", 10));

    webview.emit({
      type: "operation.failed",
      requestId: "req-fail",
      payload: {
        message: "no such table",
        code: "ENOENT",
        operation: "table.queryRequested",
      },
    });

    await expect(pending).rejects.toMatchObject({
      message: "no such table",
      code: "ENOENT",
      operation: "table.queryRequested",
    });

    bridge.stop();
  });

  it("correlates the fixed daily quote RPC by its same response type", async () => {
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "quote-req-1",
    });
    bridge.start();

    const pending = bridge.request("dailyQuote.fetch", {
      provider: "quotable",
      style: "philosophy",
      locale: "en-US",
    });
    expect(webview.postMessage).toHaveBeenCalledWith({
      type: "dailyQuote.fetch",
      requestId: "quote-req-1",
      payload: {
        provider: "quotable",
        style: "philosophy",
        locale: "en-US",
      },
    });

    webview.emit({
      type: "dailyQuote.fetch",
      requestId: "quote-req-1",
      payload: {
        text: "Know thyself.",
        attribution: "Socrates",
        url: "https://quotable.io/quotes/socrates",
      },
    });
    await expect(pending).resolves.toMatchObject({ text: "Know thyself." });
    bridge.stop();
  });

  it("keeps a request pending when a correlated response has the wrong type", async () => {
    const onDiagnostic = vi.fn();
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "req-mismatch",
      onDiagnostic,
    });
    bridge.start();

    const pending = bridge.request("legacyLayout.reportRequested", {});
    let settled = false;
    void pending.finally(() => {
      settled = true;
    });

    webview.emit({
      type: "legacyLayout.exportCompleted",
      requestId: "req-mismatch",
      payload: { cancelled: true, outputDisplayName: null },
    });
    await Promise.resolve();

    expect(settled).toBe(false);
    expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
      kind: "mismatched-response",
      type: "legacyLayout.exportCompleted",
      reason: expect.stringContaining("expected: legacyLayout.reportLoaded"),
    }));

    webview.emit({
      type: "legacyLayout.reportLoaded",
      requestId: "req-mismatch",
      payload: { interfaces: 0, dashboards: 0, panels: 0, diagnostics: [], collectedAt: "2026-10-19T00:00:00.000Z" },
    });
    await expect(pending).resolves.toEqual({ interfaces: 0, dashboards: 0, panels: 0, diagnostics: [], collectedAt: "2026-10-19T00:00:00.000Z" });
    bridge.stop();
  });

  it("still rejects operation.failed after an earlier mismatched response", async () => {
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "req-mismatch-fail",
    });
    bridge.start();

    const pending = bridge.request("history.queryRequested", {
      collection: "orders",
      scope: "table",
      limit: 50,
      offset: 0,
    });
    webview.emit({
      type: "history.restoreApplied",
      requestId: "req-mismatch-fail",
      payload: { forged: true },
    });
    webview.emit({
      type: "operation.failed",
      requestId: "req-mismatch-fail",
      payload: { message: "history unavailable", code: "HISTORY_FAILED" },
    });

    await expect(pending).rejects.toMatchObject({
      message: "history unavailable",
      code: "HISTORY_FAILED",
    });
    bridge.stop();
  });

  it("drops a late correlated failure instead of broadcasting it globally", async () => {
    const onDiagnostic = vi.fn();
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "field-apply-1",
      onDiagnostic,
    });
    const failedHandler = vi.fn();
    bridge.on("operation.failed", failedHandler);
    bridge.start();

    const pending = bridge.request("field.change.apply", {
      planId: "plan-1",
      planHash: "hash-1",
      operationId: "operation-1",
      actor: { id: "tester", kind: "user" },
      confirmations: [],
    });
    webview.emit({
      type: "field.change.apply",
      requestId: "field-apply-1",
      payload: {
        contract: "vibetable.schema.v2",
        operationId: "operation-1",
        planId: "plan-1",
        action: "update",
        tableId: "tbl_orders",
        fieldId: "fld_title",
        schemaRevision: "schema_2",
        definition: null,
        migrationJobId: "",
      },
    });
    await expect(pending).resolves.toMatchObject({ operationId: "operation-1" });

    webview.emit({
      type: "operation.failed",
      requestId: "field-apply-1",
      payload: {
        message: "Workspace operation failed.",
        code: "WORKSPACE_ERROR",
        operation: "field.change.apply",
      },
    });

    expect(failedHandler).not.toHaveBeenCalled();
    expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({
      kind: "orphaned-response",
      type: "operation.failed",
      reason: expect.stringContaining("field-apply-1"),
    }));
    bridge.stop();
  });

  it("fans out operation.failed with null requestId (PostReply production shape)", () => {
    // Regression: the C# host serializes a null RequestId as `"requestId":null`
    // when a notify-based request (e.g. table-admin create/delete, which use
    // bridge.notify with no requestId) fails. PostReply emits an envelope of
    // the shape `{ type, requestId, payload }` with requestId=null. The bridge
    // must treat null as absent (not malformed) so the failure reaches
    // on("operation.failed") handlers instead of being silently dropped.
    const onDiagnostic = vi.fn();
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "should-not-match",
      onDiagnostic,
    });

    const failedHandler = vi.fn();
    bridge.on("operation.failed", failedHandler);
    bridge.start();

    // No pending request() was made for this id; ensure the bridge does not
    // falsely resolve an unrelated pending entry.
    bridge
      .request("table.queryRequested", queryPayload("x", 10))
      .catch(() => undefined); // swallow eventual stop() rejection

    webview.emit({
      type: "operation.failed",
      requestId: null,
      payload: { message: "boom" },
    });

    expect(failedHandler).toHaveBeenCalledTimes(1);
    expect(failedHandler).toHaveBeenCalledWith({ message: "boom" });
    // Must NOT have been dropped as malformed.
    expect(onDiagnostic).not.toHaveBeenCalled();

    bridge.stop();
  });

  it("times out after the configured duration when no response arrives", async () => {
    vi.useFakeTimers();
    const bridge = createHostBridge({
      webview,
      timeoutMs: 150,
      generateRequestId: () => "req-timeout",
    });
    bridge.start();

    const pending = bridge.request("table.queryRequested", queryPayload("t", 10));

    // Pre-timeout: still pending.
    vi.advanceTimersByTime(149);
    let rejectedEarly = false;
    pending.catch(() => {
      rejectedEarly = true;
    });
    await Promise.resolve();
    expect(rejectedEarly).toBe(false);

    vi.advanceTimersByTime(1);

    await expect(pending).rejects.toThrow(/timeout/i);

    bridge.stop();
  });

  it("ignores unknown inbound message types and reports them via onDiagnostic", () => {
    const onDiagnostic = vi.fn();
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "req-x",
      onDiagnostic,
    });
    bridge.start();

    // Unknown type, well-formed envelope.
    webview.emit({ type: "mystery.event", requestId: "req-x", payload: {} });

    // Diagnostic fired exactly once for the unknown type.
    expect(onDiagnostic).toHaveBeenCalledTimes(1);
    const arg = onDiagnostic.mock.calls[0]![0];
    expect(arg).toMatchObject({ kind: "unknown-type", type: "mystery.event" });

    bridge.stop();
  });

  it("ignores malformed inbound messages (missing/invalid type) and reports them", () => {
    const onDiagnostic = vi.fn();
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "req-y",
      onDiagnostic,
    });
    bridge.start();

    // Missing type entirely.
    webview.emit({ requestId: "req-y", payload: {} });
    // Type of wrong shape.
    webview.emit({ type: 42, payload: {} });
    // Not an object at all.
    webview.emit("garbage");

    expect(onDiagnostic).toHaveBeenCalledTimes(3);
    for (const call of onDiagnostic.mock.calls) {
      expect(call[0].kind).toBe("malformed");
    }

    bridge.stop();
  });

  it("delivers whitelisted inbound events to typed handlers", () => {
    const onDiagnostic = vi.fn();
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "req-h",
      onDiagnostic,
    });

    const openedHandler = vi.fn();
    const taskHandler = vi.fn();
    bridge.on("database.opened", openedHandler);
    bridge.on("data.changed", () => undefined);
    bridge.on("task.changed", taskHandler);
    bridge.start();

    const opened: DatabaseOpenedPayload = {
      tables: ["contracts"],
      views: [],
      displayNames: { contracts: "Contracts" },
    };
    webview.emit({ type: "database.opened", payload: opened });

    expect(openedHandler).toHaveBeenCalledTimes(1);
    expect(openedHandler).toHaveBeenCalledWith(opened);
    const task = {
      contractVersion: "2.0",
      topic: "task.changed",
      eventId: "evt-1",
      sequence: 1,
      occurredAt: "2026-07-24T08:31:00Z",
      taskId: "job-1",
      taskType: "formulaBackfill",
      state: "running",
      progress: 0.5,
      cursor: "row:5000",
      error: null,
    } as const;
    webview.emit({ type: "task.changed", payload: task });
    expect(taskHandler).toHaveBeenCalledWith(task);

    bridge.stop();
  });

  it("delivers the authoritative realtime recovery frame through the inbound whitelist", () => {
    const bridge = createHostBridge({ webview, timeoutMs: 1000 });
    const recovered = vi.fn();
    bridge.on("realtime.recovered", recovered);
    bridge.start();

    const frame: RealtimeRecoverySnapshot = {
      contractVersion: "2.0",
      topic: "realtime.recovered",
      activeFormulaTasks: [],
      terminalNotifications: [],
    };
    webview.emit({ type: "realtime.recovered", payload: frame });

    expect(recovered).toHaveBeenCalledExactlyOnceWith(frame);
    bridge.stop();
  });

  it.each(["table.datasetReady", "table.pageLoaded", "table.windowLoaded"] as const)(
    "retains exact filter numbers in %s without changing normal row parsing", type => {
      const bridge = createHostBridge({ webview });
      const handle = vi.fn();
      bridge.on(type, handle);
      bridge.start();
      const tokens = "[9007199254740993,1.0000000000000001]";
      const raw = '{"type":"' + type + '","payload":{"table":"orders","rows":[{"n":1.0000000000000001}],'
        + '"querySnapshot":{"normalizedQuery":{"filters":[{"field":"n","operator":"in","value":' + tokens + '}]}}}}';
      webview.emit(raw);
      expect(handle).toHaveBeenCalledTimes(1);
      const page = handle.mock.calls[0]?.[0];
      expect(page.rows[0].n).toBe(1);
      expect(JSON.stringify(page.querySnapshot.normalizedQuery.filters[0].value)).toBe(tokens);
      bridge.stop();
    },
  );

  it.each(["table.datasetReady", "table.pageLoaded", "table.windowLoaded"] as const)(
    "retains exact values in the JSON column of %s without changing numeric columns", type => {
      const bridge = createHostBridge({ webview });
      const handle = vi.fn();
      bridge.on(type, handle);
      bridge.start();
      const items = '[9007199254740993,{"ratio":1.0000000000000001},false,null,"9007199254740993"]';
      const frame = '{"type":"' + type + '","payload":{"columns":[{"kind":"scalar","dataType":"json","name":"doc"},'
        + '{"kind":"scalar","dataType":"decimal","name":"total"}],"rows":[{"doc":' + items
        + ',"total":1.0000000000000001},{"doc":9007199254740995,"total":42}]}}';
      webview.emit(frame);
      expect(handle).toHaveBeenCalledOnce();
      const page = handle.mock.calls[0]![0];
      expect(JSON.stringify(page.rows[0].doc)).toBe(items);
      expect(JSON.stringify(page.rows[1].doc)).toBe("9007199254740995");
      expect(page.rows[0].total).toBe(1);
      bridge.stop();
    },
  );

  it.each(["doc", "doc_id"])(
    "keeps authoritative JSON values from lookup.query under the wire key %s", async (key) => {
      const bridge = createHostBridge({ webview });
      bridge.start();
      const table = useTableStore();
      const page: TablePage = {
        table: "orders", rows: [{ rowKey: "r1", doc: null }], columns: [
          { name: "doc", fieldId: "doc_id", title: "Doc", dataType: "json", editable: true, nullable: true },
          { name: "cost", title: "Cost", dataType: "decimal", editable: true, nullable: true },
        ], totalRows: 1, offset: 0, limit: 10, mode: "remote",
      };
      table.setDatasetReady(page);
      const request = bridge.requestWithHandle("lookup.query", lookupQueryPayload());
      table.reset();
      const doc = '{"id":9007199254740993,"rates":[1.0000000000000001]}';
      webview.emit('{"type":"lookup.query","requestId":"' + request.requestId
        + '","payload":{"rows":[{"id":"r1","' + key + '":' + doc + ',"cost":1.0000000000000001}],'
        + '"columns":[],"offset":0,"limit":10,"filteredRows":1,"totalRows":1,"groups":[]}}');
      const result = await request.promise as LookupQueryResult;
      table.setDatasetReady(page);
      expect(table.applyLookupQueryResult(result)).toBe(true);
      expect(JSON.stringify(table.allRows[0]?.doc)).toBe(doc);
      expect(table.allRows[0]?.cost).toBe(1);
      bridge.stop();
    },
  );

  it("keeps the exact undo baseline when a data refresh overtakes the edit receipt", async () => {
    const bridge = createHostBridge({ webview });
    bridge.start();
    const table = useTableStore();
    table.setDatasetReady({
      table: "orders", rows: [], columns: [
        { name: "doc", title: "Doc", dataType: "json", editable: true, nullable: true },
        { name: "cost", title: "Cost", dataType: "decimal", editable: true, nullable: true },
      ], totalRows: 0, offset: 0, limit: 10, mode: "remote",
    });
    const doc = '{"id":9007199254740993,"items":[1.0000000000000001]}';
    const edit = bridge.requestWithHandle("table.updateCellRequested", {
      table: "orders", rowKey: 1, column: "doc", oldValue: null,
      newValue: parseGridStateJson(doc), expectedDigest: null, schemaRevision: "s1",
    });
    table.reset({ preserveEditSchema: true });
    table.beginLoad();
    webview.emit('{"type":"table.editCommitted","requestId":"' + edit.requestId
      + '","payload":{"column":"doc","storedValue":' + doc
      + ',"currentRow":{"doc":' + doc + ',"cost":1.0000000000000001}}}');
    const receipt = await edit.promise as UpdateCellResult;
    expect(JSON.stringify(receipt.storedValue)).toBe(doc);
    expect(JSON.stringify(receipt.currentRow.doc)).toBe(doc);
    expect(receipt.currentRow.cost).toBe(1);
    bridge.stop();
  });

  it("decodes a queued insert using the original JSON columns even after a schema change", async () => {
    const bridge = createHostBridge({ webview });
    bridge.start();
    const table = useTableStore();
    const page = {
      table: "orders", rows: [], columns: [
        { name: "doc", title: "Doc", dataType: "json", editable: true, nullable: true },
      ], totalRows: 0, offset: 0, limit: 10, mode: "remote",
    } as const;
    table.setDatasetReady(page);
    table.reset({ preserveEditSchema: true });
    table.beginLoad();
    const insert = (schemaRevision: string) => bridge.requestWithHandle("table.insertRowRequested", {
      table: "orders", values: {}, schemaRevision,
    });
    const queued = insert("s1");
    table.setDatasetReady({ ...page, columns: [{ ...page.columns[0], dataType: "decimal" }] });
    const next = insert("s2");
    for (const request of [next, queued]) {
      webview.emit('{"type":"table.rowsInserted","requestId":"' + request.requestId
        + '","payload":{"row":{"doc":9007199254740993}}}');
    }
    expect((await next.promise as InsertRowResult).row.doc).toBe(9007199254740992);
    expect(JSON.stringify((await queued.promise as InsertRowResult).row.doc)).toBe("9007199254740993");
    bridge.stop();
  });

  it("preserves JSON on whole-row replies after editing a cell or inserting a row", () => {
    const bridge = createHostBridge({ webview });
    const edits = vi.fn(), inserts = vi.fn();
    bridge.on("table.editCommitted", edits);
    bridge.on("table.rowsInserted", inserts);
    bridge.start();
    useTableStore().setDatasetReady({
      table: "orders", rows: [], columns: [
        { name: "doc", title: "Doc", dataType: "json", editable: true, nullable: true },
        { name: "title", title: "Title", dataType: "text", editable: true, nullable: true },
      ], totalRows: 0, offset: 0, limit: 10, mode: "remote",
    });
    const doc = '{"id":9007199254740993}';
    const row = '{"doc":' + doc + ',"title":"签收"}';
    webview.emit('{"type":"table.editCommitted","payload":{"column":"doc","storedValue":' + doc + ',"currentRow":' + row + '}}');
    webview.emit('{"type":"table.editCommitted","payload":{"column":"title","storedValue":"签收","currentRow":' + row + '}}');
    webview.emit('{"type":"table.rowsInserted","payload":{"row":' + row + '}}');
    expect(JSON.stringify(edits.mock.calls[0]![0].storedValue)).toBe(doc);
    expect(JSON.stringify(edits.mock.calls[1]![0].currentRow)).toBe(row);
    expect(JSON.stringify(inserts.mock.calls[0]![0].row)).toBe(row);
    bridge.stop();
  });

  it("keeps other cells and the page available when only one JSON value needs unavailable precision", () => {
    const bridge = createHostBridge({ webview });
    const handle = vi.fn();
    bridge.on("table.pageLoaded", handle);
    bridge.start();
    vi.stubGlobal("JSON", { parse: JSON.parse, stringify: JSON.stringify });
    try {
      const frame = '{"type":"table.pageLoaded","payload":{"columns":[{"dataType":"json","name":"doc","kind":"scalar"}],'
        + '"rows":[{"doc":{"ids":[9007199254740993]},"total":3},{"doc":{"item":7}},{"doc":null}],"totalRows":3}}';
      webview.emit(frame);
      expect(handle).toHaveBeenCalledOnce();
      const page = handle.mock.calls[0]![0];
      expect(page.totalRows).toBe(3);
      expect(page.rows[0].total).toBe(3);
      expect(() => JSON.stringify(page.rows[0].doc)).toThrow(/WebView2/);
      expect(page.rows[1].doc).toEqual({ item: 7 });
      expect(page.rows[2].doc).toBeNull();
    } finally { vi.unstubAllGlobals(); bridge.stop(); }
  });

  it("preserves JSON on a conflicting or successful receipt without changing unrelated numeric columns", () => {
    const bridge = createHostBridge({ webview });
    const results = vi.fn();
    bridge.on("table.editCommitted", results);
    bridge.on("table.editRejected", results);
    bridge.start();
    useTableStore().setDatasetReady({
      table: "orders", rows: [], columns: [
        { name: "doc", title: "Doc", dataType: "json", editable: true, nullable: true },
        { name: "cost", title: "Cost", dataType: "decimal", editable: true, nullable: true },
      ], totalRows: 0, offset: 0, limit: 10, mode: "remote",
    });
    const row = '{"doc":9007199254740993,"cost":1.0000000000000001}';
    webview.emit('{"type":"table.editCommitted","payload":{"column":"cost","storedValue":1.0000000000000001,"currentRow":' + row + '}}');
    webview.emit('{"type":"table.editRejected","payload":{"kind":"edit_conflict","currentRow":' + row + '}}');
    expect(results).toHaveBeenCalledTimes(2);
    expect(results.mock.calls[0]![0].storedValue).toBe(1);
    for (const [result] of results.mock.calls) {
      expect(result.currentRow.cost).toBe(1);
      expect(JSON.stringify(result.currentRow.doc)).toBe("9007199254740993");
    }
    bridge.stop();
  });

  it("uses the small filter source for exact numbers, skipping numerical row revival", () => {
    const bridge = createHostBridge({ webview });
    const handle = vi.fn();
    bridge.on("table.pageLoaded", handle);
    bridge.start();
    const filters = '[{"field":"amount","operator":"eq","value":9007199254740993}]';
    const page = '{"type":"table.pageLoaded","payload":{"rows":[{"n":7}],"queryFilterSource":'
      + JSON.stringify(filters) + ',"querySnapshot":{"normalizedQuery":{"filters":' + filters + '}}}}';
    const parse = vi.spyOn(JSON, "parse");
    try {
      webview.emit(page);
      expect(handle).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(handle.mock.calls[0]![0].querySnapshot.normalizedQuery.filters)).toBe(filters);
      expect(parse.mock.calls.some(([source, revive]) => source === page && revive)).toBe(false);
    } finally { parse.mockRestore(); bridge.stop(); }
  });

  it("keeps grid rows available if this runtime cannot round-trip a numeric predicate", () => {
    const bridge = createHostBridge({ webview });
    const handle = vi.fn();
    bridge.on("table.datasetReady", handle);
    bridge.start();
    const filters = '[{"field":"amount","operator":"eq","value":9007199254740993}]';
    const page = '{"type":"table.datasetReady","payload":{"rows":[{"n":7}],"queryFilterSource":'
      + JSON.stringify(filters) + ',"querySnapshot":{"table":"orders","normalizedQuery":{"filters":' + filters + '}}}}';
    vi.stubGlobal("JSON", { parse: JSON.parse, stringify: JSON.stringify });
    try {
      webview.emit(page);
      expect(handle).toHaveBeenCalledTimes(1);
      const window = handle.mock.calls[0]![0];
      expect(window.rows).toEqual([{ n: 7 }]);
      const snapshot = window.querySnapshot;
      expect(recordFileSource("db", "orders", "Orders", [], snapshot.normalizedQuery, snapshot)).toBeNull();
    } finally { vi.unstubAllGlobals(); bridge.stop(); }
  });

  it("parses inbound messages delivered as a JSON string (PostWebMessageAsString contract)", () => {
    // The C# host posts via CoreWebView2.PostWebMessageAsString(json), so
    // window.chrome.webview delivers event.data as a JSON *string*, not a
    // parsed object. The bridge must parse it before dispatching.
    const onDiagnostic = vi.fn();
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "req-s",
      onDiagnostic,
    });

    const openedHandler = vi.fn();
    bridge.on("database.opened", openedHandler);
    bridge.start();

    const opened: DatabaseOpenedPayload = {
      tables: ["contracts", "users"],
      views: [],
      displayNames: { contracts: "Contracts", users: "Users" },
    };
    // Mirrors the real wire shape: a single JSON.stringify of the envelope.
    webview.emit(JSON.stringify({ type: "database.opened", payload: opened }));

    expect(onDiagnostic).not.toHaveBeenCalled();
    expect(openedHandler).toHaveBeenCalledTimes(1);
    expect(openedHandler).toHaveBeenCalledWith(opened);

    bridge.stop();
  });

  it("notify posts a fire-and-forget envelope with no requestId (e.g. app.ready)", () => {
    const bridge = createHostBridge({ webview, timeoutMs: 1000 });
    bridge.start();

    bridge.notify("app.ready", {});

    expect(webview.postMessage).toHaveBeenCalledTimes(1);
    const posted = webview.postMessage.mock.calls[0]![0] as BridgeMessage;
    expect(posted.type).toBe("app.ready");
    // Notify is fire-and-forget; no requestId is attached.
    expect(posted.requestId).toBeUndefined();
    expect(posted.payload).toEqual({});

    bridge.stop();
  });

  it("reports a rejected synthetic File boundary as unavailable", () => {
    const postMessageWithAdditionalObjects = vi.fn(() => {
      throw new DOMException("File is not backed by disk");
    });
    Object.assign(webview, { postMessageWithAdditionalObjects });
    const bridge = createHostBridge({ webview, timeoutMs: 1000 });
    const file = new File(["content"], "synthetic.txt", { type: "text/plain" });

    const posted = bridge.notifyWithAdditionalObjects(
      "file.uploadRequested",
      {
        tableId: "tbl_files",
        recordId: "row-1",
        fieldId: "tbl_files.attachments",
        schemaRevision: "schema_0001",
        expectedDigest: `sha256:${"a".repeat(64)}`,
      },
      [file],
    );

    expect(posted).toBe(false);
    expect(postMessageWithAdditionalObjects).toHaveBeenCalledTimes(1);
  });

  it("correlates a native attachment request before reporting completion", async () => {
    const postMessageWithAdditionalObjects = vi.fn();
    Object.assign(webview, { postMessageWithAdditionalObjects });
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => "attachment-req-1",
    });
    bridge.start();
    const file = new File(["content"], "receipt.txt", { type: "text/plain" });

    const pending = bridge.requestWithAdditionalObjects(
      "file.uploadRequested",
      {
        tableId: "tbl_files",
        recordId: "row-1",
        fieldId: "tbl_files.attachments",
        schemaRevision: "schema_0001",
        expectedDigest: `sha256:${"a".repeat(64)}`,
      },
      [file],
    );

    expect(pending).not.toBeNull();
    expect(postMessageWithAdditionalObjects).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "file.uploadRequested",
        requestId: "attachment-req-1",
      }),
      [file],
    );
    webview.emit({
      type: "file.uploadRequested",
      requestId: "attachment-req-1",
      payload: {
        contractVersion: "2.0",
        status: "applied",
        changeSetId: "change-1",
      },
    });
    await expect(pending).resolves.toMatchObject({ status: "applied" });
    bridge.stop();
  });

  it.each([
    ["file.previewRequested", { outcome: "opened", reason: null }],
    ["file.downloadRequested", { outcome: "cancelled" }],
  ] as const)(
    "correlates %s and leaves its long native interaction deadline to the host",
    async (type, outcome) => {
      vi.useFakeTimers();
      const bridge = createHostBridge({
        webview,
        timeoutMs: 1_000,
        generateRequestId: () => `native-action-${type}`,
      });
      bridge.start();

      const pending = bridge.request(type, {
        tableId: "table-1",
        recordId: "record-1",
        fieldId: "field-1",
        storedName: "stored.pdf",
        attachmentId: "ref-1",
        originalName: "report.pdf",
      });
      let settled = false;
      void pending.then(
        () => { settled = true; },
        () => { settled = true; },
      );

      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(settled).toBe(false);

      webview.emit({
        type,
        requestId: `native-action-${type}`,
        payload: outcome,
      });
      await expect(pending).resolves.toEqual(outcome);
      bridge.stop();
    },
  );

  it("routes matching preview and confirmation separately through the product bridge", async () => {
    const bridge = createHostBridge({ webview });
    bridge.start();
    try {
      const preview = {
        recordScope: { tableId: "orders", keyword: "", filters: [] }, fieldId: "number", recordVersion: "r1",
      };
      const read = bridge.requestWithHandle("recordDocumentLink.previewMatches", preview);
      const batch = {
        preview, fileVersion: "files1", versionMode: "follow", role: "source", idempotencyKey: "batch-1",
        items: [{ recordId: "row", documentId: "doc", revisionId: "rev" }],
      } as const;
      const write = bridge.requestWithHandle("recordDocumentLink.applyMatches", batch);
      const receipt = { status: "applied", applied: 1, changeSetId: "set-1", emittedEvents: ["event"] };
      const readResult = { tableId: "orders", fieldId: "number", recordVersion: "r1",
        fileVersion: "files1", activeDocuments: 1, items: [] };
      webview.emit({ type: "recordDocumentLink.applyMatches", requestId: write.requestId, payload: receipt });
      webview.emit({ type: "recordDocumentLink.previewMatches", requestId: read.requestId, payload: readResult });
      await expect(Promise.all([read.promise, write.promise])).resolves.toEqual([readResult, receipt]);
      expect(webview.postMessage).toHaveBeenCalledTimes(2);
    } finally { bridge.stop(); }
  });

  it("keeps the native source wizard pending and correlates only its safe result", async () => {
    vi.useFakeTimers();
    const bridge = createHostBridge({ webview, timeoutMs: 1000, generateRequestId: () => "source-open" });
    bridge.start();
    const pending = bridge.request("sourceImport.open", { provider: "feishuBase" });
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(settled).toBe(false);
    webview.emit({ type: "sourceImport.open", requestId: "source-open", payload: { cancelled: false, taskId: "task-source" } });
    await expect(pending).resolves.toEqual({ cancelled: false, taskId: "task-source" });
    bridge.stop();
  });
  it("still clears a pending host-owned attachment action when the bridge stops", async () => {
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1_000,
      generateRequestId: () => "native-action-stop",
    });
    bridge.start();
    const pending = bridge.request("file.downloadRequested", {
      tableId: "table-1",
      recordId: "record-1",
      fieldId: "field-1",
      storedName: "stored.pdf",
        attachmentId: "ref-1",
      originalName: "report.pdf",
    });

    bridge.stop();

    await expect(pending).rejects.toThrow(/stopped/i);
  });

  it("whitelists the revision history query and page notification contract", () => {
    const bridge = createHostBridge({ webview, timeoutMs: 1000 });
    const loaded = vi.fn();
    bridge.on("history.pageLoaded", loaded);
    bridge.start();

    bridge.notify("history.queryRequested", {
      collection: "orders",
      scope: "cell",
      itemId: "42",
      field: "status",
      search: "done",
      limit: 50,
      offset: 0,
    });
    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "history.queryRequested",
      payload: expect.objectContaining({ scope: "cell", itemId: "42", field: "status" }),
    }));

    webview.emit({
      type: "history.pageLoaded",
      payload: {
        collection: "orders",
        scope: "cell",
        itemId: "42",
        field: "status",
        changeSets: [],
        total: 0,
        hasMore: false,
        capabilityHash: "cap",
        schemaRevision: "schema",
      },
    });
    expect(loaded).toHaveBeenCalledTimes(1);
    bridge.stop();
  });

  it("retires an export without a timeout and accepts same-workspace epoch reopen", async () => {
    const session = useWorkspaceSessionStore();
    openWorkspaceSessionFixture(session);
    let counter = 0;
    const bridge = createHostBridge({ webview, generateRequestId: () => "export-" + ++counter });
    bridge.start();
    const pending = bridge.request("legacyLayout.exportRequested", {}).catch(error => error);
    expect(session.beginClose()).toBe(true);
    await expect(pending).resolves.toMatchObject({ name: "AbortError" });
    session.closeSession();
    openWorkspaceSessionFixture(session);
    session.sessionEpoch = 8;
    const reopened = bridge.request("legacyLayout.exportRequested", {});
    webview.emit({ type: "legacyLayout.exportCompleted", requestId: "export-2",
      payload: { cancelled: false, outputDisplayName: "saved.json" },
      scope: { scope: "workspace", workspaceId: session.activeWorkspaceId, sessionEpoch: 8,
        operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sequence: 100 } });
    await expect(reopened).resolves.toEqual({ cancelled: false, outputDisplayName: "saved.json" });
    bridge.stop();
  });

  it("correlates native legacy-layout preservation requests through the host-owned channel", async () => {
    let counter = 0;
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1000,
      generateRequestId: () => `legacy-${++counter}`,
    });
    bridge.start();

    const report = bridge.request("legacyLayout.reportRequested", {});
    expect(webview.postMessage).toHaveBeenLastCalledWith({
      type: "legacyLayout.reportRequested",
      requestId: "legacy-1",
      payload: {},
    });
    webview.emit({
      type: "legacyLayout.reportLoaded",
      requestId: "legacy-1",
      payload: { interfaces: 2, dashboards: 1, panels: 4, diagnostics: [], collectedAt: "2026-10-19T00:00:00.000Z" },
    });
    await expect(report).resolves.toEqual({ interfaces: 2, dashboards: 1, panels: 4, diagnostics: [], collectedAt: "2026-10-19T00:00:00.000Z" });

    const exportRequest = bridge.requestWithHandle("legacyLayout.exportRequested", {});
    expect(exportRequest.requestId).toBe("legacy-2");
    webview.emit({
      type: "legacyLayout.exportCompleted",
      requestId: "legacy-2",
      payload: { cancelled: false, outputDisplayName: "vibetable-legacy-layouts.json" },
    });
    await expect(exportRequest.promise).resolves.toEqual({
      cancelled: false, outputDisplayName: "vibetable-legacy-layouts.json",
    });
    bridge.stop();
  });

  it("keeps a legacy-layout report pending beyond the ordinary RPC budget until the Host settles it", async () => {
    vi.useFakeTimers();
    let counter = 0;
    const bridge = createHostBridge({
      webview,
      timeoutMs: 10_000,
      generateRequestId: () => `report-budget-${++counter}`,
    });
    bridge.start();
    const handle = bridge.requestWithHandle("legacyLayout.reportRequested", { reason: "detect" });
    let settled = false;
    void handle.promise.then(
      () => { settled = true; },
      () => { settled = true; },
    );

    // A large workspace paginates far past any renderer wall-clock budget; the
    // Host runner owns the terminal state (5-minute timeout + retirement).
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(settled).toBe(false);

    webview.emit({
      type: "legacyLayout.reportLoaded",
      requestId: handle.requestId,
      payload: { interfaces: 120, dashboards: 12, panels: 340, diagnostics: [], collectedAt: "2026-10-19T00:00:00.000Z" },
    });
    await expect(handle.promise).resolves.toMatchObject({ interfaces: 120 });
    bridge.stop();
  });

  it("retires a host-owned legacy-layout report when its workspace session drains", async () => {
    const session = useWorkspaceSessionStore();
    openWorkspaceSessionFixture(session);
    const bridge = createHostBridge({ webview, generateRequestId: () => "report-retire-1" });
    bridge.start();
    const pending = bridge.request("legacyLayout.reportRequested", { reason: "detect" });
    expect(session.beginClose()).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    bridge.stop();
  });

  it("forwards the correlated cancel protocol for an abandoned legacy-layout request", async () => {
    const session = useWorkspaceSessionStore();
    openWorkspaceSessionFixture(session);
    let counter = 0;
    const bridge = createHostBridge({
      webview,
      timeoutMs: 1_000,
      generateRequestId: () => `cancel-${++counter}`,
    });
    bridge.start();
    const handle = bridge.requestWithHandle("legacyLayout.reportRequested", { reason: "detect" });
    bridge.notify("legacyLayout.cancelRequested", { targetRequestId: handle.requestId });

    const cancelEnvelope = webview.postMessage.mock.calls.at(-1)![0] as BridgeMessage & { scope?: unknown };
    expect(cancelEnvelope).toMatchObject({
      type: "legacyLayout.cancelRequested",
      payload: { targetRequestId: handle.requestId },
    });
    // The Host controller requires a current workspace scope on the cancel.
    expect(cancelEnvelope.scope).toMatchObject({
      scope: "workspace",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionEpoch: 7,
    });

    // The Host settles the TARGET request; the notify-only cancel itself
    // never receives a correlated reply.
    webview.emit({
      type: "operation.failed",
      requestId: handle.requestId,
      payload: { message: "已取消保全。", code: "CANCELLED", operation: "legacyLayout.reportRequested" },
    });
    await expect(handle.promise).rejects.toMatchObject({ code: "CANCELLED" });
    bridge.stop();
  });

  it("blocks retired relation/Lookup schema writers while keeping read-only lookup access", () => {
    const bridge = createHostBridge({ webview, timeoutMs: 1000 });
    bridge.start();

    expect(() => (bridge.notify as (type: string, payload: unknown) => void)("table_admin.previewRelationChange", {
      collection: "orders",
      action: "delete",
      relationId: "orders.contract",
      expectedSchemaRevision: "schema-1",
    })).toThrow(/non-whitelisted/);
    expect(() => (bridge.notify as (type: string, payload: unknown) => void)("table_admin.applyRelationChange", {
      planId: "plan-1",
      operationId: "op-1",
      expectedSchemaRevision: "schema-1",
      cascadeLookupIds: [],
    })).toThrow(/non-whitelisted/);
    expect(() => (bridge.notify as (type: string, payload: unknown) => void)("lookup.create", {
      definition: {},
      requestId: "old-lookup-writer",
    })).toThrow(/non-whitelisted/);
    bridge.notify("lookup.list", { collection: "orders" });

    expect(webview.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "lookup.list" }));
    bridge.stop();
  });
});
