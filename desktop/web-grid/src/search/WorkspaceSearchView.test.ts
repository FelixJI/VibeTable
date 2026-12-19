import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { NInput, NInputNumber, NSelect } from "naive-ui";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SearchHit, SearchStatus } from "@/contracts/generated/workbench";
import { setLocale } from "@/i18n";
import {
  setWorkspaceV2UiPort,
  type WorkspaceV2UiPort,
} from "@/services/workspaceV2UiPort";
import WorkspaceSearchView from "./WorkspaceSearchView.vue";
import { useWorkspaceSearchStore } from "./workspaceSearchStore";

const readyStatus: SearchStatus = {
  state: "ready",
  generation: 4,
  checkpoint: "42",
  processed: 12,
  total: 12,
  errorCode: null,
};

function hit(kind: SearchHit["kind"], id: string, metadata = false): SearchHit {
  return {
    contractVersion: "1.0",
    hitId: id,
    kind,
    canonicalId: `${kind}:${id}`,
    title: `${kind}-${id}`,
    snippet: id === "without-snippet" ? null : `snippet-${id}`,
    highlights: [],
    sourceRevision: `revision-${id}`,
    score: 0.875,
    revisionTime: "2026-08-12T08:00:00Z",
    metadata: metadata ? [{ key: "relativePath", value: `reports/${id}.pdf` }] : [],
    openTarget: {
      kind,
      tableId: kind === "file" ? null : "orders",
      recordId: kind === "file" ? null : id,
      fieldId: kind === "attachment" ? "invoice" : null,
      documentId: kind === "file" ? id : null,
    },
  };
}

describe("WorkspaceSearchView", () => {
  beforeEach(() => {
    const pinia = createPinia();
    setActivePinia(pinia);
    setLocale("zh-CN");
    setWorkspaceV2UiPort(null);
  });

  it("does not announce zero results before a successful submission or after clearing", async () => {
    const request = vi.fn(async (action: { method: string }) =>
      action.method === "workspaceSearch.status" ? readyStatus :
        { hits: [], nextCursor: null, generation: 4 });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const wrapper = mount(WorkspaceSearchView, { global: { plugins: [createPinia()] } });
    const input = wrapper.get('[data-testid="workspace-search-input"] input');
    await input.setValue("order");
    expect(wrapper.text()).not.toContain("没有匹配结果");
    expect(request).toHaveBeenCalledOnce();
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(wrapper.text()).toContain("没有匹配结果");
    await input.setValue("   ");
    expect(wrapper.find(".empty-state--initial").exists()).toBe(true);
    expect(wrapper.text()).not.toContain("没有匹配结果");
    wrapper.unmount();
  });

  it("offers a fresh first page after a stale hit invalidates an unused cursor", async () => {
    const first = hit("file", "before");
    const updated = { ...first, hitId: "v2", title: "renamed.pdf", sourceRevision: "v2" };
    const request = vi.fn()
      .mockResolvedValueOnce(readyStatus)
      .mockResolvedValueOnce({ hits: [first], nextCursor: "outdated", generation: 4 })
      .mockResolvedValueOnce({ hit: updated, status: "stale" })
      .mockResolvedValueOnce({ hits: [updated], nextCursor: "fresh", generation: 5 });
    setWorkspaceV2UiPort({ request });
    const pinia = createPinia();
    const wrapper = mount(WorkspaceSearchView, { global: { plugins: [pinia] } });
    const search = useWorkspaceSearchStore(pinia);
    search.query = "report";
    await search.search();
    await search.resolveHit(first);
    await flushPromises();
    expect(wrapper.text()).toContain("renamed.pdf");
    expect(wrapper.find('[data-testid="workspace-search-more"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("索引已更新");
    await wrapper.get('[data-testid="workspace-search-retry"]').trigger("click");
    await flushPromises();
    expect(request.mock.calls.at(-1)![0]).toMatchObject({
      method: "workspaceSearch.query", params: { query: "report", cursor: null },
    });
    expect(wrapper.find('[data-testid="workspace-search-more"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain("索引已更新");
    wrapper.unmount();
  });

  it("searches, renders all source kinds, opens a result, and appends the next page", async () => {
    let queryCount = 0;
    const request = vi.fn(async (action: { method: string }) => {
      if (action.method === "workspaceSearch.status") return readyStatus;
      if (action.method === "workspaceSearch.query") {
        queryCount += 1;
        return queryCount === 1
          ? {
              hits: [
                hit("record", "record-1"),
                hit("attachment", "attachment-1"),
                hit("file", "file-1", true),
              ],
              nextCursor: "next-page",
              generation: 4,
            }
          : {
              hits: [hit("file", "without-snippet")],
              nextCursor: null,
              generation: 4,
            };
      }
      throw new Error(`unexpected ${action.method}`);
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const wrapper = mount(WorkspaceSearchView, {
      attachTo: document.body,
      global: { plugins: [createPinia()] },
    });
    const store = useWorkspaceSearchStore();
    await flushPromises();

    expect(wrapper.get(".index-state").attributes("data-generation")).toBe("4");
    expect(wrapper.get(".empty-state--initial").text()).toContain("跨数据与文件查找");
    store.query = "季度报告";
    await wrapper.get("form").trigger("submit");
    await flushPromises();

    expect(wrapper.findAll(".result-card")).toHaveLength(3);
    expect(wrapper.text()).toContain("reports/file-1.pdf");
    await wrapper.findAll(".result-card")[1]!.trigger("click");
    expect(wrapper.emitted("open")?.[0]?.[0]).toMatchObject({ kind: "attachment" });

    await wrapper.get('[data-testid="workspace-search-more"]').trigger("click");
    await flushPromises();
    expect(wrapper.findAll(".result-card")).toHaveLength(4);
    expect(wrapper.find('[data-testid="workspace-search-more"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("distinguishes limited extraction from complete indexing without rendering source markup", async () => {
    setWorkspaceV2UiPort({
      request: vi.fn(async (action: { method: string }) =>
        action.method === "workspaceSearch.status" ? readyStatus :
          { hits: [], nextCursor: null, generation: 4 }) as WorkspaceV2UiPort["request"],
    });
    const wrapper = mount(WorkspaceSearchView, { global: { plugins: [createPinia()] } });
    const store = useWorkspaceSearchStore();
    await flushPromises();
    store.hits = ["indexed", "truncated", "passwordProtected"].map((status) => ({
      ...hit("file", status),
      snippet: "<script>source text</script>",
      metadata: [
        { key: "extractionStatus", value: status },
        { key: "extractionErrorCode", value: "extract.partial_coverage" },
      ],
    }));
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("已索引");
    expect(wrapper.text()).toContain("正文已截断");
    expect(wrapper.text()).toContain("需要密码");
    expect(wrapper.findAll('[data-testid="workspace-search-coverage-warning"]')).toHaveLength(1);
    expect(wrapper.text()).toContain("正文提取范围受限");
    expect(wrapper.find("script").exists()).toBe(false);
    store.query = "no match";
    await store.search();
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".empty-state").text()).toContain("未能提取的正文");
    wrapper.unmount();
  });
  it("re-resolves an Enter-opened stale hit when authority replaces the focused result", async () => {
    const stale = hit("record", "record-old");
    const refreshed = {
      ...stale,
      hitId: "record-current",
      title: "record-current",
      sourceRevision: "revision-current",
    };
    const request = vi.fn(async (action: { method: string }) => {
      if (action.method === "workspaceSearch.status") return readyStatus;
      if (action.method === "workspaceSearch.resolveHit") {
        return { status: "stale", hit: refreshed };
      }
      throw new Error(`unexpected ${action.method}`);
    });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const pinia = createPinia();
    const notifyStale = vi.fn();
    const wrapper = mount(WorkspaceSearchView, {
      attachTo: document.body,
      global: { plugins: [pinia] },
      props: {
        onOpen: async (indexedHit: SearchHit) => {
          const store = useWorkspaceSearchStore();
          if ((await store.resolveHit(indexedHit))?.status === "stale") notifyStale();
        },
      },
    });
    const store = useWorkspaceSearchStore();
    store.hits = [stale];
    await wrapper.vm.$nextTick();
    const oldResult = wrapper.get<HTMLButtonElement>('[data-testid="workspace-search-result"]');
    oldResult.element.focus();

    const replaceOnAuthorityUpdate = () => { store.hits = [refreshed]; };
    document.addEventListener("keydown", replaceOnAuthorityUpdate, { once: true });
    await oldResult.trigger("keydown", { key: "Enter" });
    await flushPromises();

    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      method: "workspaceSearch.resolveHit",
      params: expect.objectContaining({ hit: stale }),
    }));
    expect(notifyStale).toHaveBeenCalledOnce();
    expect(store.hits).toEqual([refreshed]);
    wrapper.unmount();
  });

  it("binds AND/OR, scope, sort, kind, metadata, number and UTC date filters", async () => {
    setWorkspaceV2UiPort({
      request: vi.fn(async () => readyStatus) as WorkspaceV2UiPort["request"],
    });
    const pinia = createPinia();
    const wrapper = mount(WorkspaceSearchView, { global: { plugins: [pinia] } });
    const store = useWorkspaceSearchStore();
    await flushPromises();

    await wrapper.findAll(".segmented button")[1]!.trigger("click");
    await wrapper.findAll('input[type="radio"]')[1]!.setValue(true);
    wrapper.findAllComponents(NSelect)[0]!.vm.$emit("update:value", "file");
    wrapper.findAllComponents(NSelect)[1]!.vm.$emit("update:value", "title");
    wrapper.findAllComponents(NInput)[1]!.vm.$emit("update:value", " orders ");
    wrapper.findAllComponents(NInput)[2]!.vm.$emit("update:value", " invoice ");
    wrapper.findAllComponents(NInput)[3]!.vm.$emit("update:value", " application/pdf ");
    wrapper.findAllComponents(NInput)[4]!.vm.$emit("update:value", " .pdf ");
    wrapper.findAllComponents(NInputNumber)[0]!.vm.$emit("update:value", 100);
    wrapper.findAllComponents(NInputNumber)[1]!.vm.$emit("update:value", 900);
    wrapper.findAllComponents(NSelect)[2]!.vm.$emit("update:value", "indexed");
    const dates = wrapper.findAll<HTMLInputElement>('input[type="datetime-local"]');
    await dates[0]!.setValue("2026-08-01T10:30");
    await dates[1]!.setValue("2026-08-12T18:45");

    expect(store.logic).toBe("or");
    expect(store.scope).toBe("history");
    expect(store.sorts).toEqual([{ field: "title", direction: "asc" }]);
    expect(store.filters).toEqual(expect.arrayContaining([
      { field: "kind", operator: "eq", value: "file" },
      { field: "tableId", operator: "contains", value: "orders" },
      { field: "fieldId", operator: "contains", value: "invoice" },
      { field: "mimeType", operator: "contains", value: "application/pdf" },
      { field: "extension", operator: "eq", value: "pdf" },
      { field: "sizeBytes", operator: "gte", value: 100 },
      { field: "sizeBytes", operator: "lte", value: 900 },
      { field: "revisionTime", operator: "after", value: "2026-08-01T10:30:00.000Z" },
      { field: "revisionTime", operator: "before", value: "2026-08-12T18:45:00.000Z" },
      { field: "status", operator: "eq", value: "indexed" },
    ]));

    wrapper.findAllComponents(NSelect)[0]!.vm.$emit("update:value", "all");
    expect(store.filterValue("kind", "eq")).toBeNull();
    wrapper.unmount();
  });

  it("keeps highlights as text, distinguishes deleted revisions and avoids repeating the title", async () => {
    setWorkspaceV2UiPort({ request: vi.fn(async () => readyStatus) as WorkspaceV2UiPort["request"] });
    const wrapper = mount(WorkspaceSearchView, { global: { plugins: [createPinia()] } });
    const store = useWorkspaceSearchStore();
    store.scope = "history";
    store.hits = [
      {
        ...hit("file", "old"),
        title: "Quarterly [Q1].pdf", highlights: ["[q1]"],
        snippet: "Quarterly [Q1].pdf",
        metadata: [{ key: "documentStatus", value: "deleted" }, { key: "formalVersion", value: 2 }],
      },
      {
        ...hit("file", "markup"), highlights: ["<script>"], snippet: "prefix <script> body",
        revisionTime: "invalid", metadata: [{ key: "extractionStatus", value: "future" }],
      },
    ];
    await flushPromises();
    const [first, second] = wrapper.findAll(".result-card");
    expect(first!.get("mark").text()).toBe("[Q1]");
    expect(first!.find(".result-snippet").exists()).toBe(false);
    expect(first!.text()).toContain("已删除");
    expect(first!.text()).toContain("版本 2");
    expect(second!.get("mark").text()).toBe("<script>");
    expect(second!.find("script").exists()).toBe(false);
    expect(second!.text()).not.toContain("workspaceSearch.");
    expect(second!.find("time").exists()).toBe(false);
    expect(second!.text()).toContain("修订版本");
    setLocale("en-US");
    await wrapper.vm.$nextTick();
    expect(first!.text()).toContain("Deleted");
    expect(first!.text()).toContain("Version 2");
    wrapper.unmount();
  });

  it("navigates between the input and results without stealing IME keys or repeating an open", async () => {
    setWorkspaceV2UiPort({ request: vi.fn(async () => readyStatus) as WorkspaceV2UiPort["request"] });
    const wrapper = mount(WorkspaceSearchView, { attachTo: document.body, global: { plugins: [createPinia()] } });
    const store = useWorkspaceSearchStore();
    store.hits = [hit("record", "one"), hit("file", "two")];
    await flushPromises();
    const input = wrapper.get<HTMLInputElement>('[data-testid="workspace-search-input"] input');
    const [first, second] = wrapper.findAll(".result-card");
    input.element.focus();
    await input.trigger("keydown", { key: "ArrowDown", isComposing: true });
    expect(document.activeElement).toBe(input.element);
    await input.trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(first!.element);
    await first!.trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(second!.element);
    await second!.trigger("keydown", { key: "Enter", repeat: true });
    store.resolvingHitId = "two";
    await wrapper.vm.$nextTick();
    expect(second!.text()).toContain("正在打开");
    await second!.trigger("click");
    expect(wrapper.emitted("open")).toBeUndefined();
    await second!.trigger("keydown", { key: "ArrowUp" });
    await first!.trigger("keydown", { key: "ArrowUp" });
    expect(document.activeElement).toBe(input.element);
    wrapper.unmount();
  });

  it("validates impossible AND ranges, allows OR and clears filters without losing the search", async () => {
    const request = vi.fn(async () => readyStatus);
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const wrapper = mount(WorkspaceSearchView, { global: { plugins: [createPinia()] } });
    const store = useWorkspaceSearchStore();
    store.query = "发票";
    store.scope = "history";
    store.setFilter("sizeBytes", "gte", 100);
    store.setFilter("sizeBytes", "lte", 0);
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[role="alert"]').text()).toContain("最小字节数");
    await wrapper.get("form").trigger("submit");
    expect(request).toHaveBeenCalledOnce();
    store.logic = "or";
    expect(store.canSearch).toBe(true);
    store.logic = "and";
    store.setFilter("sizeBytes", "gte", null);
    const dates = wrapper.findAll<HTMLInputElement>('input[type="datetime-local"]');
    await dates[0]!.setValue("2026-10-02T02:00");
    await dates[1]!.setValue("2026-10-02T02:00");
    expect(wrapper.get('[role="alert"]').text()).toContain("结束时间");
    await dates[1]!.setValue("");
    expect(store.canSearch).toBe(true);
    expect(wrapper.get(".filter-count").text()).toBe("2");
    await wrapper.get('[data-testid="workspace-search-clear-filters"]').trigger("click");
    expect(store.filters).toEqual([]);
    expect(store.scope).toBe("history");
    expect(store.query).toBe("发票");
    expect(wrapper.find(".filter-count").exists()).toBe(false);
    wrapper.unmount();
  });

  it("recovers a stale cursor from the first page without losing the terms", async () => {
    const request = vi.fn().mockResolvedValueOnce(readyStatus)
      .mockResolvedValueOnce({ hits: [hit("file", "old")], nextCursor: "old", generation: 4 })
      .mockRejectedValueOnce(new Error("workspace_search.cursor_stale"))
      .mockResolvedValueOnce({ hits: [hit("file", "fresh")], nextCursor: null, generation: 5 });
    setWorkspaceV2UiPort({ request: request as WorkspaceV2UiPort["request"] });
    const wrapper = mount(WorkspaceSearchView, { global: { plugins: [createPinia()] } });
    const store = useWorkspaceSearchStore();
    store.query = "orders";
    await store.search();
    await wrapper.get('[data-testid="workspace-search-more"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("索引已更新");
    expect(wrapper.find('[data-testid="workspace-search-more"]').exists()).toBe(false);
    await wrapper.get('[data-testid="workspace-search-retry"]').trigger("click");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({
      params: expect.objectContaining({ query: "orders", cursor: null }),
    }));
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.get(".result-card").text()).toContain("file-fresh");
    wrapper.unmount();
  });

  it("separates pending indexing from empty results and hides raw bridge errors", async () => {
    const request = vi.fn().mockResolvedValueOnce(readyStatus).mockRejectedValueOnce(Error("private/path/details"));
    setWorkspaceV2UiPort({ request });
    const wrapper = mount(WorkspaceSearchView, { global: { plugins: [createPinia()] } });
    const store = useWorkspaceSearchStore();
    await flushPromises();
    store.query = "合同";
    store.scope = "history";
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("按 Enter 应用当前搜索条件");
    expect(wrapper.text()).toContain("保留的历史版本");
    store.status = { ...readyStatus, state: "building", total: null };
    store.completed = true;
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("索引完成后");
    expect(wrapper.text()).not.toContain("没有匹配结果");
    expect(wrapper.find(".n-progress").exists()).toBe(false);
    store.status = readyStatus;
    await store.search();
    expect(wrapper.get('[role="alert"]').text()).toContain("请稍后重试");
    expect(wrapper.text()).not.toContain("private/path/details");
    wrapper.unmount();
  });

  it("reflects background indexing, handles cancellation and exposes useful recovery messages", async () => {
    setWorkspaceV2UiPort({
      request: vi.fn(async () => readyStatus) as WorkspaceV2UiPort["request"],
    });
    const pinia = createPinia();
    const wrapper = mount(WorkspaceSearchView, { global: { plugins: [pinia] } });
    const store = useWorkspaceSearchStore();
    await flushPromises();
    const rebuild = vi.spyOn(store, "rebuild").mockResolvedValue();
    const cancel = vi.spyOn(store, "cancelRebuild").mockResolvedValue();

    await wrapper.get('[data-testid="workspace-search-rebuild"]').trigger("click");
    expect(rebuild).toHaveBeenCalledOnce();
    store.status = { ...readyStatus, state: "building", processed: 3, total: 4 };
    store.requestFailure = "workspace_search.busy";
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[role="alert"]').text()).toContain("workspace_search.busy");
    expect(wrapper.find(".n-progress").exists()).toBe(true);

    await wrapper.get('[data-testid="workspace-search-cancel"]').trigger("click");
    expect(cancel).toHaveBeenCalledOnce();

    store.requestFailure = null;
    for (const [code, hint] of [
      ["cancelled", "已取消"], ["corrupt", "重建本地索引"], ["disk_full", "磁盘空间不足"],
      ["hit_missing", "已失效"], ["target_mismatch", "无法确认"], ["other", "稍后重试"],
    ] as const) {
      store.status = { ...readyStatus, state: "degraded", errorCode: `workspace_search.${code}` };
      await wrapper.vm.$nextTick();
      expect(wrapper.get('[role="alert"]').text()).toContain(hint);
    }
    wrapper.unmount();
  });
});
