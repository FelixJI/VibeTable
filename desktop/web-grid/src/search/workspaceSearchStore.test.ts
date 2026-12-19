import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { SearchHit, SearchStatus } from "@/contracts/generated/workbench";
import { WorkspaceV2RequestError } from "@/services/workspaceV2HostAdapter";
import {
  setWorkspaceV2UiPort,
  type WorkspaceV2UiPort,
} from "@/services/workspaceV2UiPort";
import { useWorkspaceSearchStore } from "./workspaceSearchStore";

const hit = (id: string): SearchHit => ({
  contractVersion: "1.0",
  hitId: id,
  kind: "file",
  canonicalId: id,
  title: id,
  snippet: id,
  highlights: ["value"],
  sourceRevision: `revision-${id}`,
  score: 1,
  revisionTime: "2026-08-12T00:00:00Z",
  metadata: [],
  openTarget: {
    kind: "file",
    tableId: null,
    recordId: null,
    fieldId: null,
    documentId: id,
  },
});

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

const searchStatus = (state: SearchStatus["state"], generation: number): SearchStatus => ({
  state,
  generation,
  checkpoint: null,
  processed: 0,
  total: state === "building" ? 2 : 0,
  errorCode: null,
});

describe("workspaceSearchStore", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setWorkspaceV2UiPort(null);
  });

  it("sends the closed query and appends cursor pages without duplicate hits", async () => {
    const request = vi.fn(async (action: { method: string; params: Record<string, unknown> }) => {
      if (action.method === "workspaceSearch.query") {
        return action.params.cursor
          ? { hits: [hit("b"), hit("c")], nextCursor: null, generation: 3 }
          : { hits: [hit("a"), hit("b")], nextCursor: "cursor-2", generation: 3 };
      }
      throw new Error("unexpected method");
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    store.query = "  财务  ";
    store.logic = "or";
    store.scope = "history";
    store.filters = [{ field: "kind", operator: "eq", value: "file" }];

    await store.search();
    await store.search({ append: true });

    expect(request.mock.calls[0]?.[0]).toEqual({
      method: "workspaceSearch.query",
      params: expect.objectContaining({
        contractVersion: "1.0",
        query: "财务",
        logic: "or",
        scope: "history",
        cursor: null,
        limit: 50,
      }),
    });
    expect(request.mock.calls[1]?.[0].params.cursor).toBe("cursor-2");
    expect(store.hits.map((item) => item.hitId)).toEqual(["a", "b", "c"]);
    expect(store.nextCursor).toBeNull();
  });

  it("retires an in-flight query immediately, even if the user returns to the original text", async () => {
    const pending = deferred<{ hits: SearchHit[]; nextCursor: string; generation: number }>();
    const request = vi.fn().mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ hits: [hit("new")], nextCursor: null, generation: 8 });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    store.query = "old";
    const first = store.search();
    store.query = "other";
    store.query = "old";
    expect(store.canSearch).toBe(true);
    await store.search();
    pending.resolve({ hits: [hit("old")], nextCursor: "wrong", generation: 7 });
    await first;
    expect(store.hits).toEqual([hit("new")]);
    expect(store.nextCursor).toBeNull();
    expect(store.generation).toBe(8);
  });

  it.each(["query", "scope", "logic", "sort", "filter"] as const)(
    "invalidates results, cursors and pending navigation when %s changes",
    async (criterion) => {
      const pending = deferred<{ status: "current"; hit: SearchHit }>();
      const request = vi.fn()
        .mockResolvedValueOnce({ hits: [hit("old")], nextCursor: "page-2", generation: 5 })
        .mockReturnValueOnce(pending.promise);
      setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
      const store = useWorkspaceSearchStore();
      store.query = "order";
      await store.search();
      const opening = store.resolveHit(hit("old"));
      if (criterion === "query") store.query = "";
      if (criterion === "scope") store.scope = "history";
      if (criterion === "logic") store.logic = "or";
      if (criterion === "sort") store.sorts = [{ field: "title", direction: "asc" }];
      if (criterion === "filter") store.setFilter("kind", "eq", "attachment");
      await store.search({ append: true });
      expect(request).toHaveBeenCalledTimes(2);
      expect(store.hits).toEqual([]);
      expect(store.nextCursor).toBeNull();
      expect(store.resolvingHitId).toBeNull();
      pending.resolve({ status: "current", hit: hit("old") });
      expect(await opening).toBeNull();
    },
  );

  it("does not let a rejected old page overwrite a newer request or end its busy state", async () => {
    const newer = deferred<{ hits: SearchHit[]; nextCursor: null; generation: number }>();
    const request = vi.fn()
      .mockResolvedValueOnce({ hits: [hit("first")], nextCursor: "page", generation: 5 })
      .mockRejectedValueOnce(new Error("workspace_search.busy"))
      .mockReturnValueOnce(newer.promise);
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    store.query = "old";
    await store.search();
    const page = store.search({ append: true });
    store.query = "new";
    const next = store.search();
    await page;
    expect(store.searching).toBe(true);
    expect(store.errorCode).toBeNull();
    newer.resolve({ hits: [hit("new")], nextCursor: null, generation: 6 });
    await next;
    expect(store.hits).toEqual([hit("new")]);
  });

  it.each(["cursor_stale", "generation_change"] as const)(
    "keeps the first page but retires an unusable cursor on %s",
    async (reason) => {
      const request = vi.fn().mockResolvedValueOnce({
        hits: [hit("kept")], nextCursor: "page", generation: 8,
      });
      if (reason === "cursor_stale") request.mockRejectedValueOnce(new Error("workspace_search.cursor_stale"));
      else request.mockResolvedValueOnce({ hits: [hit("other")], nextCursor: "another", generation: 9 });
      setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
      const store = useWorkspaceSearchStore();
      store.query = "old";
      await store.search();
      await store.search({ append: true });
      await store.search({ append: true });
      expect(request).toHaveBeenCalledTimes(2);
      expect(store.nextCursor).toBeNull();
      expect(store.hits).toEqual([hit("kept")]);
      expect(store.generation).toBe(8);
      expect(store.errorCode).toBe("workspace_search.cursor_stale");
      request.mockResolvedValueOnce({ hits: [hit("fresh")], nextCursor: null, generation: 9 });
      await store.search();
      expect(store.hits).toEqual([hit("fresh")]);
      expect(store.errorCode).toBeNull();
    },
  );

  it("keeps the latest status when an older read fails and ignores reads during cancellation", async () => {
    const cancel = deferred<SearchStatus>();
    const older = deferred<void>();
    const request = vi.fn()
      .mockImplementationOnce(async () => {
        await older.promise;
        throw new Error("workspace_search.offline");
      })
      .mockResolvedValueOnce(searchStatus("ready", 12))
      .mockReturnValueOnce(cancel.promise);
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    const first = store.refreshStatus();
    await store.refreshStatus();
    older.resolve();
    await first;
    expect(store.status.state).toBe("ready");
    store.status = searchStatus("building", 12);
    const cancelling = store.cancelRebuild();
    await store.refreshStatus();
    await store.rebuild();
    expect(request).toHaveBeenCalledTimes(3);
    cancel.resolve(searchStatus("degraded", 12));
    await cancelling;
    expect(store.cancelling).toBe(false);
  });

  it("clears a recovered index error, without clearing an unrelated query error", async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(Error("workspace_search.disk_full"))
      .mockResolvedValueOnce(searchStatus("ready", 2))
      .mockRejectedValueOnce(Error("workspace_search.busy"))
      .mockResolvedValueOnce(searchStatus("ready", 2));
    setWorkspaceV2UiPort({ request });
    const store = useWorkspaceSearchStore();
    await store.rebuild();
    expect(store.errorCode).toBe("workspace_search.disk_full");
    await store.refreshStatus();
    expect(store.errorCode).toBeNull();
    store.query = "report";
    await store.search();
    await store.refreshStatus();
    expect(store.errorCode).toBe("workspace_search.busy");
  });

  it.each([false, true])("follows a background promotion without submitting an edited draft (edited %s)", async edited => {
    vi.useFakeTimers();
    try {
      const request = vi.fn()
        .mockResolvedValueOnce({ hits: [hit("initial")], nextCursor: null, generation: 3 })
        .mockResolvedValueOnce(searchStatus("building", 3))
        .mockResolvedValueOnce(searchStatus("ready", 4))
        .mockResolvedValueOnce({ hits: [hit("fresh")], nextCursor: null, generation: 4 });
      setWorkspaceV2UiPort({ request });
      const store = useWorkspaceSearchStore();
      store.query = "submitted";
      await store.search();
      const following = store.refreshStatus();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.status.state).toBe("building");
      if (edited) store.query = "draft";
      await vi.advanceTimersByTimeAsync(250);
      await following;
      expect(store.status.generation).toBe(4);
      expect(store.hits).toEqual(edited ? [] : [hit("fresh")]);
      expect(request).toHaveBeenCalledTimes(edited ? 3 : 4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("exposes rebuild lifecycle and retains a stable failure code", async () => {
    const request = vi.fn(async (action: { method: string }) => {
      if (action.method === "workspaceSearch.rebuild") throw new Error("workspace_search.disk_full");
      throw new Error("unexpected method");
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    await store.rebuild();
    expect(store.status.state).toBe("failed");
    expect(store.errorCode).toBe("workspace_search.disk_full");
    expect(store.rebuilding).toBe(false);
  });

  it("replaces typed filter slots and removes blank values", () => {
    const store = useWorkspaceSearchStore();

    store.setFilter("tableId", "contains", " table-orders ");
    store.setFilter("sizeBytes", "gte", 1024);
    store.setFilter("revisionTime", "after", "2026-08-12T00:00:00.000Z");
    store.setFilter("status", "eq", "indexed");
    store.setFilter("sizeBytes", "gte", 2048);

    expect(store.filters).toEqual([
      { field: "tableId", operator: "contains", value: "table-orders" },
      { field: "revisionTime", operator: "after", value: "2026-08-12T00:00:00.000Z" },
      { field: "status", operator: "eq", value: "indexed" },
      { field: "sizeBytes", operator: "gte", value: 2048 },
    ]);
    expect(store.filterValue("sizeBytes", "gte")).toBe(2048);

    store.setFilter("tableId", "contains", "  ");
    expect(store.filterValue("tableId", "contains")).toBeNull();
  });

  it("guards invalid searches and retains prior results on append failure", async () => {
    const request = vi.fn(async () => {
      throw "workspace_search.busy";
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();

    await store.search();
    store.query = "value";
    await store.search({ append: true });
    store.searching = true;
    await store.search();
    expect(request).not.toHaveBeenCalled();

    store.searching = false;
    store.hits = [hit("kept")];
    store.nextCursor = "cursor";
    await store.search({ append: true });
    expect(store.hits).toHaveLength(1);
    expect(store.errorCode).toBe("workspace_search.busy");
    expect(store.nextCursor).toBe("cursor");

    await store.search();
    expect(store.hits).toEqual([]);
    expect(store.nextCursor).toBeNull();
  });

  it("loads status, degrades on failure, and resets every request-owned field", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({
        state: "ready",
        generation: 7,
        checkpoint: "14",
        processed: 4,
        total: 4,
        errorCode: null,
      })
      .mockRejectedValueOnce(new Error("workspace_search.corrupt"));
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();

    await store.refreshStatus();
    expect(store.status.state).toBe("ready");
    await store.refreshStatus();
    expect(store.status).toMatchObject({
      state: "degraded",
      errorCode: "workspace_search.corrupt",
    });

    store.query = "query";
    store.logic = "or";
    store.scope = "history";
    store.hits = [hit("old")];
    store.nextCursor = "cursor";
    store.generation = 7;
    store.searching = true;
    store.rebuilding = true;
    store.requestFailure = "failed";
    store.reset();
    expect(store).toMatchObject({
      query: "",
      logic: "and",
      scope: "current",
      hits: [],
      nextCursor: null,
      generation: 0,
      searching: false,
      rebuilding: false,
      errorCode: null,
    });
  });

  it("keeps a newer rebuild lifecycle when the initial status arrives late", async () => {
    vi.useFakeTimers();
    const initialStatus = deferred<SearchStatus>();
    let statusCalls = 0;
    const request = vi.fn(async (action: { method: string }) => {
      if (action.method === "workspaceSearch.status") {
        statusCalls += 1;
        return statusCalls === 1 ? initialStatus.promise : searchStatus("ready", 9);
      }
      if (action.method === "workspaceSearch.rebuild") return searchStatus("building", 8);
      throw new Error("unexpected method");
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();

    const initialRefresh = store.refreshStatus();
    const rebuilding = store.rebuild();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.status.state).toBe("building");

    initialStatus.resolve(searchStatus("ready", 7));
    await initialRefresh;
    expect(store.status).toMatchObject({ state: "building", generation: 8 });

    await vi.advanceTimersByTimeAsync(250);
    await rebuilding;
    expect(store.status).toMatchObject({ state: "ready", generation: 9 });
    vi.useRealTimers();
  });

  it("polls a rebuild to ready, reruns the active query, and supports cancel", async () => {
    vi.useFakeTimers();
    const methods: string[] = [];
    let statusCalls = 0;
    const request = vi.fn(async (action: { method: string }) => {
      methods.push(action.method);
      if (action.method === "workspaceSearch.rebuild") {
        return { state: "building", generation: 8, checkpoint: null, processed: 0, total: 2, errorCode: null };
      }
      if (action.method === "workspaceSearch.status") {
        statusCalls += 1;
        return { state: "ready", generation: 9, checkpoint: "20", processed: 2, total: 2, errorCode: null };
      }
      if (action.method === "workspaceSearch.query") {
        return { hits: [hit("rebuilt")], nextCursor: null, generation: 9 };
      }
      if (action.method === "workspaceSearch.cancel") {
        return { state: "degraded", generation: 9, checkpoint: "20", processed: 1, total: 2, errorCode: "workspace_search.cancelled" };
      }
      throw new Error("unexpected method");
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    store.query = "rebuild me";

    const rebuilding = store.rebuild();
    await vi.advanceTimersByTimeAsync(250);
    await rebuilding;
    expect(statusCalls).toBe(1);
    expect(methods).toEqual([
      "workspaceSearch.rebuild",
      "workspaceSearch.status",
      "workspaceSearch.query",
    ]);
    expect(store.hits[0]?.hitId).toBe("rebuilt");
    expect(store.status).toMatchObject({ state: "ready", generation: 9 });
    expect(store.generation).toBe(9);

    store.status = { ...store.status, state: "building" };
    await store.cancelRebuild();
    expect(store.status.state).toBe("degraded");
    vi.useRealTimers();
  });

  it("keeps the cancel result when an older rebuild poll arrives late", async () => {
    vi.useFakeTimers();
    const pendingPoll = deferred<SearchStatus>();
    const request = vi.fn(async (action: { method: string }) => {
      if (action.method === "workspaceSearch.rebuild") return searchStatus("building", 8);
      if (action.method === "workspaceSearch.status") return pendingPoll.promise;
      if (action.method === "workspaceSearch.cancel") return searchStatus("degraded", 8);
      throw new Error("unexpected method");
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();

    const rebuilding = store.rebuild();
    await vi.advanceTimersByTimeAsync(250);
    await store.cancelRebuild();
    expect(store.status.state).toBe("degraded");

    pendingPoll.resolve(searchStatus("ready", 7));
    await rebuilding;
    expect(store.status.state).toBe("degraded");
    expect(store.rebuilding).toBe(false);
    vi.useRealTimers();
  });

  it("tracks an accepted cancel from building to the authoritative terminal state", async () => {
    vi.useFakeTimers();
    const methods: string[] = [];
    let statusCalls = 0;
    const request = vi.fn(async (action: { method: string }) => {
      methods.push(action.method);
      if (action.method === "workspaceSearch.rebuild") return searchStatus("building", 8);
      if (action.method === "workspaceSearch.cancel") return searchStatus("building", 8);
      if (action.method === "workspaceSearch.status") {
        statusCalls += 1;
        return statusCalls === 1
          ? searchStatus("building", 8)
          : searchStatus("degraded", 8);
      }
      throw new Error("unexpected method");
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();

    const rebuilding = store.rebuild();
    const cancelling = store.cancelRebuild();
    const duplicateCancel = store.cancelRebuild();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.rebuilding).toBe(true);
    expect(store.cancelling).toBe(true);

    await vi.advanceTimersByTimeAsync(250);
    expect(store.status.state).toBe("building");
    await vi.advanceTimersByTimeAsync(250);
    await Promise.all([rebuilding, cancelling, duplicateCancel]);

    expect(store.status.state).toBe("degraded");
    expect(store.rebuilding).toBe(false);
    expect(store.cancelling).toBe(false);
    expect(methods).toEqual([
      "workspaceSearch.rebuild",
      "workspaceSearch.cancel",
      "workspaceSearch.status",
      "workspaceSearch.status",
    ]);
    vi.useRealTimers();
  });

  it("fails closed and releases lifecycle ownership when cancel stays building", async () => {
    vi.useFakeTimers({ now: 0 });
    let statusCalls = 0;
    const request = vi.fn(async (action: { method: string }) => {
      if (action.method === "workspaceSearch.cancel") return searchStatus("building", 8);
      if (action.method === "workspaceSearch.status") {
        statusCalls += 1;
        return searchStatus("building", 8);
      }
      throw new Error("unexpected method");
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    store.status = searchStatus("building", 8);
    store.rebuilding = true;

    const cancelling = store.cancelRebuild();
    try {
      await vi.advanceTimersByTimeAsync(30_000);

      expect(store.status).toMatchObject({
        state: "failed",
        errorCode: "workspace_search.cancel_terminal_timeout",
      });
      expect(store.errorCode).toBe("workspace_search.cancel_terminal_timeout");
      expect(store.rebuilding).toBe(false);
      expect(store.cancelling).toBe(false);
      const callsAtDeadline = statusCalls;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(statusCalls).toBe(callsAtDeadline);
      await cancelling;
    } finally {
      store.reset();
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });

  it("rejects a terminal from a different search lifecycle generation", async () => {
    vi.useFakeTimers();
    const request = vi.fn(async (action: { method: string }) => {
      if (action.method === "workspaceSearch.cancel") return searchStatus("building", 8);
      if (action.method === "workspaceSearch.status") return searchStatus("degraded", 9);
      throw new Error("unexpected method");
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    store.status = searchStatus("building", 8);
    store.rebuilding = true;

    const cancelling = store.cancelRebuild();
    await vi.advanceTimersByTimeAsync(250);
    await cancelling;

    expect(store.status).toMatchObject({
      state: "failed",
      errorCode: "workspace_search.generation_mismatch",
    });
    expect(store.rebuilding).toBe(false);
    expect(store.cancelling).toBe(false);
    vi.useRealTimers();
  });

  it("keeps reset state when an older rebuild response arrives late", async () => {
    const pendingRebuild = deferred<SearchStatus>();
    setWorkspaceV2UiPort({
      request: vi.fn(async (action: { method: string }) => {
        if (action.method === "workspaceSearch.rebuild") return pendingRebuild.promise;
        throw new Error("unexpected method");
      }) as WorkspaceV2UiPort["request"],
    });
    const store = useWorkspaceSearchStore();

    const rebuilding = store.rebuild();
    expect(store.status.state).toBe("building");
    store.reset();

    pendingRebuild.resolve(searchStatus("ready", 8));
    await rebuilding;
    expect(store.status).toMatchObject({
      state: "idle",
      generation: 0,
      processed: 0,
      total: null,
    });
    expect(store.rebuilding).toBe(false);
  });

  it("guards duplicate rebuild/cancel calls and exposes cancel failures", async () => {
    const request = vi.fn(async () => {
      throw new Error("workspace_search.storage_failed");
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();

    store.rebuilding = true;
    await store.rebuild();
    store.rebuilding = false;
    await store.cancelRebuild();
    expect(request).not.toHaveBeenCalled();

    store.status = { ...store.status, state: "building" };
    await store.cancelRebuild();
    expect(store.errorCode).toBe("workspace_search.storage_failed");
    expect(store.status).toMatchObject({
      state: "failed",
      errorCode: "workspace_search.storage_failed",
    });
    expect(store.rebuilding).toBe(false);

    store.status = { ...store.status, state: "building", errorCode: null };
    await store.cancelRebuild();
    expect(request).toHaveBeenCalledTimes(2);
    expect(store.status).toMatchObject({
      state: "failed",
      errorCode: "workspace_search.storage_failed",
    });
  });

  it("re-reads a hit from authority and replaces a stale search result before open", async () => {
    const stale = hit("document-1");
    const refreshed = {
      ...stale,
      hitId: "document-1-current",
      title: "Current title",
      sourceRevision: "revision-current",
    };
    const request = vi.fn(async (action: { method: string; params: Record<string, unknown> }) => {
      if (action.method !== "workspaceSearch.resolveHit") throw new Error("unexpected method");
      return { status: "stale", hit: refreshed };
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    store.scope = "current";
    store.hits = [stale];

    const resolved = await store.resolveHit(stale);

    expect(request).toHaveBeenCalledWith({
      method: "workspaceSearch.resolveHit",
      params: { contractVersion: "1.0", scope: "current", hit: stale },
    });
    expect(resolved).toEqual({ status: "stale", hit: refreshed });
    expect(store.hits).toEqual([refreshed]);
    expect(store.resolvingHitId).toBeNull();
  });

  it.each(["stale", "missing"])("retires an outstanding page after a %s resolution", async state => {
    const pending = deferred<unknown>();
    const original = hit("first");
    const updated = { ...original, hitId: "updated", sourceRevision: "v2" };
    const request = vi.fn()
      .mockResolvedValueOnce({ hits: [original], nextCursor: "next", generation: 7 })
      .mockReturnValueOnce(pending.promise);
    if (state === "stale") request.mockResolvedValueOnce({ status: "stale", hit: updated });
    else request.mockRejectedValueOnce(Error("workspace_search.hit_missing"));
    setWorkspaceV2UiPort({ request });
    const store = useWorkspaceSearchStore();
    store.query = "report";
    await store.search();
    const appending = store.search({ append: true });
    await store.resolveHit(original);
    expect(store.searching).toBe(false);
    pending.resolve({ hits: [original, hit("other")], nextCursor: "outdated", generation: 7 });
    await appending;
    expect(store.hits).toEqual(state === "stale" ? [updated] : []);
    expect(store.nextCursor).toBeNull();
    expect(store.errorCode).toBe(state === "stale" ? null : "workspace_search.hit_missing");
  });

  it.each([
    hit("other"),
    { ...hit("selected"), openTarget: hit("other").openTarget },
  ])("rejects a revalidated target belonging to a different document %#", async other => {
    const request = vi.fn().mockResolvedValue({ status: "current", hit: other });
    setWorkspaceV2UiPort({ request });
    const store = useWorkspaceSearchStore();
    const target = hit("selected");
    store.hits = [target];
    expect(await store.resolveHit(target)).toBeNull();
    expect(store.hits).toEqual([target]);
    expect(store.errorCode).toBe("workspace_search.target_mismatch");
  });

  it("removes an authority-missing hit and suppresses navigation", async () => {
    const missing = hit("missing");
    setWorkspaceV2UiPort({
      request: vi.fn(async () => {
        throw new Error("workspace_search.hit_missing");
      }) as WorkspaceV2UiPort["request"],
    });
    const store = useWorkspaceSearchStore();
    store.hits = [missing];

    expect(await store.resolveHit(missing)).toBeNull();
    expect(store.hits).toEqual([]);
    expect(store.errorCode).toBe("workspace_search.hit_missing");
  });

  it("prunes a hit when hit_missing arrives as a typed error with the generic message", async () => {
    const kept = hit("kept");
    const missing = hit("missing");
    setWorkspaceV2UiPort({
      request: vi.fn(async () => {
        throw new WorkspaceV2RequestError(
          "workspace_search.hit_missing",
          "workspace v2 request failed",
          false,
        );
      }) as WorkspaceV2UiPort["request"],
    });
    const store = useWorkspaceSearchStore();
    store.hits = [kept, missing];

    expect(await store.resolveHit(missing)).toBeNull();
    expect(store.hits.map((item) => item.hitId)).toEqual(["kept"]);
    expect(store.errorCode).toBe("workspace_search.hit_missing");
  });

  it("keeps the hit and reports the stable code for other typed resolve failures", async () => {
    const stale = hit("stale");
    setWorkspaceV2UiPort({
      request: vi.fn(async () => {
        throw new WorkspaceV2RequestError(
          "workspace_search.unavailable",
          "workspace v2 request failed",
          true,
        );
      }) as WorkspaceV2UiPort["request"],
    });
    const store = useWorkspaceSearchStore();
    store.hits = [stale];

    expect(await store.resolveHit(stale)).toBeNull();
    expect(store.hits).toEqual([stale]);
    expect(store.errorCode).toBe("workspace_search.unavailable");
  });

  it("classifies typed query failures by the stable code", async () => {
    const request = vi.fn(async (action: { params: { cursor: string | null } }) => {
      throw new WorkspaceV2RequestError(
        action.params.cursor
          ? "workspace_search.cursor_stale"
          : "workspace_search.index_corrupt",
        "workspace v2 request failed",
        true,
      );
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    store.query = "typed";
    store.hits = [hit("old")];

    await store.search();
    expect(store.hits).toEqual([]);
    expect(store.errorCode).toBe("workspace_search.index_corrupt");

    store.hits = [hit("kept")];
    store.nextCursor = "cursor";
    await store.search({ append: true });
    expect(store.hits.map((item) => item.hitId)).toEqual(["kept"]);
    expect(store.errorCode).toBe("workspace_search.cursor_stale");
  });

  it("keeps stable codes for typed lifecycle failures in rebuild, status, and cancel", async () => {
    const request = vi.fn(async (action: { method: string }) => {
      throw new WorkspaceV2RequestError(
        action.method === "workspaceSearch.rebuild"
          ? "workspace_search.storage_failed"
          : action.method === "workspaceSearch.status"
            ? "workspace_search.status_failed"
            : "workspace_search.internal_failed",
        "workspace v2 request failed",
        false,
      );
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();

    await store.rebuild();
    expect(store.status).toMatchObject({
      state: "failed",
      errorCode: "workspace_search.storage_failed",
    });
    expect(store.errorCode).toBe("workspace_search.storage_failed");
    expect(store.rebuilding).toBe(false);

    await store.refreshStatus();
    expect(store.status).toMatchObject({
      state: "degraded",
      errorCode: "workspace_search.status_failed",
    });

    store.status = { ...store.status, state: "building" };
    await store.cancelRebuild();
    expect(store.status).toMatchObject({
      state: "failed",
      errorCode: "workspace_search.internal_failed",
    });
    expect(store.errorCode).toBe("workspace_search.internal_failed");
    expect(store.cancelling).toBe(false);
  });

  it("keeps the message fallback for plain errors and stringifies thrown values", async () => {
    const request = vi.fn(async (action: { method: string }) => {
      if (action.method === "workspaceSearch.query") throw new Error("bridge offline, retry later");
      throw 418;
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    store.query = "untyped";

    await store.search();
    expect(store.errorCode).toBe("bridge offline, retry later");

    const retained = hit("retained");
    store.hits = [retained];
    await store.resolveHit(retained);
    expect(store.errorCode).toBe("418");
    expect(store.hits).toEqual([retained]);
  });

  it("suppresses an older authority result after a newer hit starts resolving", async () => {
    const older = hit("older");
    const newer = hit("newer");
    let finishOlder!: (value: unknown) => void;
    const request = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finishOlder = resolve; }))
      .mockResolvedValueOnce({ status: "current", hit: newer });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const store = useWorkspaceSearchStore();
    store.hits = [older, newer];

    const first = store.resolveHit(older);
    expect(await store.resolveHit(newer)).toEqual({ status: "current", hit: newer });
    finishOlder({ status: "stale", hit: { ...older, title: "outdated refresh" } });
    expect(await first).toBeNull();
    expect(store.hits[0]?.title).not.toBe("outdated refresh");
    expect(store.resolvingHitId).toBeNull();
  });
});
