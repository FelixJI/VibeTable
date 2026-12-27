import { flushPromises } from "@vue/test-utils";
import { effectScope } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BridgeOperationError, type HostBridge } from "@/bridge/hostBridge";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { parseGridStateJson } from "@/contracts/gridStateJson";
import type { FileDocumentQuery } from "@/contracts";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { setHostBridgeForTesting } from "./bridgeContext";
import {
  createDocumentWorkspaceService,
  defaultDocumentQuery,
  useDocumentWorkspaceService,
  type DocumentWorkspaceIntent,
} from "./documentWorkspaceService";

const entry = (patch: Record<string, unknown> = {}) => ({
  documentId: "11111111-1111-4111-8111-111111111111",
  entryHandle: "entry-1",
  displayName: "报告.pdf",
  relativePath: "docs/报告.pdf",
  extension: ".pdf",
  availability: "available",
  mimeType: "application/pdf",
  sizeBytes: 20,
  effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z",
  formalVersion: 1,
  status: "active",
  currentRevision: "r2",
  effectiveRevisionId: "22222222-2222-4222-8222-222222222222",
  capabilities: ["open", "preview", "history", "relocate", "unknown"],
  ...patch,
});

/**
 * A deferred whose settlement reaches an awaiting continuation one microtask
 * later than an already-resolved promise does, so a test can settle it and
 * then change ownership in the window before the stale continuation runs.
 */
function lateDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const settled = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise: settled.then((value) => value), resolve, reject };
}

function openWorkspace(workspaceId: string, sessionEpoch: number): void {
  const session = useWorkspaceSessionStore();
  session.configureCapabilities(["workspace.session.v2"]);
  session.applySession({
    contractVersion: "2.0", workspaceId, sessionEpoch,
    state: "openedWritable", openMode: "writable", writable: true,
    provisional: false, phase: "idle", errorCode: null,
  });
}

describe("document workspace bridge integration", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.spyOn(crypto, "randomUUID").mockReturnValue("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  });

  afterEach(() => {
    setHostBridgeForTesting(null);
    vi.restoreAllMocks();
  });

  it("loads/reloads cursor pages and maps the canonical capability model", async () => {
    const handlers = new Map<string, (payload: never) => void>();
    const request = vi.fn(async (type: string, payload: Record<string, unknown>) => {
      if (type === "document.listRequested") {
        const query = payload.query as { cursor: string | null };
        return query.cursor
          ? {
              entries: [entry({ displayName: "报告 v2.pdf" })],
              nextCursor: null,
              topologyRevision: 3,
            }
          : {
              entries: [entry()],
              nextCursor: "cursor-2",
              topologyRevision: 2,
            };
      }
      return {};
    });
    const bridge = {
      request,
      notify: vi.fn(),
      notifyWithAdditionalObjects: vi.fn(() => false),
      on: vi.fn((type: string, handler: (payload: never) => void) => {
        handlers.set(type, handler);
        return () => handlers.delete(type);
      }),
    } as unknown as HostBridge;
    setHostBridgeForTesting(bridge);
    const service = useDocumentWorkspaceService();

    service.dispatch({
      type: "document.listRequested",
      scope: { kind: "record", collection: "orders", itemId: 7 },
      authority: "workspace",
      query: defaultDocumentQuery(" 报告 "),
    });
    await flushPromises();
    const store = useDocumentWorkspaceStore();
    expect(store.entries[0]).toMatchObject({
      displayName: "报告.pdf",
      versionLabel: "r2",
      capabilities: ["open", "preview", "history", "relink"],
    });
    expect(store.nextCursor).toBe("cursor-2");
    expect(request).toHaveBeenCalledWith("document.listRequested", expect.objectContaining({
      query: expect.objectContaining({
        filters: expect.arrayContaining([
          { field: "displayName", operator: "contains", value: "报告" },
        ]),
      }),
    }));

    service.dispatch({
      type: "document.listRequested",
      scope: { kind: "record", collection: "orders", itemId: 7 },
      authority: "workspace",
      query: defaultDocumentQuery("报告", "cursor-2"),
    });
    await flushPromises();
    expect(store.entries).toHaveLength(1);
    expect(store.entries[0]?.displayName).toBe("报告 v2.pdf");
    expect(store.topologyRevision).toBe(3);

    handlers.get("document.workspaceChanged")?.({} as never);
    await flushPromises();
    expect(request.mock.calls.at(-1)?.[1]).toMatchObject({
      scope: { kind: "record", collection: "orders", itemId: 7 },
    });
  });

  it.each(["renamed", "filtered", "superseded", "inconsistent"] as const)(
    "refreshes the loaded range using fresh cursors when a selected second-page file is %s",
    async (outcome) => {
      const first = entry({ entryHandle: "first" });
      const id = "33333333-3333-4333-8333-333333333333";
      const second = entry({ documentId: id, entryHandle: "second", relativePath: "B/报告.pdf" });
      const tail = lateDeferred<unknown>();
      const request = vi.fn()
        .mockResolvedValueOnce({ topologyRevision: 1, entries: [first], nextCursor: "old" })
        .mockResolvedValueOnce({ topologyRevision: 1, entries: [second], nextCursor: null })
        .mockResolvedValueOnce({ topologyRevision: 2, entries: [{ ...first, entryHandle: "fresh" }], nextCursor: "new" })
        .mockReturnValueOnce(tail.promise);
      setHostBridgeForTesting({ request, on: vi.fn(() => () => {}) } as unknown as HostBridge);
      const service = useDocumentWorkspaceService();
      const store = useDocumentWorkspaceStore();
      const query = { ...defaultDocumentQuery("报告"), limit: 1 };
      store.setQuery("报告");
      const list = (cursor: string | null) => service.dispatch({
        type: "document.listRequested", scope: { kind: "global" }, authority: "workspace",
        query: { ...query, cursor },
      });
      list(null);
      await flushPromises();
      list("old");
      expect(store.renewingGrants).toBe(false);
      await flushPromises();
      store.selectAt(1);
      store.showInspector("history");
      service.refreshChangedDocuments();
      await flushPromises();
      expect(request.mock.calls.slice(2).map(([, payload]) => payload.query)).toEqual([
        query, { ...query, cursor: "new" },
      ]);
      expect(store.phase).toBe("loading");
      service.dispatch({ type: "document.revealRequested", entryHandle: "second" });
      expect(request).toHaveBeenCalledTimes(4);

      if (outcome === "superseded") {
        request.mockResolvedValueOnce({ topologyRevision: 3, entries: [entry({ entryHandle: "later" })], nextCursor: null });
        list(null);
        await flushPromises();
        store.selectAt(0);
      }
      tail.resolve({
        topologyRevision: outcome === "inconsistent" ? 3 : 2,
        entries: outcome === "filtered" ? [] : [{ ...second, entryHandle: "renamed", displayName: "签收报告.pdf", relativePath: "B/签收报告.pdf" }],
        nextCursor: outcome === "filtered" ? null : "unseen",
      });
      await flushPromises();
      if (outcome === "superseded") {
        expect(store.selectedHandles).toEqual(["later"]);
        expect(store.topologyRevision).toBe(3);
      } else if (outcome === "inconsistent") {
        expect(store.phase).toBe("failed");
        expect(store.entries).toEqual([]);
      } else if (outcome === "filtered") {
        expect(store.primaryEntry).toBeNull();
        expect(store.selectedHandles).toEqual([]);
        expect(store.entries.map(item => item.entryHandle)).toEqual(["fresh"]);
      } else {
        expect(store.primaryEntry).toMatchObject({ documentId: id, entryHandle: "renamed" });
        expect(store.inspectorTab).toBe("history");
        expect(store.nextCursor).toBe("unseen");
        expect(request).toHaveBeenCalledTimes(4);
      }
    },
  );

  it.each(["clear", "page", "refresh"])("does not present a partial reference list after a failed %s", async action => {
    const pending = lateDeferred<unknown>();
    const request = vi.fn()
      .mockResolvedValueOnce({ topologyRevision: 1, entries: [entry()], nextCursor: "old" })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ topologyRevision: 1, entries: [entry({ entryHandle: "new" })], nextCursor: null });
    setHostBridgeForTesting({ request, on: vi.fn(() => () => {}) } as unknown as HostBridge);
    const service = useDocumentWorkspaceService();
    const store = useDocumentWorkspaceStore();
    const options = { folder: "docs", logic: "and" as const, filters: [] };
    const scoped = defaultDocumentQuery("", null, { ...options, referenceState: "unlinked" });
    const list = (query: FileDocumentQuery) => service.dispatch({
      type: "document.listRequested", scope: { kind: "global" }, authority: "workspace", query,
    });
    list(scoped);
    await flushPromises();
    store.selectAt(0);
    const retry = action === "clear" ? defaultDocumentQuery("", null, options) : scoped;
    if (action === "refresh") service.refreshChangedDocuments();
    else if (action === "page") list({ ...scoped, cursor: "old" });
    else list(retry);
    if (action === "clear") expect(store.entries).toEqual([]);
    pending.reject(new Error("列表已变化，请刷新"));
    await flushPromises();
    expect(store.phase).toBe("failed");
    expect(store.lastError).toContain("请刷新");
    expect(store.entries).toEqual([]);
    expect(store.primaryEntry).toBeNull();
    expect(store.nextCursor).toBeNull();
    service.refreshChangedDocuments();
    await flushPromises();
    expect(request.mock.calls[2]?.[1].query).toEqual(retry);
    expect(store.entries.map(item => item.entryHandle)).toEqual(["new"]);
    expect(store.renewingGrants).toBe(false);
  });

  describe("documents for the applied table query", () => {
    const scopedQuery = (range = [10, 20], cursor: string | null = null) => ({
      ...defaultDocumentQuery("报告", cursor, {
        recordScope: {
          tableId: "orders", keyword: "华北",
          filters: [{ groupLogic: "OR", filters: [{ field: "amount", operator: "between", value: range }] }],
        },
      }),
      limit: 1,
    });
    const recordSummary = { matchedRecords: 5, linkedRecords: 3, documentCount: 2, version: "old" };
    const first = { topologyRevision: 1, entries: [entry()], nextCursor: "more", recordSummary };
    const other = entry({ documentId: "33333333-3333-4333-8333-333333333333", entryHandle: "other" });
    const second = { ...first, entries: [other], nextCursor: null };
    function setup(request: ReturnType<typeof vi.fn>) {
      setHostBridgeForTesting({ request, on: vi.fn(() => () => {}) } as unknown as HostBridge);
      const store = useDocumentWorkspaceStore();
      store.setQuery("报告");
      const service = useDocumentWorkspaceService();
      const documents = createDocumentWorkspaceService(service.dispatch);
      return {
        store, refresh: service.refreshChangedDocuments,
        list: (query = scopedQuery()) => documents.list({ kind: "global" }, query),
      };
    }

    it.each([undefined, "", "   ", 1])("rejects scoped files without a usable version (%s)", async version => {
      const legacy = { matchedRecords: 5, linkedRecords: 3, documentCount: 2 };
      const request = vi.fn().mockResolvedValue({
        ...first, recordSummary: version === undefined ? legacy : { ...legacy, version },
      });
      const { store, list } = setup(request);
      list();
      await flushPromises();
      expect(store).toMatchObject({ listPhase: "failed", entries: [], recordSummary: null, nextCursor: null });
      expect(request).toHaveBeenCalledTimes(1);
    });

    it("refreshes a keyword-only scope on runtimes without numeric token support", async () => {
      const native = JSON;
      const request = vi.fn().mockResolvedValue(first);
      const { list, refresh } = setup(request);
      const base = scopedQuery();
      const query = { ...base, recordScope: { ...base.recordScope!, filters: [] } };
      vi.stubGlobal("JSON", { parse: (text: string, revive?: (k: string, value: unknown) => unknown) =>
        native.parse(text, revive ? (key, value: unknown) => revive(key, value) : undefined), stringify: native.stringify });
      try {
        list(query);
        await flushPromises();
        refresh();
        await flushPromises();
        expect(request).toHaveBeenCalledTimes(2);
        expect(request.mock.calls[1]![1].query.recordScope).toEqual(query.recordScope);
      } finally { vi.unstubAllGlobals(); }
    });

    it("preserves exact filter values through the list and its refresh", async () => {
      const request = vi.fn().mockResolvedValue(first);
      const { list, refresh } = setup(request);
      const tokens = "[9007199254740993,1.0000000000000001]";
      const query = scopedQuery();
      const parsed = parseGridStateJson(JSON.stringify(query).replace("[10,20]", tokens)) as typeof query;
      list(parsed);
      await flushPromises();
      refresh();
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(2);
      for (const call of request.mock.calls) expect(JSON.stringify(call[1].query.recordScope)).toContain(tokens);
    });

    it("isolates nested filter edits, clears changed scopes immediately and ignores late results", async () => {
      const late = lateDeferred<unknown>();
      const plain = { entries: [entry()], nextCursor: null, topologyRevision: 2 };
      const request = vi.fn().mockResolvedValueOnce(plain).mockResolvedValueOnce(first)
        .mockReturnValueOnce(late.promise).mockResolvedValueOnce(second).mockResolvedValueOnce(plain);
      const { store, list, refresh } = setup(request);
      list(defaultDocumentQuery("报告"));
      await flushPromises();
      const range = [10, 20];
      list(scopedQuery(range));
      expect(store.entries).toEqual([]);
      await flushPromises();
      expect(store.recordSummary).toEqual(recordSummary);
      store.selectAt(0);
      range[1] = 50;
      refresh();
      expect(request.mock.calls[2]?.[1].query.recordScope).toEqual({
        tableId: "orders", keyword: "华北",
        filters: [{ groupLogic: "OR", filters: [{ field: "amount", operator: "between", value: [10, 20] }] }],
      });
      list(scopedQuery(range));
      expect(store).toMatchObject({ entries: [], selectedHandles: [], recordSummary: null });
      await flushPromises();
      late.resolve(first);
      await flushPromises();
      expect(store.entries.map(item => item.entryHandle)).toEqual(["other"]);
      expect(store.nextCursor).toBeNull();
      list(defaultDocumentQuery("报告"));
      expect(store).toMatchObject({ entries: [], recordSummary: null });
      await flushPromises();
      expect(store.listPhase).toBe("ready");
    });

    it.each([true, false])("reacquires the scoped range with fresh cursors (consistent summary: %s)", async consistent => {
      const changed = { ...recordSummary, documentCount: 3 };
      const request = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
        .mockResolvedValueOnce({ ...first, recordSummary: changed, nextCursor: "fresh" })
        .mockResolvedValueOnce({ ...second, entries: [{ ...other, entryHandle: "renewed" }],
          recordSummary: consistent ? changed : recordSummary });
      const { store, list, refresh } = setup(request);
      list();
      await flushPromises();
      list(scopedQuery(undefined, "more"));
      await flushPromises();
      expect(store.entries.map(item => item.entryHandle)).toEqual(["entry-1", "other"]);
      store.selectAt(1);
      refresh();
      await flushPromises();
      expect(request.mock.calls.slice(2).map(([, payload]) => payload.query)).toEqual([
        scopedQuery(), scopedQuery(undefined, "fresh"),
      ]);
      if (consistent) {
        expect(store).toMatchObject({ listPhase: "ready", primaryHandle: "renewed", recordSummary: changed });
      } else {
        expect(store).toMatchObject({ listPhase: "failed", entries: [], primaryHandle: null, recordSummary: null });
      }
    });

    it.each([
      { failure: "lost scope", query: defaultDocumentQuery("报告", "more") },
      { failure: "changed predicate", query: scopedQuery([10, 30], "more") },
      { failure: "stale cursor", query: scopedQuery(undefined, "expired") },
      { failure: "missing summary", patch: { recordSummary: undefined } },
      { failure: "changed scope counts", patch: { recordSummary: { ...recordSummary, linkedRecords: 2 } } },
      { failure: "equal counts but changed version", patch: { recordSummary: { ...recordSummary, version: "new" } } },
      { failure: "changed topology", patch: { topologyRevision: 2 } },
      { failure: "duplicate document", patch: { entries: [entry({ entryHandle: "duplicate" })] } },
      { failure: "cursor beyond total", patch: { nextCursor: "extra" } },
      { failure: "host expiry" },
    ])("discards incomplete results after $failure and retries the original scope", async ({ query, patch }) => {
      const request = vi.fn().mockResolvedValueOnce(first);
      if (patch) request.mockResolvedValueOnce({ ...second, ...patch });
      else if (!query) request.mockRejectedValueOnce(new Error("列表已变化，请刷新"));
      request.mockResolvedValueOnce(first);
      const { store, list, refresh } = setup(request);
      list();
      await flushPromises();
      store.selectAt(0);
      list(query ?? scopedQuery(undefined, "more"));
      await flushPromises();
      expect(store).toMatchObject({
        listPhase: "failed", entries: [], primaryHandle: null, nextCursor: null, recordSummary: null,
      });
      if (query) expect(request).toHaveBeenCalledTimes(1);
      refresh();
      await flushPromises();
      expect(request.mock.calls.at(-1)?.[1].query).toEqual(scopedQuery());
      expect(store).toMatchObject({ listPhase: "ready", recordSummary });
    });
  });

  it("ignores only a retired grant failure and keeps a current open failure visible", async () => {
    const open = lateDeferred<unknown>();
    const failure = new BridgeOperationError({ code: "DOCUMENT_HANDLE_INVALID", message: "失效的文件授权" });
    const request = vi.fn()
      .mockResolvedValueOnce({ topologyRevision: 1, entries: [entry()], nextCursor: null })
      .mockReturnValueOnce(open.promise)
      .mockResolvedValueOnce({ topologyRevision: 2, entries: [entry({ entryHandle: "new" })], nextCursor: null })
      .mockRejectedValueOnce(failure);
    setHostBridgeForTesting({ request, on: vi.fn(() => () => {}) } as unknown as HostBridge);
    const service = useDocumentWorkspaceService();
    const store = useDocumentWorkspaceStore();
    service.refreshChangedDocuments();
    await flushPromises();
    store.selectAt(0);
    service.dispatch({ type: "document.openRequested", entryHandle: "entry-1" });
    service.refreshChangedDocuments();
    await flushPromises();
    open.reject(failure);
    await flushPromises();
    expect(store).toMatchObject({ phase: "ready", primaryHandle: "new", lastError: null });
    service.dispatch({ type: "document.openRequested", entryHandle: "new" });
    await flushPromises();
    expect(store).toMatchObject({ phase: "failed", lastError: failure.message });
  });

  it("refreshes from a workspace-changed notice with the last full query and a reset cursor", async () => {
    const handlers = new Map<string, (payload: never) => void>();
    const request = vi.fn(async (_type: string, _payload: Record<string, unknown>) => ({
      entries: [entry()],
      nextCursor: "cursor-2",
      topologyRevision: 2,
    }));
    setHostBridgeForTesting({
      request,
      notify: vi.fn(),
      notifyWithAdditionalObjects: vi.fn(() => false),
      on: vi.fn((type: string, handler: (payload: never) => void) => {
        handlers.set(type, handler);
        return () => handlers.delete(type);
      }),
    } as unknown as HostBridge);
    const service = useDocumentWorkspaceService();

    const filteredQuery: FileDocumentQuery = {
      logic: "or",
      filters: [
        { field: "extension", operator: "eq", value: ".pdf" },
        { field: "sizeBytes", operator: "gt", value: 1024 },
      ],
      sort: [{ field: "relativePath", direction: "asc" }],
      limit: 25,
      cursor: null,
    };
    service.dispatch({
      type: "document.listRequested",
      scope: { kind: "global" },
      authority: "workspace",
      query: filteredQuery,
    });
    await flushPromises();
    service.dispatch({
      type: "document.listRequested",
      scope: { kind: "global" },
      authority: "workspace",
      query: { ...filteredQuery, cursor: "cursor-2" },
    });
    await flushPromises();

    const store = useDocumentWorkspaceStore();
    store.selectAt(0);
    store.showInspector("history");
    const restoredRevisionId = "33333333-3333-4333-8333-333333333333";
    request.mockResolvedValueOnce({
      entries: [entry({ entryHandle: "restored-handle", effectiveRevisionId: restoredRevisionId })],
      nextCursor: "cursor-2", topologyRevision: 3,
    });
    handlers.get("document.workspaceChanged")?.({ reason: "restore", affectedCount: 1 } as never);
    await flushPromises();

    // A successful change notice may only reset pagination to the first
    // page; silently dropping the user's active filters is a stale refresh.
    const refresh = request.mock.calls.at(-1)?.[1] as { query: FileDocumentQuery };
    expect(refresh.query).toEqual({ ...filteredQuery, cursor: null });
    expect(store.selectedHandles).toEqual(["restored-handle"]);
    expect(store.primaryEntry).toMatchObject({
      entryHandle: "restored-handle", effectiveRevisionId: restoredRevisionId,
    });
    expect(store.inspectorTab).toBe("history");
    service.dispatch({
      type: "document.listRequested", scope: { kind: "record", collection: "orders", itemId: 7 },
      authority: "workspace", query: defaultDocumentQuery(),
    });
    await flushPromises();
    expect(store.selectedHandles).toEqual([]);
    expect(store.primaryHandle).toBeNull();
    expect(store.inspectorTab).toBe("preview");
  });

  it.each([
    ["success", false], ["failure", false], ["success", true], ["failure", true],
  ] as const)(
    "ignores an old restore refresh %s after the workspace epoch resets (new page loaded: %s)",
    async (outcome, loadCurrent) => {
      const session = useWorkspaceSessionStore();
      session.configureCapabilities(["workspace.session.v2"]);
      const applySession = (workspaceId: string, sessionEpoch: number) => session.applySession({
        contractVersion: "2.0", workspaceId, sessionEpoch,
        state: "openedWritable", openMode: "writable", writable: true,
        provisional: false, phase: "idle", errorCode: null,
      });
      applySession("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 1);
      const handlers = new Map<string, (payload: never) => void>();
      let finishRefresh!: (payload: unknown) => void;
      let rejectRefresh!: (reason: unknown) => void;
      const request = vi.fn()
        .mockResolvedValueOnce({ entries: [entry()], nextCursor: null, topologyRevision: 1 })
        .mockImplementationOnce(() => new Promise((resolve, reject) => {
          finishRefresh = resolve;
          rejectRefresh = reject;
        }));
      setHostBridgeForTesting({
        request,
        on: vi.fn((type: string, handler: (payload: never) => void) => {
          handlers.set(type, handler);
          return () => handlers.delete(type);
        }),
      } as unknown as HostBridge);
      const service = useDocumentWorkspaceService();
      service.dispatch({ type: "document.listRequested", scope: { kind: "global" },
        authority: "workspace", query: defaultDocumentQuery() });
      await flushPromises();
      const store = useDocumentWorkspaceStore();
      store.selectAt(0);
      store.showInspector("history");
      handlers.get("document.workspaceChanged")?.({ reason: "restore", affectedCount: 1 } as never);
      applySession("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", 2);
      expect(store.entries).toEqual([]);
      if (loadCurrent) {
        request.mockResolvedValueOnce({
          entries: [entry({ entryHandle: "current-workspace-handle" })],
          nextCursor: null, topologyRevision: 3,
        });
        service.dispatch({ type: "document.listRequested", scope: { kind: "global" },
          authority: "workspace", query: defaultDocumentQuery() });
        await flushPromises();
        store.selectAt(0);
        store.showInspector("history");
      }
      if (outcome === "success") finishRefresh({
        entries: [entry({ entryHandle: "retired-workspace-handle" })],
        nextCursor: null, topologyRevision: 2,
      });
      else rejectRefresh(new Error("retired-workspace-failure"));
      await flushPromises();
      if (loadCurrent) {
        expect(store.entries[0]?.entryHandle).toBe("current-workspace-handle");
        expect(store.selectedHandles).toEqual(["current-workspace-handle"]);
        expect(store.primaryHandle).toBe("current-workspace-handle");
        expect(store.inspectorTab).toBe("history");
        expect(store.phase).toBe("ready");
      } else {
        expect(store.entries).toEqual([]);
        expect(store.selectedHandles).toEqual([]);
        expect(store.primaryHandle).toBeNull();
        expect(store.inspectorTab).toBe("preview");
        expect(store.phase).toBe("idle");
      }
      expect(store.lastError).toBeNull();
    },
  );

  it("retires a pending list and removes notifications when its Vue scope is disposed", async () => {
    const handlers = new Map<string, (payload: never) => void>();
    let finishList!: (payload: unknown) => void;
    setHostBridgeForTesting({
      request: vi.fn(() => new Promise(resolve => { finishList = resolve; })),
      on: vi.fn((type: string, handler: (payload: never) => void) => {
        handlers.set(type, handler);
        return () => handlers.delete(type);
      }),
    } as unknown as HostBridge);
    const scope = effectScope();
    const service = scope.run(() => useDocumentWorkspaceService())!;
    service.dispatch({ type: "document.listRequested", scope: { kind: "global" },
      authority: "workspace", query: defaultDocumentQuery() });
    scope.stop();
    finishList({ entries: [entry()], nextCursor: null, topologyRevision: 1 });
    await flushPromises();
    expect(handlers.size).toBe(0);
    expect(useDocumentWorkspaceStore().entries).toEqual([]);
  });
  it.each(["success", "error"])("ignores a list %s during the next name's debounce window", async (outcome) => {
    const pending = lateDeferred<unknown>();
    setHostBridgeForTesting({
      request: vi.fn(() => pending.promise),
      on: vi.fn(() => () => undefined),
    } as unknown as HostBridge);
    const store = useDocumentWorkspaceStore();
    useDocumentWorkspaceService().dispatch({
      type: "document.listRequested", scope: { kind: "global" },
      authority: "workspace", query: defaultDocumentQuery(),
    });
    store.setQuery("a different name");
    if (outcome === "success") pending.resolve({ entries: [entry()], nextCursor: "old", topologyRevision: 1 });
    else pending.reject(Error("old failure"));
    await flushPromises();
    expect(store.entries).toEqual([]);
    expect(store.lastError).toBeNull();
    expect(store.nextCursor).toBeNull();
  });

  it.each([
    { nextCursor: 1 },
    { topologyRevision: -1 },
    { entries: [entry({ sizeBytes: -1 })] },
    { entries: [entry({ entryHandle: "" })] },
    { entries: [entry(), entry({ documentId: "22222222-2222-4222-8222-222222222222" })] },
  ])("rejects a malformed document page atomically %j", async patch => {
    setHostBridgeForTesting({
      request: vi.fn(async () => ({ entries: [entry()], nextCursor: null, topologyRevision: 1, ...patch })),
      on: vi.fn(() => () => undefined),
    } as unknown as HostBridge);
    useDocumentWorkspaceService().dispatch({
      type: "document.listRequested", scope: { kind: "global" },
      authority: "workspace", query: defaultDocumentQuery(),
    });
    await flushPromises();
    expect(useDocumentWorkspaceStore()).toMatchObject({ phase: "failed", entries: [], nextCursor: null });
  });

  it("ignores an older file-list response that completes after a newer query", async () => {
    let resolveOlder!: (value: unknown) => void;
    const older = new Promise((resolve) => { resolveOlder = resolve; });
    const request = vi.fn()
      .mockImplementationOnce(() => older)
      .mockResolvedValueOnce({
        entries: [entry({ displayName: "newer.pdf" })],
        nextCursor: null,
        topologyRevision: 3,
      });
    setHostBridgeForTesting({
      request,
      notify: vi.fn(),
      notifyWithAdditionalObjects: vi.fn(() => false),
      on: vi.fn(() => () => undefined),
    } as unknown as HostBridge);
    const service = useDocumentWorkspaceService();

    service.dispatch({
      type: "document.listRequested",
      scope: { kind: "global" },
      authority: "workspace",
      query: defaultDocumentQuery("older"),
    });
    service.dispatch({
      type: "document.listRequested",
      scope: { kind: "global" },
      authority: "workspace",
      query: defaultDocumentQuery("newer"),
    });
    await flushPromises();
    expect(useDocumentWorkspaceStore().entries[0]?.displayName).toBe("newer.pdf");

    resolveOlder({
      entries: [entry({ displayName: "older.pdf" })],
      nextCursor: null,
      topologyRevision: 2,
    });
    await flushPromises();
    expect(useDocumentWorkspaceStore().entries[0]?.displayName).toBe("newer.pdf");
    expect(useDocumentWorkspaceStore().topologyRevision).toBe(3);
  });

  it.each(["PREVIEW_HANDLER_FAILED", "DOCUMENT_CAPABILITY_DENIED"])("only falls back from a system preview error: %s", async code => {
    const request = vi.fn(async () => { throw new BridgeOperationError({ code, message: "preview failed" }); });
    setHostBridgeForTesting({ request, on: () => () => undefined } as unknown as HostBridge);
    const service = useDocumentWorkspaceService();
    const store = useDocumentWorkspaceStore();
    store.setEntries([{ ...entry(), availability: "available", status: "active",
      capabilities: ["preview", "inlinePreview"] }]);
    service.dispatch({ type: "document.previewRequested", entryHandle: "entry-1" });
    await flushPromises();
    expect(request).toHaveBeenCalledWith("document.previewRequested", { entryHandle: "entry-1" });
    expect(store.previewFallback).toBe(code === "PREVIEW_HANDLER_FAILED" ? "entry-1" : null);
    if (code === "DOCUMENT_CAPABILITY_DENIED") expect(store.phase).toBe("failed");
  });

  it("routes all notification/request intents and keeps failures stable", async () => {
    const notify = vi.fn();
    const request = vi.fn(async (type: string) => {
      if (type === "document.previewRequested") throw "preview.offline";
      return {};
    });
    setHostBridgeForTesting({
      request,
      notify,
      notifyWithAdditionalObjects: vi.fn(() => false),
      on: vi.fn(() => () => undefined),
    } as unknown as HostBridge);
    const service = useDocumentWorkspaceService();

    for (const intent of [
      { type: "document.importRequested", scope: { kind: "global" } },
      { type: "document.dragOutRequested", handle: "drag-1" },
      { type: "document.relinkRequested", handle: "relink-1" },
      { type: "document.openRequested", entryHandle: "entry-1" },
      { type: "document.previewRequested", entryHandle: "entry-1" },
      { type: "document.revealRequested", entryHandle: "entry-1" },
    ] as DocumentWorkspaceIntent[]) service.dispatch(intent);
    await flushPromises();

    const originId = notify.mock.calls[0]?.[1].originId;
    expect(originId).toEqual(expect.any(String));
    expect(notify).toHaveBeenCalledWith("document.importRequested", { scope: { kind: "global" }, originId });
    expect(notify).toHaveBeenCalledWith("document.dragOutRequested", { handle: "drag-1", originId });
    expect(notify).toHaveBeenCalledWith("document.relinkRequested", { handle: "relink-1", originId });
    expect(request).toHaveBeenCalledWith("document.openRequested", { entryHandle: "entry-1" });
    expect(request).toHaveBeenCalledWith("document.revealRequested", { entryHandle: "entry-1" });
    expect(useDocumentWorkspaceStore()).toMatchObject({ phase: "failed", lastError: "preview.offline" });
  });

  it.each(["switch", "remount"])("ignores retired native document notifications after %s", async (retirement) => {
    const handlers = new Map<string, (payload: never) => void>();
    const notify = vi.fn<(type: string, payload: { originId?: string }) => void>();
    const request = vi.fn(async () => ({
      entries: [entry()], nextCursor: null, topologyRevision: 1,
    }));
    setHostBridgeForTesting({
      notify,
      request,
      on: vi.fn((type: string, handler: (payload: never) => void) => {
        handlers.set(type, handler);
        return () => handlers.delete(type);
      }),
    } as unknown as HostBridge);

    openWorkspace("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 1);
    let scope = effectScope();
    let service = scope.run(useDocumentWorkspaceService)!;
    const importIntent = { type: "document.importRequested", scope: { kind: "global" } } as const;
    service.dispatch(importIntent);
    const retiredOriginId = notify.mock.lastCall![1].originId ?? "retired-origin";

    try {
      if (retirement === "switch") {
        openWorkspace("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", 2);
      } else {
        scope.stop();
        vi.mocked(crypto.randomUUID).mockReturnValueOnce("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
        scope = effectScope();
        service = scope.run(useDocumentWorkspaceService)!;
      }
      service.dispatch({
        type: "document.listRequested", scope: { kind: "global" },
        authority: "workspace", query: defaultDocumentQuery(),
      });
      await flushPromises();

      const store = useDocumentWorkspaceStore();
      handlers.get("document.operationFailed")?.({
        message: "retired native failure", code: "DOCUMENT_IMPORT_FAILED", originId: retiredOriginId,
      } as never);
      expect(store).toMatchObject({ phase: "ready", lastError: null, lastErrorCode: null });

      handlers.get("document.workspaceChanged")?.({
        reason: "import", affectedCount: 1, originId: retiredOriginId,
      } as never);
      expect(request).toHaveBeenCalledTimes(1);
      expect(store.entries).toHaveLength(1);

      service.dispatch(importIntent);
      const { originId } = notify.mock.lastCall![1];
      expect(originId).toEqual(expect.any(String));
      expect(originId).not.toBe(retiredOriginId);
      handlers.get("document.workspaceChanged")?.({
        reason: "import", affectedCount: 1, originId,
      } as never);
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(2);

      handlers.get("document.operationFailed")?.({
        message: "current native failure", code: "DOCUMENT_IMPORT_FAILED", originId,
      } as never);
      expect(store).toMatchObject({
        phase: "failed", lastError: "current native failure", lastErrorCode: "DOCUMENT_IMPORT_FAILED",
      });
    } finally {
      scope.stop();
    }
  });

  it("completes, rejects, cancels, and fails revision diff operations", async () => {
    const valid = {
      outcome: "ready",
      failure: null,
      session: {
        contractVersion: "2.0", sessionId: "55555555-5555-4555-8555-555555555555",
        entryHandle: "entry-1",
        historicalRevisionId: "33333333-3333-4333-8333-333333333333",
        effectiveRevisionId: "22222222-2222-4222-8222-222222222222",
        format: "text", provider: "builtIn", fidelity: "structural",
        summary: { totalChangeGroups: 0, rawRevisionCount: 0, insertions: 0, deletions: 0,
          replacements: 0, moves: 0, formattingChanges: 0, tableChanges: 0, commentChanges: 0, otherChanges: 0 },
        coverage: { truncated: false, areas: [{ area: "visibleText", status: "covered" }] },
        warnings: [], canOpenComparisonArtifact: false, canExportComparisonArtifact: false,
      },
    };
    let result: unknown = valid;
    const request = vi.fn(async (type: string) => {
      if (type === "document.diffRequested") return result;
      if (type === "document.diffCancelRequested") return {};
      if (type === "document.diffPageRequested") return { outcome: "ready", failure: null,
        page: { sessionId: valid.session.sessionId, changes: [], nextCursor: null } };
      return {};
    });
    setHostBridgeForTesting({
      request,
      notify: vi.fn(),
      notifyWithAdditionalObjects: vi.fn(() => false),
      on: vi.fn(() => () => undefined),
    } as unknown as HostBridge);
    const service = useDocumentWorkspaceService();
    const store = useDocumentWorkspaceStore();

    service.dispatch({
      type: "document.diffRequested",
      entryHandle: "entry-1",
      operationId: "op-1",
      historicalRevisionId: valid.session.historicalRevisionId,
      expectedEffectiveRevisionId: valid.session.effectiveRevisionId,
    });
    await flushPromises();
    expect(store.diffPhase).toBe("ready");
    expect(store.diffResult).toEqual(valid);

    result = { ...valid, unexpected: true };
    service.dispatch({
      type: "document.diffRequested",
      entryHandle: "entry-1",
      operationId: "op-2",
      historicalRevisionId: valid.session.historicalRevisionId,
      expectedEffectiveRevisionId: valid.session.effectiveRevisionId,
    });
    await flushPromises();
    expect(store.diffPhase).toBe("failed");
    expect(store.diffError).toContain("unknown or missing fields");

    service.dispatch({ type: "document.diffCancelRequested", entryHandle: "entry-1", operationId: "op-2" });
    await flushPromises();
    expect(store.diffPhase).toBe("idle");
    expect(request).toHaveBeenCalledWith("document.diffCancelRequested", {
      entryHandle: "entry-1",
      operationId: "op-2",
    });

    request.mockRejectedValueOnce(new Error("diff.io"));
    service.dispatch({
      type: "document.diffRequested",
      entryHandle: "entry-1",
      operationId: "op-3",
      historicalRevisionId: valid.session.historicalRevisionId,
      expectedEffectiveRevisionId: valid.session.effectiveRevisionId,
    });
    await flushPromises();
    expect(store.diffError).toBe("diff.io");

    let finishLate: (value: unknown) => void = () => undefined;
    request.mockImplementationOnce(() => new Promise(resolve => { finishLate = resolve; }));
    service.dispatch({ type: "document.diffRequested", entryHandle: "entry-1", operationId: "late",
      historicalRevisionId: valid.session.historicalRevisionId,
      expectedEffectiveRevisionId: valid.session.effectiveRevisionId });
    service.dispatch({ type: "document.diffCancelRequested", entryHandle: "entry-1", operationId: "late" });
    await flushPromises();
    const phaseBeforeCleanup = store.phase;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    request.mockRejectedValueOnce(new Error("retired diff close failed"));
    finishLate(valid);
    await flushPromises();
    expect(store.phase).toBe(phaseBeforeCleanup);
    expect(store.lastError).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("retired diff close failed"));
    expect(store.diffResult).toBeNull();
    expect(store.diffPhase).toBe("idle");
    expect(request).toHaveBeenCalledWith("document.diffCloseRequested", { sessionId: valid.session.sessionId });
  });

  it("exposes preview/reveal/external-drop intents and ignores cancellation without an operation", () => {
    const intents: DocumentWorkspaceIntent[] = [];
    const service = createDocumentWorkspaceService((intent) => intents.push(intent));
    const file = new File(["x"], "x.txt");
    service.preview("entry-1");
    service.reveal("entry-1");
    service.externalDrop({ kind: "global" }, [file]);
    service.cancelDiff("missing");
    service.cancelDiff("entry-1", "explicit-op");
    expect(intents).toEqual([
      { type: "document.previewRequested", entryHandle: "entry-1" },
      { type: "document.revealRequested", entryHandle: "entry-1" },
      { type: "document.externalDropRequested", scope: { kind: "global" }, files: [file] },
      { type: "document.diffCancelRequested", entryHandle: "entry-1", operationId: "explicit-op" },
    ]);
  });

  it("rejects non-canonical document identities before they enter the store", async () => {
    setHostBridgeForTesting({
      request: vi.fn(async () => ({
        entries: [entry({ documentId: "not-a-uuid" })],
        nextCursor: null,
        topologyRevision: 1,
      })),
      on: vi.fn(() => () => undefined),
    } as unknown as HostBridge);
    useDocumentWorkspaceService().dispatch({
      type: "document.listRequested",
      scope: { kind: "global" },
      authority: "workspace",
      query: defaultDocumentQuery(),
    });
    await flushPromises();
    expect(useDocumentWorkspaceStore()).toMatchObject({
      phase: "failed",
      lastError: "文件列表数据不完整，请刷新后重试。",
    });
  });

  it("keeps the next workspace ready when a preview failure settled before the rotation lands after its list", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    openWorkspace("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 1);
    const late = lateDeferred<unknown>();
    let listedHandle = "workspace-a-handle";
    const request = vi.fn((type: string) => type === "document.previewRequested"
      ? late.promise
      : Promise.resolve({ entries: [entry({ entryHandle: listedHandle })], nextCursor: null, topologyRevision: 1 }));
    setHostBridgeForTesting({ request, on: vi.fn(() => () => undefined) } as unknown as HostBridge);
    const service = useDocumentWorkspaceService();
    service.dispatch({ type: "document.listRequested", scope: { kind: "global" },
      authority: "workspace", query: defaultDocumentQuery() });
    await flushPromises();
    service.dispatch({ type: "document.previewRequested", entryHandle: "workspace-a-handle" });

    // The host has already rejected, but the awaiting continuation has not
    // run yet. Ownership changes inside that window, and workspace B's list
    // settles before the stale continuation gets its turn.
    late.reject(new Error("preview.timedOut"));
    openWorkspace("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", 2);
    listedHandle = "workspace-b-handle";
    service.dispatch({ type: "document.listRequested", scope: { kind: "global" },
      authority: "workspace", query: defaultDocumentQuery() });
    await flushPromises();

    const store = useDocumentWorkspaceStore();
    expect(store.entries.map((item) => item.entryHandle)).toEqual(["workspace-b-handle"]);
    expect(store).toMatchObject({ phase: "ready", lastError: null, lastErrorCode: null });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("document.previewRequested");
    expect(String(warn.mock.calls[0]?.[0])).toContain("preview.timedOut");

    // The live owner in workspace B still reports its own failure.
    request.mockImplementationOnce(() => Promise.reject(new Error("preview.offline")));
    service.dispatch({ type: "document.previewRequested", entryHandle: "workspace-b-handle" });
    await flushPromises();
    expect(store).toMatchObject({ phase: "failed", lastError: "preview.offline" });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("keeps a new instance's page ready when a disposed instance's late reveal failure lands after it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const late = lateDeferred<unknown>();
    let listedHandle = "first-handle";
    const request = vi.fn((type: string) => type === "document.revealRequested"
      ? late.promise
      : Promise.resolve({ entries: [entry({ entryHandle: listedHandle })], nextCursor: null, topologyRevision: 1 }));
    setHostBridgeForTesting({ request, on: vi.fn(() => () => undefined) } as unknown as HostBridge);
    const scope = effectScope();
    const retired = scope.run(() => useDocumentWorkspaceService())!;
    retired.dispatch({ type: "document.listRequested", scope: { kind: "global" },
      authority: "workspace", query: defaultDocumentQuery() });
    await flushPromises();
    retired.dispatch({ type: "document.revealRequested", entryHandle: "first-handle" });

    late.reject(new Error("reveal.io"));
    scope.stop();
    const current = useDocumentWorkspaceService();
    listedHandle = "second-handle";
    current.dispatch({ type: "document.listRequested", scope: { kind: "global" },
      authority: "workspace", query: defaultDocumentQuery() });
    await flushPromises();

    const store = useDocumentWorkspaceStore();
    expect(store.entries.map((item) => item.entryHandle)).toEqual(["second-handle"]);
    expect(store).toMatchObject({ phase: "ready", lastError: null });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("document.revealRequested");

    // A disposed instance starts no further host work against the shared store.
    const calls = request.mock.calls.length;
    retired.dispatch({ type: "document.openRequested", entryHandle: "first-handle" });
    await flushPromises();
    expect(request).toHaveBeenCalledTimes(calls);
    expect(store).toMatchObject({ phase: "ready", lastError: null });
  });

  it.each(["switch", "dispose"])("releases the old diff session after %s without failing the next page", async (retirement) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    openWorkspace("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 1);
    const sessionId = "55555555-5555-4555-8555-555555555555";
    const historicalRevisionId = "33333333-3333-4333-8333-333333333333";
    const effectiveRevisionId = "22222222-2222-4222-8222-222222222222";
    const lateClose = lateDeferred<unknown>();
    let listedHandle = "workspace-a-handle";
    const request = vi.fn((type: string) => {
      if (type === "document.diffRequested") return Promise.resolve({
        outcome: "ready", failure: null,
        session: {
          contractVersion: "2.0", sessionId, entryHandle: "workspace-a-handle",
          historicalRevisionId, effectiveRevisionId,
          format: "text", provider: "builtIn", fidelity: "structural",
          summary: { totalChangeGroups: 0, rawRevisionCount: 0, insertions: 0, deletions: 0,
            replacements: 0, moves: 0, formattingChanges: 0, tableChanges: 0, commentChanges: 0, otherChanges: 0 },
          coverage: { truncated: false, areas: [{ area: "visibleText", status: "covered" }] },
          warnings: [], canOpenComparisonArtifact: false, canExportComparisonArtifact: false,
        },
      });
      if (type === "document.diffPageRequested") return Promise.resolve({ outcome: "ready", failure: null,
        page: { sessionId, changes: [], nextCursor: null } });
      if (type === "document.diffCloseRequested") return lateClose.promise;
      return Promise.resolve({ entries: [entry({ entryHandle: listedHandle })], nextCursor: null, topologyRevision: 1 });
    });
    setHostBridgeForTesting({ request, on: vi.fn(() => () => undefined) } as unknown as HostBridge);
    const scope = effectScope();
    let service = scope.run(() => useDocumentWorkspaceService())!;
    service.dispatch({ type: "document.listRequested", scope: { kind: "global" },
      authority: "workspace", query: defaultDocumentQuery() });
    await flushPromises();
    service.dispatch({ type: "document.diffRequested", entryHandle: "workspace-a-handle", operationId: "op-1",
      historicalRevisionId, expectedEffectiveRevisionId: effectiveRevisionId });
    await flushPromises();
    const store = useDocumentWorkspaceStore();
    expect(store.diffPhase).toBe("ready");
    expect(store.diffResult?.session?.sessionId).toBe(sessionId);

    if (retirement === "dispose") {
      scope.stop();
      service = useDocumentWorkspaceService();
    } else {
      openWorkspace("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", 2);
    }
    expect(request).toHaveBeenCalledWith("document.diffCloseRequested", { sessionId });
    listedHandle = "workspace-b-handle";
    service.dispatch({ type: "document.listRequested", scope: { kind: "global" },
      authority: "workspace", query: defaultDocumentQuery() });
    await flushPromises();
    lateClose.reject(new Error("diffClose.io"));
    await flushPromises();

    expect(store.entries.map((item) => item.entryHandle)).toEqual(["workspace-b-handle"]);
    expect(store).toMatchObject({ phase: "ready", lastError: null, diffPhase: "idle", diffResult: null });
    expect(request.mock.calls.filter(([type]) => type === "document.diffCloseRequested")).toEqual([
      ["document.diffCloseRequested", { sessionId }],
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(sessionId);
    expect(String(warn.mock.calls[0]?.[0])).toContain("diffClose.io");
  });

  it.each(["close", "page failure"])("releases a diff once after %s without affecting the next session", async (retirement) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const previousSessionId = "55555555-5555-4555-8555-555555555555";
    const nextSessionId = "66666666-6666-4666-8666-666666666666";
    const historicalRevisionId = "33333333-3333-4333-8333-333333333333";
    const effectiveRevisionId = "22222222-2222-4222-8222-222222222222";
    const lateClose = lateDeferred<unknown>();
    const request = vi.fn(async (type: string, payload: { entryHandle?: string; sessionId?: string; cursor?: string | null }) => {
      if (type === "document.diffRequested") return {
        outcome: "ready", failure: null,
        session: {
          contractVersion: "2.0", sessionId: payload.entryHandle === "previous" ? previousSessionId : nextSessionId,
          entryHandle: payload.entryHandle, historicalRevisionId, effectiveRevisionId,
          format: "text", provider: "builtIn", fidelity: "structural",
          summary: { totalChangeGroups: 0, rawRevisionCount: 0, insertions: 0, deletions: 0,
            replacements: 0, moves: 0, formattingChanges: 0, tableChanges: 0, commentChanges: 0, otherChanges: 0 },
          coverage: { truncated: false, areas: [{ area: "visibleText", status: "covered" }] },
          warnings: [], canOpenComparisonArtifact: false, canExportComparisonArtifact: false,
        },
      };
      if (type === "document.diffPageRequested") {
        if (payload.cursor !== null) throw new Error("diffPage.io");
        return { outcome: "ready", failure: null, page: { sessionId: payload.sessionId, changes: [], nextCursor: null } };
      }
      if (type === "document.diffCloseRequested" && payload.sessionId === previousSessionId) return lateClose.promise;
      return { entries: [entry({ entryHandle: "next" })], nextCursor: null, topologyRevision: 1 };
    });
    setHostBridgeForTesting({ request, on: vi.fn(() => () => undefined) } as unknown as HostBridge);
    const scope = effectScope();
    const service = scope.run(useDocumentWorkspaceService)!;
    const store = useDocumentWorkspaceStore();
    const compare = (entryHandle: string) => service.dispatch({
      type: "document.diffRequested", entryHandle, operationId: entryHandle, historicalRevisionId,
      expectedEffectiveRevisionId: effectiveRevisionId,
    });

    try {
      compare("previous");
      await flushPromises();
      expect(store.diffResult?.session?.sessionId).toBe(previousSessionId);
      if (retirement === "close") {
        service.dispatch({ type: "document.diffCloseRequested", sessionId: previousSessionId });
        expect(store.diffPhase).toBe("idle");
      } else {
        service.dispatch({ type: "document.diffPageRequested", sessionId: previousSessionId, cursor: "next", limit: 50 });
        await flushPromises();
        expect(store).toMatchObject({ diffPhase: "failed", diffError: "diffPage.io", diffPageBusy: false });
      }

      service.dispatch({ type: "document.listRequested", scope: { kind: "global" },
        authority: "workspace", query: defaultDocumentQuery() });
      await flushPromises();
      compare("next");
      await flushPromises();
      lateClose.reject(new Error("diffClose.io"));
      await flushPromises();
      expect(store).toMatchObject({ phase: "ready", lastError: null, diffPhase: "ready", diffError: null });
      expect(store.diffResult?.session?.sessionId).toBe(nextSessionId);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("diffClose.io"));

      const calls = request.mock.calls.length;
      service.dispatch({ type: "document.diffCloseRequested", sessionId: previousSessionId });
      service.dispatch({ type: "document.diffPageRequested", sessionId: previousSessionId, cursor: "next", limit: 50 });
      await flushPromises();
      expect(request.mock.calls).toHaveLength(calls);
      expect(store.diffResult?.session?.sessionId).toBe(nextSessionId);
    } finally {
      scope.stop();
    }
    expect(request.mock.calls.filter(([type]) => type === "document.diffCloseRequested")).toEqual([
      ["document.diffCloseRequested", { sessionId: previousSessionId }],
      ["document.diffCloseRequested", { sessionId: nextSessionId }],
    ]);
  });

  it("exports a comparison from the first entry, binds the reply to the session, and never keeps a stale session alive", async () => {
    const sessionId = "77777777-7777-4777-8777-777777777777";
    const historicalRevisionId = "33333333-3333-4333-8333-333333333333";
    const effectiveRevisionId = "22222222-2222-4222-8222-222222222222";
    let reply: unknown = { sessionId, format: "json", outcome: "saved", failure: null,
      fileName: "报告.diff.33333333-22222222.20260812-100000.json", pagesRead: 3, changeCount: 401 };
    let failure: unknown = null;
    let activeSessionId = sessionId;
    const request = vi.fn(async (type: string) => {
      if (type === "document.diffRequested") return {
        outcome: "ready", failure: null,
        session: {
          contractVersion: "2.0", sessionId: activeSessionId, entryHandle: "export-1", historicalRevisionId, effectiveRevisionId,
          format: "docx", provider: "builtIn", fidelity: "structural",
          summary: { totalChangeGroups: 401, rawRevisionCount: 401, insertions: 0, deletions: 0,
            replacements: 400, moves: 0, formattingChanges: 0, tableChanges: 0, commentChanges: 0, otherChanges: 1 },
          coverage: { truncated: false, areas: [{ area: "visibleText", status: "covered" }] },
          warnings: [], canOpenComparisonArtifact: false, canExportComparisonArtifact: true,
        },
      };
      if (type === "document.diffPageRequested") return { outcome: "ready", failure: null, page: {
        sessionId: activeSessionId, nextCursor: "next", changes: [{ changeId: "99999999-9999-4999-8999-999999999999",
          kind: "other", before: null, after: null, confidence: "exact",
          location: { part: "body", paragraphIndex: 0, sectionIndex: null, nearestHeading: null,
            tableIndex: null, rowIndex: null, columnIndex: null, sheetName: null, cellAddress: null } }],
      } };
      if (type === "document.diffExportRequested") {
        if (failure) throw failure;
        return reply;
      }
      return { entries: [entry({ entryHandle: "export-1" })], nextCursor: null, topologyRevision: 1 };
    });
    setHostBridgeForTesting({ request, on: vi.fn(() => () => undefined) } as unknown as HostBridge);
    const scope = effectScope();
    const service = scope.run(useDocumentWorkspaceService)!;
    const store = useDocumentWorkspaceStore();

    try {
      service.dispatch({ type: "document.listRequested", scope: { kind: "global" }, authority: "workspace", query: defaultDocumentQuery() });
      await flushPromises();
      service.dispatch({ type: "document.diffRequested", entryHandle: "export-1", operationId: "export-1", historicalRevisionId,
        expectedEffectiveRevisionId: effectiveRevisionId });
      await flushPromises();
      expect(store.diffResult?.session?.canExportComparisonArtifact).toBe(true);

      // Saved: the outcome carries the host's page and change counts and the comparison stays usable.
      service.dispatch({ type: "document.diffExportRequested", sessionId, format: "json" });
      expect(store.diffExportBusy).toBe(true);
      expect(store.diffExportOutcome).toBeNull();
      await flushPromises();
      expect(request).toHaveBeenCalledWith("document.diffExportRequested", { sessionId, format: "json" });
      expect(store).toMatchObject({ diffPhase: "ready", diffExportBusy: false,
        diffExportOutcome: { outcome: "saved", format: "json", pagesRead: 3, changeCount: 401, fileName: "报告.diff.33333333-22222222.20260812-100000.json" } });

      // Cancelled picker: no file, no failure, comparison intact.
      reply = { sessionId, format: "html", outcome: "cancelled", failure: null, fileName: null, pagesRead: null, changeCount: null };
      service.dispatch({ type: "document.diffExportRequested", sessionId, format: "html" });
      await flushPromises();
      expect(store).toMatchObject({ diffPhase: "ready", diffExportBusy: false, diffExportError: null,
        diffExportOutcome: { outcome: "cancelled", format: "html" } });

      // A conflict leaves only the export unsuccessful with the host code for the UI to localize.
      failure = new BridgeOperationError({ message: "导出目标不可用", code: "DOCUMENT_EXPORT_CONFLICT" });
      service.dispatch({ type: "document.diffExportRequested", sessionId, format: "html" });
      await flushPromises();
      expect(store).toMatchObject({ diffPhase: "ready", diffExportBusy: false, diffExportOutcome: null, diffExportError: "DOCUMENT_EXPORT_CONFLICT" });

      // A reply bound to another session or format is not accepted as this export's success.
      failure = null;
      reply = { sessionId: "88888888-8888-4888-8888-888888888888", format: "html", outcome: "saved", failure: null, fileName: "x.html", pagesRead: 1, changeCount: 1 };
      service.dispatch({ type: "document.diffExportRequested", sessionId, format: "html" });
      await flushPromises();
      expect(store).toMatchObject({ diffPhase: "ready", diffExportBusy: false, diffExportOutcome: null, diffExportError: "DOCUMENT_DIFF_EXPORT_FAILED" });

      // The host retiring the comparison during export mirrors the retirement here instead of keeping a dead session.
      failure = new BridgeOperationError({ message: "比较会话已失效", code: "DOCUMENT_DIFF_EXPORT_STALE" });
      service.dispatch({ type: "document.diffExportRequested", sessionId, format: "json" });
      await flushPromises();
      expect(store).toMatchObject({ diffPhase: "failed", diffExportBusy: false, diffResult: null, diffError: "exportStale" });
      const calls = request.mock.calls.length;
      service.dispatch({ type: "document.diffExportRequested", sessionId, format: "json" });
      await flushPromises();
      expect(request.mock.calls).toHaveLength(calls);

      // A picker from the previous comparison can return after a second comparison has opened.
      const compare = () => service.dispatch({ type: "document.diffRequested", entryHandle: "export-1",
        operationId: crypto.randomUUID(), historicalRevisionId, expectedEffectiveRevisionId: effectiveRevisionId });
      failure = null;
      compare();
      await flushPromises();
      const late = lateDeferred<unknown>();
      reply = late.promise;
      service.dispatch({ type: "document.diffExportRequested", sessionId, format: "json" });
      expect(store.diffExportBusy).toBe(true);
      activeSessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      compare();
      await flushPromises();
      late.resolve({ sessionId, format: "json", outcome: "saved", fileName: "old.json",
        pagesRead: 3, changeCount: 401, failure: null });
      await flushPromises();
      expect(store).toMatchObject({ diffPhase: "ready", diffExportBusy: false, diffExportOutcome: null,
        diffExportError: null, diffResult: { session: { sessionId: activeSessionId } } });
    } finally {
      scope.stop();
    }
  });

  it("isolates a superseded diff cancellation while still reporting the current cancellation failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const previousCancel = lateDeferred<unknown>();
    const request = vi.fn((type: string, payload: { entryHandle: string }) => {
      if (type === "document.diffRequested") return new Promise(() => undefined);
      if (payload.entryHandle === "previous") return previousCancel.promise;
      return Promise.reject(new Error("current cancellation failed"));
    });
    setHostBridgeForTesting({ request, on: vi.fn(() => () => undefined) } as unknown as HostBridge);
    const scope = effectScope();
    const service = scope.run(useDocumentWorkspaceService)!;
    const store = useDocumentWorkspaceStore();
    store.setPage([], null, 1, false);
    const compare = (handle: string) => service.dispatch({
      type: "document.diffRequested", entryHandle: handle, operationId: handle,
      historicalRevisionId: "33333333-3333-4333-8333-333333333333",
      expectedEffectiveRevisionId: "22222222-2222-4222-8222-222222222222",
    });
    const cancel = (entryHandle: string) => service.dispatch({
      type: "document.diffCancelRequested", entryHandle, operationId: entryHandle,
    });

    try {
      compare("previous");
      cancel("previous");
      expect(store.diffPhase).toBe("idle");
      compare("next");
      previousCancel.reject(new Error("old cancellation failed"));
      await flushPromises();
      expect(store).toMatchObject({ phase: "ready", lastError: null, diffPhase: "busy" });
      expect(store.diffTarget?.entryHandle).toBe("next");
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("old cancellation failed"));

      cancel("next");
      await flushPromises();
      expect(store).toMatchObject({ phase: "failed", lastError: "current cancellation failed", diffPhase: "idle" });
    } finally {
      scope.stop();
    }
  });
});
