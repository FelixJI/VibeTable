import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBridge, type HostBridge, type WebViewLike } from "@/bridge/hostBridge";
import type {
  RecordDocumentLinkByDocumentRequest, RecordDocumentLinkByDocumentResult, RecordDocumentReference,
} from "@/contracts/generated/workbench";
import { setLocale, t } from "@/i18n";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import { setWorkspaceV2UiPort, type WorkspaceV2UiPort } from "@/services/workspaceV2UiPort";
import type { FileRevisionTreeProjection } from "@/contracts/workspaceV2Bridge";
import type { ReferencePageAnchor } from "@/content/documentReferenceNavigation";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";
import DocumentInspector from "./DocumentInspector.vue";

const entry: DocumentEntry = {
  documentId: "11111111-1111-4111-8111-111111111111",
  entryHandle: "handle-a", displayName: "a.txt", relativePath: "docs/a.txt", extension: ".txt",
  availability: "available", mimeType: "text/plain", sizeBytes: 1,
  effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z", formalVersion: 1, status: "active", capabilities: [],
};
const scope = "workspace-a:1";
// The anchor a reader leaves with: the current page and the link they located.
const anchorOf = (linkId: string, offset = 0, overrides: Partial<Extract<ReferencePageAnchor, { linkId: string }>> = {}): ReferencePageAnchor => ({
  workspaceScope: scope, documentId: entry.documentId, linkId, offset, tableId: "articles",
  recordId: linkId.startsWith("link-") ? "r" + linkId.slice(5) : "r1", ...overrides,
});
const current = (wrapper: { findAll: (selector: string) => Array<{ attributes: (name: string) => string | undefined }> }) =>
  wrapper.findAll('[aria-current="true"]').map(row => row.attributes("data-link-id"));

type ReferenceContext = Pick<RecordDocumentReference, "tableDisplayName" | "recordTitle" | "recordSummary">;
function reference(
  linkId: string, overrides: Partial<RecordDocumentReference["link"]> = {}, recordAvailable = true,
  context: Partial<ReferenceContext> = {},
): RecordDocumentReference {
  return {
    link: {
      contractVersion: "1.0", linkId, tableId: "articles", recordId: "r1",
      documentId: entry.documentId, role: "reference", order: 0, ...overrides,
    },
    revision: `revision-${linkId}`, recordAvailable, ...context,
  };
}

const selector = (name: string) => `[data-testid="${name}"]`;
const mountInspector = () => mount(DocumentInspector, {
  props: { entry, activeTab: "preview", busy: false, workspaceScope: scope },
});
const returnInspector = (referencePage: ReferencePageAnchor, workspaceScope = scope, document = entry) => mount(DocumentInspector, {
  props: { entry: document, activeTab: "preview", busy: false, workspaceScope, referencePage },
});
// A real paging bridge: every request slices the live list, so removed links
// change both page contents and the fallback page.
function pagedBridge(data: () => readonly RecordDocumentReference[]) {
  const listeners = new Set<(event: { readonly data: unknown }) => void>();
  const postMessage = vi.fn((message: unknown) => {
    const envelope = message as { type: string; requestId: string; payload: RecordDocumentLinkByDocumentRequest };
    const { offset, limit } = envelope.payload;
    const all = data();
    const payload: RecordDocumentLinkByDocumentResult = { items: all.slice(offset, offset + limit), total: all.length };
    queueMicrotask(() => {
      for (const listener of listeners) {
        listener({ data: { type: envelope.type, requestId: envelope.requestId, payload } });
      }
    });
  });
  const webview: WebViewLike = {
    postMessage,
    addEventListener: (_type, listener) => { listeners.add(listener); },
    removeEventListener: (_type, listener) => { listeners.delete(listener); },
  };
  const bridge = createHostBridge({ webview, timeoutMs: 1_000 });
  bridge.start();
  setHostBridgeForTesting(bridge);
  return { postMessage, offsets: () => postMessage.mock.calls.map(([message]) => (message as { payload: RecordDocumentLinkByDocumentRequest }).payload.offset), stop: () => bridge.stop() };
}
const twentyFour = () => Array.from({ length: 24 }, (_, index) => reference(`link-${index}`, { recordId: `r${index}` }));

describe("DocumentInspector record references", () => {
  afterEach(() => {
    setHostBridgeForTesting(null);
    setWorkspaceV2UiPort(null);
    setLocale("zh-CN");
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([true, false])("tries the system pane before reading a structured excerpt, shown=%s", async shown => {
    vi.useFakeTimers();
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(500, 150, 30, 35));
    const request = vi.fn(async (_type, payload) => payload.mode === "pane"
      ? { paneId: payload.paneId, shown }
      : { entryHandle: entry.entryHandle, preview: { kind: "document", blocks: [{ type: "heading", text: "预算" }] } });
    const on = vi.fn(() => () => undefined);
    setHostBridgeForTesting({ request, on } as unknown as HostBridge);
    const wrapper = mount(DocumentInspector, { props: { entry: { ...entry, displayName: "a.docx",
      capabilities: ["preview", "inlinePreview"] }, activeTab: "preview", busy: false } });
    await vi.advanceTimersByTimeAsync(300);
    expect(request).not.toHaveBeenCalled();
    bounds.mockReturnValue(new DOMRect(500, 150, 300, 350));
    window.dispatchEvent(new Event("resize"));
    await vi.advanceTimersByTimeAsync(300);
    expect(request.mock.calls[0]?.[1]).toMatchObject({ mode: "pane", entryHandle: entry.entryHandle });
    expect(wrapper.find(".system-pane").exists()).toBe(shown);
    if (!shown) expect(wrapper.get(".paper h3").text()).toBe("预算");
    wrapper.unmount();
    expect(request).toHaveBeenCalledWith("document.previewRequested", {
      mode: "paneClose", paneId: request.mock.calls[0]?.[1].paneId, entryHandle: entry.entryHandle,
    });
  });

  it("reads bounded pages through the real whitelist and locates an exact available table and record", async () => {
    const all = [
      reference("one"), reference("two", { role: "source" }), reference("legacy-duplicate"),
      ...Array.from({ length: 17 }, (_, index) => reference(`more-${index}`, { recordId: `r${index + 2}` })),
      reference("missing", { tableId: "other", recordId: "deleted" }, false),
      reference("different-table", { tableId: "other", recordId: "r31", role: "supporting" }),
    ];
    let data = all;
    const listeners = new Set<(event: { readonly data: unknown }) => void>();
    const postMessage = vi.fn((message: unknown) => {
      const envelope = message as { type: string; requestId: string; payload: RecordDocumentLinkByDocumentRequest };
      const { offset, limit } = envelope.payload;
      const payload: RecordDocumentLinkByDocumentResult = { items: data.slice(offset, offset + limit), total: data.length };
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener({ data: { type: envelope.type, requestId: envelope.requestId, payload } });
        }
      });
    });
    const webview: WebViewLike = {
      postMessage,
      addEventListener: (_type, listener) => { listeners.add(listener); },
      removeEventListener: (_type, listener) => { listeners.delete(listener); },
    };
    const bridge = createHostBridge({ webview, timeoutMs: 1_000 });
    bridge.start();
    setHostBridgeForTesting(bridge);
    const wrapper = mountInspector();
    try {
      const toggle = () => wrapper.get(selector("document-references-toggle")).trigger("click");
      expect(postMessage).not.toHaveBeenCalled();
      await toggle();
      await flushPromises();
      expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        type: "recordDocumentLink.listByDocument", payload: { documentId: entry.documentId, offset: 0, limit: 20, versionScope: "all" },
      }));
      const rows = wrapper.findAll(selector("document-reference"));
      expect(rows).toHaveLength(20);
      expect(rows.slice(0, 3).map(row => row.attributes("data-role"))).toEqual(["reference", "source", "reference"]);
      expect(wrapper.get(selector("document-references-count")).text()).toContain("1–20");

      await wrapper.get(selector("document-references-next")).trigger("click");
      await flushPromises();
      expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        payload: { documentId: entry.documentId, offset: 20, limit: 20, versionScope: "all" },
      }));
      const [missing, target] = wrapper.findAll(selector("document-reference"));
      expect(missing!.get(selector("document-reference-unavailable")).text()).toContain("记录已失效");
      expect(missing!.get(selector("document-reference-locate")).attributes("disabled")).toBeDefined();
      expect(wrapper.find(selector("document-references-next")).exists()).toBe(false);
      await target!.get(selector("document-reference-locate")).trigger("click");
      expect(wrapper.emitted("locateRecord")).toEqual([["other", "r31", anchorOf("different-table", 20, { tableId: "other", recordId: "r31" })]]);
      await wrapper.get(selector("document-references-prev")).trigger("click");
      await flushPromises();
      expect(wrapper.findAll(selector("document-reference"))).toHaveLength(20);
      await toggle();
      data = all.slice(0, 1);
      await toggle();
      await flushPromises();
      expect(wrapper.findAll(selector("document-reference"))).toHaveLength(1);
    } finally {
      wrapper.unmount();
      bridge.stop();
    }
  });

  describe("opening a reference in place", () => {
    const latest = "44444444-4444-4444-8444-444444444444";
    const older = "33333333-3333-4333-8333-333333333333";
    const selected: DocumentEntry = {
      ...entry, capabilities: ["history", "diff"], effectiveRevisionId: latest, versionLabel: "V3",
    };
    const pin = reference("source", { role: "source", revisionId: older });
    const open = selector("document-reference-open");
    const problem = selector("document-reference-open-error");

    const tree: FileRevisionTreeProjection = {
      documentId: entry.documentId, effectiveRevisionId: latest,
      revisions: [older, latest].map((revisionId, i) => ({
        contractVersion: "2.0", revisionId, documentId: entry.documentId,
        parentRevisionId: i ? older : null, revisionOrdinal: i + 1, localSequence: null,
        formalVersion: i ? 3 : null, kind: i ? "formal" : "autosave", objectId: "object",
        contentHash: "hash", size: 1, mimeType: entry.mimeType, createdAt: entry.effectiveRevisionCreatedAt,
        createdBy: "local", deviceId: "device", comment: null, restoredFromRevisionId: null,
      })),
    };
    const labels = selector("document-reference-version");

    it("labels old ledger pins with one history read in preview and none for known versions", async () => {
      const currentPins = [reference("latest", { revisionId: latest }), reference("following")];
      const request = vi.fn().mockResolvedValueOnce({ items: currentPins, total: 2 })
        .mockResolvedValue({ items: [pin, reference("signed", { revisionId: older }), ...currentPins], total: 4 });
      const readTree = vi.fn(async () => tree);
      setHostBridgeForTesting({ request } as unknown as HostBridge);
      setWorkspaceV2UiPort({ request: readTree as WorkspaceV2UiPort["request"] });
      const wrapper = returnInspector(anchorOf("latest"), scope, selected);
      await flushPromises();
      expect(readTree).not.toHaveBeenCalled();
      await wrapper.get(selector("document-references-refresh")).trigger("click");
      await flushPromises();
      const old = "固定此修订 · r1 · 自动 · 已有更新 · 当前有效 V3";
      expect(wrapper.findAll(labels).map(label => label.text())).toEqual([
        old, old, "固定此修订 · V3 · 当前有效", "跟随当前 · V3",
      ]);
      expect(readTree).toHaveBeenCalledWith({ method: "fileHistory.readTree", params: { documentId: entry.documentId } });
      await wrapper.setProps({ revisionTree: tree });
      await wrapper.get(selector("document-references-refresh")).trigger("click");
      await flushPromises();
      expect(readTree).toHaveBeenCalledOnce();
      expect(wrapper.findAll(labels)[0]!.attributes("title")).toBe(older);
      expect(wrapper.emitted("history")).toBeUndefined();
      wrapper.unmount();
    });

    it("keeps the pin ID and retries only on request when ledger version labels cannot be verified", async () => {
      const request = vi.fn().mockResolvedValue({ items: [pin], total: 1 });
      const readTree = vi.fn().mockResolvedValueOnce({ ...tree, effectiveRevisionId: older }).mockResolvedValue(tree);
      setHostBridgeForTesting({ request } as unknown as HostBridge);
      setWorkspaceV2UiPort({ request: readTree });
      const wrapper = returnInspector(anchorOf("source"), scope, selected);
      await flushPromises();
      const alert = selector("document-reference-history-error");
      expect(wrapper.get(alert).text()).toContain("刷新关联");
      expect(wrapper.get(labels).text()).toContain(older);
      expect(wrapper.get(open).attributes("disabled")).toBeUndefined();
      expect(readTree).toHaveBeenCalledOnce();
      await wrapper.get(selector("document-references-refresh")).trigger("click");
      await flushPromises();
      expect(wrapper.find(alert).exists()).toBe(false);
      expect(wrapper.get(labels).text()).toContain("r1 · 自动");
      expect(readTree).toHaveBeenCalledTimes(2);
      wrapper.unmount();
    });

    it("distinguishes a missing ledger version from a verified provisional pin and its later admission", async () => {
      const request = vi.fn().mockResolvedValue({ items: [pin], total: 1 });
      const provisional = { ...tree.revisions[0]!, revisionOrdinal: 0, localSequence: 7 };
      const readTree = vi.fn().mockResolvedValueOnce({ ...tree, revisions: tree.revisions.slice(1) })
        .mockResolvedValueOnce({ ...tree, revisions: [provisional, tree.revisions[1]] }).mockResolvedValue(tree);
      setHostBridgeForTesting({ request } as unknown as HostBridge);
      setWorkspaceV2UiPort({ request: readTree });
      const wrapper = returnInspector(anchorOf("source"), scope, selected);
      const alert = selector("document-reference-history-error");
      await flushPromises();
      expect(wrapper.get(alert).text()).toContain("刷新关联");
      expect(wrapper.get(labels).text()).toContain(older);
      for (const expected of ["p7", "r1 · 自动"]) {
        await wrapper.get(selector("document-references-refresh")).trigger("click");
        await flushPromises();
        expect(wrapper.get(labels).text()).toContain(expected);
        expect(wrapper.find(alert).exists()).toBe(false);
      }
      expect(readTree).toHaveBeenCalledTimes(3);
      wrapper.unmount();
    });

    it("does not request ledger version labels without history access or duplicate the history tab read", async () => {
      const request = vi.fn().mockResolvedValue({ items: [pin], total: 1 });
      const readTree = vi.fn().mockResolvedValue(tree);
      setHostBridgeForTesting({ request } as unknown as HostBridge);
      setWorkspaceV2UiPort({ request: readTree });
      const wrapper = returnInspector(anchorOf("source"), scope, { ...selected, capabilities: ["diff"] });
      await flushPromises();
      expect(wrapper.get(labels).text()).toContain(older);
      await wrapper.setProps({ entry: selected, activeTab: "history", historyLoading: true });
      await flushPromises();
      expect(readTree).not.toHaveBeenCalled();
      await wrapper.setProps({ activeTab: "preview", historyLoading: false });
      await flushPromises();
      expect(readTree).toHaveBeenCalledOnce();
      expect(wrapper.get(labels).text()).toContain("r1 · 自动");
      wrapper.unmount();
    });

    it("does not apply a late ledger version label after switching files and returning", async () => {
      let finish!: (value: FileRevisionTreeProjection) => void;
      const readTree = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockRejectedValue(new Error("history unavailable"));
      const other = { ...selected, documentId: "22222222-2222-4222-8222-222222222222",
        entryHandle: "handle-b", effectiveRevisionId: "55555555-5555-4555-8555-555555555555", versionLabel: "V1" };
      const current = reference("current", { documentId: other.documentId, revisionId: other.effectiveRevisionId });
      const request = vi.fn(async (_method: string, { documentId }: RecordDocumentLinkByDocumentRequest) => ({
        items: [documentId === other.documentId ? current : pin], total: 1,
      }));
      setHostBridgeForTesting({ request } as unknown as HostBridge);
      setWorkspaceV2UiPort({ request: readTree });
      const wrapper = mountInspector();
      await wrapper.setProps({ entry: selected });
      await wrapper.get(selector("document-references-toggle")).trigger("click");
      await flushPromises();
      expect(readTree).toHaveBeenCalledOnce();
      await wrapper.setProps({ entry: other });
      await flushPromises();
      expect(wrapper.get(labels).text()).toBe("固定此修订 · V1 · 当前有效");
      expect(readTree).toHaveBeenCalledOnce();
      await wrapper.setProps({ entry: selected });
      await flushPromises();
      finish(tree);
      await flushPromises();
      expect(wrapper.get(labels).text()).toContain(older);
      expect(wrapper.get(selector("document-reference-history-error")).text()).toContain("刷新关联");
      expect(readTree).toHaveBeenCalledTimes(2);
      wrapper.unmount();
    });

    it("uses the visible grant and exact pin or effective pointer, keeping the original page and marker", async () => {
      const items = [pin, reference("current-pin", { revisionId: latest }), reference("follow", { revisionId: null })];
      const request = vi.fn(async (type: string, payload: { offset: number; limit: number }) => {
        if (type === "document.openRequested") return { action: "open", entryHandle: selected.entryHandle };
        if (type !== "recordDocumentLink.listByDocument") throw new Error(type);
        return { items: items.slice(payload.offset - 20, payload.offset - 20 + payload.limit), total: 23 };
      });
      setHostBridgeForTesting({ request } as unknown as HostBridge);
      const wrapper = returnInspector(anchorOf(pin.link.linkId, 20), scope, selected);
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(1);
      const buttons = wrapper.findAll(open);
      expect(buttons).toHaveLength(3);
      for (const [index, button] of buttons.entries()) {
        await button.trigger("click");
        await flushPromises();
        const revisionId = items[index]!.link.revisionId;
        expect(request.mock.calls.at(-2)).toEqual(["recordDocumentLink.listByDocument", {
          documentId: selected.documentId, offset: 20 + index, limit: 1, versionScope: "all",
        }]);
        expect(request.mock.calls.at(-1)).toEqual(["document.openRequested", {
          entryHandle: selected.entryHandle, documentId: selected.documentId,
          revisionId: revisionId ?? latest, mode: revisionId ? "revision" : "effective",
        }]);
        expect(wrapper.find(problem).exists()).toBe(false);
        expect(current(wrapper)).toEqual([pin.link.linkId]);
      }
      expect(request).toHaveBeenCalledTimes(7);
      expect(wrapper.emitted("locateRecord")).toBeUndefined();
      expect(wrapper.get(selector("document-references-count")).text()).toContain("21–23");
      wrapper.unmount();
    });

    const allPinned = {
      items: [pin, reference("other", { revisionId: latest })], total: 2,
      recordCount: 1, followCount: 0, pinnedCount: 2, followRecordCount: 0, pinnedRecordCount: 1,
    };
    function expectRetired(wrapper: ReturnType<typeof returnInspector>) {
      expect(current(wrapper)).toEqual([]);
      for (const id of ["reference-impact", "document-references-count", "document-references-prev", "document-references-next",
        "document-reference-title", "document-reference-locate", "document-reference-open", "document-references-empty"]) {
        expect(wrapper.find(selector(id)).exists(), id).toBe(false);
      }
      expect(wrapper.findAll(".reference-scopes b")).toHaveLength(0);
    }

    it.each([
      ["another role changed to follow", { pinnedCount: 1, followCount: 1, followRecordCount: 1 }],
      ["only the number of affected records changed", { recordCount: 2, pinnedRecordCount: 2 }],
      ["counts disappeared", { followCount: null }],
    ] as const)("opens a verified pin but retires outdated impact when %s", async (_case, changes) => {
      const request = vi.fn().mockResolvedValueOnce(allPinned)
        .mockResolvedValueOnce({ ...allPinned, items: [pin], ...changes })
        .mockResolvedValueOnce({ action: "open", entryHandle: selected.entryHandle })
        .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(allPinned);
      setHostBridgeForTesting({ request } as unknown as HostBridge);
      const wrapper = returnInspector(anchorOf("source"), scope, selected);
      try {
        await flushPromises();
        expect(current(wrapper)).toEqual(["source"]);
        expect(wrapper.get(selector("reference-scope-follow")).text()).toContain("0");
        await wrapper.get(open).trigger("click");
        await flushPromises();
        expect(request).toHaveBeenCalledTimes(3);
        expect(request.mock.calls[1]).toMatchObject(["recordDocumentLink.listByDocument", { limit: 1, offset: 0 }]);
        expect(request.mock.calls[2]).toEqual(["document.openRequested", {
          documentId: entry.documentId, entryHandle: selected.entryHandle, mode: "revision", revisionId: older,
        }]);
        expectRetired(wrapper);
        expect(wrapper.find(problem).exists()).toBe(false);
        await wrapper.setProps({ referencePending: true });
        await wrapper.setProps({ referencePending: false });
        expect(wrapper.text()).toContain("刷新引用列表");
        await wrapper.get(selector("document-references-refresh")).trigger("click");
        await flushPromises();
        expect(wrapper.get(selector("document-references-error")).text()).toContain("offline");
        expectRetired(wrapper);
        await wrapper.get(selector("document-references-refresh")).trigger("click");
        await flushPromises();
        expect(wrapper.findAll(open)).toHaveLength(2);
        expect(current(wrapper)).toEqual([]);
      } finally { wrapper.unmount(); }
    });

    it.each(["removed", "unconfirmed"])("does not hide a late opening error behind the detail picker (%s)", async outcome => {
      const page = { items: [pin], total: 1 };
      let finish!: (value: RecordDocumentLinkByDocumentResult) => void;
      const request = vi.fn(async (type: string, payload: RecordDocumentLinkByDocumentRequest) => {
        if (type === "schema.getTable") return { tableId: "articles", fields: [
          { identity: { fieldId: "subject" }, displayName: "事项", logicalType: "text", lifecycle: { state: "active" } },
        ] };
        if (type === "document.openRequested") return { action: "open", entryHandle: "other" };
        if (payload.limit === 1) return new Promise<RecordDocumentLinkByDocumentResult>(resolve => { finish = resolve; });
        return page;
      });
      setHostBridgeForTesting({ request } as unknown as HostBridge);
      const wrapper = returnInspector(anchorOf("source"), scope, selected);
      const picker = selector("reference-choose-detail");
      try {
        await flushPromises();
        await wrapper.get(open).trigger("click");
        await wrapper.get(picker).trigger("click");
        await flushPromises();
        finish(outcome === "removed" ? { total: 0, items: [] } : page);
        await flushPromises();
        expect(wrapper.get(problem).isVisible()).toBe(true);
        expect(wrapper.get(problem).text()).toContain(t(outcome === "removed" ? "recordLinks.referenceChanged" : "recordLinks.openUnconfirmed"));
        expect(wrapper.find(selector("reference-detail-choice")).exists()).toBe(false);
        expect(request.mock.calls.filter(([type]) => type === "document.openRequested")).toHaveLength(outcome === "removed" ? 0 : 1);
        if (outcome === "removed") {
          expect(wrapper.find(picker).exists()).toBe(false);
          await wrapper.get(selector("document-references-refresh")).trigger("click");
          await flushPromises();
        }
        await wrapper.get(picker).trigger("click");
        await flushPromises();
        expect(wrapper.get(selector("reference-detail-choice")).text()).toBe("事项");
      } finally { wrapper.unmount(); }
    });

    it("reports the missing open acknowledgement alongside an outdated count, without a second open", async () => {
      const request = vi.fn().mockResolvedValueOnce(allPinned)
        .mockResolvedValueOnce({ ...allPinned, items: [pin], pinnedCount: 1, followCount: 1, followRecordCount: 1 })
        .mockResolvedValueOnce({ action: "open", entryHandle: "different" });
      setHostBridgeForTesting({ request } as unknown as HostBridge);
      const wrapper = returnInspector(anchorOf("source"), scope, selected);
      try {
        await flushPromises();
        await wrapper.get(open).trigger("click");
        await flushPromises();
        expect(request).toHaveBeenCalledTimes(3);
        expectRetired(wrapper);
        expect(wrapper.get(problem).text()).toContain(t("recordLinks.openUnconfirmed"));
        expect(wrapper.text()).toContain("刷新引用列表");
      } finally { wrapper.unmount(); }
    });

    it("invalidates the last marked page on unlink and returns to a valid page on explicit refresh", async () => {
      const counts = {
        total: 21, pinnedCount: 21, pinnedRecordCount: 21, recordCount: 21, followCount: 0, followRecordCount: 0,
      };
      const fewer = { ...counts, total: 20, pinnedCount: 20, pinnedRecordCount: 20, recordCount: 20, items: [] };
      const remaining = Array.from({ length: 20 }, (_, i) => reference("fixed-" + i, { recordId: "other-" + i, revisionId: latest }));
      const request = vi.fn().mockResolvedValueOnce({ ...counts, items: [pin] }).mockResolvedValueOnce(fewer)
        .mockResolvedValueOnce(fewer).mockResolvedValueOnce({ ...fewer, items: remaining });
      setHostBridgeForTesting({ request } as unknown as HostBridge);
      const wrapper = returnInspector(anchorOf("source", 20, { versionScope: "pinned" }), scope, selected);
      try {
        await flushPromises();
        expect(current(wrapper)).toEqual(["source"]);
        await wrapper.get(open).trigger("click");
        await flushPromises();
        expect(request).toHaveBeenCalledTimes(2);
        expect(wrapper.get(problem).text()).toContain(t("recordLinks.referenceChanged"));
        expectRetired(wrapper);
        await wrapper.get(selector("document-references-refresh")).trigger("click");
        await flushPromises();
        expect(request.mock.calls.map(([type, p]) => [type, p.versionScope, p.offset, p.limit])).toEqual(
          [[20, 20], [20, 1], [20, 20], [0, 20]].map(([offset, limit]) => ["recordDocumentLink.listByDocument", "pinned", offset, limit]));
        expect(wrapper.get(selector("document-references-count")).text()).toContain("1–20");
        expect(wrapper.findAll(open)).toHaveLength(20);
        expect(current(wrapper)).toEqual([]);
      } finally { wrapper.unmount(); }
    });

    it.each([
      ["removed", []], ["moved", [reference("other")]],
      ["reassigned", [reference("source", { ...pin.link, recordId: "other" })]],
      ["new role", [reference("source", { ...pin.link, role: "output" })]],
      ["switched to follow", [reference("source", { ...pin.link, revisionId: null })]],
      ["new revision", [{ ...pin, revision: "next" }]], ["missing record", [{ ...pin, recordAvailable: false }]],
    ] as const)("refuses a stale use (%s) and reports a missing open acknowledgement", async (_case, replacement) => {
      const result = { items: [pin], total: 1 };
      const request = vi.fn().mockResolvedValueOnce(result)
        .mockResolvedValueOnce({ items: replacement, total: replacement.length })
        .mockResolvedValueOnce(result)
        .mockResolvedValueOnce(result).mockResolvedValueOnce({ action: "open", entryHandle: "another-file" })
        .mockResolvedValueOnce(result).mockResolvedValueOnce({ action: "open", entryHandle: selected.entryHandle });
      setHostBridgeForTesting({ request } as unknown as HostBridge);
      const wrapper = returnInspector(anchorOf("source"), scope, selected);
      await flushPromises();
      await wrapper.get(open).trigger("click");
      await flushPromises();
      expect(wrapper.get(problem).text()).toContain(t("recordLinks.referenceChanged"));
      expect(request).toHaveBeenCalledTimes(2);
      expectRetired(wrapper);
      await wrapper.get(selector("document-references-refresh")).trigger("click");
      await flushPromises();
      expect(request.mock.calls.at(-1)).toMatchObject(["recordDocumentLink.listByDocument", { offset: 0, limit: 20 }]);
      await wrapper.get(open).trigger("click");
      await flushPromises();
      expect(wrapper.get(problem).text()).toContain(t("recordLinks.openUnconfirmed"));
      expect(request).toHaveBeenCalledTimes(5);
      expect(request.mock.calls.at(-1)).toMatchObject(["document.openRequested", { mode: "revision", revisionId: older }]);
      await wrapper.get(open).trigger("click");
      await flushPromises();
      expect(wrapper.find(problem).exists()).toBe(false);
      expect(request).toHaveBeenCalledTimes(7);
      expect(request.mock.calls.at(-1)).toMatchObject(["document.openRequested", { mode: "revision", revisionId: older }]);
      wrapper.unmount();
    });

    it.each(["close", "new grant", "workspace", "new search", "refresh"])(
      "retires an unfinished check on %s", async action => {
        const result = { items: [pin], total: 1 };
        let finish!: (value: typeof result) => void;
        const request = vi.fn().mockResolvedValueOnce(result)
          .mockImplementationOnce(() => new Promise<typeof result>(resolve => { finish = resolve; }))
          .mockResolvedValue(result);
        setHostBridgeForTesting({ request } as unknown as HostBridge);
        const wrapper = returnInspector(anchorOf("source"), scope, selected);
        await flushPromises();
        await wrapper.get(open).trigger("click");
        expect(wrapper.get(open).attributes("disabled")).toBeDefined();
        if (action === "close") await wrapper.get(selector("document-references-toggle")).trigger("click");
        if (action === "workspace") await wrapper.setProps({ workspaceScope: "workspace-a:2" });
        if (action === "new grant") await wrapper.setProps({ entry: { ...selected, entryHandle: "new" } });
        if (action === "new search") {
          await wrapper.setProps({ referencePending: true });
          await wrapper.setProps({ referencePending: false });
        }
        if (action === "refresh") await wrapper.get(selector("document-references-refresh")).trigger("click");
        finish(result);
        await flushPromises();
        expect(request.mock.calls.map(call => call[0])).not.toContain("document.openRequested");
        expect(wrapper.find(problem).exists()).toBe(false);
        wrapper.unmount();
      },
    );
  });

  it("warns only following references when the effective MIME conflicts with the PDF extension", async () => {
    const revisionId = "33333333-3333-4333-8333-333333333333";
    const items = [reference("legacy"), reference("follow", { revisionId: null }), reference("pinned", { revisionId })];
    const request = vi.fn(async () => ({ items, total: items.length }));
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const pdf: DocumentEntry = {
      ...entry, extension: "pdf", relativePath: "docs/a.pdf", displayName: "a.pdf", mimeType: "application/pdf",
      capabilities: ["history", "diff", "open"], effectiveRevisionId: revisionId, versionLabel: "V1",
    };
    const wrapper = mountInspector();
    await wrapper.setProps({ entry: pdf });
    await wrapper.get(selector("document-references-toggle")).trigger("click");
    await flushPromises();
    const warning = selector("document-reference-mime-mismatch");
    expect(wrapper.find(warning).exists()).toBe(false);
    await wrapper.setProps({ entry: {
      ...pdf, effectiveRevisionId: "44444444-4444-4444-8444-444444444444", formalVersion: 2, versionLabel: "V2", mimeType: "text/plain",
    } });
    const rows = wrapper.findAll(selector("document-reference"));
    for (const row of rows.slice(0, 2)) {
      expect(row.get(warning).text()).toContain("只能定位文件，无法打开版本内容");
      expect(row.text()).toContain("跟随当前 · V2");
    }
    expect(rows[2]!.find(warning).exists()).toBe(false);
    expect(rows[2]!.attributes("data-revision-id")).toBe(revisionId);
    await rows[0]!.get(selector("document-reference-locate")).trigger("click");
    expect(wrapper.emitted("locateRecord")).toEqual([["articles", "r1", anchorOf("legacy")]]);
    expect(request).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("distinguishes same-role references by their pinned or effective version without per-record requests", async () => {
    const revisionId = "33333333-3333-4333-8333-333333333333";
    const items = [reference("legacy"), reference("follow", { revisionId: null }), reference("pinned", { revisionId })];
    const request = vi.fn(async () => ({ items, total: items.length }));
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mountInspector();
    await wrapper.setProps({ entry: { ...entry, effectiveRevisionId: revisionId, versionLabel: "V1" } });
    await wrapper.get(selector("document-references-toggle")).trigger("click");
    await flushPromises();
    const rows = wrapper.findAll(selector("document-reference"));
    expect(rows.map(row => row.attributes("data-mode"))).toEqual(["follow", "follow", "revision"]);
    expect(rows[2]!.attributes("data-revision-id")).toBe(revisionId);
    expect(rows[2]!.text()).toContain("固定此修订 · V1 · 当前有效");
    await wrapper.setProps({ entry: { ...entry, effectiveRevisionId: "44444444-4444-4444-8444-444444444444", versionLabel: "r2", formalVersion: null } });
    expect(rows[0]!.text()).toContain("跟随当前 · r2");
    expect(rows[1]!.text()).toContain("跟随当前 · r2");
    expect(rows[2]!.text()).toContain(`固定此修订 · ${revisionId} · 已有更新 · 当前有效 r2`);
    expect(rows[2]!.get(selector("document-reference-version")).attributes("data-has-update")).toBe("true");
    await wrapper.setProps({ entry: { ...entry, extension: ".zip", relativePath: "docs/a.zip" } });
    expect(rows[2]!.get(selector("document-reference-unsupported")).text()).toContain("不支持此文件类型");
    expect(rows[2]!.get(selector("document-reference-locate")).attributes("disabled")).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("discards an older response after document and workspace changes, even when a UUID reappears", async () => {
    const pending: Array<(result: RecordDocumentLinkByDocumentResult) => void> = [];
    const request = vi.fn((_method: string, _payload: RecordDocumentLinkByDocumentRequest) =>
      new Promise<RecordDocumentLinkByDocumentResult>(resolve => pending.push(resolve)));
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mountInspector();
    await wrapper.get(selector("document-references-toggle")).trigger("click");
    const otherEntry = { ...entry, documentId: "22222222-2222-4222-8222-222222222222" };
    await wrapper.setProps({ entry: otherEntry });
    expect(request.mock.calls.map(([, payload]) => payload.documentId)).toEqual([entry.documentId, otherEntry.documentId]);
    await wrapper.setProps({ workspaceScope: null });
    expect(wrapper.find(selector("document-references")).exists()).toBe(false);
    await wrapper.setProps({ entry, workspaceScope: "workspace-b:2" });
    pending[2]!({ items: [reference("current", { recordId: "current" })], total: 1 });
    pending[1]!({ items: [reference("older-other-document")], total: 1 });
    pending[0]!({ items: [reference("older-same-document")], total: 1 });
    await flushPromises();
    expect(wrapper.findAll(selector("document-reference")).map(row => row.attributes("data-link-id"))).toEqual(["current"]);
    wrapper.unmount();
  });

  it("distinguishes identical references by one chosen field and rereads it on return", async () => {
    const items = [
      reference("first", {}, true, { tableDisplayName: "移交记录", recordTitle: "陈工", recordSummary: "既有摘要" }),
      reference("second", { recordId: "r2" }, true, { tableDisplayName: "移交记录", recordTitle: "陈工" }),
      reference("other", { tableId: "other" }, true, { tableDisplayName: "验收", recordTitle: "陈工" }),
    ];
    let field: string | null = "事项";
    let second = "北馆复核";
    const request = vi.fn(async (method: string, payload: RecordDocumentLinkByDocumentRequest) => {
      if (method === "schema.getTable") return { tableId: "articles", fields: [
        { identity: { fieldId: "subject" }, displayName: "事项", logicalType: "text", lifecycle: { state: "active" } },
        { identity: { fieldId: "old" }, displayName: "历史事项", logicalType: "text", lifecycle: { state: "retired" } },
        { identity: { fieldId: "body" }, displayName: "正文", logicalType: "editor", lifecycle: { state: "active" } },
      ] };
      if (!payload.detailFieldId) return { items, total: items.length };
      return { total: items.length, detailFieldName: field,
        items: items.map((row, i) => ({ ...row, recordDetail: ["北馆签约", second, "另一张表"][i] })) };
    });
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mountInspector();
    await wrapper.get(selector("document-references-toggle")).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).not.toContain("北馆");
    await wrapper.get(selector("reference-choose-detail")).trigger("click");
    await wrapper.get('[data-testid="reference-detail-table"][data-table-id="articles"]').trigger("click");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("schema.getTable", { tableId: "articles" });
    expect(wrapper.findAll(selector("reference-detail-choice")).map(el => el.text())).toEqual(["事项"]);
    await wrapper.get(selector("reference-detail-choice")).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenLastCalledWith("recordDocumentLink.listByDocument", {
      documentId: entry.documentId, versionScope: "all", limit: 20, offset: 0, detailTableId: "articles", detailFieldId: "subject",
    });
    const [first, target, other] = wrapper.findAll(selector("document-reference"));
    expect(first!.text()).toContain("既有摘要");
    expect(first!.text()).toContain("北馆签约");
    expect(target!.text()).toContain("北馆复核");
    expect(other!.text()).not.toContain("另一张表");
    await target!.get(selector("document-reference-locate")).trigger("click");
    const anchor = wrapper.emitted<[string, string, ReferencePageAnchor]>("locateRecord")![0]!;
    expect(anchor.slice(0, 2)).toEqual(["articles", "r2"]);
    expect(anchor[2].linkId).toBe("second");
    expect(JSON.stringify(anchor[2])).not.toContain(second);
    wrapper.unmount();

    field = "签约事项";
    second = "<b>复核完成</b>";
    const returned = returnInspector(anchor[2]);
    await flushPromises();
    expect(current(returned)).toEqual(["second"]);
    expect(returned.text()).toContain("签约事项");
    expect(returned.text()).toContain(second);
    expect(returned.find(selector("reference-detail-value") + " b").exists()).toBe(false);
    expect(request).toHaveBeenCalledTimes(4);
    field = null;
    await returned.get(selector("document-references-refresh")).trigger("click");
    await flushPromises();
    expect(returned.text()).not.toContain(second);
    expect(returned.text()).not.toContain("签约事项");
    expect(returned.get(selector("reference-detail-unavailable")).text()).toContain("不可用");
    await returned.get(selector("reference-clear-detail")).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("recordDocumentLink.listByDocument", {
      documentId: entry.documentId, versionScope: "all", limit: 20, offset: 0,
    });
    expect(returned.find(selector("reference-clear-detail")).exists()).toBe(false);
    returned.unmount();
  });

  it("keeps the last table choice through out-of-order schema replies, failure and retry", async () => {
    const items = [reference("one"), reference("two", { tableId: "other" })];
    const field = (name: string) => ({
      identity: { fieldId: "subject" }, displayName: name, logicalType: "text", lifecycle: { state: "active" },
    });
    const schema = { tableId: "articles", fields: [field("旧表列")] };
    const list = { total: 2, items };
    let finish!: (value: typeof schema) => void;
    const request = vi.fn().mockResolvedValueOnce(list)
      .mockImplementationOnce(() => new Promise<typeof schema>(resolve => { finish = resolve; }))
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ tableId: "other", fields: [field("事项")] })
      .mockResolvedValueOnce({ ...list, detailFieldName: "事项" });
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mountInspector();
    const button = selector("reference-choose-detail");
    await wrapper.get(selector("document-references-toggle")).trigger("click");
    await flushPromises();
    await wrapper.get(button).trigger("click");
    const tables = wrapper.findAll(selector("reference-detail-table"));
    await tables[0]!.trigger("click");
    await tables[1]!.trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain(t("recordLinks.detail.failed"));
    await wrapper.get('[role="alert"] button').trigger("click");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("schema.getTable", { tableId: "other" });
    finish(schema);
    await flushPromises();
    const choice = wrapper.get(selector("reference-detail-choice"));
    expect(choice.text()).toBe("事项");
    await choice.trigger("click");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("recordDocumentLink.listByDocument", {
      documentId: entry.documentId, versionScope: "all", offset: 0, limit: 20,
      detailTableId: "other", detailFieldId: "subject",
    });
    expect(wrapper.get(selector("reference-detail-value")).text()).toContain(t("recordLinks.detail.blank"));
    await wrapper.get(button).trigger("click");
    await wrapper.get(button).trigger("click");
    expect(wrapper.get(selector("reference-detail-value")).text()).toContain("事项");
    expect(request).toHaveBeenCalledTimes(5);
    wrapper.unmount();
  });

  it.each(["file", "workspace", "close"])("discards a late detail and its choice after %s", async action => {
    const item = reference("same", {}, true, { recordTitle: "陈工" });
    let finish!: (value: RecordDocumentLinkByDocumentResult) => void;
    const request = vi.fn(async (method: string, payload: RecordDocumentLinkByDocumentRequest) => {
      if (method === "schema.getTable") return { tableId: "articles", fields: [
        { identity: { fieldId: "subject" }, displayName: "事项", logicalType: "text", lifecycle: { state: "active" } },
      ] };
      if (payload.detailFieldId) return new Promise<RecordDocumentLinkByDocumentResult>(resolve => { finish = resolve; });
      return { items: [{ ...item, link: { ...item.link, documentId: payload.documentId } }], total: 1 };
    });
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mountInspector();
    await wrapper.get(selector("document-references-toggle")).trigger("click");
    await flushPromises();
    await wrapper.get(selector("reference-choose-detail")).trigger("click");
    await flushPromises();
    await wrapper.get(selector("reference-detail-choice")).trigger("click");
    await flushPromises();
    if (action === "file") await wrapper.setProps({ entry: { ...entry, documentId: "other", entryHandle: "handle-b" } });
    if (action === "workspace") await wrapper.setProps({ workspaceScope: "workspace-b:2" });
    if (action === "close") {
      await wrapper.get(selector("document-references-toggle")).trigger("click");
      await wrapper.get(selector("document-references-toggle")).trigger("click");
    }
    await flushPromises();
    finish({ total: 1, detailFieldName: "事项", items: [{ ...item, recordDetail: "上个文件" }] });
    await flushPromises();
    expect(wrapper.text()).not.toContain("上个文件");
    expect(wrapper.find(selector("reference-clear-detail")).exists()).toBe(false);
    expect(request).toHaveBeenLastCalledWith("recordDocumentLink.listByDocument", {
      documentId: action === "file" ? "other" : entry.documentId, versionScope: "all", limit: 20, offset: 0,
    });
    wrapper.unmount();
  });

  it("shows the table name, record title and a non-duplicate summary while same-name records stay distinguishable", async () => {
    const items = [
      reference("one", {}, true, { tableDisplayName: "文章", recordTitle: "2026 年度预算", recordSummary: "第三季度预算修订说明" }),
      reference("two", { recordId: "r2", role: "source" }, true, { tableDisplayName: "文章", recordTitle: "2026 年度预算", recordSummary: "2026 年度预算" }),
      reference("three", { recordId: "r3" }, true, { tableDisplayName: "文章", recordTitle: "2026 年度预算", recordSummary: " \n " }),
      reference("legacy", { recordId: "r4" }),
      reference("blank", { recordId: "r5" }, true, { tableDisplayName: "\n", recordTitle: "", recordSummary: null }),
      reference("missing", { tableId: "other", recordId: "deleted" }, false,
        { tableDisplayName: "旧表", recordTitle: "过期标题", recordSummary: "过期摘要" }),
    ];
    const request = vi.fn(async () => ({ items, total: items.length }));
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mountInspector();
    await wrapper.setProps({ entry: { ...entry, effectiveRevisionId: "33333333-3333-4333-8333-333333333333", versionLabel: "V1" } });
    await wrapper.get(selector("document-references-toggle")).trigger("click");
    await flushPromises();
    const [one, two, three, legacy, blank, missing] = wrapper.findAll(selector("document-reference"));
    expect(one!.get(selector("document-reference-title")).text()).toBe("2026 年度预算");
    expect(one!.get(selector("document-reference-table")).text()).toBe("文章 · 引用");
    expect(one!.get(selector("document-reference-summary")).text()).toBe("第三季度预算修订说明");
    expect(one!.text()).toContain("跟随当前 · V1");
    expect(two!.get(selector("document-reference-table")).text()).toBe("文章 · 来源");
    for (const row of [two!, three!]) expect(row.find(selector("document-reference-summary")).exists()).toBe(false);
    // Missing or blank context falls back explicitly instead of borrowing a neighbour's value.
    for (const [row, recordId] of [[legacy!, "r4"], [blank!, "r5"]] as const) {
      expect(row.get(selector("document-reference-title")).text()).toBe("无标题记录");
      expect(row.get(selector("document-reference-table")).text()).toBe("表名不可用 · 引用");
      expect(row.get("details").attributes("open")).toBeDefined();
      expect(row.findAll("dd").map(value => value.text())).toEqual(["articles", recordId]);
      expect(row.find(selector("document-reference-summary")).exists()).toBe(false);
    }
    // A missing record never shows its last known title or summary and cannot be located.
    expect(missing!.text()).not.toContain("过期标题");
    expect(missing!.text()).not.toContain("过期摘要");
    expect(missing!.get(selector("document-reference-unavailable")).text()).toBe("记录已失效或不可用。");
    expect(missing!.find(selector("document-reference-summary")).exists()).toBe(false);
    expect(missing!.get(selector("document-reference-locate")).attributes("disabled")).toBeDefined();
    expect(request).toHaveBeenCalledTimes(1);
    await two!.get(selector("document-reference-locate")).trigger("click");
    expect(wrapper.emitted("locateRecord")).toEqual([["articles", "r2", anchorOf("two", 0, { recordId: "r2" })]]);
    wrapper.unmount();
  });

  it("reveals the full table and record IDs on request and refreshes names without per-record requests", async () => {
    const tableId = "tbl_de32f8ac91df59e4af23";
    let items = [
      reference("a", { tableId, recordId: "rec_0123456789abcdef" }, true, { tableDisplayName: "合同", recordTitle: "年度合同" }),
      reference("b", { tableId, recordId: "rec_fedcba9876543210" }, true, { tableDisplayName: "合同", recordTitle: "年度合同" }),
    ];
    const request = vi.fn(async () => ({ items, total: items.length }));
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mountInspector();
    await wrapper.get(selector("document-references-toggle")).trigger("click");
    await flushPromises();
    const [first, second] = wrapper.findAll(selector("document-reference"));
    expect(first!.get("details").attributes("open")).toBeUndefined();
    expect(first!.get("summary").text()).toBe("核对 ID");
    await first!.get("summary").trigger("click");
    expect(first!.get("details").attributes("open")).toBeDefined();
    expect(second!.get("details").attributes("open")).toBeUndefined();
    expect(first!.findAll("dt").map(term => term.text())).toEqual(["表 ID", "记录 ID"]);
    expect(first!.findAll("dd").map(value => value.text())).toEqual([tableId, "rec_0123456789abcdef"]);
    expect(second!.findAll("dd").map(value => value.text())).toEqual([tableId, "rec_fedcba9876543210"]);
    await second!.get(selector("document-reference-locate")).trigger("click");
    expect(wrapper.emitted("locateRecord")).toEqual([[tableId, "rec_fedcba9876543210", anchorOf("b", 0, { tableId, recordId: "rec_fedcba9876543210" })]]);

    items = [reference("a", { tableId, recordId: "rec_0123456789abcdef" }, true,
      { tableDisplayName: "合同归档", recordTitle: "年度合同（已改名）" })];
    await wrapper.get(selector("document-references-refresh")).trigger("click");
    await flushPromises();
    const renamed = wrapper.get(selector("document-reference"));
    expect(renamed.get(selector("document-reference-title")).text()).toBe("年度合同（已改名）");
    expect(renamed.get(selector("document-reference-table")).text()).toBe("合同归档 · 引用");
    expect(renamed.get(selector("document-reference-ids")).findAll("dd").map(value => value.text()))
      .toEqual([tableId, "rec_0123456789abcdef"]);
    expect(request).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it("keeps the read failure retry and localizes the context fallbacks and ID labels in en-US", async () => {
    setLocale("en-US");
    const request = vi.fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ items: [reference("only", { recordId: "rec_1" })], total: 1 });
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mountInspector();
    await wrapper.get(selector("document-references-toggle")).trigger("click");
    await flushPromises();
    expect(wrapper.get(selector("document-references-error")).text()).toContain("Could not read links.");
    await wrapper.get(selector("document-references-refresh")).trigger("click");
    await flushPromises();
    const row = wrapper.get(selector("document-reference"));
    expect(row.get(selector("document-reference-title")).text()).toBe("Untitled record");
    expect(row.get(selector("document-reference-table")).text()).toBe("Table name unavailable · Reference");
    expect(row.get("summary").text()).toBe("Show IDs");
    const block = row.get(selector("document-reference-ids"));
    expect(block.findAll("dt").map(term => term.text())).toEqual(["Table ID", "Record ID"]);
    expect(block.findAll("dd").map(value => value.text())).toEqual(["articles", "rec_1"]);
    expect(row.get(selector("document-reference-locate")).text()).toBe("Locate record");
    wrapper.unmount();
  });

  it("finds the newly committed reference beyond the original page without reading every page", async () => {
    const rows = Array.from({ length: 549 }, (_, i) => reference(String(i).padStart(4, "0"), { recordId: "r" + i }));
    const paging = pagedBridge(() => rows);
    const wrapper = returnInspector(anchorOf("0448", 0, { locateCreated: true, recordId: "r448" }));
    try {
      await vi.waitFor(() => expect(current(wrapper)).toEqual(["0448"]));
      expect(paging.offsets().length).toBeLessThanOrEqual(6);
      await wrapper.get(selector("document-references-prev")).trigger("click");
      await flushPromises();
      expect(current(wrapper)).toEqual([]);
    } finally {
      wrapper.unmount();
      paging.stop();
    }
  });

  it("shows the whole impact before paging, and leaves and returns within the selected version scope", async () => {
    const pinned = twentyFour().slice(0, 21).map(({ link }) =>
      reference(link.linkId, { ...link, revisionId: "11111111-2222-4111-8111-111111111111" }));
    const follow = [reference("also", { recordId: "r20", role: "supporting" }), reference("new", { recordId: "new" })];
    const request = vi.fn(async (_method: string, params: RecordDocumentLinkByDocumentRequest) => {
      const data = params.versionScope === "follow" ? follow : params.versionScope === "pinned" ? pinned : [...pinned, ...follow];
      return {
        items: data.slice(params.offset, params.offset + params.limit), total: data.length,
        recordCount: 22, followCount: 2, pinnedCount: 21, followRecordCount: 2, pinnedRecordCount: 21,
      };
    });
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mountInspector();
    const filter = (name: string) => wrapper.get(selector("reference-scope-" + name));
    const links = () => wrapper.findAll(selector("document-reference")).map(row => row.attributes("data-link-id"));
    try {
      await wrapper.get(selector("document-references-toggle")).trigger("click");
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(1);
      expect(links()).toEqual(pinned.slice(0, 20).map(item => item.link.linkId));
      expect(filter("all").text()).toContain("23");
      expect(filter("follow").text()).toContain("2");
      expect(filter("pinned").text()).toContain("21");
      expect(wrapper.get(selector("reference-impact")).text()).toContain("22 条记录");
      await filter("follow").trigger("click");
      await flushPromises();
      expect(links()).toEqual(["also", "new"]);
      expect(wrapper.get(selector("reference-impact")).text()).toContain("2 条记录");
      await filter("pinned").trigger("click");
      await flushPromises();
      await wrapper.get(selector("document-references-next")).trigger("click");
      await flushPromises();
      expect(links()).toEqual(["link-20"]);
      await wrapper.get(selector("document-reference-locate")).trigger("click");
      const page = anchorOf("link-20", 20, { versionScope: "pinned" });
      expect(wrapper.emitted("locateRecord")).toEqual([["articles", "r20", page]]);
      await wrapper.setProps({ referencePage: page, canChooseRecord: true });
      await flushPromises();
      expect(current(wrapper)).toEqual(["link-20"]);
      expect(filter("pinned").attributes("aria-pressed")).toBe("true");
      await wrapper.get(selector("document-reference-add")).trigger("click");
      expect(wrapper.emitted("chooseRecord")).toEqual([[{
        workspaceScope: scope, documentId: entry.documentId, linkId: null, offset: 20, versionScope: "pinned",
      }]]);
      await filter("all").trigger("click");
      await flushPromises();
      expect(current(wrapper)).toEqual([]);
      expect(request.mock.calls.map(([, payload]) => [payload.versionScope, payload.offset])).toEqual([
        ["all", 0], ["follow", 0], ["pinned", 0], ["pinned", 20], ["pinned", 20], ["all", 0],
      ]);
    } finally { wrapper.unmount(); }
  });

  it("keeps an empty scope distinct from a failed read, an old reply and an incomplete total", async () => {
    const pin = reference("fixed", { revisionId: "11111111-2222-4111-8111-111111111111" });
    const all = { items: [pin], total: 1, recordCount: 1, followCount: 0, pinnedCount: 1, followRecordCount: 0, pinnedRecordCount: 1 };
    let late!: (value: RecordDocumentLinkByDocumentResult) => void;
    const request = vi.fn().mockRejectedValueOnce(new Error("unreadable"))
      .mockResolvedValueOnce(all)
      .mockImplementationOnce(() => new Promise(resolve => { late = resolve; }))
      .mockResolvedValueOnce(all)
      .mockResolvedValueOnce({ ...all, total: 0, items: [] })
      .mockResolvedValueOnce({ ...all, total: 0, items: [], pinnedCount: null })
      .mockResolvedValueOnce({ items: [reference("legacy")], total: 1 });
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mountInspector();
    const click = async (name: string) => {
      await wrapper.get(selector(name)).trigger("click");
      await flushPromises();
    };
    try {
      await click("document-references-toggle");
      expect(wrapper.get(selector("document-references-error")).text()).toContain("unreadable");
      expect(wrapper.find(selector("reference-impact")).exists()).toBe(false);
      await click("document-references-refresh");
      await click("reference-scope-follow");
      await click("reference-scope-pinned");
      late({ ...all, total: 0, items: [] });
      await flushPromises();
      expect(wrapper.get(selector("document-reference")).attributes("data-link-id")).toBe("fixed");
      expect(wrapper.get(selector("reference-scope-pinned")).attributes("aria-pressed")).toBe("true");
      await click("reference-scope-follow");
      expect(wrapper.get(selector("document-references-empty")).text()).toContain("跟随");
      expect(wrapper.get(selector("reference-scope-pinned")).text()).toContain("1");
      await click("document-references-refresh");
      expect(wrapper.find(selector("document-references-error")).exists()).toBe(true);
      expect(wrapper.find(selector("reference-impact")).exists()).toBe(false);
      expect(wrapper.find(selector("document-references-empty")).exists()).toBe(false);
      await wrapper.setProps({ entry: { ...entry, documentId: "other" } });
      await flushPromises();
      expect(request.mock.lastCall?.[1]).toEqual({ documentId: "other", offset: 0, limit: 20, versionScope: "all" });
      expect(wrapper.get(selector("document-reference")).attributes("data-link-id")).toBe("legacy");
      expect(wrapper.find(selector("reference-impact")).exists()).toBe(false);
    } finally { wrapper.unmount(); }
  });

  it("returns straight to the page it left from, marks the exact link and stays pageable and collapsible", async () => {
    const bridge = pagedBridge(twentyFour);
    const wrapper = returnInspector(anchorOf("link-22", 20));
    try {
      // Opening happens on return itself, before any read completes.
      expect(wrapper.get(selector("document-references-toggle")).attributes("aria-expanded")).toBe("true");
      await flushPromises();
      // The anchored page is reread directly; the first page is never fetched or shown first.
      expect(bridge.offsets()).toEqual([20]);
      expect(wrapper.get(selector("document-references-count")).text()).toContain("21–24");
      expect(wrapper.findAll(selector("document-reference")).map(row => row.attributes("data-link-id")))
        .toEqual(["link-20", "link-21", "link-22", "link-23"]);
      expect(current(wrapper)).toEqual(["link-22"]);
      expect(wrapper.find(selector("document-reference-moved")).exists()).toBe(false);
      // Leaving again carries the page actually on screen.
      await wrapper.get('[data-link-id="link-23"]').get(selector("document-reference-locate")).trigger("click");
      expect(wrapper.emitted("locateRecord")).toEqual([["articles", "r23", anchorOf("link-23", 20)]]);
      // Manual paging afterwards is plain paging: no mark is replayed on the way back.
      await wrapper.get(selector("document-references-prev")).trigger("click");
      await flushPromises();
      expect(wrapper.findAll(selector("document-reference"))).toHaveLength(20);
      expect(current(wrapper)).toEqual([]);
      await wrapper.get(selector("document-references-next")).trigger("click");
      await flushPromises();
      expect(wrapper.get(selector("document-references-count")).text()).toContain("21–24");
      expect(current(wrapper)).toEqual([]);
      // Collapsing drops the anchor; reopening is the ordinary first page.
      await wrapper.get(selector("document-references-toggle")).trigger("click");
      expect(wrapper.find(selector("document-references")).exists()).toBe(false);
      await wrapper.get(selector("document-references-toggle")).trigger("click");
      await flushPromises();
      expect(bridge.offsets()).toEqual([20, 0, 20, 0]);
      expect(wrapper.findAll(selector("document-reference"))).toHaveLength(20);
      expect(current(wrapper)).toEqual([]);
    } finally {
      wrapper.unmount();
      bridge.stop();
    }
  });

  it.each(["collapse", "deselect"])("does not reopen a consumed return anchor after %s", async action => {
    const bridge = pagedBridge(twentyFour);
    const wrapper = returnInspector(anchorOf("link-22", 20));
    try {
      await flushPromises();
      expect(current(wrapper)).toEqual(["link-22"]);
      if (action === "collapse") {
        await wrapper.get(selector("document-references-toggle")).trigger("click");
        await wrapper.setProps({ entry: { ...entry, entryHandle: "reissued" } });
        expect(wrapper.find(selector("document-references")).exists()).toBe(false);
        expect(bridge.offsets()).toEqual([20]);
        await wrapper.get(selector("document-references-toggle")).trigger("click");
      } else {
        await wrapper.setProps({ entry: null, referencePage: null });
        await wrapper.setProps({ entry: { ...entry, entryHandle: "reissued" } });
      }
      await flushPromises();
      expect(bridge.offsets()).toEqual([20, 0]);
      expect(current(wrapper)).toEqual([]);
    } finally {
      wrapper.unmount();
      bridge.stop();
    }
  });

  it("does not transfer a return marker to a redirected business record", async () => {
    const bridge = pagedBridge(() => [reference("one", { recordId: "replacement" })]);
    const wrapper = returnInspector(anchorOf("one", 0, { tableId: "articles", recordId: "r1" }));
    try {
      await flushPromises();
      expect(current(wrapper)).toEqual([]);
      expect(wrapper.get(selector("document-reference-moved")).text()).toBe(t("recordLinks.referenceMoved"));
    } finally {
      wrapper.unmount();
      bridge.stop();
    }
  });

  it("warns when the requested revision cannot be confirmed outside the materials panel", async () => {
    const wrapper = mount(DocumentInspector, {
      props: { entry: { ...entry, capabilities: ["history"] }, activeTab: "history", busy: false,
        workspaceScope: scope, requestedRevisionId: "missing", revisionTree: null, historyLoading: true },
    });
    expect(wrapper.text()).not.toContain(t("recordLinks.revisionUnavailable"));
    await wrapper.setProps({ historyLoading: false });
    expect(wrapper.text()).toContain(t("recordLinks.revisionUnavailable"));
    wrapper.unmount();
  });

  it("tells the reader once that the link is no longer on its page, marks nothing else and drops the notice on paging", async () => {
    const bridge = pagedBridge(() => twentyFour().filter(item => item.link.linkId !== "link-22"));
    const wrapper = returnInspector(anchorOf("link-22", 20));
    try {
      await flushPromises();
      expect(bridge.offsets()).toEqual([20]);
      expect(wrapper.findAll(selector("document-reference")).map(row => row.attributes("data-link-id")))
        .toEqual(["link-20", "link-21", "link-23"]);
      expect(current(wrapper)).toEqual([]);
      const notice = wrapper.get(selector("document-reference-moved"));
      expect(notice.attributes("role")).toBe("status");
      expect(notice.text()).toBe(t("recordLinks.referenceMoved"));
      expect(wrapper.findAll(selector("document-reference-moved"))).toHaveLength(1);
      expect(wrapper.find(selector("document-references-error")).exists()).toBe(false);
      // A manual reread or paging ends that notice; the same page does not re-announce it.
      await wrapper.get(selector("document-references-refresh")).trigger("click");
      await flushPromises();
      expect(wrapper.find(selector("document-reference-moved")).exists()).toBe(false);
      await wrapper.get(selector("document-references-prev")).trigger("click");
      await flushPromises();
      await wrapper.get(selector("document-references-next")).trigger("click");
      await flushPromises();
      expect(bridge.offsets()).toEqual([20, 20, 0, 20]);
      expect(wrapper.find(selector("document-reference-moved")).exists()).toBe(false);
      expect(current(wrapper)).toEqual([]);
    } finally {
      wrapper.unmount();
      bridge.stop();
    }
  });

  it("falls back to the last valid page when the anchored page vanished, settling the link only if it is there", async () => {
    let all = twentyFour().slice(0, 5);
    const bridge = pagedBridge(() => all);
    const wrapper = returnInspector(anchorOf("link-3", 20));
    try {
      await flushPromises();
      expect(bridge.offsets()).toEqual([20, 0]);
      expect(current(wrapper)).toEqual(["link-3"]);
      expect(wrapper.find(selector("document-reference-moved")).exists()).toBe(false);
      wrapper.unmount();
      // A vanished page without the link lands on the fallback page and says so once.
      all = twentyFour().filter(item => item.link.linkId !== "link-22");
      const moved = returnInspector(anchorOf("link-22", 40));
      try {
        await flushPromises();
        expect(bridge.offsets()).toEqual([20, 0, 40, 20]);
        expect(moved.get(selector("document-references-count")).text()).toContain("21–23");
        expect(current(moved)).toEqual([]);
        expect(moved.get(selector("document-reference-moved")).text()).toBe(t("recordLinks.referenceMoved"));
      } finally {
        moved.unmount();
      }
    } finally {
      wrapper.unmount();
      bridge.stop();
    }
  });

  it("keeps the read error without claiming the link moved, and a retry does not resurrect the anchor", async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ items: [reference("only", { recordId: "r1" })], total: 21 });
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = returnInspector(anchorOf("only", 20));
    try {
      await flushPromises();
      expect(request.mock.calls.map(([, payload]) => payload.offset)).toEqual([20]);
      expect(wrapper.get(selector("document-references-error")).text()).toContain("无法读取关联");
      expect(wrapper.find(selector("document-reference-moved")).exists()).toBe(false);
      await wrapper.get(selector("document-references-refresh")).trigger("click");
      await flushPromises();
      expect(request.mock.calls.map(([, payload]) => payload.offset)).toEqual([20, 20]);
      expect(wrapper.find(selector("document-references-error")).exists()).toBe(false);
      expect(wrapper.findAll(selector("document-reference")).map(row => row.attributes("data-link-id"))).toEqual(["only"]);
      expect(current(wrapper)).toEqual([]);
      expect(wrapper.find(selector("document-reference-moved")).exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it("ignores an anchor for another workspace or document and never replays a consumed one", async () => {
    const pending: Array<(result: RecordDocumentLinkByDocumentResult) => void> = [];
    const request = vi.fn((_method: string, _payload: RecordDocumentLinkByDocumentRequest) =>
      new Promise<RecordDocumentLinkByDocumentResult>(resolve => pending.push(resolve)));
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const otherDocument = { ...entry, documentId: "22222222-2222-4222-8222-222222222222" };
    // An anchor naming another document is inert: nothing opens, nothing is read,
    // and switching the workspace while it is shown does not wake it up either.
    const foreign = returnInspector(anchorOf("link-22", 20), scope, otherDocument);
    await foreign.setProps({ workspaceScope: "workspace-b:2" });
    await flushPromises();
    // So is an anchor left in another workspace, even for the document being shown.
    const elsewhere = returnInspector(anchorOf("link-22", 20, { workspaceScope: "workspace-b:2" }));
    await flushPromises();
    expect(elsewhere.find(selector("document-references")).exists()).toBe(false);
    expect(foreign.find(selector("document-references")).exists()).toBe(false);
    expect(request).not.toHaveBeenCalled();
    elsewhere.unmount();
    foreign.unmount();

    const wrapper = returnInspector(anchorOf("link-22", 20));
    try {
      const calls = () => request.mock.calls.map(([, payload]) => [payload.documentId, payload.offset]);
      expect(calls()).toEqual([[entry.documentId, 20]]);
      // The anchored read is still in flight when the reader selects another document.
      await wrapper.setProps({ entry: otherDocument });
      expect(calls()).toEqual([[entry.documentId, 20], [otherDocument.documentId, 0]]);
      pending[1]!({ items: [reference("other-doc", { documentId: otherDocument.documentId, recordId: "b1" })], total: 1 });
      await flushPromises();
      pending[0]!({ items: twentyFour().slice(20), total: 24 });
      await flushPromises();
      // The late anchored page is discarded: no foreign rows, no mark, no notice.
      expect(wrapper.findAll(selector("document-reference")).map(row => row.attributes("data-link-id"))).toEqual(["other-doc"]);
      expect(current(wrapper)).toEqual([]);
      expect(wrapper.find(selector("document-reference-moved")).exists()).toBe(false);
      // Returning to the original document does not replay the consumed anchor.
      await wrapper.setProps({ entry });
      expect(calls()).toEqual([[entry.documentId, 20], [otherDocument.documentId, 0], [entry.documentId, 0]]);
      pending[2]!({ items: [reference("home", { recordId: "h1" })], total: 1 });
      await flushPromises();
      expect(current(wrapper)).toEqual([]);
      // A workspace switch remounts the list on its first page without the old anchor.
      await wrapper.setProps({ workspaceScope: "workspace-b:2" });
      expect(calls()).toEqual([[entry.documentId, 20], [otherDocument.documentId, 0], [entry.documentId, 0], [entry.documentId, 0]]);
      pending[3]!({ items: [reference("elsewhere", { recordId: "e1" })], total: 1 });
      await flushPromises();
      expect(wrapper.findAll(selector("document-reference")).map(row => row.attributes("data-link-id"))).toEqual(["elsewhere"]);
      expect(current(wrapper)).toEqual([]);
    } finally {
      wrapper.unmount();
    }
  });

  it("scrolls only the list container to the marked row and leaves focus alone", async () => {
    const bridge = pagedBridge(twentyFour);
    const wrapper = mount(DocumentInspector, {
      attachTo: document.body, props: { entry, activeTab: "preview", busy: false, workspaceScope: scope },
    });
    try {
      const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("reference-list")) return new DOMRect(0, 100, 300, 200);
        if (this.getAttribute("aria-current") === "true") return new DOMRect(0, 350, 300, 30);
        return new DOMRect();
      });
      const focused = document.body;
      await wrapper.setProps({ referencePage: anchorOf("link-22", 20) });
      await flushPromises();
      expect(current(wrapper)).toEqual(["link-22"]);
      expect(wrapper.get(selector("document-references")).element.scrollTop).toBe(0);
      const section = wrapper.get(selector("reference-list")).element;
      // The row sits below the container's visible area by exactly 80px.
      expect(section.scrollTop).toBe(80);
      expect(document.activeElement).toBe(focused);
      expect(bridge.offsets()).toEqual([20]);
      bounds.mockRestore();
    } finally {
      wrapper.unmount();
      bridge.stop();
    }
  });
});
