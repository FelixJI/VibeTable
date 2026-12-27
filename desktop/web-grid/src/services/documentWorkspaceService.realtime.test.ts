import { createPinia, setActivePinia } from "pinia";
import { effectScope } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHostBridge } from "@/bridge/hostBridge";
import type { BridgeMessage, DataChangedEvent, FilterExpression, RecordDocumentSummary } from "@/contracts";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { useRelationLookupStore } from "@/stores/relationLookupStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { setHostBridgeForTesting } from "./bridgeContext";
import {
  createDocumentWorkspaceService, defaultDocumentQuery, useDocumentWorkspaceService,
} from "./documentWorkspaceService";

const links = "metadata:record_document_links";
const query = (filters: readonly FilterExpression[] = [{ field: "category", operator: "eq", value: "维修" }]) => ({
  ...defaultDocumentQuery("扫描", null, {
    folder: "归档盒", recordScope: { tableId: "repairs", keyword: "家庭", filters },
  }),
  limit: 1,
});
const entry = {
  documentId: "11111111-1111-4111-8111-111111111111", entryHandle: "old", displayName: "扫描件.pdf",
  relativePath: "归档盒/扫描件.pdf", extension: ".pdf", availability: "available", mimeType: "application/pdf",
  sizeBytes: 42, effectiveRevisionCreatedAt: "2026-12-01T00:00:00Z", formalVersion: 1,
  status: "active", capabilities: ["open", "preview"],
};
const first = {
  topologyRevision: 1, entries: [entry], nextCursor: null,
  recordSummary: { matchedRecords: 501, linkedRecords: 1, documentCount: 1, version: "linked" } satisfies RecordDocumentSummary,
};
const empty = {
  ...first, entries: [],
  recordSummary: { matchedRecords: 501, linkedRecords: 0, documentCount: 0, version: "unlinked" } satisfies RecordDocumentSummary,
};

describe("live documents for an applied table query", () => {
  let scope: ReturnType<typeof effectScope>;
  let bridge: ReturnType<typeof createHostBridge>;
  let receive: (event: { data: unknown }) => void;
  let requests: BridgeMessage[];
  let documents: ReturnType<typeof createDocumentWorkspaceService>;
  let store: ReturnType<typeof useDocumentWorkspaceStore>;
  let sequence: number;

  beforeEach(() => {
    vi.useFakeTimers();
    setActivePinia(createPinia());
    requests = [];
    sequence = 0;
    bridge = createHostBridge({ webview: {
      addEventListener: (_, handler) => { receive = handler; },
      removeEventListener: () => {},
      postMessage: message => requests.push(message as BridgeMessage),
    } });
    bridge.start();
    setHostBridgeForTesting(bridge);
    scope = effectScope();
    documents = createDocumentWorkspaceService(scope.run(useDocumentWorkspaceService)!.dispatch);
    store = useDocumentWorkspaceStore();
    store.setQuery("扫描");
  });

  afterEach(() => {
    scope.stop();
    bridge.stop();
    setHostBridgeForTesting(null);
    vi.useRealTimers();
  });

  function change(tableId: string): void {
    sequence++;
    const payload: DataChangedEvent = {
      contractVersion: "2.0", topic: "data.changed", sequence, eventId: String(sequence),
      occurredAt: "2026-12-01T00:00:00Z", schemaRevision: "s", dataRevision: String(sequence),
      changeSetId: "batch", tableId, recordIds: [tableId === links ? "link" : "outside-window"],
      operation: tableId === links ? "delete" : "update",
    };
    receive({ data: { type: payload.topic, payload } });
  }

  async function reply(index: number, payload: unknown): Promise<void> {
    const request = requests[index];
    expect(request?.type).toBe("document.listRequested");
    receive({ data: { type: "document.listLoaded", requestId: request!.requestId, payload } });
    await vi.advanceTimersByTimeAsync(0);
  }

  it("discards a delayed first page when the only direct link was removed", async () => {
    documents.list({ kind: "global" }, query());
    change(links);
    await reply(0, first);
    expect(store).toMatchObject({ listPhase: "loading", entries: [], recordSummary: null });
    await vi.advanceTimersByTimeAsync(500);
    expect(requests[1]?.payload).toEqual(requests[0]?.payload);
    await reply(1, empty);
    expect(store).toMatchObject({ listPhase: "ready", entries: [], recordSummary: empty.recordSummary });
    documents.open("old");
    expect(requests).toHaveLength(2);
  });

  it("blocks a displayed grant immediately and rechecks a burst of source changes once", async () => {
    documents.list({ kind: "global" }, query());
    await reply(0, first);
    store.selectAt(0);
    change("repairs");
    documents.open("old");
    expect(store).toMatchObject({ listPhase: "loading", renewingGrants: true, recordSummary: null });
    await vi.advanceTimersByTimeAsync(10);
    change("repairs");
    change(links);
    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.payload).toMatchObject({ scope: { kind: "global" }, query: query() });
    const summary = { ...empty.recordSummary, matchedRecords: 500 };
    await reply(1, { ...empty, recordSummary: summary });
    expect(store).toMatchObject({ entries: [], primaryEntry: null, renewingGrants: false, recordSummary: summary });
  });

  it("rebinds a selected second-page document with fresh cursors and rejects the previous grant", async () => {
    const other = { ...entry, documentId: "22222222-2222-4222-8222-222222222222", entryHandle: "other" };
    const page = { ...first, recordSummary: { ...first.recordSummary, documentCount: 2 } };
    documents.list({ kind: "global" }, query());
    await reply(0, { ...page, nextCursor: "more" });
    documents.list({ kind: "global" }, { ...query(), cursor: "more" });
    await reply(1, { ...page, entries: [other] });
    store.selectAt(1);
    change(links);
    await vi.advanceTimersByTimeAsync(500);
    expect(requests[2]?.payload).toMatchObject({ query: query() });
    await reply(2, { ...page, entries: [{ ...entry, entryHandle: "new" }], nextCursor: "fresh" });
    expect(requests[3]?.payload).toMatchObject({ query: { ...query(), cursor: "fresh" } });
    await reply(3, { ...page, entries: [{ ...other, entryHandle: "renewed" }] });
    expect(store.primaryHandle).toBe("renewed");
    documents.open("other");
    documents.open("renewed");
    expect(requests.slice(4).map(request => request.payload)).toEqual([{ entryHandle: "renewed" }]);
    receive({ data: { type: "document.actionCompleted", requestId: requests[4]?.requestId, payload: {} } });
  });

  it("follows a nested relation target even after navigating away from the source schema", async () => {
    const nested = query([{ groupLogic: "OR", filters: [
      { filters: [{ field: "site.name", operator: "eq", value: "北站" }] },
    ] }]);
    documents.list({ kind: "global" }, nested);
    await reply(0, first);
    useRelationLookupStore().beginContext("elsewhere");
    change("sites");
    await vi.advanceTimersByTimeAsync(500);
    expect(requests[1]?.payload).toMatchObject({ query: nested });
    const replacement = { ...entry, documentId: "33333333-3333-4333-8333-333333333333", entryHandle: "new" };
    await reply(1, { ...first, entries: [replacement] });
    expect(store.entries.map(item => item.documentId)).toEqual([replacement.documentId]);
  });

  it("distinguishes relation paths from JSON and unrelated tables using the source schema", async () => {
    useRelationLookupStore().schema = {
      collection: "repairs", primaryKey: "id", schemaRevision: "s", permissionRevision: "p",
      capabilityHash: "c", lookupRevision: "l",
      columns: [
        { name: "site", title: "站点", kind: "relation", dataType: "text", relationId: "r", editable: true, nullable: true },
        { name: "info", title: "详情", kind: "scalar", dataType: "json", editable: true, nullable: true },
      ],
      normalizedRelations: [{
        relationId: "r", fieldRef: "site", sourceCollection: "repairs", kind: "m2o", relatedCollection: "sites",
        unique: false, nullable: true, onDelete: "nullify", selfRelation: false, managed: true, state: "valid", diagnostics: [],
      }],
    };
    documents.list({ kind: "global" }, query([
      { field: "info.name", operator: "eq", value: "扫描" },
      { field: "site.name", operator: "eq", value: "北站" },
    ]));
    await reply(0, first);
    change("suppliers");
    change("metadata:presets");
    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(1);
    change("sites");
    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(2);
    await reply(1, empty);
    expect(store.entries).toEqual([]);
  });

  it("ignores unrelated changes for stored IDs and all table events for ordinary browsing", async () => {
    documents.list({ kind: "global" }, query([{ field: "site", operator: "eq", value: "id" }]));
    await reply(0, first);
    change("sites");
    change("metadata:presets");
    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(1);
    expect(store.listPhase).toBe("ready");
    documents.list({ kind: "global" }, defaultDocumentQuery("扫描"));
    await reply(1, { topologyRevision: 1, entries: [entry], nextCursor: null });
    change("repairs");
    change(links);
    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(2);
    expect(store).toMatchObject({ listPhase: "ready", primaryEntry: null, renewingGrants: false });
  });

  it("rejects an in-flight continuation after the source changes, even after its replacement settles", async () => {
    const page = { ...first, recordSummary: { ...first.recordSummary, documentCount: 2 } };
    documents.list({ kind: "global" }, query());
    await reply(0, { ...page, nextCursor: "more" });
    documents.list({ kind: "global" }, { ...query(), cursor: "more" });
    change("repairs");
    expect(store.nextCursor).toBeNull();
    await vi.advanceTimersByTimeAsync(500);
    await reply(2, empty);
    await reply(1, { ...page, entries: [
      { ...entry, documentId: "22222222-2222-4222-8222-222222222222", entryHandle: "second" },
    ] });
    expect(store).toMatchObject({ listPhase: "ready", entries: [], recordSummary: empty.recordSummary });
  });

  it("clears failed recovery results and retries only the same batch", async () => {
    documents.list({ kind: "global" }, query());
    await reply(0, first);
    store.selectAt(0);
    receive({ data: { type: "realtime.recovered", payload: {
      contractVersion: "2.0", topic: "realtime.recovered", activeFormulaTasks: [], terminalNotifications: [],
    } } });
    await vi.advanceTimersByTimeAsync(500);
    expect(requests[1]?.payload).toEqual(requests[0]?.payload);
    receive({ data: {
      type: "operation.failed", requestId: requests[1]?.requestId, payload: { message: "列表读取失败" },
    } });
    await vi.advanceTimersByTimeAsync(0);
    expect(store).toMatchObject({
      listPhase: "failed", lastError: "列表读取失败", listPending: false,
      entries: [], recordSummary: null, primaryHandle: null,
    });
    documents.open("old");
    documents.list({ kind: "global" }, query());
    expect(requests[2]?.payload).toEqual(requests[0]?.payload);
    await reply(2, empty);
    expect(store).toMatchObject({ listPhase: "ready", recordSummary: empty.recordSummary, renewingGrants: false });
  });

  it.each(["query", "scope", "workspace", "dispose"])("does not replay the old query after a %s change", async reason => {
    documents.list({ kind: "global" }, query());
    await reply(0, first);
    if (reason === "query") store.setQuery("签字");
    change("repairs");
    if (reason === "query") {
      documents.open("old");
      expect(requests).toHaveLength(1);
    } else if (reason === "scope") documents.list({ kind: "global" }, defaultDocumentQuery("扫描"));
    else if (reason === "dispose") scope.stop();
    else {
      const session = useWorkspaceSessionStore();
      session.configureCapabilities(["workspace.session.v2"]);
      session.applySession({
        contractVersion: "2.0", workspaceId: "44444444-4444-4444-8444-444444444444", sessionEpoch: 2,
        state: "openedWritable", openMode: "writable", writable: true,
        provisional: false, phase: "idle", errorCode: null,
      });
      expect(store.listPhase).toBe("idle");
    }
    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(reason === "scope" ? 2 : 1);
    if (reason === "query") {
      documents.list({ kind: "global" }, defaultDocumentQuery("签字", null, {
        folder: query().folder, recordScope: query().recordScope,
      }));
      await reply(1, empty);
      expect(store).toMatchObject({ query: "签字", listPhase: "ready", renewingGrants: false });
    } else if (reason === "scope") {
      await reply(1, { topologyRevision: 2, entries: [entry], nextCursor: null });
      expect(store).toMatchObject({ recordSummary: null, listPhase: "ready", renewingGrants: false });
    }
  });
});
