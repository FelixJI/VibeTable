import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { createDocumentWorkspaceService, useDocumentWorkspaceService } from "@/services/documentWorkspaceService";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import type { HostBridge } from "@/bridge/hostBridge";
import FileRevisionTree from "./FileRevisionTree.vue";
import { useUiStore } from "@/stores/uiStore";
import { parseDocumentDiffSessionResult, type DocumentDiffChange } from "@/contracts/documentDiffV2";
import type { FileRevisionV2 } from "@/contracts/workspaceV2";

const documentId = "22222222-2222-4222-8222-222222222222";
const base = {
  contractVersion: "2.0",
  documentId,
  objectId: `sha256:${"1".repeat(64)}`,
  contentHash: `sha256:${"2".repeat(64)}`,
  size: 100,
  mimeType: "text/plain",
  createdBy: "device A",
  deviceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  comment: null,
  localSequence: null,
  restoredFromRevisionId: null,
} as const;
const revisions: readonly FileRevisionV2[] = [
  {
    ...base,
    revisionId: "33333333-3333-4333-8333-333333333333",
    parentRevisionId: null,
    revisionOrdinal: 1,
    formalVersion: 1,
    kind: "formal",
    createdAt: "2026-07-28T08:00:00Z",
  },
  {
    ...base,
    revisionId: "44444444-4444-4444-8444-444444444444",
    parentRevisionId: "33333333-3333-4333-8333-333333333333",
    revisionOrdinal: 2,
    formalVersion: null,
    kind: "autosave",
    createdAt: "2026-07-28T09:00:00Z",
  },
  {
    ...base,
    revisionId: "55555555-5555-4555-8555-555555555555",
    parentRevisionId: "44444444-4444-4444-8444-444444444444",
    revisionOrdinal: 3,
    formalVersion: 2,
    kind: "formal",
    createdAt: "2026-07-28T10:00:00Z",
  },
];

describe("FileRevisionTree", () => {
  it("renders escaped before-after context and partial coverage with page and close actions", async () => {
    const result = parseDocumentDiffSessionResult({ outcome: "ready", failure: null, session: {
      contractVersion: "2.0", sessionId: "33333333-3333-4333-8333-333333333333",
      entryHandle: "entry", historicalRevisionId: "11111111-1111-4111-8111-111111111111",
      effectiveRevisionId: "22222222-2222-4222-8222-222222222222",
      format: "text", provider: "builtIn", fidelity: "structural",
      summary: { totalChangeGroups: 1, rawRevisionCount: 1, insertions: 0, deletions: 0, replacements: 1,
        moves: 0, formattingChanges: 0, tableChanges: 0, commentChanges: 0, otherChanges: 0 },
      coverage: { truncated: false, areas: [{ area: "visibleText", status: "partial" }] },
      warnings: ["partialCoverage"], canOpenComparisonArtifact: false, canExportComparisonArtifact: false,
    } });
    if (result.outcome !== "ready") throw new Error("Expected a ready fixture.");
    const run = { text: "<img src=x onerror=alert(1)>", role: "deleted" as const, bold: null,
      italic: null, underline: null, strike: null, fontSizePt: null, fontFamily: null,
      foreground: null, background: null, styleName: null };
    const change: DocumentDiffChange = { changeId: "44444444-4444-4444-8444-444444444444", kind: "replace",
      location: { part: "body", paragraphIndex: 0, sectionIndex: null, nearestHeading: null,
        tableIndex: null, rowIndex: null, columnIndex: null, sheetName: null, cellAddress: null },
      before: { runs: [run] }, after: { runs: [{ ...run, text: "after", role: "inserted" }] }, confidence: "exact" };
    const wrapper = mount(FileRevisionTree, { props: { tree: null, busy: false,
      diffPhase: "ready", diffResult: result, diffChanges: [change], diffNextCursor: "opaque" } });
    expect(wrapper.text()).toContain(run.text);
    expect(wrapper.find("img").exists()).toBe(false);
    await wrapper.setProps({ diffChanges: [{ ...change, kind: "format", location: {
      ...change.location, part: "header", sectionIndex: 1, tableIndex: 0, rowIndex: 2, columnIndex: 3,
    }, after: { runs: [{ ...run, text: "styled", role: "changed", bold: true, fontSizePt: 14,
      fontFamily: "Aptos", foreground: "#123456" }] } }] });
    expect(wrapper.text()).toContain("格式 · 页眉 · 第 2 节 · 表格 1 · 行 3 · 列 4 · 段落 1");
    const styled = wrapper.get('[data-diff-role="changed"]').element as HTMLElement;
    expect(styled.style.fontSize).toBe("14pt");
    expect(styled.style.fontWeight).toBe("bold");
    expect(wrapper.find("img").exists()).toBe(false);
    await wrapper.setProps({ diffChanges: [{ ...change, kind: "replace", location: {
      ...change.location, part: "worksheet", paragraphIndex: null, sheetName: "报价表", cellAddress: "D12",
    }, before: { runs: [{ ...run, text: "formula: B12*C12" }] }, after: {
      runs: [{ ...run, text: "formula: B12*C12*(1-E12)" }],
    } }], diffResult: { ...result, session: { ...result.session,
      warnings: ["partialCoverage", "cachedValuesNotRecalculated"],
    } } });
    expect(wrapper.text()).toContain("替换 · 工作表 · 报价表 · D12");
    expect(wrapper.text()).toContain("公式未重新计算");
    expect(wrapper.text()).toContain("formula: B12*C12*(1-E12)");

    expect(wrapper.text()).toContain("仅部分内容被覆盖");
    await wrapper.get('[data-testid="diff-next-page"]').trigger("click");
    await wrapper.get('[data-testid="diff-close"]').trigger("click");
    expect(wrapper.emitted("nextPage")).toHaveLength(1);
    expect(wrapper.emitted("closeCompare")).toHaveLength(1);
    // The host did not declare an export path for this session: no export affordance.
    expect(wrapper.find('[data-testid="diff-export-html"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="diff-export-json"]').exists()).toBe(false);
  });

  it("offers export only when the host declares it, filters and walks changes, expands raw details and copies a real location", async () => {
    const session = {
      contractVersion: "2.0", sessionId: "77777777-7777-4777-8777-777777777777", entryHandle: "docx",
      historicalRevisionId: revisions[0]!.revisionId, effectiveRevisionId: revisions[2]!.revisionId,
      format: "docx", provider: "builtIn", fidelity: "structural",
      summary: { totalChangeGroups: 2, rawRevisionCount: 2, insertions: 0, deletions: 0, replacements: 1,
        moves: 0, formattingChanges: 1, tableChanges: 0, commentChanges: 0, otherChanges: 0 },
      coverage: { truncated: false, areas: [{ area: "visibleText", status: "covered" }, { area: "images", status: "notCovered" }] },
      warnings: ["partialCoverage"], canExportComparisonArtifact: true, canOpenComparisonArtifact: false,
    };
    const result = parseDocumentDiffSessionResult({ outcome: "ready", failure: null, session });
    if (result.outcome !== "ready") throw new Error("Expected a ready fixture.");
    const run = { text: "100万元", role: "context" as const, bold: null, italic: null, underline: null,
      strike: null, fontSizePt: null, fontFamily: null, foreground: null, background: null, styleName: null };
    const replaced: DocumentDiffChange = { changeId: "88888888-8888-4888-8888-888888888888", kind: "replace",
      location: { part: "body", paragraphIndex: 1, sectionIndex: null, nearestHeading: "二、报价", tableIndex: null,
        rowIndex: null, columnIndex: null, sheetName: null, cellAddress: null },
      before: { runs: [run, { ...run, text: "90万元", role: "deleted" }] },
      after: { runs: [{ ...run, text: "100万元", role: "inserted" }] }, confidence: "exact" };
    const formatted: DocumentDiffChange = { changeId: "99999999-9999-4999-8999-999999999999", kind: "format",
      location: { part: "worksheet", paragraphIndex: null, sectionIndex: null, nearestHeading: null, tableIndex: null,
        rowIndex: null, columnIndex: null, sheetName: "报价表", cellAddress: "D2" },
      before: { runs: [{ ...run, text: "formula: B2*C2" }] },
      after: { runs: [{ ...run, text: "formula: B2*C2", role: "changed", bold: true, fontSizePt: 14, fontFamily: "微软雅黑" }] },
      confidence: "normalized" };
    const copyText = vi.fn(async (_text: string): Promise<void> => undefined);
    const wrapper = mount(FileRevisionTree, { props: { tree: null, busy: false, diffPhase: "ready", diffResult: result,
      diffChanges: [replaced, formatted], diffDocumentPath: "docs/报价表.docx", copyText } });

    // Export is a typed intent; the view owns the service call.
    await wrapper.get('[data-testid="diff-export-html"]').trigger("click");
    await wrapper.get('[data-testid="diff-export-json"]').trigger("click");
    expect(wrapper.emitted("exportCompare")).toEqual([["html"], ["json"]]);

    // Walking starts at the first change and marks it current for assistive technology.
    expect(wrapper.get('[data-testid="diff-previous"]').attributes("disabled")).toBeDefined();
    await wrapper.get('[data-testid="diff-next"]').trigger("click");
    expect(wrapper.get('[data-testid="diff-position"]').text()).toBe("显示 2 / 2 条");
    expect(wrapper.get(`[data-change-id="${replaced.changeId}"]`).attributes("aria-current")).toBe("true");
    await wrapper.get('[data-testid="diff-next"]').trigger("click");
    expect(wrapper.get(`[data-change-id="${formatted.changeId}"]`).attributes("aria-current")).toBe("true");
    expect(wrapper.get('[data-testid="diff-next"]').attributes("disabled")).toBeDefined();

    // Type filtering keeps the host's order and exposes the raw coordinates on demand.
    const filter = wrapper.get('[data-testid="diff-kind-filter"]');
    expect(filter.findAll("option").map(option => option.text())).toEqual(["全部类型", "替换 (1)", "格式 (1)"]);
    await filter.setValue("format");
    expect(wrapper.findAll("[data-change-id]")).toHaveLength(1);
    expect(wrapper.get('[data-testid="diff-position"]').text()).toBe("显示 1 / 2 条");
    expect(wrapper.find('[data-testid="diff-change-meta"]').exists()).toBe(false);
    await wrapper.get('[data-testid="diff-expand"]').trigger("click");
    const meta = wrapper.get('[data-testid="diff-change-meta"]').text();
    expect(meta).toContain("part=worksheet sheetName=报价表 cellAddress=D2");
    expect(meta).toContain("粗体");
    expect(meta).toContain("字号 14 pt");
    expect(meta).toContain("字体 微软雅黑");
    expect(meta).toContain("归一化后匹配");
    await wrapper.get('[data-testid="diff-expand"]').trigger("click");
    expect(wrapper.find('[data-testid="diff-change-meta"]').exists()).toBe(false);

    // Copying a location carries the document path, the readable place and the raw coordinates.
    await wrapper.get('[data-testid="diff-copy-location"]').trigger("click");
    await flushPromises();
    expect(copyText).toHaveBeenCalledWith("docs/报价表.docx · 工作表 · 报价表 · D2 · part=worksheet sheetName=报价表 cellAddress=D2");
    expect(wrapper.get('[data-testid="diff-copy-location"]').text()).toBe("已复制位置");

    // Keep the raw coordinates selectable if writing to the clipboard fails.
    copyText.mockRejectedValueOnce(new Error("Clipboard is busy"));
    await wrapper.get('[data-testid="diff-copy-location"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-testid="diff-copy-location"]').text()).toBe("复制失败，请重试");
    expect(wrapper.get('[data-testid="diff-change-meta"]').text()).toContain("sheetName=报价表 cellAddress=D2");

    // A filter that matches nothing says so instead of showing an empty list.
    await wrapper.setProps({ diffChanges: [replaced] });
    expect(wrapper.get('[data-testid="diff-filter-empty"]').text()).toContain("当前筛选下没有变化");
    expect(wrapper.findAll("[data-change-id]")).toHaveLength(0);

    // A new comparison session starts with the filter cleared.
    await wrapper.setProps({ diffResult: { ...result, session: { ...result.session, sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } }, diffChanges: [replaced, formatted] });
    expect(wrapper.findAll("[data-change-id]")).toHaveLength(2);
    expect((wrapper.get('[data-testid="diff-kind-filter"]').element as HTMLSelectElement).value).toBe("all");

    // Coverage is explained in Chinese, and limited coverage is visible by default with a warning.
    const coverage = wrapper.get('[data-testid="diff-coverage"]');
    expect(coverage.attributes("open")).toBeDefined();
    expect(coverage.text()).toContain("0 个区域仅部分覆盖，1 个区域未覆盖");
    expect(coverage.get('[data-coverage-area="images"]').text()).toBe("图片: 未覆盖");
    expect(coverage.get('[data-coverage-area="visibleText"]').text()).toBe("可见文本: 已覆盖");
    expect(wrapper.find('[data-testid="diff-zero-limited"]').exists()).toBe(false);

    // Export state is reported faithfully: busy, saved with page/change counts, or a localized failure.
    await wrapper.setProps({ diffExportBusy: true });
    expect(wrapper.get('[data-testid="diff-export-busy"]').text()).toContain("正在读取全部变化");
    await wrapper.setProps({ diffExportBusy: false, diffExportOutcome: { sessionId: result.session.sessionId, failure: null, outcome: "saved",
      fileName: "报价表.diff.11111111-55555555.20260812-100000.html", format: "html", pagesRead: 3, changeCount: 2 } });
    expect(wrapper.get('[data-testid="diff-export-saved"]').text()).toBe("已导出 报价表.diff.11111111-55555555.20260812-100000.html（读取 3 页，共 2 条变化）。");
    await wrapper.setProps({ diffExportOutcome: null, diffExportError: "DOCUMENT_EXPORT_CONFLICT" });
    expect(wrapper.get('[data-testid="diff-export-error"]').text()).toContain("导出目标不可用");
    await wrapper.setProps({ diffExportError: "WEIRD" });
    expect(wrapper.get('[data-testid="diff-export-error"]').text()).toBe("差异报告导出失败（WEIRD），请重试。");
  });

  it("refuses to call two versions identical when uncovered areas were never compared", async () => {
    const session = { contractVersion: "2.0", sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", entryHandle: "docx",
      historicalRevisionId: revisions[0]!.revisionId, effectiveRevisionId: revisions[2]!.revisionId,
      format: "docx", provider: "builtIn", fidelity: "structural",
      summary: { totalChangeGroups: 0, rawRevisionCount: 0, insertions: 0, deletions: 0, replacements: 0,
        moves: 0, formattingChanges: 0, tableChanges: 0, commentChanges: 0, otherChanges: 0 },
      coverage: { truncated: false, areas: [{ area: "visibleText", status: "partial" }, { area: "headersFooters", status: "notCovered" }] },
      warnings: ["partialCoverage"], canExportComparisonArtifact: false, canOpenComparisonArtifact: false };
    const result = parseDocumentDiffSessionResult({ outcome: "ready", failure: null, session });
    if (result.outcome !== "ready") throw new Error("Expected a ready fixture.");
    const wrapper = mount(FileRevisionTree, { props: { tree: null, busy: false, diffPhase: "ready", diffResult: result, diffChanges: [] } });
    expect(wrapper.get('[data-testid="diff-zero-limited"]').text()).toBe(
      "本次比较有 1 个区域仅部分覆盖、1 个区域未覆盖；未覆盖区域不参与比较，不能据此认定两个版本完全相同。");
    expect(wrapper.text()).not.toContain("文件内容完全相同");
    expect(wrapper.get('[data-testid="diff-coverage"]').attributes("open")).toBeDefined();
    await wrapper.setProps({ diffResult: { ...result, session: { ...result.session,
      warnings: ["partialCoverage", "resultTruncated"],
      coverage: { truncated: true, areas: [{ area: "visibleText", status: "notCovered" }] } } } });
    expect(wrapper.find('[data-testid="diff-zero-limited"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("比较结果已截断。此处仅显示本次比较保留的变化和计数。");
    await wrapper.setProps({ diffResult: { ...result, session: { ...result.session, warnings: [],
      coverage: { truncated: false, areas: [{ area: "visibleText", status: "covered" }] } } } });
    expect(wrapper.find('[data-testid="diff-zero-limited"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="diff-coverage"]').attributes("open")).toBeUndefined();
  });

  beforeEach(() => setActivePinia(createPinia()));

  it("renders an ARIA tree, collapses autosaves, and marks the effective path", () => {
    const wrapper = mount(FileRevisionTree, {
      props: {
        tree: {
          documentId: "opaque-document",
          effectiveRevisionId: revisions[2]!.revisionId,
          revisions,
        },
        busy: false,
      },
    });
    const rows = wrapper.findAll('[role="treeitem"]');
    expect(wrapper.find('[role="tree"]').exists()).toBe(true);
    expect(rows).toHaveLength(2);
    expect(rows[1]?.attributes("aria-current")).toBe("true");
    expect(wrapper.text()).not.toContain("r2");
  });

  it("keeps history usable when an older revision has an unreadable timestamp", () => {
    const wrapper = mount(FileRevisionTree, { props: {
      tree: { documentId: "opaque-document", effectiveRevisionId: revisions[2]!.revisionId,
        revisions: [{ ...revisions[0]!, createdAt: "unknown" }, ...revisions.slice(1)] },
      busy: false,
    } });
    expect(wrapper.get('[role="treeitem"] small').text()).toContain("—");
    expect(wrapper.find('[role="treeitem"][aria-current="true"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("keeps branch origins visible and reveals a collapsed current path", async () => {
    const sibling = { ...revisions[2]!, revisionId: "other", parentRevisionId: revisions[0]!.revisionId, formalVersion: 3 };
    const wrapper = mount(FileRevisionTree, { props: {
      tree: { documentId, effectiveRevisionId: revisions[2]!.revisionId, revisions: [...revisions, sibling] }, busy: false,
    } });
    expect(wrapper.get('[data-revision-id="other"] .fork-origin').text()).toContain("V1");
    await wrapper.get('[data-testid="current-path"]').trigger("click");
    expect(wrapper.find('[data-revision-id="other"]').exists()).toBe(false);
    await wrapper.get(".tree-toggle").trigger("click");
    expect(wrapper.find('[aria-current="true"]').exists()).toBe(false);
    await wrapper.get('[data-testid="locate-current"]').trigger("click");
    expect(wrapper.get('[aria-current="true"]').attributes("data-revision-id")).toBe(revisions[2]!.revisionId);
  });

  it("supports roving focus with arrow keys", async () => {
    const wrapper = mount(FileRevisionTree, {
      attachTo: document.body,
      props: {
        tree: {
          documentId: "opaque-document",
          effectiveRevisionId: revisions[2]!.revisionId,
          revisions,
        },
        busy: false,
      },
    });
    const first = wrapper.findAll<HTMLElement>('[role="treeitem"]')[0]!;
    await first.trigger("focus");
    await first.trigger("keydown", { key: "ArrowRight" });
    expect(document.activeElement?.getAttribute("data-revision-id")).toBe(revisions[2]!.revisionId);
    await wrapper.findAll<HTMLElement>('[role="treeitem"]')[1]!.trigger("keydown", { key: "ArrowLeft" });
    await wrapper.vm.$nextTick();
    expect(document.activeElement?.getAttribute("data-revision-id")).toBe(revisions[0]!.revisionId);
    await first.trigger("keydown", { key: "ArrowLeft" });
    expect(wrapper.findAll('[role="treeitem"]')).toHaveLength(1);
    await first.trigger("keydown", { key: "ArrowRight" });
    expect(wrapper.findAll('[role="treeitem"]')).toHaveLength(2);
    // End/Home keyboard reachability is orthogonal to tree scale; asserting it
    // here on the 3-row fixture keeps the 4096 mount free of full-tree patches.
    await first.trigger("keydown", { key: "End" });
    expect(document.activeElement?.getAttribute("data-revision-id")).toBe(revisions[2]!.revisionId);
    await first.trigger("keydown", { key: "Home" });
    expect(document.activeElement?.getAttribute("data-revision-id")).toBe(revisions[0]!.revisionId);
    wrapper.unmount();
  });

  it("keeps focus on the user's row when expanding autosaves after a search", async () => {
    const wrapper = mount(FileRevisionTree, {
      attachTo: document.body,
      props: { tree: null, requestedRevisionId: revisions[0]!.revisionId, busy: false },
    });
    try {
      await wrapper.setProps({ tree: { documentId, effectiveRevisionId: revisions[2]!.revisionId, revisions } });
      await wrapper.vm.$nextTick();
      const first = wrapper.get('[role="treeitem"]');
      expect(document.activeElement).toBe(first.element);
      await first.trigger("keydown", { key: "End" });
      const current = wrapper.get('[aria-current="true"]');
      expect(document.activeElement).toBe(current.element);
      await wrapper.get('[data-testid="toggle-autosaves"]').trigger("click");
      await wrapper.vm.$nextTick();
      expect(wrapper.findAll('[role="treeitem"]')).toHaveLength(3);
      expect(document.activeElement).toBe(current.element);
      expect(first.classes()).toContain("requested");
      expect(current.attributes("tabindex")).toBe("0");
    } finally {
      wrapper.unmount();
    }
  });

  it("keeps only the latest translation's still-focused revision visible after layout", async () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const wrapper = mount(FileRevisionTree, {
      attachTo: document.body,
      props: { tree: { documentId, effectiveRevisionId: revisions[2]!.revisionId, revisions }, busy: false },
    });
    const ui = useUiStore();
    const current = wrapper.get<HTMLElement>('[aria-current="true"]');
    const scroll = vi.fn();
    Object.defineProperty(current.element, "scrollIntoView", { value: scroll });
    try {
      current.element.focus();
      ui.setLanguage("en-US");
      await wrapper.vm.$nextTick();
      // Coalesce changes that arrive before layout.
      ui.setLanguage("zh-CN");
      await wrapper.vm.$nextTick();
      expect(scroll).not.toHaveBeenCalled();
      vi.advanceTimersToNextFrame();
      expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
      expect(document.activeElement).toBe(current.element);

      ui.setLanguage("en-US");
      await wrapper.vm.$nextTick();
      const locate = wrapper.get<HTMLElement>('[data-testid="locate-current"]');
      locate.element.focus();
      vi.advanceTimersToNextFrame();
      expect(scroll).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(locate.element);
    } finally {
      wrapper.unmount();
      ui.setLanguage("zh-CN");
      vi.useRealTimers();
    }
  });

  it("limits Tab to the focused revision's actions and returns from them with Escape", async () => {
    const wrapper = mount(FileRevisionTree, {
      attachTo: document.body,
      props: { tree: { documentId, effectiveRevisionId: revisions[2]!.revisionId, revisions },
        canCompare: true, busy: false },
    });
    try {
      const [first, current] = wrapper.findAll<HTMLElement>('[role="treeitem"]');
      const tabStops = () => wrapper.findAll<HTMLButtonElement>(".tree-actions button")
        .filter(button => button.element.tabIndex >= 0 && !button.element.disabled);
      expect(tabStops().map(button => button.text())).toEqual(["选择文件建立新版"]);
      await current!.trigger("keydown", { key: "Home" });
      expect(tabStops().map(button => button.text())).toEqual(["查看变化摘要", "选择文件建立分支", "用此内容创建新版"]);
      const compare = tabStops()[0]!;
      compare.element.focus();
      await compare.trigger("keydown", { key: "Escape" });
      expect(document.activeElement).toBe(first!.element);
      await wrapper.setProps({ diffPhase: "busy" });
      expect(compare.element.disabled).toBe(true);
      expect(tabStops()).toHaveLength(2);
      await wrapper.setProps({ busy: true, diffPhase: "idle" });
      expect(tabStops()).toHaveLength(0);
      await wrapper.setProps({ busy: false, canCompare: false });
      expect(wrapper.find('[data-testid="compare-revision"]').exists()).toBe(false);
      useUiStore().setLanguage("en-US");
      await wrapper.vm.$nextTick();
      expect(tabStops().map(button => button.text())).toEqual(["Branch from file", "Create version with this content"]);
    } finally {
      useUiStore().setLanguage("zh-CN");
      wrapper.unmount();
    }
  });

  it("keeps the newest copy result when an earlier version pair fails late", async () => {
    let rejectFirst!: (error: Error) => void;
    const firstWrite = new Promise<void>((_, reject) => { rejectFirst = reject; });
    const copyText = vi.fn(async (_text: string): Promise<void> => undefined).mockReturnValueOnce(firstWrite);
    const wrapper = mount(FileRevisionTree, {
      props: { tree: { documentId, effectiveRevisionId: revisions[2]!.revisionId, revisions },
        busy: false, canCompare: true, copyText },
    });
    try {
      await wrapper.get('[data-testid="toggle-autosaves"]').trigger("click");
      const [first, next] = wrapper.findAll('[data-testid="file-history-copy-version-pair"]');
      await first!.trigger("click");
      await next!.trigger("click");
      await flushPromises();
      expect(next!.text()).toBe("已复制版本对");
      rejectFirst(new Error("Clipboard request failed"));
      await flushPromises();
      expect(first!.text()).toBe("复制版本对");
      expect(next!.text()).toBe("已复制版本对");
      expect(wrapper.get('[role="status"]').text()).toBe("已复制版本对");
      await wrapper.setProps({ canCompare: false });
      await wrapper.setProps({ canCompare: true });
      expect(wrapper.text()).not.toContain("已复制版本对");
      copyText.mockRejectedValueOnce(new Error("Clipboard is busy"));
      await wrapper.get('[data-testid="file-history-copy-version-pair"]').trigger("click");
      await flushPromises();
      expect(wrapper.get('[data-testid="file-history-copy-version-pair"]').text()).toBe("复制失败，请重试");
      expect(wrapper.get('[role="status"]').text()).toBe("复制失败，请重试");
    } finally {
      wrapper.unmount();
    }
  });

  it("keeps requested and keyboard focus inside this tree when references share revision IDs", async () => {
    const references = document.createElement("ul");
    for (const { revisionId } of revisions) {
      const reference = document.createElement("li");
      reference.dataset.revisionId = revisionId;
      reference.tabIndex = -1;
      references.append(reference);
    }
    document.body.append(references);
    const wrapper = mount(FileRevisionTree, {
      attachTo: document.body,
      props: {
        tree: { documentId, effectiveRevisionId: revisions[2]!.revisionId, revisions },
        busy: false, requestedRevisionId: revisions[1]!.revisionId,
      },
    });
    try {
      await wrapper.vm.$nextTick();
      const rows = wrapper.findAll('[role="treeitem"]');
      expect(document.activeElement).toBe(rows[1]!.element);
      await rows[1]!.trigger("keydown", { key: "ArrowDown" });
      expect(document.activeElement).toBe(rows[2]!.element);
      await rows[2]!.trigger("keydown", { key: "Home" });
      expect(document.activeElement).toBe(rows[0]!.element);
    } finally {
      wrapper.unmount();
      references.remove();
    }
  });

  it("reveals a requested child under a manually collapsed ancestor in the same mounted tree", async () => {
    const wrapper = mount(FileRevisionTree, {
      attachTo: document.body,
      props: {
        tree: { documentId: "opaque-document", effectiveRevisionId: revisions[2]!.revisionId, revisions },
        busy: false,
      },
    });
    const child = revisions[1]!.revisionId;
    await wrapper.get(`[data-revision-id="${revisions[0]!.revisionId}"] .tree-toggle`).trigger("click");
    expect(wrapper.find(`[data-revision-id="${child}"]`).exists()).toBe(false);
    await wrapper.setProps({ requestedRevisionId: child });
    await wrapper.vm.$nextTick();
    expect(document.activeElement).toBe(wrapper.get(`[data-revision-id="${child}"]`).element);
    wrapper.unmount();
  });

  it("reveals and focuses the exact historical revision requested by search", async () => {
    const scrollIntoView = vi.fn();
    const wrapper = mount(FileRevisionTree, {
      attachTo: document.body,
      props: {
        tree: {
          documentId: "opaque-document",
          effectiveRevisionId: revisions[2]!.revisionId,
          revisions,
        },
        busy: false,
        requestedRevisionId: revisions[1]!.revisionId,
      },
    });
    const requested = wrapper.get(`[data-revision-id="${revisions[1]!.revisionId}"]`);
    Object.defineProperty(requested.element, "scrollIntoView", { value: scrollIntoView });
    await wrapper.vm.$nextTick();
    expect(requested.classes()).toContain("requested");
    expect(document.activeElement).toBe(requested.element);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    wrapper.unmount();
  });

  it("labels provisional revisions without claiming a canonical ordinal or Vn", () => {
    const provisional: FileRevisionV2 = {
      ...base,
      revisionId: "66666666-6666-4666-8666-666666666666",
      parentRevisionId: revisions[2]!.revisionId,
      revisionOrdinal: 0,
      localSequence: 8,
      formalVersion: null,
      kind: "autosave",
      createdAt: "2026-07-28T11:00:00Z",
    };
    const wrapper = mount(FileRevisionTree, {
      props: {
        tree: {
          documentId: "opaque-document",
          effectiveRevisionId: provisional.revisionId,
          revisions: [...revisions, provisional],
        },
        busy: false,
      },
    });

    expect(wrapper.text()).toContain("p8");
    expect(wrapper.text()).toContain("待接纳");
    expect(wrapper.text()).not.toContain("r0");
    const row = wrapper.get(
      `[data-revision-id="${provisional.revisionId}"]`,
    );
    expect(row.findAll(".tree-actions button")).toHaveLength(0);
  });

  it("keeps a non-effective provisional conflict leaf visible by default", () => {
    const provisional: FileRevisionV2 = {
      ...base,
      revisionId: "77777777-7777-4777-8777-777777777777",
      parentRevisionId: revisions[1]!.revisionId,
      revisionOrdinal: 0,
      localSequence: 9,
      formalVersion: null,
      kind: "autosave",
      createdAt: "2026-07-28T11:00:00Z",
    };
    const wrapper = mount(FileRevisionTree, {
      props: {
        tree: {
          documentId: "opaque-document",
          effectiveRevisionId: revisions[2]!.revisionId,
          revisions: [...revisions, provisional],
        },
        busy: false,
      },
    });

    expect(wrapper.text()).toContain("p9");
    expect(wrapper.text()).toContain("待接纳");
    expect(wrapper.get(
      `[data-revision-id="${provisional.revisionId}"]`,
    ).findAll(".tree-actions button")).toHaveLength(0);
  });

  it("offers a closed compare action only for non-effective revisions", async () => {
    const copyText = vi.fn(async (_text: string) => undefined);
    const wrapper = mount(FileRevisionTree, {
      props: {
        tree: {
          documentId: "opaque-document",
          effectiveRevisionId: revisions[2]!.revisionId,
          revisions,
        },
        busy: false,
        canCompare: true,
      },
    });
    await wrapper.setProps({ copyText });
    await wrapper.get('[data-testid="file-history-copy-version-pair"]').trigger("click");
    expect(JSON.parse(copyText.mock.calls[0]![0])).toEqual({
      documentId: "opaque-document", historicalRevisionId: revisions[0]!.revisionId,
      effectiveRevisionId: revisions[2]!.revisionId,
    });
    expect(wrapper.emitted("compare")).toBeUndefined();
    const compare = wrapper.get('[data-testid="compare-revision"]');
    expect(compare.text()).toBe("查看变化摘要");
    await compare.trigger("click");
    expect(wrapper.emitted("compare")?.[0]?.[0]).toMatchObject({
      revisionId: revisions[0]!.revisionId,
    });
    expect(wrapper.findAll('[data-testid="compare-revision"]')).toHaveLength(1);
  });

  it("brings the comparison into view and explains equal XLSX cells, unsupported files and read failures", async () => {
    const historical = revisions[0]!.revisionId;
    const effective = revisions[2]!.revisionId;
    const session = {
      contractVersion: "2.0", sessionId: "66666666-6666-4666-8666-666666666666", entryHandle: "xlsx",
      historicalRevisionId: historical, effectiveRevisionId: effective, format: "xlsx", provider: "xlsxBuiltIn", fidelity: "structural",
      summary: { totalChangeGroups: 0, rawRevisionCount: 0, insertions: 0, deletions: 0, replacements: 0,
        moves: 0, formattingChanges: 0, tableChanges: 0, commentChanges: 0, otherChanges: 0 },
      coverage: { truncated: false, areas: [{ area: "worksheetValues", status: "covered" }, { area: "images", status: "notCovered" }] },
      warnings: ["partialCoverage", "cachedValuesNotRecalculated"], canExportComparisonArtifact: false, canOpenComparisonArtifact: false,
    };
    const request = vi.fn(async (type: string): Promise<unknown> => type === "document.diffPageRequested"
      ? { outcome: "ready", failure: null, page: { sessionId: session.sessionId, changes: [], nextCursor: null } }
      : { outcome: "ready", failure: null, session });
    setHostBridgeForTesting({ request, on: () => () => undefined } as unknown as HostBridge);
    const store = useDocumentWorkspaceStore();
    const service = useDocumentWorkspaceService();
    const actions = createDocumentWorkspaceService(service.dispatch);
    const wrapper = mount(defineComponent(() => () => h(FileRevisionTree, {
      tree: { documentId, effectiveRevisionId: effective, revisions }, busy: false, canCompare: true,
      diffPhase: store.diffPhase, diffError: store.diffError, diffResult: store.diffResult,
      onCompare: revision => actions.compare("xlsx", revision.revisionId, effective),
    })));
    try {
      const feedback = wrapper.get("div[aria-live]").element;
      const scroll = vi.fn();
      Object.defineProperty(feedback, "scrollIntoView", { value: scroll });
      const click = () => wrapper.get('[data-testid="compare-revision"]').trigger("click");
      await click(); await flushPromises();
      expect(request).toHaveBeenCalledWith("document.diffRequested", expect.objectContaining({
        historicalRevisionId: historical, expectedEffectiveRevisionId: effective, entryHandle: "xlsx",
      }));
      expect(scroll).toHaveBeenCalled();
      expect(wrapper.get('[data-testid="diff-details"]').text()).toContain("在本次比较覆盖的工作表内容中未发现变化");
      expect(wrapper.text()).toContain("公式未重新计算");
      // Closing the old session before another compare also goes through the bridge.
      for (const [failure, message] of [["unsupported", "暂不支持"], ["io", "读取版本内容失败"]]) {
        request.mockImplementation(async type => type === "document.diffRequested" ? { outcome: "failure", failure, session: null } : {});
        await click(); await flushPromises();
        expect(wrapper.get('[data-testid="diff-result"]').text()).toContain(message);
      }
    } finally {
      wrapper.unmount();
      setHostBridgeForTesting(null);
    }
  });

  it("walks the supported 4096-deep autosave chain and keeps its effective revision visible", () => {
    const chain = Array.from({ length: 4096 }, (_, index) => ({
      ...revisions[0]!,
      revisionId: `revision-${index}`,
      parentRevisionId: index === 0 ? null : `revision-${index - 1}`,
      revisionOrdinal: index + 1,
      formalVersion: null,
      localSequence: index + 1,
      kind: "autosave" as const,
    }));
    const wrapper = mount(FileRevisionTree, {
      props: {
        tree: { documentId, effectiveRevisionId: "revision-4095", revisions: chain },
        busy: false,
      },
    });
    expect(wrapper.findAll('[role="treeitem"]')).toHaveLength(1);
    expect(wrapper.get('[data-revision-id="revision-4095"]').attributes("aria-current")).toBe("true");
    wrapper.unmount();
  });

  // S40 depth-4096 regression: an all-formal chain has no collapsed autosave
  // shortcut, so the complete tree must mount with every legal version, its
  // boundary markers, and a real restore entry. jsdom needs many seconds to
  // create this DOM under coverage, so this test mounts once and asserts only
  // scale contracts; interaction semantics (restore click, keyboard roving)
  // stay on the small fixtures above and below.
  it("renders the complete 4096 formal chain with boundary markers and a restore entry", () => {
    const chain: FileRevisionV2[] = Array.from({ length: 4096 }, (_, index) => ({
      ...revisions[0]!,
      revisionId: `formal-${index}`,
      parentRevisionId: index === 0 ? null : `formal-${index - 1}`,
      revisionOrdinal: index + 1,
      formalVersion: index + 1,
      kind: "formal" as const,
      createdAt: new Date(Date.UTC(2026, 0, 1, 8, 0, 0, index)).toISOString(),
    }));
    const wrapper = mount(FileRevisionTree, {
      props: {
        tree: { documentId, effectiveRevisionId: "formal-4095", revisions: chain },
        busy: false,
      },
    });
    const rows = wrapper.findAll('[role="treeitem"]');
    const first = rows[0]!;
    const effective = rows.at(-1)!;
    expect(rows).toHaveLength(4096);
    expect(first.attributes("data-revision-id")).toBe("formal-0");
    expect(first.attributes("aria-level")).toBe("1");
    expect(first.text()).toContain("V1");
    expect(effective.attributes("data-revision-id")).toBe("formal-4095");
    expect(effective.attributes("aria-current")).toBe("true");
    expect(effective.text()).toContain("当前有效");
    expect(
      first.findAll("button").some((button) => button.text() === "用此内容创建新版"),
    ).toBe(true);
    expect(first.find("small").text()).toContain("1月1日");
    wrapper.unmount();
  }, 60_000);
  it("keeps a real restore entry for non-effective ancestors next to upgrade", async () => {
    const wrapper = mount(FileRevisionTree, {
      props: {
        tree: {
          documentId: "opaque-document",
          effectiveRevisionId: revisions[2]!.revisionId,
          revisions,
        },
        busy: false,
      },
    });
    const actions = wrapper.get(
      `[data-revision-id="${revisions[0]!.revisionId}"] .tree-actions`,
    );
    const restore = actions.findAll("button").find((button) => button.text() === "用此内容创建新版");
    const upgrade = actions.findAll("button").find((button) => button.text() === "选择文件建立分支");
    expect(restore).toBeDefined();
    expect(upgrade).toBeDefined();
    await restore!.trigger("click");
    expect(wrapper.emitted("restore")?.[0]?.[0]).toMatchObject({
      revisionId: revisions[0]!.revisionId,
    });
    await upgrade!.trigger("click");
    expect(wrapper.emitted("upgrade")?.[0]?.[0]).toMatchObject({
      revisionId: revisions[0]!.revisionId,
    });
    expect(wrapper.emitted("restore")).toHaveLength(1);
    expect(wrapper.emitted("upgrade")).toHaveLength(1);
    // 恢复入口只属于非当前有效修订；有效修订仍不得自我恢复。
    const currentActions = wrapper.get(
      `[data-revision-id="${revisions[2]!.revisionId}"] .tree-actions`,
    );
    expect(currentActions.findAll("button").map(button => button.text())).toEqual(["选择文件建立新版"]);
    await currentActions.get("button").trigger("click");
    expect(wrapper.emitted("upgrade")?.at(-1)).toEqual([revisions[2]]);
  });
});
