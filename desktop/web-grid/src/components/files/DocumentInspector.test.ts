import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBridge, type HostBridge, type WebViewLike } from "@/bridge/hostBridge";
import type {
  RecordDocumentLinkByDocumentRequest, RecordDocumentLinkByDocumentResult, RecordDocumentReference,
} from "@/contracts/generated/workbench";
import { setLocale } from "@/i18n";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";
import DocumentInspector from "./DocumentInspector.vue";

const entry: DocumentEntry = {
  documentId: "11111111-1111-4111-8111-111111111111",
  entryHandle: "handle-a", displayName: "a.txt", relativePath: "docs/a.txt", extension: ".txt",
  availability: "available", mimeType: "text/plain", sizeBytes: 1,
  effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z", formalVersion: 1, status: "active", capabilities: [],
};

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
  props: { entry, activeTab: "preview", busy: false, workspaceScope: "workspace-a:1" },
});

describe("DocumentInspector record references", () => {
  afterEach(() => {
    setHostBridgeForTesting(null);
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
        type: "recordDocumentLink.listByDocument", payload: { documentId: entry.documentId, offset: 0, limit: 20 },
      }));
      const rows = wrapper.findAll(selector("document-reference"));
      expect(rows).toHaveLength(20);
      expect(rows.slice(0, 3).map(row => row.attributes("data-role"))).toEqual(["reference", "source", "reference"]);
      expect(wrapper.get(selector("document-references-count")).text()).toContain("1–20");

      await wrapper.get(selector("document-references-next")).trigger("click");
      await flushPromises();
      expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        payload: { documentId: entry.documentId, offset: 20, limit: 20 },
      }));
      const [missing, target] = wrapper.findAll(selector("document-reference"));
      expect(missing!.get(selector("document-reference-unavailable")).text()).toContain("记录已失效");
      expect(missing!.get(selector("document-reference-locate")).attributes("disabled")).toBeDefined();
      expect(wrapper.find(selector("document-references-next")).exists()).toBe(false);
      await target!.get(selector("document-reference-locate")).trigger("click");
      expect(wrapper.emitted("locateRecord")).toEqual([["other", "r31"]]);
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
    expect(wrapper.emitted("locateRecord")).toEqual([["articles", "r1"]]);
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
    expect(wrapper.emitted("locateRecord")).toEqual([["articles", "r2"]]);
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
    expect(wrapper.emitted("locateRecord")).toEqual([[tableId, "rec_fedcba9876543210"]]);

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
});
