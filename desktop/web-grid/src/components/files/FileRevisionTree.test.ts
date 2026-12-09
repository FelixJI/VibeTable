import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { createDocumentWorkspaceService, useDocumentWorkspaceService } from "@/services/documentWorkspaceService";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import type { HostBridge } from "@/bridge/hostBridge";
import FileRevisionTree from "./FileRevisionTree.vue";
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

  it("reveals and focuses the exact historical revision requested by search", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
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
    await wrapper.vm.$nextTick();

    const requested = wrapper.get(`[data-revision-id="${revisions[1]!.revisionId}"]`);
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
