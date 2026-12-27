import { nextTick, ref } from "vue";
import { flushPromises } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import type { HostBridge } from "@/bridge/hostBridge";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import { defaultDocumentQuery, useDocumentWorkspaceService } from "@/services/documentWorkspaceService";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { describe, expect, it, vi } from "vitest";
import type { SearchHit, SearchResolveResult } from "@/contracts/generated/workbench";
import type {
  DocumentEntry,
  DocumentWorkspacePhase,
} from "@/stores/documentWorkspaceStore";
import { createWorkspaceSearchNavigation } from "./workspaceSearchNavigation";

function hit(kind: "record" | "attachment" | "file", overrides: Partial<SearchHit["openTarget"]> = {}): SearchHit {
  return {
    contractVersion: "1.0",
    hitId: `${kind}-hit`,
    kind,
    canonicalId: `${kind}-id`,
    title: kind,
    snippet: null,
    highlights: [],
    sourceRevision: "revision-old",
    revisionTime: "2026-08-12T00:00:00Z",
    score: 1,
    metadata: [],
    openTarget: {
      kind,
      tableId: kind === "file" ? null : "orders",
      recordId: kind === "file" ? null : "record-1",
      fieldId: kind === "attachment" ? "files" : null,
      documentId: kind === "file" ? "document-1" : null,
      ...overrides,
    },
  };
}

function document(effectiveRevisionId = "revision-current"): DocumentEntry {
  return {
    documentId: "document-1",
    entryHandle: "entry-1",
    displayName: "plan.md",
    relativePath: "docs/plan.md",
    extension: ".md",
    availability: "available",
    mimeType: "text/markdown",
    sizeBytes: 42,
    effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z",
    formalVersion: 2,
    status: "active",
    effectiveRevisionId,
    capabilities: ["open", "history"],
  };
}

function harness(resolved: SearchHit | null) {
  const documents = ref<readonly DocumentEntry[]>([]);
  const phase = ref<DocumentWorkspacePhase>("loading");
  const ports = {
    resolveHit: vi.fn(async (): Promise<SearchResolveResult | null> =>
      resolved ? { status: "current", hit: resolved } : null),
    getDocuments: () => documents.value,
    getDocumentPhase: () => phase.value,
    dispatchDocument: vi.fn(),
    selectDocument: vi.fn(),
    showDocumentHistory: vi.fn(),
    readDocumentHistory: vi.fn(async () => true),
    warnHistoryFailed: vi.fn(),
    setLookupNavigation: vi.fn(),
    navigate: vi.fn(),
    warnStale: vi.fn(),
    reportInvalid: vi.fn(),
  };
  return {
    documents,
    phase,
    ports,
    navigation: createWorkspaceSearchNavigation(ports),
  };
}

describe("workspace search navigation", () => {
  it.each([
    { relativePath: "moved-again/plan.md" },
    { effectiveRevisionId: "newer" },
    { status: "deleted" as const },
  ])("revalidates a former-path result even after a failed location and retry (%o)", async changed => {
    const h = harness(null);
    h.navigation.openDocument("document-1", "revision-current", false, "preview", "docs/plan.md");
    await nextTick();
    h.phase.value = "failed";
    await nextTick();
    h.navigation.retryLocation();
    await nextTick();
    h.documents.value = [{ ...document(), ...changed }];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.warnStale).toHaveBeenCalledOnce();
    expect(h.ports.selectDocument).not.toHaveBeenCalled();
    expect(h.ports.readDocumentHistory).not.toHaveBeenCalled();
    expect(h.navigation.confirmedDocumentId.value).toBeNull();
  });

  it("selects a revalidated former-path result by ID in preview", async () => {
    const h = harness(null);
    h.navigation.openDocument("document-1", "revision-current", false, "preview", "docs/plan.md");
    await nextTick();
    h.documents.value = [{ ...document(), documentId: "old-path-replacement" }, document()];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.selectDocument).toHaveBeenCalledWith(1);
    expect(h.ports.showDocumentHistory).not.toHaveBeenCalled();
    expect(h.navigation.confirmedDocumentId.value).toBe("document-1");
  });

  it("keeps only the targeted handles when an earlier list request completes late", async () => {
    setActivePinia(createPinia());
    const store = useDocumentWorkspaceStore();
    const documentId = "11111111-1111-4111-8111-111111111111";
    const oldEntry = { ...document(), documentId, entryHandle: "old-handle" };
    store.setEntries([oldEntry]);
    const replies: Array<(payload: unknown) => void> = [];
    const request = vi.fn((_type: string, _payload: unknown) => new Promise<unknown>((resolve) => replies.push(resolve)));
    setHostBridgeForTesting({ request, on: vi.fn(() => () => undefined) } as unknown as HostBridge);
    const service = useDocumentWorkspaceService();
    const base = harness(null);
    const selectDocument = vi.fn((index: number) => store.selectAt(index));
    const navigation = createWorkspaceSearchNavigation({
      ...base.ports,
      getDocuments: () => store.entries,
      getDocumentPhase: () => store.phase,
      dispatchDocument: service.dispatch,
      selectDocument,
      showDocumentHistory: () => store.showInspector("history"),
    });
    try {
      service.dispatch({
        type: "document.listRequested", scope: { kind: "global" },
        authority: "workspace", query: defaultDocumentQuery(),
      });
      navigation.openDocument(documentId);
      expect(request).toHaveBeenCalledOnce();
      await nextTick();
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.calls[0]).toEqual([
        "document.listRequested", expect.objectContaining({ query: defaultDocumentQuery() }),
      ]);
      expect(request.mock.calls[1]).toEqual([
        "document.listRequested", expect.objectContaining({
          query: expect.objectContaining({
            filters: [{ field: "documentId", operator: "eq", value: documentId }], limit: 1,
          }),
        }),
      ]);
      expect(store.phase).toBe("loading");
      expect(selectDocument).not.toHaveBeenCalled();
      const currentEntry = { ...oldEntry, entryHandle: "current-handle" };
      replies[1]!({ entries: [currentEntry], nextCursor: null, topologyRevision: 2 });
      await flushPromises();
      expect(store.primaryHandle).toBe("current-handle");
      expect(store.inspectorTab).toBe("history");
      expect(base.ports.readDocumentHistory).toHaveBeenCalledWith(documentId);
      replies[0]!({ entries: [oldEntry], nextCursor: null, topologyRevision: 1 });
      await flushPromises();
      expect(store.primaryHandle).toBe("current-handle");
      expect(store.entries).toHaveLength(1);
      expect(selectDocument).toHaveBeenCalledOnce();
    } finally {
      setHostBridgeForTesting(null);
    }
  });

  it.each([
    ["preview", null, false],
    ["history", "revision-current", true],
    ["preview", "revision-old", true],
  ] as const)("returns to %s via document ID after a retry without losing revision %s", async (tab, revision, history) => {
    const h = harness(null);
    h.navigation.openDocument("document-1", revision, false, tab);
    await nextTick();
    h.phase.value = "failed";
    await nextTick();
    h.navigation.retryLocation();
    await nextTick();
    h.documents.value = [document()];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.selectDocument).toHaveBeenCalledWith(0);
    expect(h.ports.showDocumentHistory).toHaveBeenCalledTimes(history ? 1 : 0);
    expect(h.ports.readDocumentHistory).toHaveBeenCalledTimes(history ? 1 : 0);
    expect(h.navigation.requestedRevisionId.value).toBe(history ? revision : null);
  });

  it.each([false, true])("reports a failed history read only on its own trip (retired: %s)", async retired => {
    const h = harness(null);
    let finish!: (ok: boolean) => void;
    h.ports.readDocumentHistory.mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve; }));
    h.navigation.openDocument("document-1", "revision-old", false, "preview");
    await nextTick();
    h.documents.value = [document()];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.showDocumentHistory).toHaveBeenCalledOnce();
    if (retired) h.navigation.openDocument("document-1", "revision-current");
    finish(false);
    await Promise.resolve();
    expect(h.ports.warnHistoryFailed).toHaveBeenCalledTimes(retired ? 0 : 1);
  });

  it("ignores retained entries until the targeted list is ready", async () => {
    const h = harness(null);
    h.navigation.openDocument("document-1");
    await nextTick();
    h.documents.value = [{ ...document(), entryHandle: "retained-handle" }];
    await nextTick();
    expect(h.ports.selectDocument).not.toHaveBeenCalled();
    expect(h.ports.readDocumentHistory).not.toHaveBeenCalled();
    h.documents.value = [{ ...document(), entryHandle: "ready-handle" }];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.selectDocument).toHaveBeenCalledOnce();
    expect(h.ports.readDocumentHistory).toHaveBeenCalledOnce();
  });

  it("retires a file selection while the next search authority read is still pending", async () => {
    let resolveSearch!: (value: SearchResolveResult) => void;
    const h = harness(null);
    h.ports.resolveHit.mockImplementationOnce(() => new Promise((resolve) => {
      resolveSearch = resolve;
    }));
    h.navigation.openDocument("document-1");
    await nextTick();
    const nextSearch = h.navigation.open(hit("record"));
    h.documents.value = [document()];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.selectDocument).not.toHaveBeenCalled();
    resolveSearch({ status: "current", hit: hit("record") });
    await nextSearch;
    expect(h.ports.setLookupNavigation).toHaveBeenCalledOnce();
  });
  it("retires an older scheduled document query after a newer linked click", async () => {
    const h = harness(null);
    h.navigation.openDocument("document-1");
    h.navigation.openDocument("document-2");
    await nextTick();
    expect(h.ports.dispatchDocument).toHaveBeenCalledOnce();
    expect(h.ports.dispatchDocument).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.objectContaining({
        filters: [{ field: "documentId", operator: "eq", value: "document-2" }],
      }),
    }));
  });

  it("retires a pending file selection when a new search opens a table record", async () => {
    const h = harness(hit("record"));
    h.navigation.openDocument("document-1");
    await nextTick();
    await h.navigation.open(hit("record"));
    h.documents.value = [document()];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.setLookupNavigation).toHaveBeenCalledOnce();
    expect(h.ports.selectDocument).not.toHaveBeenCalled();
    expect(h.ports.readDocumentHistory).not.toHaveBeenCalled();
  });

  it("opens a linked document only after the current authority list resolves its identity", async () => {
    const h = harness(null);
    h.navigation.openDocument("document-1");
    await nextTick();
    expect(h.ports.resolveHit).not.toHaveBeenCalled();
    expect(h.ports.selectDocument).not.toHaveBeenCalled();
    expect(h.ports.dispatchDocument).toHaveBeenCalledWith(expect.objectContaining({
      type: "document.listRequested",
      query: expect.objectContaining({
        filters: [{ field: "documentId", operator: "eq", value: "document-1" }],
      }),
    }));
    h.documents.value = [document()];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.selectDocument).toHaveBeenCalledWith(0);
    expect(h.ports.showDocumentHistory).toHaveBeenCalledOnce();
    expect(h.ports.readDocumentHistory).toHaveBeenCalledWith("document-1");
    expect(h.navigation.requestedRevisionId.value).toBeNull();
  });
  it("rereads authority before opening a record or attachment", async () => {
    const refreshed = hit("attachment", { recordId: "record-2" });
    const h = harness(refreshed);
    await h.navigation.open(hit("attachment"));
    expect(h.ports.resolveHit).toHaveBeenCalledWith(expect.objectContaining({ hitId: "attachment-hit" }));
    expect(h.ports.setLookupNavigation).toHaveBeenCalledWith(expect.objectContaining({
      open: "attachment",
      fieldId: "files",
      source: expect.objectContaining({ collection: "orders", itemId: "record-2" }),
    }));
    expect(h.ports.setLookupNavigation).toHaveBeenCalledOnce();
  });

  it("queries a file by stable document identity and opens an historical revision", async () => {
    const h = harness(hit("file"));
    await h.navigation.open(hit("file"));
    expect(h.ports.navigate).toHaveBeenCalledWith("files");
    expect(h.ports.dispatchDocument).toHaveBeenCalledWith(expect.objectContaining({
      type: "document.listRequested",
      query: expect.objectContaining({
        filters: [{ field: "documentId", operator: "eq", value: "document-1" }],
      }),
    }));
    h.documents.value = [document()];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.selectDocument).toHaveBeenCalledWith(0);
    expect(h.navigation.requestedRevisionId.value).toBe("revision-old");
    expect(h.ports.showDocumentHistory).toHaveBeenCalledOnce();
    expect(h.ports.readDocumentHistory).toHaveBeenCalledWith("document-1");
  });

  it("locates a pinned material in history even when its revision is effective", async () => {
    const h = harness(null);
    h.navigation.openDocument("document-1", "revision-current", true);
    await nextTick();
    expect(h.ports.dispatchDocument).toHaveBeenCalledWith(expect.objectContaining({
      query: expect.objectContaining({ filters: [{ field: "documentId", operator: "eq", value: "document-1" }] }),
    }));
    h.documents.value = [document()];
    h.phase.value = "ready";
    await nextTick();
    expect(h.navigation.requestedRevisionId.value).toBe("revision-current");
    expect(h.ports.readDocumentHistory).toHaveBeenCalledWith("document-1");
    h.navigation.openDocument("document-1", "revision-old", true);
    h.navigation.retire();
    await nextTick();
    expect(h.navigation.requestedRevisionId.value).toBeNull();
    expect(h.ports.dispatchDocument).toHaveBeenCalledOnce();
  });

  it("does not open a working copy if a material loses history access while locating", async () => {
    const h = harness(null);
    h.navigation.openDocument("document-1", "revision-current", true);
    await nextTick();
    h.documents.value = [{ ...document(), capabilities: ["open"] }];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.warnStale).toHaveBeenCalledOnce();
    expect(h.ports.selectDocument).not.toHaveBeenCalled();
    expect(h.ports.readDocumentHistory).not.toHaveBeenCalled();
  });

  it.each(["pinned", "following", "retired"])("checks the original revision after grant renewal (%s)", async mode => {
    const h = harness(null);
    h.navigation.openDocument("document-1", mode === "following" ? null : "V1", false, "preview");
    await nextTick();
    h.documents.value = [document("V1")];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.readDocumentHistory).not.toHaveBeenCalled();
    if (mode === "retired") h.navigation.retire();
    h.documents.value = [{ ...document("V1"), entryHandle: "same-revision" }];
    await nextTick();
    expect(h.ports.showDocumentHistory).not.toHaveBeenCalled();
    h.phase.value = "loading";
    await nextTick();
    h.documents.value = [{ ...document("V2"), entryHandle: "revised" }];
    h.phase.value = "ready";
    await nextTick();
    expect(h.navigation.requestedRevisionId.value).toBe(mode === "pinned" ? "V1" : null);
    h.documents.value = [{ ...document("V2"), entryHandle: "renewed" }];
    await nextTick();
    expect(h.ports.selectDocument).toHaveBeenCalledOnce();
    expect(h.ports.showDocumentHistory).toHaveBeenCalledTimes(mode === "pinned" ? 1 : 0);
    expect(h.ports.readDocumentHistory.mock.calls).toEqual(mode === "pinned" ? [["document-1"]] : []);
  });

  it("keeps a current file on the effective revision", async () => {
    const current = { ...hit("file"), sourceRevision: "revision-current" };
    const h = harness(current);
    await h.navigation.open(current);
    h.documents.value = [document()];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.selectDocument).toHaveBeenCalledWith(0);
    expect(h.navigation.requestedRevisionId.value).toBeNull();
    expect(h.ports.readDocumentHistory).not.toHaveBeenCalled();
  });

  it("does not misreport a document read failure as a stale hit or hijack the next list", async () => {
    const h = harness(hit("file"));
    await h.navigation.open(hit("file"));
    h.phase.value = "failed";
    await nextTick();
    expect(h.ports.warnStale).not.toHaveBeenCalled();
    h.documents.value = [document()];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.selectDocument).not.toHaveBeenCalled();
  });

  it("opens the retained history for a deleted file even when the last revision matches", async () => {
    const last = { ...hit("file"), sourceRevision: "revision-current" };
    const h = harness(last);
    await h.navigation.open(last);
    h.documents.value = [{ ...document(), status: "deleted" }];
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.readDocumentHistory).toHaveBeenCalledWith("document-1");
    expect(h.navigation.requestedRevisionId.value).toBe("revision-current");
  });

  it("removes pending file state after an authoritative miss", async () => {
    const h = harness(hit("file"));
    await h.navigation.open(hit("file"));
    h.phase.value = "ready";
    await nextTick();
    expect(h.ports.warnStale).toHaveBeenCalledOnce();
    h.documents.value = [document()];
    await nextTick();
    expect(h.ports.selectDocument).not.toHaveBeenCalled();
  });

  it.each([
    ["missing authority result", null],
    ["missing file document", hit("file", { documentId: null })],
    ["missing record identity", hit("record", { recordId: null })],
    ["missing attachment field", hit("attachment", { fieldId: null })],
  ] as const)("fails closed for %s", async (_label, resolved) => {
    const h = harness(resolved);
    await h.navigation.open(hit(resolved?.kind ?? "record"));
    if (resolved === null) {
      expect(h.ports.warnStale).not.toHaveBeenCalled();
    } else {
      expect(h.ports.reportInvalid).toHaveBeenCalledOnce();
    }
    expect(h.ports.setLookupNavigation).not.toHaveBeenCalled();
    expect(h.ports.dispatchDocument).not.toHaveBeenCalled();
  });

  it("warns only for an actual stale resolution and stays in search", async () => {
    const h = harness(null);
    h.ports.resolveHit.mockResolvedValueOnce({ status: "stale", hit: hit("attachment") });
    await h.navigation.open(hit("attachment"));
    expect(h.ports.warnStale).toHaveBeenCalledOnce();
    expect(h.ports.setLookupNavigation).not.toHaveBeenCalled();
    expect(h.ports.navigate).not.toHaveBeenCalled();
  });

  it("suppresses an older authority response after a newer click", async () => {
    let resolveFirst!: (value: SearchResolveResult) => void;
    const first = new Promise<SearchResolveResult>((resolve) => { resolveFirst = resolve; });
    const h = harness(hit("record", { recordId: "record-2" }));
    h.ports.resolveHit
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce({ status: "current", hit: hit("record", { recordId: "record-2" }) });

    const older = h.navigation.open(hit("record", { recordId: "record-1" }));
    await h.navigation.open(hit("record", { recordId: "record-2" }));
    resolveFirst({ status: "current", hit: hit("record", { recordId: "record-1" }) });
    await older;

    expect(h.ports.setLookupNavigation).toHaveBeenCalledTimes(1);
    expect(h.ports.setLookupNavigation).toHaveBeenCalledWith(expect.objectContaining({
      source: expect.objectContaining({ itemId: "record-2" }),
    }));
    expect(h.ports.warnStale).not.toHaveBeenCalled();
  });
});
