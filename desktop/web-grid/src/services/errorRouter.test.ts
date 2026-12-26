import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createHostBridge, type HostBridge } from "@/bridge/hostBridge";
import { setHostBridgeForTesting } from "./bridgeContext";
import { useTableAdminStore } from "@/stores/tableAdminStore";
import { useTableStore } from "@/stores/tableStore";
import { usePasteStore } from "@/stores/pasteStore";
import { useErrorRouter } from "./errorRouter";
import { useTableService } from "./tableService";

// Build a bridge with a controllable inbound shim.
function makeShimBridge(): {
  bridge: HostBridge;
  emit: (type: string, payload: unknown) => void;
} {
  let listener: ((e: { data: unknown }) => void) | null = null;
  const shim = {
    addEventListener: (_: string, fn: (e: { data: unknown }) => void) => {
      listener = fn;
    },
    removeEventListener: (
      _: string,
      fn: (e: { data: unknown }) => void,
    ) => {
      if (listener === fn) listener = null;
    },
    postMessage: () => {},
  };
  // `HostBridgeOptions.webview` is the WebViewLike object itself (NOT a
  // factory); hostBridge.ts wraps it in a `() => options.webview` closure.
  const bridge = createHostBridge({ webview: shim });
  bridge.start();
  return {
    bridge,
    emit: (type, payload) =>
      listener?.({
        data:
          typeof payload === "string"
            ? payload
            : JSON.stringify({ type, payload }),
      }),
  };
}

describe("errorRouter", () => {
  beforeEach(() => setActivePinia(createPinia()));

  // CRITICAL: `useHostBridge` is a module singleton. Each test injects a fake
  // bridge via `setHostBridgeForTesting`. Without resetting to `null` here the
  // fake would leak into OTHER test files, potentially breaking them. This is
  // the architecture-debt note from the task brief.
  afterEach(() => setHostBridgeForTesting(null));

  it("routes a realtime stop to its notice without failing the table load or paste", () => {
    const { bridge, emit } = makeShimBridge();
    setHostBridgeForTesting(bridge);
    const table = useTableStore();
    const paste = usePasteStore();
    table.beginLoad();
    paste.setPlan({ rows: 1, columns: 1, cells: [] } as never);
    paste.beginApply();
    const onRealtimeFailure = vi.fn();
    useErrorRouter({ onRealtimeFailure }).init();
    emit("operation.failed", {
      operation: "realtime.stream", code: "realtime.stopped", message: "Realtime stopped.",
    });
    expect(onRealtimeFailure).toHaveBeenCalledOnce();
    expect(table.loading).toBe(true);
    expect(table.error).toBeNull();
    expect(paste.phase).toBe("applying");
    expect(paste.error).toBeNull();
  });

  it("leaves create failures to the correlated tableAdmin request", () => {
    const { bridge, emit } = makeShimBridge();
    setHostBridgeForTesting(bridge);
    const admin = useTableAdminStore();
    const table = useTableStore();
    admin.openCreate();
    admin.beginSubmit(); // phase = submitting
    const router = useErrorRouter();
    router.init();
    emit("operation.failed", { message: "bad name", code: "X" });
    expect(admin.phase).toBe("submitting");
    expect(admin.error).toBeNull();
    expect(table.error).toBe("bad name");
  });

  it("does not infer tableAdmin ownership from an uncorrelated failure", () => {
    const { bridge, emit } = makeShimBridge();
    setHostBridgeForTesting(bridge);
    const admin = useTableAdminStore();
    const table = useTableStore();
    admin.openCreate();
    admin.beginSubmit();
    const router = useErrorRouter();
    router.init();

    emit("operation.failed", {
      message: "Workspace operation failed.",
      code: "WORKSPACE_ERROR",
    });

    expect(admin.phase).toBe("submitting");
    expect(admin.error).toBeNull();
    expect(table.error).toBe("Workspace operation failed.");
  });

  it("does not claim unrelated failures while the create form is only being edited", () => {
    const { bridge, emit } = makeShimBridge();
    setHostBridgeForTesting(bridge);
    const admin = useTableAdminStore();
    const table = useTableStore();
    admin.openCreate();
    const router = useErrorRouter();
    router.init();

    emit("operation.failed", { message: "table load failed", code: "X" });

    expect(admin.phase).toBe("creating");
    expect(admin.error).toBeNull();
    expect(table.error).toBe("table load failed");
  });

  it("leaves delete failures to the correlated tableAdmin request", () => {
    const { bridge, emit } = makeShimBridge();
    setHostBridgeForTesting(bridge);
    const admin = useTableAdminStore();
    const table = useTableStore();
    admin.requestDelete("users");
    const router = useErrorRouter();
    router.init();
    emit("operation.failed", { message: "cannot delete", code: "X" });
    expect(admin.phase).toBe("deleting");
    expect(admin.error).toBeNull();
    expect(table.error).toBe("cannot delete");
  });

  it("keeps applying paste independent of uncorrelated failures", () => {
    const { bridge, emit } = makeShimBridge();
    setHostBridgeForTesting(bridge);
    const paste = usePasteStore();
    paste.setPlan({ rows: 1, columns: 1, cells: [] } as never);
    paste.beginApply();
    const router = useErrorRouter();
    router.init();
    emit("operation.failed", { message: "paste failed", code: "X" });
    expect(paste.phase).toBe("applying");
    expect(paste.error).toBeNull();
    expect(useTableStore().error).toBe("paste failed");
  });

  it("falls back to tableStore when no admin/paste active", () => {
    const { bridge, emit } = makeShimBridge();
    setHostBridgeForTesting(bridge);
    const table = useTableStore();
    table.beginLoad();
    const router = useErrorRouter();
    router.init();
    emit("operation.failed", { message: "load failed", code: "X" });
    expect(table.error).toBe("load failed");
  });

  it.each([false, true])("clears a cursor failure only on a replacement page (same-message write failure: %s)", withWrite => {
    const { bridge, emit } = makeShimBridge();
    setHostBridgeForTesting(bridge);
    const table = useTableStore();
    const service = useTableService();
    const router = useErrorRouter();
    service.init();
    router.init();
    try {
      const sent = vi.spyOn(bridge, "notify");
      const lastId = () => (sent.mock.calls.at(-1)![1] as { windowRequestId: string }).windowRequestId;
      service.selectTable("users");
      const page = {
        table: "users", columns: [], rows: [{ rowKey: 1 }], totalRows: 2,
        offset: 0, limit: 1, mode: "remote",
        revision: { databaseSessionId: "session", schemaRevision: "s", dataRevision: 1 },
      };
      emit("table.datasetReady", { ...page, nextCursor: "next", hasMore: true });
      service.loadNextWindow();
      expect(table.windowLoading).toBe(true);
      const message = "cursor invalid";
      const cursorRead = lastId();
      emit("operation.failed", { operation: "query.cursor", code: "query.cursor.invalid", message, windowRequestId: cursorRead });
      expect(table.windowLoading).toBe(false);
      expect(table.error).toBe(message);

      service.requestViewQuery("users", { keyword: "new" });
      expect(table.error).toBe(message);
      if (withWrite) {
        emit("operation.failed", { operation: "mutation", code: "WRITE_FAILED", message });
      }
      emit("table.datasetReady", { ...page, windowRequestId: lastId(), rows: [{ rowKey: 2 }], filteredRows: 1 });
      emit("operation.failed", { operation: "query.cursor", code: "query.cursor.invalid", message, windowRequestId: cursorRead });
      expect(table.allRows).toEqual([{ rowKey: 2 }]);
      expect(table.pages[0]?.filteredRows).toBe(1);
      expect(table.error).toBe(withWrite ? message : null);
    } finally {
      router.dispose();
      service.dispose();
      bridge.stop();
    }
  });

  it("leaves query.cursor_stale to the cursor reopen controller", () => {
    const { bridge, emit } = makeShimBridge();
    setHostBridgeForTesting(bridge);
    const table = useTableStore();
    const router = useErrorRouter();
    router.init();

    emit("operation.failed", {
      message: "cursor changed",
      code: "query.cursor_stale",
      operation: "query.cursor",
    });

    expect(table.error).toBeNull();
  });
});

describe("errorRouter lifecycle ownership", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => setHostBridgeForTesting(null));

  it("subscribes once across repeated init", () => {
    const { bridge, emit } = makeShimBridge();
    setHostBridgeForTesting(bridge);
    const table = useTableStore();
    const router = useErrorRouter();
    router.init();
    router.init();
    const setError = vi.spyOn(table, "setError");

    emit("operation.failed", { message: "load failed", code: "X" });

    expect(setError).toHaveBeenCalledTimes(1);
    expect(table.error).toBe("load failed");
  });

  it("stops routing after dispose and lets only the replacement owner consume once", () => {
    const { bridge, emit } = makeShimBridge();
    setHostBridgeForTesting(bridge);
    const table = useTableStore();
    const retiredFailure = vi.fn();
    const retired = useErrorRouter({ onRealtimeFailure: retiredFailure });
    retired.init();
    retired.dispose();
    retired.dispose();
    retired.init();
    const setError = vi.spyOn(table, "setError");

    emit("operation.failed", { message: "retired message", code: "X" });
    emit("operation.failed", {
      operation: "realtime.stream",
      code: "realtime.stopped",
      message: "Realtime stopped.",
    });

    expect(setError).not.toHaveBeenCalled();
    expect(table.error).toBeNull();
    expect(retiredFailure).not.toHaveBeenCalled();

    const liveFailure = vi.fn();
    const live = useErrorRouter({ onRealtimeFailure: liveFailure });
    live.init();

    emit("operation.failed", { message: "live message", code: "X" });
    emit("operation.failed", {
      operation: "realtime.stream",
      code: "realtime.stopped",
      message: "Realtime stopped.",
    });

    expect(setError).toHaveBeenCalledTimes(1);
    expect(table.error).toBe("live message");
    expect(retiredFailure).not.toHaveBeenCalled();
    expect(liveFailure).toHaveBeenCalledTimes(1);
  });
});
