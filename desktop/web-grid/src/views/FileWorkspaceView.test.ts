import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { NSelect } from "naive-ui";
import { effectScope } from "vue";
import { useDocumentWorkspaceService } from "@/services/documentWorkspaceService";
import { createPinia, setActivePinia } from "pinia";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { setWorkspaceV2UiPort } from "@/services/workspaceV2UiPort";
import FileWorkspaceView from "./FileWorkspaceView.vue";
import { recordFileSource } from "@/content/recordFileSource";
import { setHostBridgeForTesting, useHostBridge } from "@/services/bridgeContext";
import { createHostBridge, type HostBridge } from "@/bridge/hostBridge";
import { parseDocumentDiffSessionResult, type DocumentDiffChange } from "@/contracts";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import DocumentContextMenu from "@/components/files/DocumentContextMenu.vue";
import DocumentInspector from "@/components/files/DocumentInspector.vue";
import type { FileRevisionV2 } from "@/contracts/workspaceV2";

function entry(overrides: Partial<DocumentEntry> & Pick<DocumentEntry, "documentId" | "entryHandle" | "displayName">): DocumentEntry {
  return {
    availability: "available", capabilities: [],
    relativePath: overrides.displayName, extension: "txt", mimeType: "text/plain",
    sizeBytes: 1, effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z",
    formalVersion: 1, status: "active", ...overrides,
  };
}

function fileRevision(
  documentId: string,
  revisionId: string,
  overrides: Partial<FileRevisionV2> = {},
): FileRevisionV2 {
  return {
    contractVersion: "2.0",
    documentId,
    revisionId,
    parentRevisionId: null,
    revisionOrdinal: 1,
    objectId: `sha256:${"1".repeat(64)}`,
    contentHash: `sha256:${"2".repeat(64)}`,
    size: 12,
    mimeType: "text/plain",
    formalVersion: 1,
    kind: "formal",
    createdAt: "2026-08-12T00:00:00Z",
    createdBy: "device",
    deviceId: "20202020-2020-4020-8020-202020202020",
    comment: null,
    localSequence: null,
    restoredFromRevisionId: null,
    ...overrides,
  };
}

/** NDropdown teleports the context menu to document.body. */
function contextMenu(): DOMWrapper<Element> {
  const el = document.body.querySelector('[data-testid="document-context-menu"]');
  if (!el) throw new Error("document context menu not rendered");
  return new DOMWrapper(el);
}

function contextMenuItem(text: string): DOMWrapper<Element> {
  const item = contextMenu().findAll('[role="menuitem"]')
    .find((candidate) => candidate.text().includes(text));
  if (!item) throw new Error(`missing context menu item: ${text}`);
  return item;
}

describe("FileWorkspaceView", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    setWorkspaceV2UiPort(null);
    document.body.replaceChildren();
  });

  describe("explicit file path history", () => {
    const change = {
      documentId: "original", effectiveRevisionId: "revision",
      currentPath: "归档/观测.json", previousPath: "东岸/水位.json",
      nextPath: "待核/观测.json", changeKind: "change", changedAt: "2026-10-13T12:40:00Z",
    };
    const page = { items: [change], nextCursor: "", incomplete: false };
    function openHistory(supported = true, query = "水位") {
      const session = useWorkspaceSessionStore();
      session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2",
        ...(supported ? ["fileHistory.pathChanges.v2"] : [])]);
      session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
      const request = vi.fn().mockResolvedValue(page);
      setWorkspaceV2UiPort({ request: vi.fn(action =>
        action.method === "fileHistory.folders" ? Promise.resolve({ folders: ["归档"] }) : request(action)) });
      const store = useDocumentWorkspaceStore();
      store.setQuery(query);
      // vueuc finds the focus trap's container by its adjacent div. The
      // transition-stub wrapper would move it under a different element.
      const wrapper = mount(FileWorkspaceView, {
        props: { workspaceScope: "a:1" }, global: { stubs: { transition: false } },
      });
      store.setEntries([entry({
        documentId: change.documentId, entryHandle: "a", effectiveRevisionId: change.effectiveRevisionId,
        displayName: "观测.json", relativePath: change.currentPath,
      })]);
      store.selectAt(0);
      return { wrapper, request, store, body: new DOMWrapper(document.body) };
    }
    const find = '[data-testid="path-find"]';
    const inspect = '[data-testid="path-inspect"]';
    const locate = '[data-testid="path-locate"]';

    it("offers neither path action to an older host and never fetches while browsing", async () => {
      const { wrapper, request } = openHistory(false);
      try {
        await flushPromises();
        expect(wrapper.find(find).exists()).toBe(false);
        expect(wrapper.find(inspect).exists()).toBe(false);
        expect(request).not.toHaveBeenCalled();
      } finally { wrapper.unmount(); }
    });

    it("relays the old name explicitly, follows bounded empty pages and hands off only the current identity", async () => {
      const { wrapper, request, store, body } = openHistory();
      try {
        await flushPromises();
        expect(request).not.toHaveBeenCalled();
        request.mockResolvedValueOnce({ items: [], nextCursor: "continue", incomplete: true });
        await wrapper.get(find).trigger("click");
        await flushPromises();
        expect(request).toHaveBeenCalledWith({ method: "fileHistory.pathChanges",
          params: { keyword: "水位", documentId: "", cursor: "" } });
        expect(body.find('[data-testid="path-empty"]').exists()).toBe(false);
        expect(body.find(locate).exists()).toBe(false);
        await body.get('[data-testid="path-older"]').trigger("click");
        await flushPromises();
        expect(request).toHaveBeenLastCalledWith({ method: "fileHistory.pathChanges",
          params: { keyword: "水位", documentId: "", cursor: "continue" } });
        expect(body.get('[data-testid="path-incomplete"]').text()).toContain("不完整");
        for (const path of [change.previousPath, change.nextPath, change.currentPath]) expect(body.text()).toContain(path);
        expect(body.text()).not.toContain("original");
        await body.get(locate).trigger("click");
        expect(wrapper.emitted("locatePath")).toEqual([[change]]);
        expect(store.query).toBe("水位");
        expect(store.entries).toEqual([]);
        expect(store.primaryEntry).toBeNull();
      } finally { wrapper.unmount(); }
    });

    it("retries the interrupted history page without losing earlier cursors or warnings", async () => {
      const { wrapper, request, body } = openHistory();
      try {
        request.mockResolvedValueOnce({ ...page, nextCursor: "second", incomplete: true })
          .mockResolvedValueOnce({ ...page, nextCursor: "third" })
          .mockRejectedValueOnce(new Error("interrupted"));
        await wrapper.get(find).trigger("click");
        await flushPromises();
        for (let i = 0; i < 2; i++) {
          await body.get('[data-testid="path-older"]').trigger("click");
          await flushPromises();
        }
        expect(body.find(locate).exists()).toBe(false);
        await body.get('[data-testid="path-retry"]').trigger("click");
        await flushPromises();
        expect(request.mock.calls.map(([action]) => action.params.cursor)).toEqual(["", "second", "third", "third"]);
        expect(body.get('[data-testid="path-incomplete"]').text()).toContain("不完整");
        await body.get('[data-testid="path-newer"]').trigger("click");
        await flushPromises();
        expect(request).toHaveBeenLastCalledWith({ method: "fileHistory.pathChanges",
          params: { keyword: "水位", documentId: "", cursor: "second" } });
      } finally { wrapper.unmount(); }
    });

    it("restarts expired history from the latest page and discards a retry after typing", async () => {
      const { wrapper, request, body } = openHistory();
      try {
        request.mockResolvedValueOnce({ ...page, nextCursor: "expired", incomplete: true })
          .mockRejectedValueOnce(new Error("stale"))
          .mockResolvedValueOnce({ ...page, nextCursor: "other" })
          .mockRejectedValueOnce(new Error("interrupted"));
        await wrapper.get(find).trigger("click");
        await flushPromises();
        await body.get('[data-testid="path-older"]').trigger("click");
        await flushPromises();
        await body.get('[data-testid="path-restart"]').trigger("click");
        await flushPromises();
        expect(body.find('[data-testid="path-newer"]').exists()).toBe(false);
        expect(body.find('[data-testid="path-incomplete"]').exists()).toBe(false);
        await body.get('[data-testid="path-older"]').trigger("click");
        await flushPromises();
        expect(body.find('[data-testid="path-retry"]').exists()).toBe(true);
        await body.get('[data-testid="path-keyword"] input').setValue("档案");
        expect(body.find('[data-testid="path-retry"]').exists()).toBe(false);
        await body.get('[data-testid="path-submit"]').trigger("click");
        await flushPromises();
        expect(request.mock.calls.map(([action]) => action.params.cursor)).toEqual(["", "expired", "", "other", ""]);
        expect(request).toHaveBeenLastCalledWith({ method: "fileHistory.pathChanges",
          params: { keyword: "档案", documentId: "", cursor: "" } });
      } finally { wrapper.unmount(); }
    });

    it("only shows the selected document's history and retires it on selection loss", async () => {
      const { wrapper, request, store, body } = openHistory();
      try {
        await flushPromises();
        request.mockResolvedValueOnce({ ...page, items: [{ ...change, documentId: "replacement" }] });
        await wrapper.get(inspect).trigger("click");
        await flushPromises();
        expect(request).toHaveBeenCalledWith({ method: "fileHistory.pathChanges",
          params: { keyword: "", documentId: change.documentId, cursor: "" } });
        expect(body.text()).not.toContain(change.previousPath);
        expect(document.activeElement).toBe(body.get('[data-testid="path-current"]').element);
        expect(document.activeElement?.closest('[aria-hidden="true"]')).toBeNull();
        await body.get('[data-testid="path-retry"]').trigger("click");
        await flushPromises();
        expect(body.text()).toContain(change.previousPath);
        expect(body.find(locate).exists()).toBe(false);
        store.clearSelection();
        await flushPromises();
        expect(body.find('[data-testid="path-history"]').exists()).toBe(false);
      } finally { wrapper.unmount(); }
    });

    it("distinguishes two identical path transitions within a second in local time", async () => {
      const { wrapper, request, body } = openHistory();
      try {
        const times = ["2026-10-13T12:40:11.829Z", "2026-10-13T12:40:11.005Z"];
        request.mockResolvedValueOnce({ ...page, items: times.map(changedAt => ({ ...change, changedAt })) });
        await wrapper.get(find).trigger("click");
        await flushPromises();
        const dates = body.findAll('[data-testid="path-change"] time');
        expect(dates.map(date => date.attributes("datetime"))).toEqual(times);
        expect(dates[0].text()).not.toBe(dates[1].text());
        expect(dates[0].text()).toContain("829");
        expect(dates[1].text()).toContain("005");
      } finally { wrapper.unmount(); }
    });

    it("shows an unchanged destination once and keeps the distinction from older moves", async () => {
      const { wrapper, request, body } = openHistory();
      try {
        request.mockResolvedValueOnce({ ...page, items: [{ ...change, nextPath: change.currentPath, changeKind: "reactivation" }, { ...change, changeKind: "snapshotRestore" }] });
        await wrapper.get(find).trigger("click");
        await flushPromises();
        const rows = body.findAll('[data-testid="path-change"]');
        expect(rows[0].findAll("bdi").map(node => node.text())).toEqual([change.previousPath, change.currentPath]);
        expect(rows[0].text()).toContain("当前位置");
        expect(rows[0].text()).toContain("已删除");
        expect(rows[1].text()).toContain("快照");
        expect(rows[1].findAll("bdi").map(node => node.text())).toEqual([change.previousPath, change.nextPath, change.currentPath]);
        expect(document.activeElement).toBe(body.get('[data-testid="path-keyword"] input').element);
      } finally { wrapper.unmount(); }
    });

    it("identifies a removal at the original path without implying a move on recovery", async () => {
      const { wrapper, request, body } = openHistory();
      try {
        await flushPromises();
        const item = { ...change, previousPath: change.currentPath, nextPath: change.currentPath, changeKind: "reactivation" };
        request.mockResolvedValueOnce({ ...page, items: [item] });
        await wrapper.get(inspect).trigger("click");
        await flushPromises();
        const row = body.get('[data-testid="path-change"]');
        expect(row.text()).toContain("删除前位置");
        expect(row.text()).toContain("后已恢复");
        expect(row.text()).not.toContain("变为");
        expect(row.text()).not.toContain("位置发生变化");
        expect(row.findAll("bdi").map(node => node.text())).toEqual([item.previousPath]);
        expect(body.get('[data-testid="path-current"]').text()).toBe(change.currentPath);
      } finally { wrapper.unmount(); }
    });

    it("drops obsolete searches on typing, errors and a new workspace", async () => {
      const { wrapper, request, body } = openHistory();
      try {
        let resolveLate!: (result: typeof page) => void;
        request.mockReturnValueOnce(new Promise(resolve => { resolveLate = resolve; })).mockRejectedValueOnce(new Error("unavailable"))
          .mockResolvedValueOnce({ ...page, items: [] });
        await wrapper.get(find).trigger("click");
        await flushPromises();
        await body.get('[data-testid="path-keyword"] input').setValue("别的");
        await body.get('[data-testid="path-submit"]').trigger("click");
        await flushPromises();
        await body.get('[data-testid="path-retry"]').trigger("click");
        await flushPromises();
        resolveLate(page);
        await flushPromises();
        expect(body.find('[data-testid="path-empty"]').exists()).toBe(true);
        expect(body.find(locate).exists()).toBe(false);
        let resolveEarlier!: (result: typeof page) => void;
        request.mockReturnValueOnce(new Promise(resolve => { resolveEarlier = resolve; }));
        await body.get('[data-testid="path-submit"]').trigger("click");
        await wrapper.setProps({ workspaceScope: "a:2" });
        resolveEarlier(page);
        await flushPromises();
        expect(body.find('[data-testid="path-history"]').exists()).toBe(false);
        expect(wrapper.emitted("locatePath")).toBeUndefined();
      } finally { wrapper.unmount(); }
    });
  });

  it("renders stored cells as inert text and switches sheets", async () => {
    const store = useDocumentWorkspaceStore();
    vi.spyOn(useHostBridge(), "request").mockResolvedValue({
      entryHandle: "book", preview: { kind: "workbook", blocks: [
        { type: "sheet", name: "预算", rows: [["1", "<img>", "", "1250"]] },
        { type: "sheet", name: "实际", rows: [["2", "840"]] },
      ] },
    });
    const wrapper = mount(FileWorkspaceView);
    await flushPromises();
    store.setEntries([entry({ documentId: "11111111-1111-4111-8111-111111111111", entryHandle: "book",
      displayName: "plan.xlsx", capabilities: ["inlinePreview"] })]);
    await flushPromises();
    await wrapper.get('[data-testid="document-row-book"]').trigger("click");
    await flushPromises();
    expect(wrapper.findAll(".inline-preview td").map(cell => cell.text())).toEqual(["<img>", "", "1250"]);
    expect(wrapper.find(".inline-preview img").exists()).toBe(false);
    await wrapper.findAll(".sheet-tabs button")[1].trigger("click");
    expect(wrapper.get(".inline-preview td").text()).toBe("840");
    wrapper.unmount();
  });

  const recordSource = {
    workspaceScope: "scope:1", title: "移交资料", fields: [{ name: "owner", title: "经办人", dataType: "text" as const, editable: true, nullable: true }], labelFields: ["person", "topic"],
    scope: { tableId: "cases", keyword: "陈工", filters: [{ field: "owner", operator: "eq", value: "陈工" }] },
  } as const;

  it.each(["小吴", "小宋"])("distinguishes the same original by its applied filter for %s", async person => {
    const condition = { field: "person_name", operator: "eq" as const, value: person };
    const scope = recordFileSource("scope:1", "cases", "家庭取件", [
      { name: "person_name", title: "领取人", dataType: "text", editable: true, nullable: true },
    ], { filters: [condition] }, {
      table: "cases", normalizedQuery: { filters: [condition] },
      databaseId: "db", snapshotId: "page", digest: "d", dataRevision: 4, schemaRevision: "s",
    });
    const wrapper = mount(FileWorkspaceView, { props: { workspaceScope: "scope:1", recordSource: scope } });
    await flushPromises();
    const banner = wrapper.get('[data-testid="file-record-source"]');
    expect(banner.text()).toContain("领取人 等于 “" + person + "”");
    expect(banner.text()).not.toContain("person_name");
    const details = banner.get('[data-testid="record-filter-details"]');
    expect(details.attributes("aria-expanded")).toBe("false");
    await details.trigger("click");
    expect(details.attributes("aria-expanded")).toBe("true");
    expect(wrapper.emitted("intent")).toHaveLength(1);
    expect(wrapper.emitted("returnToResults")).toBeUndefined();
    wrapper.unmount();
  });

  it("does not expose unknown rule operands or internal column paths", async () => {
    const filters = [{ field: "f_missing.f_private", operator: "eq" as const, value: "private value" }];
    const source = recordFileSource("scope:1", "cases", "资料", [], { filters }, {
      table: "cases", normalizedQuery: { filters },
      databaseId: "db", snapshotId: "page", digest: "d", dataRevision: 4, schemaRevision: "s",
    });
    const wrapper = mount(FileWorkspaceView, { props: { workspaceScope: "scope:1", recordSource: source } });
    await flushPromises();
    const banner = wrapper.get('[data-testid="file-record-source"]');
    expect(banner.text()).toContain("请回表核对");
    expect(banner.html()).not.toMatch(/f_missing|f_private|private value/);
    expect(banner.text()).not.toContain("全部记录");
    wrapper.unmount();
  });

  it.each(["debounce", "enter"])("keeps a pending file search from dismissing a just-opened list of missing references (%s)", async mode => {
    vi.useFakeTimers();
    const wrapper = mount(FileWorkspaceView, {
      props: { workspaceScope: "scope:1", recordSource },
      attachTo: document.body, global: { stubs: { transition: false } },
    });
    const store = useDocumentWorkspaceStore();
    const summary = { matchedRecords: 4, linkedRecords: 3, documentCount: 5, version: "set-a" };
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValue({
      tableId: "cases", matchedRecords: 4, linkedRecords: 3, version: "set-a", offset: 0,
      items: [{ recordId: "next", title: "陈工", summary: "新馆立项" }],
    });
    const button = '[data-testid="file-record-gaps"]';
    try {
      store.setPage([], null, 9, false, false, summary);
      await flushPromises();
      store.setQuery("附页");
      await flushPromises();
      await wrapper.get(button).trigger("click");
      await flushPromises();
      const openedEarly = !!document.querySelector('[data-testid="unlinked-records"]');
      if (mode === "enter") await wrapper.get(".file-search input").trigger("keydown.enter");
      vi.advanceTimersByTime(250);
      await flushPromises();
      expect(wrapper.emitted("intent")).toHaveLength(2);
      expect(wrapper.emitted("intent")?.[1]?.[0]).toMatchObject({ query: {
        recordScope: recordSource.scope, filters: [{ field: "displayName", operator: "contains", value: "附页" }],
      } });
      expect(document.querySelector('[data-testid="unlinked-records"]')).toBeNull();
      expect(openedEarly).toBe(false);
      expect(request).not.toHaveBeenCalled();
      store.setPage([], null, 10, false, false, summary);
      await flushPromises();
      await wrapper.get(button).trigger("click");
      await flushPromises();
      vi.advanceTimersByTime(300);
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith("document.unlinkedRecordsRequested", expect.objectContaining({
        recordScope: recordSource.scope, offset: 0, limit: 50,
      }));
      expect(document.querySelector('[data-testid="unlinked-record"]')?.textContent).toContain("新馆立项");
    } finally { wrapper.unmount(); }
  });

  it("rejects an equal-count relation swap before the first unlinked page and accepts a refreshed scope", async () => {
    const wrapper = mount(FileWorkspaceView, { props: { workspaceScope: "scope:1", recordSource } });
    const store = useDocumentWorkspaceStore();
    const summary = { matchedRecords: 4, linkedRecords: 3, documentCount: 5, version: "north" };
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValue({
      tableId: "cases", matchedRecords: 4, linkedRecords: 3, version: "south", offset: 0,
      items: [{ recordId: "new", title: "移交丁", summary: null }],
    });
    store.setPage([], null, 9, false, false, summary);
    await flushPromises();
    await wrapper.get('[data-testid="file-record-gaps"]').trigger("click");
    await flushPromises();
    const modal = new DOMWrapper(document.body);
    expect(modal.find('[data-testid="unlinked-record"]').exists()).toBe(false);
    expect(modal.get('[role="alert"]').text()).toContain("刷新");
    expect(wrapper.emitted("locateUnlinked")).toBeUndefined();
    await modal.get('[data-testid="unlinked-refresh"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({ query: { recordScope: recordSource.scope, cursor: null } });
    expect(store.recordSummary).toBeNull();
    store.setPage([], null, 9, false, false, { ...summary, version: "south" });
    await flushPromises();
    await wrapper.get('[data-testid="file-record-gaps"]').trigger("click");
    await flushPromises();
    expect(modal.get('[data-testid="unlinked-record"]').text()).toContain("移交丁");
    expect(request).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it("rechecks the exact unlinked record before leaving its file results", async () => {
    const source = recordSource;
    // Use the actual modal layout so the focus trap sees the card and its descendants.
    const wrapper = mount(FileWorkspaceView, {
      props: { workspaceScope: "scope:1", recordSource: source },
      attachTo: document.body, global: { stubs: { transition: false } },
    });
    const store = useDocumentWorkspaceStore();
    const count = { matchedRecords: 4, linkedRecords: 2, documentCount: 5, version: "set-a" };
    store.setPage([], null, 9, false, false, count);
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValue({
      tableId: "cases", matchedRecords: 4, linkedRecords: 2, version: "set-a", offset: 0,
      items: ["old", "new"].map(recordId => ({ recordId, title: "陈工", summary: "新馆立项" })),
    });
    await flushPromises();
    expect(request).not.toHaveBeenCalled();
    await wrapper.get('[data-testid="file-record-gaps"]').trigger("click");
    // The table can finish resolving the same visible columns after the file summary.
    await wrapper.setProps({ resolveRecordLabels: () => [...source.labelFields] });
    await flushPromises();
    expect(request).toHaveBeenCalledWith("document.unlinkedRecordsRequested", {
      recordScope: source.scope, labelFields: source.labelFields, limit: 50, offset: 0,
    });
    expect(document.activeElement).toBe(document.querySelector('[data-testid="unlinked-records"]'));
    const rows = document.querySelectorAll<HTMLButtonElement>('[data-testid="unlinked-record"]');
    expect(rows).toHaveLength(2);
    expect(rows[1]!.textContent).toContain("新馆立项");
    rows[1]!.click();
    await flushPromises();
    expect(request).toHaveBeenCalledTimes(2);
    expect(wrapper.emitted("locateUnlinked")).toEqual([["new", expect.objectContaining({ recordSource: source, recordVersion: count.version })]]);
    expect(wrapper.emitted("intent")).toHaveLength(1);
    wrapper.unmount();
  });

  it.each(["version", "different row", "failure", "short page", "session", "exit", "labels", "summary"])(
    "does not locate or splice an outdated unlinked record after %s", async change => {
      const wrapper = mount(FileWorkspaceView, { props: { workspaceScope: "scope:1", recordSource } });
      const store = useDocumentWorkspaceStore();
      const summary = { matchedRecords: 55, linkedRecords: 4, documentCount: 5, version: "a" };
      store.setPage([], null, 9, false, false, summary);
      const base = { tableId: "cases", matchedRecords: 55, linkedRecords: 4, version: "a" };
      const item = (n: number) => ({ recordId: String(n), title: "同名", summary: null });
      const next = { ...base, offset: 50, items: [item(50)] };
      const request = vi.spyOn(useHostBridge(), "request");
      request.mockResolvedValueOnce({ ...base, offset: 0, items: Array.from({ length: 50 }, (_, i) => item(i)) });
      await flushPromises();
      await wrapper.get('[data-testid="file-record-gaps"]').trigger("click");
      await flushPromises();
      const modal = new DOMWrapper(document.body);
      const rows = () => modal.findAll('[data-testid="unlinked-record"]');
      expect(rows()).toHaveLength(50);
      if (change === "version") request.mockResolvedValueOnce({ ...next, version: "b" });
      else if (change === "failure") request.mockRejectedValueOnce(new Error("interrupted"));
      else if (change === "short page") request.mockResolvedValueOnce({ ...next, items: [] });
      else request.mockResolvedValueOnce(next);
      await modal.get('[data-testid="unlinked-next"]').trigger("click");
      await flushPromises();
      expect(request).toHaveBeenLastCalledWith("document.unlinkedRecordsRequested",
        expect.objectContaining({ offset: 50, limit: 50, recordScope: recordSource.scope }));
      if (["different row", "session", "exit", "labels", "summary"].includes(change)) {
        expect(rows()).toHaveLength(1);
        expect(rows()[0]!.text()).toContain("50");
        let release!: (value: unknown) => void;
        request.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
        await rows()[0]!.trigger("click");
        if (change === "session") await wrapper.setProps({ workspaceScope: "scope:2" });
        if (change === "labels") await wrapper.setProps({ resolveRecordLabels: () => [] });
        if (change === "summary") {
          store.beginLoad({ clearPage: true });
          store.setPage([], null, 10, false, false, { ...summary, version: "b" });
        }
        if (change === "exit") await wrapper.get('[data-testid="file-record-exit"]').trigger("click");
        release(change === "different row" ? { ...next, items: [item(75)] } : next);
        await flushPromises();
      }
      if (change !== "session" && change !== "exit") {
        expect(rows()).toHaveLength(0);
        expect(modal.get('[role="alert"]').text()).toContain("刷新");
        await modal.get('[data-testid="unlinked-refresh"]').trigger("click");
        expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({ query: { recordScope: recordSource.scope } });
        expect(store.listPhase).toBe("loading");
      }
      expect(wrapper.emitted("locateUnlinked")).toBeUndefined();
      wrapper.unmount();
    },
  );

  it("starts a table result across folders, keeps its totals apart from file search and exits explicitly", async () => {
    const store = useDocumentWorkspaceStore();
    store.setQuery("previous-file.txt");
    const wrapper = mount(FileWorkspaceView, { props: { workspaceScope: "scope:1", recordSource } });
    const intents = () => wrapper.emitted("intent")!;
    expect(intents()).toHaveLength(1);
    expect(intents()[0]?.[0]).toEqual(expect.objectContaining({ type: "document.listRequested", query:
      expect.objectContaining({ recordScope: recordSource.scope, cursor: null, filters: [{ field: "status", operator: "eq", value: "active" }] }),
    }));
    expect(store.query).toBe("");
    expect(wrapper.find('[data-testid="file-reference-filter"]').exists()).toBe(false);
    const summary = { matchedRecords: 4, linkedRecords: 3, documentCount: 5, version: "set-a" };
    store.setPage([], null, 9, false, false, summary);
    await flushPromises();
    const banner = () => wrapper.get('[data-testid="file-record-source"]');
    expect(banner().text()).toContain("移交资料");
    expect(banner().text()).toContain("陈工");
    expect(banner().text()).toContain("经办人");
    expect(banner().text()).toContain("1 条无直接引用");
    expect(banner().text()).toContain("5 份原件");
    store.setQuery("附页");
    await wrapper.get(".file-search input").trigger("keydown.enter");
    expect(intents().at(-1)?.[0]).toMatchObject({ query: {
      recordScope: recordSource.scope, filters: [{ field: "displayName", operator: "contains", value: "附页" }],
    } });
    store.setPage([], null, 10, false, false, { ...summary, linkedRecords: 0, documentCount: 0 });
    await flushPromises();
    expect(banner().text()).toContain("4 条无直接引用");
    await wrapper.get('[data-testid="file-record-exit"]').trigger("click");
    expect(wrapper.find('[data-testid="file-record-source"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="file-reference-filter"]').exists()).toBe(true);
    expect(intents().at(-1)?.[0]).not.toHaveProperty("query.recordScope");
    expect(store.recordSummary).toBeNull();
    wrapper.unmount();
  });

  function mountRecordBrowser() {
    vi.useFakeTimers();
    const postMessage = vi.fn();
    let receive!: (event: { data: unknown }) => void;
    const bridge = createHostBridge({ webview: {
      postMessage, addEventListener: (_, handler) => { receive = handler; }, removeEventListener: vi.fn(),
    } });
    bridge.start();
    setHostBridgeForTesting(bridge);
    const scope = effectScope();
    const service = scope.run(useDocumentWorkspaceService)!;
    const wrapper = mount(FileWorkspaceView, {
      props: { workspaceScope: "scope:1", recordSource },
      attrs: { onIntent: service.dispatch },
      global: { stubs: { teleport: true, transition: false, DocumentReferences: true } },
    });
    const lists = () => postMessage.mock.calls.filter(([item]) => item.type === "document.listRequested");
    const changed = () => receive({ data: { type: "data.changed", payload: { tableId: "cases" } } });
    const deliver = async (entryHandle: string) => {
      const file = entry({
        documentId: "44444444-4444-4444-8444-444444444444", entryHandle, displayName: "交接.txt",
        effectiveRevisionId: "55555555-5555-4555-8555-555555555555", capabilities: ["open", "unlink"],
      });
      receive({ data: { type: "document.listLoaded", requestId: lists().at(-1)![0].requestId, payload: {
        entries: [file], topologyRevision: 1, nextCursor: null,
        recordSummary: { matchedRecords: 4, linkedRecords: 1, documentCount: 1, version: "set-a" },
      } } });
      await vi.advanceTimersByTimeAsync(0);
      return file;
    };
    const close = () => {
      scope.stop();
      bridge.stop();
      setHostBridgeForTesting(null);
    };
    return { wrapper, lists, changed, deliver, close };
  }

  it("retires an open batch unlink confirmation but accepts one opened on the renewed grant", async () => {
    const { wrapper, changed, deliver, close } = mountRecordBrowser();
    const confirm = '[data-testid="document-unlink-confirm"]';
    const open = async (handle: string) => {
      await wrapper.get('[data-testid="document-row-' + handle + '"]').trigger("contextmenu", { clientX: 20, clientY: 30 });
      await wrapper.get('[data-testid="document-unlink"]').trigger("click");
      return wrapper.get(confirm);
    };
    try {
      await deliver("old");
      const stale = await open("old");
      changed();
      await stale.trigger("click");
      expect(wrapper.emitted("workspaceV2Action")).toBeUndefined();
      expect(wrapper.get('[data-testid="file-record-source"]').text()).not.toContain("命中 4 条");
      expect(wrapper.get('[data-testid="document-row-old"]').element.closest("[inert]")).not.toBeNull();
      await vi.advanceTimersByTimeAsync(500);
      const file = await deliver("fresh");
      expect(wrapper.find(confirm).exists()).toBe(false);
      const renewed = await open("fresh");
      await renewed.trigger("click");
      expect(wrapper.emitted("workspaceV2Action")).toEqual([[{
        method: "fileHistory.unlink",
        params: { documentId: file.documentId, expectedEffectiveRevisionId: file.effectiveRevisionId },
      }]]);
    } finally {
      wrapper.unmount();
      close();
    }
  });

  it("keeps a batch rename draft but submits only after the same document is confirmed again", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
    session.writable = true;
    const request = vi.fn().mockResolvedValue({ folders: [], count: 1 });
    setWorkspaceV2UiPort({ request });
    const { wrapper, changed, deliver, close } = mountRecordBrowser();
    const renames = () => request.mock.calls.filter(([action]) => action.method === "fileHistory.rename");
    try {
      await deliver("old");
      const row = wrapper.get('[data-testid="document-row-old"]');
      await row.trigger("click");
      await row.trigger("keydown", { key: "F2" });
      const input = wrapper.get<HTMLInputElement>('[data-testid="document-rename-input"] input');
      await input.setValue("签收");
      changed();
      await input.trigger("keydown", { key: "Enter" });
      expect(renames()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(500);
      const file = await deliver("fresh");
      expect(input.element.value).toBe("签收");
      await input.trigger("keydown", { key: "Enter" });
      expect(renames()).toEqual([[{
        method: "fileHistory.rename",
        params: { renameTo: "签收.txt", entry: {
          documentId: file.documentId, expectedPath: file.relativePath, expectedRevisionId: file.effectiveRevisionId,
        } },
      }]]);
    } finally {
      wrapper.unmount();
      close();
    }
  });

  it.each(["in-flight", "scheduled"])("retires the %s batch read when leaving the browser", async mode => {
    const { wrapper, lists, changed, deliver, close } = mountRecordBrowser();
    try {
      if (mode === "scheduled") {
        await deliver("old");
        changed();
      }
      wrapper.unmount();
      if (mode === "in-flight") await deliver("late");
      changed();
      await vi.advanceTimersByTimeAsync(500);
      expect(lists()).toHaveLength(1);
      const store = useDocumentWorkspaceStore();
      expect(store).toMatchObject({ entries: [], recordSummary: null, renewingGrants: false, listPending: false });
      expect(Object.values(store.documentLabels)).toEqual(mode === "scheduled" ? ["交接.txt"] : []);
    } finally { close(); }
  });

  it.each(["resume", "resumeList"] as const)("never reuses saved label fields without a current table view (%s)", async path => {
    const settings = {
      folder: "A", query: "", filters: [], logic: "and" as const, filtersOpen: false, compact: true, recordSource,
      recordVersion: "old",
    };
    const wrapper = mount(FileWorkspaceView, { props: {
      workspaceScope: "scope:1", ...(path === "resume" ? { resume: settings } : { resumeList: settings }),
    } });
    const store = useDocumentWorkspaceStore();
    const summary = { matchedRecords: 4, linkedRecords: 3, documentCount: 5, version: "same" };
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValue({
      tableId: "cases", matchedRecords: 4, linkedRecords: 3, offset: 0, version: "same",
      items: [{ recordId: "only-key", title: null, summary: null }],
    });
    store.setPage([], null, 9, false, false, summary);
    await flushPromises();
    await wrapper.get('[data-testid="file-record-gaps"]').trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("document.unlinkedRecordsRequested", {
      recordScope: recordSource.scope, labelFields: [], offset: 0, limit: 50,
    });
    expect(document.querySelector('[data-testid="unlinked-record"]')?.textContent).toContain("only-key");
    wrapper.unmount();
  });

  it("restores a scope only on a deliberate return within the same workspace", async () => {
    const resume = { ...fromReference, recordSource };
    const wrapper = mount(FileWorkspaceView, { props: { workspaceScope: "scope:1", resume } });
    expect(wrapper.emitted("intent")?.[0]?.[0]).toMatchObject({ query: { recordScope: recordSource.scope, folder: "A" } });
    await wrapper.setProps({ workspaceScope: "scope:2" });
    expect(wrapper.find('[data-testid="file-record-source"]').exists()).toBe(false);
    await wrapper.get('[data-testid="document-refresh"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).not.toHaveProperty("query.recordScope");
    wrapper.unmount();
  });

  it("refreshes the document list before previewing a selection after remount", async () => {
    const store = useDocumentWorkspaceStore();
    const oldEntry = entry({ documentId: "11111111-1111-4111-8111-111111111111", entryHandle: "retired",
      displayName: "note.txt", capabilities: ["inlinePreview"] });
    store.setEntries([oldEntry]);
    store.selectAt(0);
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValue({
      entryHandle: "current", preview: { kind: "text", text: "Current content", truncated: false },
    });

    const wrapper = mount(FileWorkspaceView);
    await flushPromises();
    expect(wrapper.emitted("intent")?.[0]?.[0]).toMatchObject({ type: "document.listRequested" });
    expect(request).not.toHaveBeenCalledWith("document.previewRequested", { entryHandle: "retired", mode: "inline" });

    store.setEntries([{ ...oldEntry, entryHandle: "current" }]);
    await flushPromises();
    await wrapper.get('[data-testid="document-row-current"]').trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("document.previewRequested", { entryHandle: "current", mode: "inline" });
    expect(wrapper.text()).toContain("Current content");
    wrapper.unmount();
  });

  const fromReference = {
    page: { workspaceScope: "scope:1", documentId: "source", linkId: "link-23", tableId: "t", recordId: "r23", offset: 20 },
    folder: "A", query: "校准", filters: [{ field: "extension", operator: "eq", value: "json" }],
    logic: "or", filtersOpen: true, compact: true, tab: "history", location: null,
  } as const;
  const resumeFiles = () => mount(FileWorkspaceView, {
    props: { workspaceScope: "scope:1", resume: fromReference },
    global: { stubs: { DocumentReferences: true } },
  });
  const other = () => entry({ documentId: "other", entryHandle: "other-grant", displayName: "校准.json" });
  const source = (handle: string) => entry({ documentId: "source", entryHandle: handle,
    displayName: "校准-更名.json", relativePath: "A/校准-更名.json", capabilities: ["history"] });

  it("resumes a record trip with the browser controls and a fresh matching grant only", async () => {
    const store = useDocumentWorkspaceStore();
    store.setEntries([source("expired")]);
    store.selectAt(0);
    const wrapper = resumeFiles();
    await flushPromises();
    expect(store.primaryEntry).toBeNull();
    expect(wrapper.emitted("intent")).toHaveLength(1);
    expect(wrapper.emitted("intent")![0]![0]).toMatchObject({ type: "document.listRequested", query: {
      folder: "A", logic: "or", filters: [{ field: "displayName", value: "校准" }, ...fromReference.filters],
    } });
    expect(wrapper.get('[data-testid="file-filter-toggle"]').attributes("aria-expanded")).toBe("true");
    expect(wrapper.get('button[aria-pressed="true"]').text()).toContain("详细");
    store.setEntries([other(), source("new-grant")]);
    await flushPromises();
    expect(store.primaryHandle).toBe("new-grant");
    expect(store.inspectorTab).toBe("history");
    expect(wrapper.emitted("workspaceV2Action")).toContainEqual([{ method: "fileHistory.readTree", params: { documentId: "source" } }]);
    const inspector = wrapper.getComponent(DocumentInspector);
    expect(inspector.props("referencePage")).toEqual(fromReference.page);
    inspector.vm.$emit("locateRecord", "orders", "record", fromReference.page);
    expect(wrapper.emitted("locateRecord")).toEqual([["orders", "record", fromReference]]);
    store.selectAt(0);
    await flushPromises();
    store.selectAt(1);
    await flushPromises();
    expect(inspector.props("referencePage")).toBeNull();
    wrapper.unmount();
  });

  it.each(["linked", "unlinked"] as const)("keeps the %s filter across a record round trip", async referenceState => {
    const store = useDocumentWorkspaceStore();
    const page = referenceState === "linked" ? fromReference.page
      : { workspaceScope: "scope:1", documentId: "source", linkId: null, offset: 0 } as const;
    const resume = { ...fromReference, page, referenceState };
    const wrapper = mount(FileWorkspaceView, {
      props: { workspaceScope: "scope:1", resume },
      global: { stubs: { DocumentReferences: true } },
    });
    await flushPromises();
    expect(wrapper.emitted("intent")![0]![0]).toMatchObject({ query: { referenceState, folder: "A" } });
    store.setEntries([other(), source("renewed")]);
    await flushPromises();
    expect(store.primaryHandle).toBe("renewed");
    expect(wrapper.emitted("locateSourceFile")).toBeUndefined();
    const inspector = wrapper.getComponent(DocumentInspector);
    if (page.linkId) {
      inspector.vm.$emit("locateRecord", "t", "r23", page);
      expect(wrapper.emitted("locateRecord")).toEqual([["t", "r23", resume]]);
    } else {
      inspector.vm.$emit("chooseRecord", page);
      expect(wrapper.emitted("chooseRecord")).toEqual([[resume]]);
    }
    wrapper.unmount();
  });

  it("keeps the new link available for an exact retry when the unlinked list cannot be read", async () => {
    const store = useDocumentWorkspaceStore();
    store.setEntries([source("expired")]);
    store.selectAt(0);
    const resume = { ...fromReference, referenceState: "unlinked" as const,
      page: { ...fromReference.page, offset: 0, locateCreated: true } };
    const request = vi.spyOn(useHostBridge(), "request").mockRejectedValue(new Error("引用清单已过期"));
    const scope = effectScope();
    const service = scope.run(() => useDocumentWorkspaceService())!;
    const wrapper = mount(FileWorkspaceView, {
      props: { workspaceScope: "scope:1", resume },
      attrs: { onIntent: service.dispatch },
    });
    try {
      await flushPromises();
      expect(wrapper.emitted("locateSourceFile")).toEqual([[resume]]);
      expect(request).not.toHaveBeenCalled();
      expect(store.entries).toHaveLength(0);
      await wrapper.setProps({ locatingFile: true });
      store.setFailed("定位失败");
      await flushPromises();
      expect(wrapper.getComponent(DocumentInspector).props("referencePage")).toBeNull();
      await wrapper.get('[data-testid="file-location-retry"]').trigger("click");
      expect(wrapper.emitted("retryLocation")).toHaveLength(1);
      const items = materialReferences().slice(21, 23);
      request.mockResolvedValueOnce({ items, total: items.length });
      store.setEntries([source("fresh")]);
      store.selectAt(0);
      await wrapper.setProps({ confirmedDocumentId: "source" });
      await flushPromises();
      expect(request).toHaveBeenCalledWith("recordDocumentLink.listByDocument",
        { documentId: "source", offset: 0, limit: 20, versionScope: "all" });
      expect(wrapper.findAll('[data-testid="document-reference"][aria-current="true"]')
        .map(row => row.attributes("data-link-id"))).toEqual(["link-23"]);

      await wrapper.get('[data-testid="file-location-return"]').trigger("click");
      await wrapper.setProps({ locatingFile: false, confirmedDocumentId: null });
      await flushPromises();
      expect(wrapper.text()).toContain("引用清单已过期");
      expect(wrapper.getComponent(DocumentInspector).props("referencePage")).toBeNull();
      expect(wrapper.emitted("locateSourceFile")).toHaveLength(1);
    } finally {
      wrapper.unmount();
      scope.stop();
    }
  });

  it("explains a new reference outside the unlinked list and returns to remaining files", async () => {
    const store = useDocumentWorkspaceStore();
    const resume = { ...fromReference, referenceState: "unlinked" as const,
      page: { ...fromReference.page, locateCreated: true } };
    const wrapper = mount(FileWorkspaceView, {
      props: { workspaceScope: "scope:1", resume },
      global: { stubs: { DocumentReferences: true } },
    });
    await flushPromises();
    expect(wrapper.emitted("intent")).toBeUndefined();
    expect(wrapper.emitted("locateSourceFile")).toEqual([[resume]]);
    await wrapper.setProps({ locatingFile: true });
    store.setEntries([source("renewed")]);
    store.selectAt(0);
    await flushPromises();
    expect(wrapper.getComponent(DocumentInspector).props("referencePage")).toBeNull();
    expect(wrapper.get('[data-testid="file-location"]').text()).not.toContain("无记录引用");
    await wrapper.setProps({ confirmedDocumentId: "source" });
    expect(wrapper.getComponent(DocumentInspector).props("referencePage")).toEqual(resume.page);
    expect(wrapper.get('[data-testid="file-location"]').text()).toContain("无记录引用");
    await wrapper.get('[data-testid="file-location-return"]').trigger("click");
    expect(wrapper.emitted("intent")!.at(-1)![0]).toMatchObject({
      query: { folder: "A", logic: "or", referenceState: "unlinked",
        filters: [{ field: "displayName", value: "校准" }, ...fromReference.filters] },
    });
    await wrapper.setProps({ locatingFile: false, confirmedDocumentId: null });
    store.setEntries([other()]);
    await flushPromises();
    expect(wrapper.emitted("locateSourceFile")).toHaveLength(1);
    expect(store.primaryEntry).toBeNull();
    expect(wrapper.get('[data-testid="file-reference-filter"]').text()).toContain("无记录引用");
    wrapper.unmount();
  });

  it("retires the old grant and a failed return before any unrelated list refresh", async () => {
    const store = useDocumentWorkspaceStore();
    store.setEntries([source("expired")]);
    store.selectAt(0);
    const wrapper = resumeFiles();
    await flushPromises();
    expect.soft(store.entries).toHaveLength(0);
    expect.soft(wrapper.find('[data-testid="document-row-expired"]').exists()).toBe(false);
    store.setFailed("offline");
    await flushPromises();
    expect.soft(wrapper.getComponent(DocumentInspector).props("referencePage")).toBeNull();
    store.beginLoad();
    store.setEntries([other(), source("fresh")]);
    await flushPromises();
    expect(store.primaryEntry).toBeNull();
    expect(wrapper.emitted("locateSourceFile")).toBeUndefined();
    wrapper.unmount();
  });

  it("falls back to exact document lookup without selecting a same-name replacement", async () => {
    const store = useDocumentWorkspaceStore();
    const wrapper = resumeFiles();
    store.setEntries([other()]);
    await flushPromises();
    expect(store.primaryEntry).toBeNull();
    expect(wrapper.emitted("locateSourceFile")).toEqual([[fromReference]]);
    await wrapper.setProps({ locatingFile: true });
    expect(wrapper.getComponent(DocumentInspector).props("referencePage")).toBeNull();
    store.setEntries([source("fresh")]);
    store.selectAt(0);
    await wrapper.setProps({ confirmedDocumentId: "source" });
    expect(wrapper.getComponent(DocumentInspector).props("referencePage")).toEqual(fromReference.page);
    await wrapper.get('[data-testid="file-location-return"]').trigger("click");
    expect(wrapper.emitted("intent")!.at(-1)![0]).toMatchObject({ query: { folder: "A", logic: "or" } });
    store.setEntries([other()]);
    await flushPromises();
    expect(wrapper.emitted("locateSourceFile")).toHaveLength(1);
    expect(store.primaryEntry).toBeNull();
    wrapper.unmount();
  });

  it("retires a pending return when the workspace changes before the list arrives", async () => {
    const store = useDocumentWorkspaceStore();
    const wrapper = resumeFiles();
    await wrapper.setProps({ workspaceScope: "scope:2" });
    store.setEntries([source("another-workspace")]);
    await flushPromises();
    expect(store.primaryEntry).toBeNull();
    expect(wrapper.emitted("locateSourceFile")).toBeUndefined();
    expect(wrapper.getComponent(DocumentInspector).props("referencePage")).toBeNull();
    wrapper.unmount();
  });

  const materialReferences = () => Array.from({ length: 24 }, (_, i) => ({
    link: { contractVersion: "1.0", linkId: "link-" + (i + 1), documentId: "source",
      tableId: "t", recordId: "r" + (i + 1), role: "reference", order: i },
    recordAvailable: true, revision: "rev-" + i,
  }));

  it.each(["交接区/甲  组", "", undefined])("never retries into an implicit material destination (%s)", async destination => {
    const store = useDocumentWorkspaceStore();
    const wrapper = mount(FileWorkspaceView, { props: { workspaceScope: "scope:1" } });
    try {
      wrapper.getComponent(DocumentInspector).vm.$emit("locateMaterial", "source", "original");
      await flushPromises();
      store.setEntries([source("new")]);
      store.selectAt(0);
      await wrapper.setProps({ confirmedDocumentId: "source", sourceRevisionId: "original" });
      expect(wrapper.find(".destination-folder").exists()).toBe(false);
      store.setOperationFailed("仅导入 1 项", "DOCUMENT_FOLDER_IMPORT_FAILED", false, destination);
      await flushPromises();
      const alert = wrapper.get(".file-error");
      expect(alert.text()).toContain("仅导入 1 项");
      const imports = () => wrapper.emitted("intent")?.map(args => args[0]).filter(
        req => (req as { type: string }).type === "document.importRequested") ?? [];
      if (destination === undefined) {
        expect(alert.find("button").exists()).toBe(false);
        expect(imports()).toHaveLength(0);
      } else {
        await alert.get("button").trigger("click");
        expect.soft(imports()).toMatchObject([{ mode: "folder", ...(destination ? { folder: destination } : {}) }]);
        expect(alert.text()).toContain(destination || "工作区根目录");
      }
    } finally {
      wrapper.unmount();
    }
  });

  it("preserves a manually opened material page only through renewal of the same target", async () => {
    const store = useDocumentWorkspaceStore();
    const items = materialReferences();
    const first = { items: items.slice(0, 20), total: 24 };
    vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ items: items.slice(20), total: 24 }).mockResolvedValue(first);
    const wrapper = mount(FileWorkspaceView, { props: { workspaceScope: "scope:1" } });
    try {
      wrapper.getComponent(DocumentInspector).vm.$emit("locateMaterial", "source", "original");
      await flushPromises();
      store.setEntries([source("initial")]);
      store.selectAt(0);
      await wrapper.setProps({ confirmedDocumentId: "source", sourceRevisionId: "original" });
      const toggle = () => wrapper.get('[data-testid="document-references-toggle"]').trigger("click");
      const range = () => wrapper.get('[data-testid="document-references-count"]').text();
      await toggle();
      await flushPromises();
      await wrapper.get('[data-testid="document-references-next"]').trigger("click");
      await flushPromises();
      expect(range()).toContain("21–24");
      store.renewingGrants = true;
      store.beginLoad();
      await flushPromises();
      expect(wrapper.find('[data-testid="document-references"]').exists()).toBe(false);
      store.setPage([source("replacement")], null, 2, false, true);
      await flushPromises();
      expect(range()).toContain("21–24");
      expect(wrapper.find('[aria-current="true"]').exists()).toBe(false);
      await toggle();
      await toggle();
      await flushPromises();
      expect(range()).toContain("1–20");
    } finally { wrapper.unmount(); }
  });

  it.each(["success", "retry", "automatic"])("keeps the pending material page through renewal without replay after manual paging (%s)", async mode => {
    const store = useDocumentWorkspaceStore();
    const location = { material: true, revisionId: "original" };
    const items = materialReferences();
    let confirm!: () => void;
    const held = new Promise<void>(resolve => { confirm = resolve; });
    const request = vi.spyOn(useHostBridge(), "request")
      .mockImplementationOnce(async () => { await held; return { items: items.slice(20), total: items.length }; })
      .mockResolvedValue({ items: items.slice(0, 20), total: items.length });
    const wrapper = mount(FileWorkspaceView, { props: {
      workspaceScope: "scope:1", resume: { ...fromReference, location },
    } });
    const bind = (handle: string) => store.setPage([source(handle)], null, 1, false, true);
    const marker = '[data-link-id="link-23"][aria-current="true"]';
    try {
      bind("initial");
      store.selectAt(0);
      await wrapper.setProps({ confirmedDocumentId: "source", sourceRevisionId: "original" });
      await flushPromises();
      expect(request).toHaveBeenCalledWith("recordDocumentLink.listByDocument",
        { documentId: "source", offset: 20, limit: 20, versionScope: "all" });
      store.renewingGrants = true;
      store.beginLoad();
      await flushPromises();
      confirm();
      await flushPromises();
      expect(wrapper.find('[data-testid="document-references"]').exists()).toBe(false);
      expect(wrapper.find(".inspector-heading").exists()).toBe(false);
      if (mode !== "success") {
        store.setFailed("renewal failed");
        await flushPromises();
        expect(wrapper.get('[data-testid="material-retry"]').isVisible()).toBe(true);
        expect(wrapper.find('[data-testid="document-references"]').exists()).toBe(false);
        if (mode === "retry") {
          await wrapper.get('[data-testid="material-retry"]').trigger("click");
          expect(wrapper.emitted("refreshDocuments")).toHaveLength(1);
          expect(wrapper.emitted("locateMaterial")).toBeUndefined();
        }
        store.beginLoad();
        await flushPromises();
      }
      bind("new");
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(1);
      expect(wrapper.findAll('[data-testid="document-reference"][aria-current="true"]')
        .map(row => row.attributes("data-link-id"))).toEqual(["link-23"]);
      await wrapper.get('[data-testid="document-references-prev"]').trigger("click");
      await flushPromises();
      store.renewingGrants = true;
      store.beginLoad();
      await flushPromises();
      bind("again");
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(2);
      expect(wrapper.get('[data-testid="document-references-count"]').text()).toContain("1–20");
      expect(wrapper.find(marker).exists()).toBe(false);
    } finally { wrapper.unmount(); }
  });

  it("requires an explicit material retry after a failed lookup of the file already in preview", async () => {
    const store = useDocumentWorkspaceStore();
    const wrapper = mount(FileWorkspaceView, { props: { workspaceScope: "scope:1" } });
    const listed = (handle: string) => ({ ...source(handle), effectiveRevisionId: "live" });
    try {
      store.setEntries([listed("old")]);
      store.selectAt(0);
      useWorkspaceProtectionStore().setFileTree({
        documentId: "source", effectiveRevisionId: "live",
        revisions: [fileRevision("source", "original"),
          fileRevision("source", "live", { revisionOrdinal: 2, formalVersion: 2 })],
      });
      await flushPromises();
      wrapper.getComponent(DocumentInspector).vm.$emit("locateMaterial", "source", "original");
      await flushPromises();
      store.setFailed("offline");
      await flushPromises();
      store.beginLoad();
      store.setPage([listed("refreshed")], null, 2, false, true);
      await flushPromises();
      expect.soft(wrapper.find('[data-testid="material-summary"]').exists()).toBe(false);
      expect.soft(wrapper.find('[data-testid="document-references-toggle"]').exists()).toBe(false);
      await wrapper.get('[data-testid="material-retry"]').trigger("click");
      store.setEntries([listed("confirmed")]);
      store.selectAt(0);
      // A matching document alone does not authorize another source revision.
      await wrapper.setProps({ confirmedDocumentId: "source", sourceRevisionId: "live" });
      expect(wrapper.find('[data-testid="material-summary"]').exists()).toBe(false);
      await wrapper.setProps({ sourceRevisionId: "original" });
      expect(wrapper.get('[data-testid="material-summary"]').text()).toContain("V1");
      wrapper.getComponent(DocumentInspector).vm.$emit("locateRecord", "t", "r23", fromReference.page);
      expect(wrapper.emitted("locateRecord")).toEqual([["t", "r23", expect.objectContaining({
        location: { material: true, revisionId: "original" },
      })]]);
    } finally { wrapper.unmount(); }
  });

  it("returns from a cross-folder material lookup to the original import destination and filters", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
    setWorkspaceV2UiPort({ request: vi.fn().mockResolvedValue({ folders: ["A", "B"] }) });
    const store = useDocumentWorkspaceStore();
    store.setQuery("draft");
    const wrapper = mount(FileWorkspaceView, { props: { workspaceScope: "a:1" } });
    await flushPromises();
    wrapper.findAllComponents(NSelect).find(item => item.classes().includes("destination-folder"))!.vm.$emit("update:value", "A");
    await flushPromises();
    const original = wrapper.emitted("intent")!.at(-1)![0];
    expect(original).toMatchObject({ query: { folder: "A", filters: [{ value: "draft" }] } });
    store.setEntries([entry({ entryHandle: "source", documentId: "source", displayName: "signed.pdf", relativePath: "A/signed.pdf" })]);
    store.selectAt(0);
    await flushPromises();
    wrapper.getComponent(DocumentInspector).vm.$emit("locateMaterial", "target", "revision");
    await flushPromises();
    expect(wrapper.getComponent(DocumentInspector).props("entry")).toBeNull();
    expect(wrapper.find(".history-panel").exists()).toBe(false);
    store.setFailed("timeout");
    await flushPromises();
    expect(wrapper.find(".inspector-heading").exists()).toBe(false);
    expect(wrapper.get('[role="alert"]').text()).toContain("timeout");
    await wrapper.get('[data-testid="material-retry"]').trigger("click");
    expect(wrapper.emitted("locateMaterial")).toEqual([["target", "revision"], ["target", "revision"]]);
    store.setEntries([entry({ entryHandle: "result", documentId: "target", capabilities: ["history"],
      effectiveRevisionId: "live", displayName: "signed.pdf", relativePath: "B/signed.pdf" })]);
    store.selectAt(0);
    await wrapper.setProps({ confirmedDocumentId: "target", sourceRevisionId: "revision" });
    await flushPromises();
    expect(wrapper.get('[data-testid="material-location"]').text()).toContain("B/signed.pdf");
    expect(wrapper.find('[data-testid="material-summary"]').exists()).toBe(false);
    useWorkspaceProtectionStore().setFileTree({
      documentId: "target", effectiveRevisionId: "live",
      revisions: [
        fileRevision("target", "revision", { formalVersion: 2, size: 2048 }),
        fileRevision("target", "live", { formalVersion: 3, revisionOrdinal: 2, size: 8192 }),
      ],
    });
    await flushPromises();
    const summary = wrapper.get('[data-testid="material-summary"]');
    expect(summary.text()).toContain("V2");
    expect(summary.text()).toContain("2.0 KB");
    expect(summary.text()).not.toContain("V3");
    expect(summary.text()).not.toContain("正在定位");
    expect(wrapper.find('[data-testid="document-import"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="document-row-result"]').exists()).toBe(false);
    expect(wrapper.find(".inspector-tabs").exists()).toBe(false);
    expect(wrapper.find(".preview-stage").exists()).toBe(false);
    expect(wrapper.find(".history-panel").exists()).toBe(true);
    const transfer = vi.spyOn(useHostBridge(), "request").mockResolvedValue({ count: 1 });
    for (const key of ["c", "x", "v"]) await wrapper.trigger("keydown", { ctrlKey: true, key });
    expect(transfer.mock.calls.some(([method]) => method === "document.transferRequested")).toBe(false);
    await wrapper.get('[data-testid="material-return"]').trigger("click");
    expect(wrapper.emitted("intent")!.at(-1)![0]).toEqual(original);
    store.setEntries([]);
    await flushPromises();
    await wrapper.get('[data-testid="document-import"]').trigger("click");
    expect(wrapper.emitted("intent")!.at(-1)![0]).toMatchObject({ type: "document.importRequested", folder: "A" });
    wrapper.unmount();
  });

  it("allows provisional material edits but blocks read-only and switching sessions", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    session.sessionState = "openedProvisional";
    session.provisional = true;
    const wrapper = mount(FileWorkspaceView, { props: { workspaceScope: "mirror:1" } });
    const readOnly = () => wrapper.getComponent(DocumentInspector).props("readOnly");
    await flushPromises();
    expect(readOnly()).toBe(false);
    session.sessionState = "switching";
    await flushPromises();
    expect(readOnly()).toBe(true);
    session.sessionState = "openedReadOnly";
    session.provisional = false;
    await flushPromises();
    expect(readOnly()).toBe(true);
    wrapper.unmount();
  });

  it.each([
    ["DOCUMENT_EXPORT_DUPLICATE", "分开导出"],
    ["DOCUMENT_EXPORT_OCCUPIED", "其他文件夹"],
    ["DOCUMENT_EXPORT_CONFLICT", "工作区以外"],
    ["DOCUMENT_EXPORT_INTERRUPTED", "核对目标"],
    ["DOCUMENT_ACTION_FAILED", "核对目标"],
    ["DOCUMENT_HANDLE_INVALID", "重新选择文件"],
    ["DOCUMENT_HANDLE_EXPIRED", "刷新列表后重新选择文件"],
  ])("explains a failed file export without losing the original selection (%s)", async (code, advice) => {
    const transfer = vi.spyOn(useHostBridge(), "request")
      .mockRejectedValueOnce(Object.assign(Error("private-path"), { code }))
      .mockResolvedValueOnce({ count: 2 });
    const store = useDocumentWorkspaceStore();
    store.setEntries(["a", "b"].map(id => entry({
      documentId: id, entryHandle: id, displayName: id + ".txt", capabilities: ["dragOut"],
    })));
    const wrapper = mount(FileWorkspaceView);
    try {
      store.selectAllVisible();
      await flushPromises();
      const button = wrapper.get(".file-selection-actions").findAll("button").find(b => b.text() === "导出到…")!;
      await button.trigger("click");
      await flushPromises();
      expect(wrapper.text()).toContain(advice);
      expect(wrapper.text()).not.toContain("private-path");
      expect(wrapper.text()).not.toContain("请刷新后重试");
      expect(store.selectedHandles).toEqual(["a", "b"]);
      await button.trigger("click");
      await flushPromises();
      expect(transfer.mock.calls.map(([, payload]) => payload)).toEqual([
        { action: "export", handles: ["a", "b"], folder: "" },
        { action: "export", handles: ["a", "b"], folder: "" },
      ]);
      expect(wrapper.text()).not.toContain(advice);
      expect(wrapper.text()).toContain("已导出 2 个文件");
    } finally { wrapper.unmount(); }
  });

  it("asks to check the destination on an incomplete export receipt", async () => {
    const { wrapper, transfer, store, button } = await largeFileSelection();
    try {
      store.selectAt(0);
      store.selectAt(1, { toggle: true });
      await flushPromises();
      transfer.mockResolvedValueOnce({ action: "export", count: 1 });
      await button("导出到…").trigger("click");
      await flushPromises();
      expect(wrapper.text()).toContain("核对目标文件夹");
      expect(wrapper.text()).not.toContain("已导出");
      expect(store.selectedHandles).toEqual(["h0", "h1"]);
    } finally { wrapper.unmount(); }
  });

  it.each([
    ["导出到…", "success", "已导出 2 个文件"],
    ["导出到…", "interrupted", "核对目标文件夹"],
    ["导出到…", "canceled", ""],
    ["按原目录导出…", "success", "已按原目录导出 2 个文件"],
    ["按原目录导出…", "interrupted", "核对目标文件夹"],
    ["按原目录导出…", "canceled", ""],
  ])("keeps a pending %s across file view remounts until %s", async (label, result, hint) => {
    const { wrapper, store, button, transfer } = await largeFileSelection();
    let finish!: () => void;
    transfer.mockReturnValueOnce(new Promise<{ count: number }>((resolve, reject) => {
      finish = () => result === "interrupted"
        ? reject(Object.assign(Error("private-path"), { code: "DOCUMENT_EXPORT_INTERRUPTED" }))
        : resolve({ count: result === "success" ? 2 : 0 });
    }));
    store.selectAt(0);
    store.selectAt(1, { toggle: true });
    await flushPromises();
    await button(label).trigger("click");
    wrapper.unmount();
    const second = mount(FileWorkspaceView, { global: { stubs: { DocumentList: true } } });
    try {
      store.selectAt(2);
      await flushPromises();
      const buttons = second.get(".file-selection-actions").findAll("button");
      const again = buttons.find(b => b.text() === "导出到…")!;
      const folders = buttons.find(b => b.text() === "按原目录导出…")!;
      expect(again.attributes("disabled")).toBeDefined();
      expect(folders.attributes("disabled")).toBeDefined();
      expect(second.text()).toContain("正在导出 2 个文件");
      await again.trigger("click");
      await folders.trigger("click");
      expect(transfer).toHaveBeenCalledTimes(1);
      finish();
      await flushPromises();
      expect(again.attributes("disabled")).toBeUndefined();
      expect(folders.attributes("disabled")).toBeUndefined();
      expect(second.text()).not.toContain("正在导出");
      expect(second.text()).not.toContain("private-path");
      if (hint) expect(second.text()).toContain(hint);
      else expect(second.text()).not.toMatch(/导出中断|已导出|已按原目录导出/);
    } finally { second.unmount(); }
  });

  it.each(["导出到…", "按原目录导出…"])("holds %s across a workspace import even with an open menu", async label => {
    const { wrapper, store, items, button, transfer } = await largeFileSelection();
    const protection = useWorkspaceProtectionStore();
    try {
      store.selectAt(0);
      wrapper.getComponent({ name: "DocumentList" }).vm.$emit("context", items[0], { x: 20, y: 20 });
      await flushPromises();
      const menu = wrapper.getComponent(DocumentContextMenu);
      const importing = protection.beginOperation("snapshot.import")!;
      await flushPromises();
      expect(button(label).attributes("disabled")).toBeDefined();
      expect(wrapper.text()).toContain("工作区操作完成后可以导出");
      await contextMenuItem("导出到…").trigger("click");
      await flushPromises();
      expect(menu.emitted("action")).toBeUndefined();
      menu.vm.$emit("action", "export", items[0]);
      await button(label).trigger("click");
      await flushPromises();
      expect(transfer).not.toHaveBeenCalled();

      protection.finishOperation(importing, "failed");
      const inspecting = protection.beginOperation("snapshot.inspectPackage")!;
      await flushPromises();
      expect(button(label).attributes("disabled")).toBeUndefined();
      await button(label).trigger("click");
      await flushPromises();
      expect(transfer).toHaveBeenCalledTimes(1);
      expect(transfer).toHaveBeenCalledWith("document.transferRequested", {
        action: label === "导出到…" ? "export" : "exportFolders", handles: ["h0"],
        ...(label === "导出到…" ? { folder: "" } : {}),
      });
      protection.finishOperation(inspecting);
    } finally { wrapper.unmount(); }
  });

  it("keeps a new session's export busy when a retired request fails", async () => {
    const { wrapper, store, button, transfer } = await largeFileSelection();
    let reject!: (e: Error) => void;
    let finish!: (v: { count: number }) => void;
    transfer.mockReturnValueOnce(new Promise<never>((_, fail) => { reject = fail; }))
      .mockReturnValueOnce(new Promise<{ count: number }>(ok => { finish = ok; }));
    try {
      store.selectAt(0);
      await flushPromises();
      await button("导出到…").trigger("click");
      useWorkspaceSessionStore().sessionEpoch++;
      store.selectAt(1);
      store.selectAt(2, { toggle: true });
      await flushPromises();
      await button("导出到…").trigger("click");
      reject(Object.assign(Error("retired"), { code: "DOCUMENT_EXPORT_INTERRUPTED" }));
      await flushPromises();
      expect(button("导出到…").attributes("disabled")).toBeDefined();
      expect(wrapper.text()).toContain("正在导出 2 个文件");
      expect(wrapper.text()).not.toContain("核对目标文件夹");
      finish({ count: 2 });
      await flushPromises();
      expect(wrapper.text()).toContain("已导出 2 个文件");
    } finally { wrapper.unmount(); }
  });

  it.each(["same", "reopened"])("delivers export feedback only to its owning session while away (%s)", async mode => {
    const { wrapper, store, button, transfer } = await largeFileSelection();
    let interrupt!: () => void;
    transfer.mockReturnValueOnce(new Promise<never>((_, reject) => {
      interrupt = () => reject(Object.assign(Error("private-path"), { code: "DOCUMENT_EXPORT_INTERRUPTED" }));
    }));
    store.selectAt(0);
    await flushPromises();
    await button("导出到…").trigger("click");
    wrapper.unmount();
    if (mode === "reopened") useWorkspaceSessionStore().sessionEpoch++;
    interrupt();
    await flushPromises();
    const second = mount(FileWorkspaceView, { global: { stubs: { DocumentList: true } } });
    try {
      await flushPromises();
      expect(second.text().includes("核对目标文件夹")).toBe(mode === "same");
      expect(second.text()).not.toContain("private-path");
    } finally { second.unmount(); }
  });

  it("clears canceled export feedback and ignores replies from the previous workspace", async () => {
    const { wrapper, transfer, store, button } = await largeFileSelection();
    try {
      store.selectAt(0);
      await flushPromises();
      const submit = () => button("导出到…").trigger("click");
      await submit();
      await flushPromises();
      expect(wrapper.text()).toContain("已导出 1 个文件");
      transfer.mockResolvedValueOnce({ count: 0 });
      await submit();
      await flushPromises();
      expect(wrapper.text()).not.toContain("已导出");
      expect(store.selectedHandles).toEqual(["h0"]);

      let reject!: (error: Error) => void;
      transfer.mockReturnValueOnce(new Promise<never>((_, fail) => { reject = fail; }));
      await submit();
      expect(transfer).toHaveBeenCalledTimes(3);
      useWorkspaceSessionStore().sessionEpoch++;
      reject(Object.assign(Error("private-path"), { code: "DOCUMENT_EXPORT_INTERRUPTED" }));
      await flushPromises();
      expect(wrapper.text()).not.toContain("导出中断");
      expect(wrapper.text()).not.toContain("private-path");
    } finally { wrapper.unmount(); }
  });

  it("shows a recoverable transfer message for malformed counts and private host errors", async () => {
    const clipboard = vi.spyOn(useHostBridge(), "request")
      .mockResolvedValueOnce({ count: -1 })
      .mockRejectedValueOnce(new Error("internal failure in private-path.txt"))
      .mockResolvedValueOnce({ count: 1 });
    const wrapper = mount(FileWorkspaceView);
    try {
      for (const attempt of [1, 2]) {
        await wrapper.trigger("keydown", { ctrlKey: true, key: "v" });
        await flushPromises();
        expect(clipboard).toHaveBeenCalledTimes(attempt);
        expect(wrapper.text()).toContain("文件操作未完成");
        expect(wrapper.text()).not.toContain("private-path");
      }
      await wrapper.trigger("keydown", { ctrlKey: true, key: "v" });
      await flushPromises();
      expect(wrapper.text()).toContain("已粘贴 1 个文件");
      expect(wrapper.text()).not.toContain("文件操作未完成");
    } finally {
      wrapper.unmount();
    }
  });

  function renameFixture() {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
    session.writable = true;
    const request = vi.fn().mockResolvedValueOnce({ folders: ["资料"] }).mockResolvedValue({ count: 1 });
    setWorkspaceV2UiPort({ request });
    const source = entry({ documentId: "22222222-2222-4222-8222-222222222222", entryHandle: "source",
      displayName: "扫描件.txt", relativePath: "资料/扫描件.txt", capabilities: ["unlink"],
      effectiveRevisionId: "33333333-3333-4333-8333-333333333333" });
    const other = entry({ ...source, documentId: "44444444-4444-4444-8444-444444444444",
      entryHandle: "other", relativePath: "归档/扫描件.txt" });
    const store = useDocumentWorkspaceStore();
    store.setEntries([other, source]);
    const wrapper = mount(FileWorkspaceView);
    // Complete the list request emitted on mount before using its grants.
    store.setEntries([other, source]);
    const row = wrapper.get('[data-testid="document-row-source"]');
    const dialog = new DOMWrapper(document.body);
    const input = () => dialog.get('[data-testid="document-rename-input"] input');
    return { session, request, store, source, other, wrapper, row, dialog, input };
  }

  it("renames the right-clicked file and keeps the name editable on a collision", async () => {
    const { request, source, store, wrapper, row, dialog, input } = renameFixture();
    try {
      request.mockRejectedValueOnce(Object.assign(Error("private-path"), { code: "filehistory.path_conflict" }));
      await wrapper.get('[data-testid="document-row-other"]').trigger("click");
      await row.trigger("contextmenu", { clientX: 20, clientY: 30 });
      await flushPromises();
      await contextMenu().get('[data-testid="document-rename"]').trigger("click");
      await flushPromises();
      expect(dialog.get('[data-testid="document-rename-path"]').text()).toBe(source.relativePath);
      expect(store.primaryEntry?.documentId).toBe(source.documentId);
      await input().setValue("协议");
      await input().trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(dialog.text()).toContain("同名");
      expect(dialog.text()).not.toContain("private-path");
      await input().setValue("协议.签字");
      await input().trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(request).toHaveBeenLastCalledWith({
        method: "fileHistory.rename", params: { renameTo: "协议.签字.txt", entry: {
          documentId: source.documentId, expectedPath: source.relativePath, expectedRevisionId: source.effectiveRevisionId,
        } },
      });
      expect(wrapper.text()).toContain("已重命名为「协议.签字.txt」");
      expect(dialog.find('[data-testid="document-rename-dialog"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it("offers F2 only on one writable selected row and rejects a stale rename", async () => {
    const { request, session, store, source, other, row, wrapper, input, dialog } = renameFixture();
    const press = async () => {
      await row.trigger("keydown", { key: "F2" });
      await flushPromises();
    };
    try {
      await row.trigger("click");
      session.writable = false;
      await press();
      expect(dialog.find('[data-testid="document-rename-dialog"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("工作区只读，无法重命名文件");
      expect(request.mock.calls.some(([action]) => action.method === "fileHistory.rename")).toBe(false);
      session.writable = true;
      store.selectAllVisible();
      await press();
      expect(dialog.find('[data-testid="document-rename-dialog"]').exists()).toBe(false);
      await row.trigger("click");
      await press();
      await input().setValue("确认单");
      store.setPage([other, { ...source, entryHandle: "renewed", relativePath: "已移出/扫描件.txt" }], null, 1, false, true);
      await input().trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(request.mock.calls.some(([action]) => action.method === "fileHistory.rename")).toBe(false);
      expect(dialog.text()).toContain("重新选择");
    } finally {
      wrapper.unmount();
    }
  });

  it("retires a rename on session change without submitting twice or showing the previous result", async () => {
    const { request, session, row, wrapper, input, dialog } = renameFixture();
    try {
      let finish!: (result: { count: number }) => void;
      request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValue({ folders: [] });
      await row.trigger("click");
      await row.trigger("keydown", { key: "F2" });
      await flushPromises();
      await input().setValue("合同");
      await input().trigger("keydown", { key: "Enter" });
      await input().trigger("keydown", { key: "Enter" });
      expect(request.mock.calls.filter(([action]) => action.method === "fileHistory.rename")).toHaveLength(1);
      session.sessionEpoch++;
      finish({ count: 1 });
      await flushPromises();
      expect(dialog.find('[data-testid="document-rename-dialog"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("合同.txt");
    } finally {
      wrapper.unmount();
    }
  });

  it("keeps folder feedback next to the name and navigates after a corrected retry", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
    session.writable = true;
    const request = vi.fn().mockResolvedValueOnce({ folders: ["资料"] })
      .mockResolvedValueOnce({ previewId: "p1", missingParent: false, targets: [{ name: "报告", state: "occupied" }] })
      .mockResolvedValueOnce({ previewId: "p2", missingParent: false, targets: [{ name: "报告 2", state: "available" }] })
      .mockResolvedValueOnce({ count: 1 });
    setWorkspaceV2UiPort({ request });
    const wrapper = mount(FileWorkspaceView);
    try {
      await flushPromises();
      const folders = wrapper.findAllComponents(NSelect).find(item => item.classes().includes("destination-folder"))!;
      folders.vm.$emit("update:value", "资料");
      await wrapper.findAll("button").find(button => button.text() === "新建文件夹")!.trigger("click");
      await flushPromises();
      const dialog = new DOMWrapper(document.body);
      const input = dialog.get('input[placeholder="文件夹名称"]');
      await input.setValue("..");
      await input.trigger("keydown", { key: "Enter" });
      expect(request).toHaveBeenCalledTimes(1);
      expect(input.attributes("aria-invalid")).toBe("true");
      expect(dialog.get('[role="alert"]').text()).toContain("文件夹名称");

      await input.setValue("报告");
      await input.trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(dialog.get('[role="alert"]').text()).toContain("换个名称");
      expect(dialog.text()).not.toContain("所选文件");
      expect(folders.props("value")).toBe("资料");
      await input.setValue("  报告 2  ");
      expect(dialog.find('[role="alert"]').exists()).toBe(false);
      await input.trigger("keydown", { key: "Enter" });
      await flushPromises();
      expect(request.mock.calls.at(-1)?.[0]).toEqual({
        method: "fileHistory.createFolders", params: { folder: "资料", names: ["报告 2"], previewId: "p2" },
      });
      expect(folders.props("value")).toBe("资料/报告 2");
      expect(wrapper.text()).toContain("已创建文件夹");
      expect(wrapper.emitted("intent")?.at(-1)).toEqual([expect.objectContaining({
        query: expect.objectContaining({ folder: "资料/报告 2", cursor: null }),
      })]);
    } finally {
      wrapper.unmount();
    }
  });

  it("does not carry a late folder creation into another workspace", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
    session.writable = true;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const request = vi.fn().mockResolvedValueOnce({ folders: [] })
      .mockResolvedValueOnce({ previewId: "old", missingParent: false, targets: [{ name: "prior", state: "available" }] })
      .mockReturnValueOnce(pending).mockResolvedValue({ folders: ["current"] });
    setWorkspaceV2UiPort({ request });
    const wrapper = mount(FileWorkspaceView);
    try {
      await flushPromises();
      await wrapper.findAll("button").find(button => button.text() === "新建文件夹")!.trigger("click");
      await flushPromises();
      const modal = new DOMWrapper(document.body);
      await modal.get('input[placeholder="文件夹名称"]').setValue("prior");
      await modal.findAll("button").find(button => button.text() === "新建文件夹")!.trigger("click");
      await flushPromises();
      expect(request.mock.calls.at(-1)?.[0]).toEqual({
        method: "fileHistory.createFolders", params: { folder: "", names: ["prior"], previewId: "old" },
      });
      session.activeWorkspaceId = "22222222-2222-4222-8222-222222222222";
      await flushPromises();
      finish();
      await flushPromises();
      const folders = wrapper.findAllComponents(NSelect).find(select => select.classes().includes("destination-folder"))!;
      expect(folders.props("value")).toBe("/");
      expect(folders.props("options")).not.toContainEqual({ label: "prior", value: "prior" });
      expect(wrapper.text()).not.toContain("已创建文件夹");
    } finally {
      wrapper.unmount();
    }
  });

  it("keeps the last valid folders after a malformed refresh", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
    const request = vi.fn().mockResolvedValueOnce({ folders: ["reports"] }).mockResolvedValueOnce({});
    setWorkspaceV2UiPort({ request });
    const wrapper = mount(FileWorkspaceView);
    await flushPromises();
    await wrapper.get('[data-testid="document-refresh"]').trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("无法读取目录列表");
    const options = wrapper.findAllComponents(NSelect).find(select => select.classes().includes("destination-folder"))!.props("options");
    expect(options).toContainEqual({ label: "reports", value: "reports" });
    wrapper.unmount();
  });

  it.each([true, false])("pastes the current clipboard after a cut (still owned: %s)", async (stillOwned) => {
    const clipboard = vi.spyOn(useHostBridge(), "request")
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: stillOwned ? 1 : 0 })
      .mockResolvedValue({ count: 1 });
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
    session.writable = true;
    const request = vi.fn().mockResolvedValueOnce({ folders: ["target"] })
      .mockRejectedValueOnce(Object.assign(Error("conflict"), { code: "filehistory.path_conflict" }))
      .mockResolvedValueOnce({ count: 1 });
    setWorkspaceV2UiPort({ request });
    const selected = entry({ documentId: session.activeWorkspaceId, entryHandle: "source",
      displayName: "report.txt", relativePath: "reports/report.txt", capabilities: ["unlink"],
      effectiveRevisionId: "22222222-2222-4222-8222-222222222222" });
    const store = useDocumentWorkspaceStore();
    store.setEntries([selected]);
    const wrapper = mount(FileWorkspaceView);
    await flushPromises();
    await wrapper.get('[data-testid="document-row-source"]').trigger("click");
    await wrapper.trigger("keydown", { ctrlKey: true, key: "x" });
    expect(request).toHaveBeenCalledTimes(1);
    wrapper.findAllComponents(NSelect).find(select => select.classes().includes("destination-folder"))!.vm.$emit("update:value", "target");
    await flushPromises();
    expect(wrapper.emitted("intent")?.at(-1)).toEqual([expect.objectContaining({
      query: expect.objectContaining({ folder: "target", cursor: null }),
    })]);
    await wrapper.trigger("keydown", { ctrlKey: true, key: "v" });
    await flushPromises();
    if (!stillOwned) {
      expect(clipboard.mock.calls.at(-1)).toEqual(["document.transferRequested", { action: "paste", handles: [], folder: "target" }]);
      expect(request.mock.calls.some(([message]) => message.method === "fileHistory.organize")).toBe(false);
      wrapper.unmount();
      return;
    }
    expect(wrapper.text()).toContain("所选文件仍在原处");
    await wrapper.trigger("keydown", { ctrlKey: true, key: "v" });
    await flushPromises();
    const move = { method: "fileHistory.organize", params: { folder: "target", entries: [{
      documentId: selected.documentId, expectedPath: selected.relativePath, expectedRevisionId: selected.effectiveRevisionId,
    }] } };
    expect(request.mock.calls.slice(-2)).toEqual([[move], [move]]);
    wrapper.unmount();
  });

  async function cutBatch(paths = ["东/说明.TXT", "西/说明.txt", "北/报告.txt"], destination = "归档") {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
    session.writable = true;
    const files = paths.map((relativePath, n) => entry({
      documentId: "id-" + n, entryHandle: "file-" + n, effectiveRevisionId: "rev-" + n,
      displayName: relativePath.split("/")[1]!, relativePath, capabilities: ["unlink"],
    }));
    const clipboard = vi.spyOn(useHostBridge(), "request")
      .mockResolvedValueOnce({ count: 3 }).mockResolvedValue({ count: 1 });
    const request = vi.fn().mockImplementation(async ({ method, params }) => {
      if (method === "fileHistory.folders") return { folders: [destination] };
      if (method === "fileHistory.previewMoves") {
        const targets = files.map(({ documentId }, i) => ({
          documentId, duplicate: i < 2 && !params.entries[1].targetName,
          occupied: i === 2 && !params.entries[2].targetName,
        }));
        return { targets: targets.reverse() };
      }
      if (method === "fileHistory.organize") return { count: 3 };
      throw Error(method);
    });
    setWorkspaceV2UiPort({ request });
    const store = useDocumentWorkspaceStore();
    store.setEntries(files);
    // The transition stub wraps the card. Use the production DOM so the
    // modal's focus trap can recognize its actual descendants.
    const wrapper = mount(FileWorkspaceView, {
      attachTo: document.body, global: { stubs: { transition: false } },
    });
    await flushPromises();
    store.selectAt(0);
    store.selectAt(2, { range: true });
    const shortcut = (key: string) => wrapper.trigger("keydown", { key, ctrlKey: true });
    await shortcut("x");
    await flushPromises();
    wrapper.findAllComponents(NSelect).find(s => s.classes().includes("destination-folder"))!.vm.$emit("update:value", destination);
    await flushPromises();
    // The source rows are gone. A later selection must not join the batch.
    store.setEntries([entry({ documentId: "other", entryHandle: "another", displayName: "说明.txt" })]);
    store.selectAt(0);
    await flushPromises();
    const dialog = () => {
      const root = document.querySelector('[data-testid="file-move-dialog"]');
      if (!root) throw Error("missing move review");
      return new DOMWrapper(root);
    };
    const moves = () => request.mock.calls.filter(([message]) => message.method === "fileHistory.organize");
    const submit = () => new DOMWrapper(document.querySelector<HTMLButtonElement>('[data-testid="file-move-submit"]')!);
    const correct = async () => {
      await dialog().get('[data-document-id="id-1"] input').setValue("西岸说明");
      await dialog().get('[data-document-id="id-2"] input').setValue("入库报告");
      await vi.waitFor(() => expect(submit().element.disabled).toBe(false));
    };
    return { wrapper, session, clipboard, shortcut, request, dialog, moves, submit, correct };
  }

  it("prefixes colliding names with their own source folders without taking a new cut", async () => {
    const { wrapper, shortcut, dialog, submit, moves } = await cutBatch();
    try {
      await shortcut("v");
      await flushPromises();
      await dialog().get('[data-testid="batch-folder"]').trigger("click");
      await vi.waitFor(() => expect(submit().element.disabled).toBe(false));
      expect(moves()).toHaveLength(0);
      await submit().trigger("click");
      await flushPromises();
      expect(moves()).toHaveLength(1);
      expect(moves()[0]?.[0].params.entries.map((item: { targetName: string }) => item.targetName))
        .toEqual(["东-说明.TXT", "西-说明.txt", "北-报告.txt"]);
    } finally { wrapper.unmount(); }
  });

  it("fixes in-batch collisions and existing names in the original cut, then confirms once", async () => {
    const { wrapper, shortcut, dialog, moves, submit, correct } = await cutBatch();
    try {
      await shortcut("v");
      await flushPromises();
      expect(moves()).toHaveLength(0);
      const first = dialog().get<HTMLInputElement>("input").element;
      expect(document.activeElement).toBe(first);
      expect([first.selectionStart, first.selectionEnd]).toEqual([0, first.value.length]);
      expect(dialog().text()).toContain("归档");
      expect(dialog().get('[data-document-id="id-0"]').text()).toContain("东/说明.TXT");
      expect(dialog().get('[data-document-id="id-1"]').text()).toContain("同批重名");
      expect(dialog().get('[data-document-id="id-2"]').text()).toContain("目标已有同名文件或文件夹");
      expect(dialog().get('[data-document-id="id-2"]').text()).toContain("归档/报告.txt");
      expect(submit().element.disabled).toBe(true);
      await dialog().get('[data-document-id="id-1"] input').setValue("../西岸");
      expect(dialog().get('[data-document-id="id-1"] input').attributes("aria-invalid")).toBe("true");
      await correct();
      submit().element.click();
      submit().element.click();
      await flushPromises();
      expect(moves()).toEqual([[{ method: "fileHistory.organize", params: { folder: "归档", entries: [
        { documentId: "id-0", expectedRevisionId: "rev-0", expectedPath: "东/说明.TXT" },
        { documentId: "id-1", expectedRevisionId: "rev-1", expectedPath: "西/说明.txt", targetName: "西岸说明.txt" },
        { documentId: "id-2", expectedRevisionId: "rev-2", expectedPath: "北/报告.txt", targetName: "入库报告.txt" },
      ] } }]]);
      expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(false);
    } finally { wrapper.unmount(); }
  });

  it("counts UTF-16 units in edited move names and keeps the suffix at the limit", async () => {
    const original = "档".repeat(252) + ".txt";
    const { wrapper, shortcut, dialog, moves, submit, correct } = await cutBatch([
      "东/" + original, "西/" + original, "北/报告.txt",
    ]);
    try {
      await shortcut("v");
      await flushPromises();
      await correct();
      const row = dialog().get('[data-document-id="id-1"]');
      const stem = "报".repeat(249) + "📄";
      await row.get("input").setValue(stem + "甲");
      expect(row.get(".move-note").text()).toContain("255");
      expect(row.get("input").attributes("aria-invalid")).toBe("true");
      expect(submit().element.disabled).toBe(true);
      await row.get("input").setValue(stem);
      await vi.waitFor(() => expect(submit().element.disabled).toBe(false));
      await submit().trigger("click");
      await flushPromises();
      const entries = moves()[0]?.[0].params.entries;
      expect(entries[0].expectedPath).toBe("东/" + original);
      expect(entries[0]).not.toHaveProperty("targetName");
      expect(entries[1].targetName).toBe(stem + ".txt");
    } finally { wrapper.unmount(); }
  });

  it("preserves repeated spaces in source, destination and occupied paths", async () => {
    const paths = ["甲  组/报告.txt", "甲 组/报告.txt", "乙/合同  书.txt"];
    const { wrapper, shortcut, dialog, moves, submit, correct } = await cutBatch(paths, "新  归档");
    try {
      await shortcut("v");
      await flushPromises();
      const sources = dialog().findAll(".move-path");
      const destination = dialog().get(".move-destination strong");
      const occupied = dialog().get('[data-document-id="id-2"] .move-note');
      expect(sources.map(source => source.text())).toEqual(paths);
      expect(destination.text()).toBe("新  归档");
      expect(occupied.text()).toContain("新  归档/合同  书.txt");
      await correct();
      await submit().trigger("click");
      await flushPromises();
      expect(moves()[0]?.[0].params.entries.map((item: { expectedPath: string }) => item.expectedPath)).toEqual(paths);
    } finally { wrapper.unmount(); }
  });

  it.each([
    ["preview", "filehistory.document_not_found"],
    ["confirm", "filehistory.path_stale"],
    ["paste", "filehistory.revision_conflict"],
  ])("retires an invalid cut after %s rejects its source", async (stage, code) => {
    const { wrapper, shortcut, request, clipboard, moves, submit, correct } = await cutBatch(
      stage === "paste" ? ["东/甲.txt", "西/乙.txt", "北/丙.txt"] : undefined,
    );
    try {
      if (stage === "confirm") {
        await shortcut("v");
        await flushPromises();
        await correct();
      }
      request.mockRejectedValueOnce(Object.assign(Error("private-path"), { code }));
      if (stage === "confirm") await submit().trigger("click");
      else await shortcut("v");
      await flushPromises();
      expect(wrapper.text()).toContain("重新选择并剪切");
      expect(wrapper.text()).not.toContain("private-path");
      expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(false);
      expect(document.querySelector('[data-testid="file-move-dialog"]')).toBeNull();

      // A later paste reads the current system clipboard, never the retired entries.
      if (stage === "confirm") {
        clipboard.mockRejectedValueOnce(Object.assign(Error("private-path"), { code: "DOCUMENT_CLIPBOARD_EMPTY" }));
      }
      await shortcut("v");
      await flushPromises();
      expect(clipboard.mock.calls.at(-1)?.[1]).toMatchObject({ action: "paste" });
      if (stage === "confirm") {
        expect(wrapper.text()).toContain("重新剪切");
        expect(wrapper.text()).toContain("复制 1 至 500 个文件");
        expect(wrapper.text()).not.toContain("private-path");
      }
      expect(moves()).toHaveLength(stage === "preview" ? 0 : 1);
    } finally { wrapper.unmount(); }
  });

  it("ignores a late source rejection after canceling a preview and cutting new files", async () => {
    const { wrapper, shortcut, request, moves, submit } = await cutBatch();
    try {
      let rejectPreview!: (error: Error) => void;
      request.mockReturnValueOnce(new Promise((_, reject) => { rejectPreview = reject; }));
      await shortcut("v");
      await flushPromises();
      document.querySelector<HTMLButtonElement>('[data-testid="file-move-cancel"]')!.click();
      await flushPromises();

      const store = useDocumentWorkspaceStore();
      store.setEntries([entry({ documentId: "fresh", entryHandle: "now", displayName: "新文件.txt",
        effectiveRevisionId: "revision", capabilities: ["unlink"] })]);
      store.selectAt(0);
      await shortcut("x");
      await flushPromises();
      request.mockResolvedValueOnce({ targets: [{ documentId: "fresh", duplicate: false, occupied: false }] })
        .mockResolvedValueOnce({ count: 1 });
      const review = wrapper.get('[data-testid="file-move-review"]');
      await review.trigger("click");
      await review.trigger("click");
      await flushPromises();
      rejectPreview(Object.assign(Error("stale"), { code: "filehistory.path_stale" }));
      await flushPromises();
      expect(submit().element.disabled).toBe(false);
      await submit().trigger("click");
      await flushPromises();
      expect(moves()).toHaveLength(1);
      expect(moves()[0]?.[0].params.entries).toEqual([
        { documentId: "fresh", expectedRevisionId: "revision", expectedPath: "新文件.txt" },
      ]);
    } finally { wrapper.unmount(); }
  });

  it("rejects mismatched targets, ignores superseded checks and lets the user cancel and resume", async () => {
    const { wrapper, shortcut, dialog, request, moves, submit, correct } = await cutBatch();
    try {
      const ready = { targets: [0, 1, 2].map(n => ({ documentId: "id-" + n, duplicate: false, occupied: false })) };
      let release!: (value: typeof ready) => void;
      request.mockReturnValueOnce(new Promise(r => { release = r; }))
        .mockResolvedValueOnce({ targets: [ready.targets[0], ready.targets[2], ready.targets[2]] });
      await shortcut("v");
      await flushPromises();
      expect(submit().element.disabled).toBe(true);
      await dialog().get('[data-document-id="id-1"] input').setValue("分拣");
      await vi.waitFor(() => expect(dialog().text()).toContain("暂时无法核对"));
      release(ready);
      await flushPromises();
      expect(submit().element.disabled).toBe(true);
      await dialog().get(".move-refresh").trigger("click");
      await flushPromises();
      expect(dialog().text()).toContain("目标已有同名");
      document.querySelector<HTMLButtonElement>('[data-testid="file-move-cancel"]')!.click();
      await flushPromises();
      expect(moves()).toHaveLength(0);
      await wrapper.get('[data-testid="file-move-review"]').trigger("click");
      await flushPromises();
      expect(dialog().text()).toContain("同批重名");
      await correct();
      expect(moves()).toHaveLength(0);
    } finally { wrapper.unmount(); }
  });

  it.each(["clipboard", "destination", "workspace"])("checks ownership before manual review (%s)", async reason => {
    const { wrapper, session, clipboard, request, moves } = await cutBatch();
    try {
      let release!: (result: { count: number }) => void;
      clipboard.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
      const review = '[data-testid="file-move-review"]';
      const dialog = '[data-testid="file-move-dialog"]';
      await wrapper.get(review).trigger("click");
      await flushPromises();
      expect(document.querySelector(dialog)).toBeNull();
      if (reason === "workspace") session.sessionEpoch++;
      if (reason === "destination") {
        wrapper.findAllComponents(NSelect).find(s => s.classes().includes("destination-folder"))!.vm.$emit("update:value", "");
      }
      release({ count: reason === "clipboard" ? 0 : 1 });
      await flushPromises();
      expect(document.querySelector(dialog)).toBeNull();
      expect(request.mock.calls.some(([message]) => message.method === "fileHistory.previewMoves")).toBe(false);
      expect(moves()).toHaveLength(0);
      expect(clipboard.mock.calls.map(([, payload]) => payload)).toEqual([
        { action: "cut", handles: ["file-0", "file-1", "file-2"] }, { action: "checkCut", handles: [] },
      ]);
      if (reason === "clipboard") expect(wrapper.text()).toContain("剪贴板已变化");
      expect(wrapper.find(review).exists()).toBe(reason === "destination");
    } finally { wrapper.unmount(); }
  });

  it("allows manual review to retry a failed clipboard check without pasting external files", async () => {
    const { wrapper, clipboard, dialog, moves } = await cutBatch();
    try {
      clipboard.mockRejectedValueOnce(Error("unavailable"));
      const review = wrapper.get('[data-testid="file-move-review"]');
      await review.trigger("click");
      await flushPromises();
      expect(document.querySelector('[data-testid="file-move-dialog"]')).toBeNull();
      await review.trigger("click");
      await flushPromises();
      expect(dialog().text()).toContain("同批重名");
      expect(clipboard.mock.calls.slice(1).map(([, payload]) => payload)).toEqual([
        { action: "checkCut", handles: [] }, { action: "checkCut", handles: [] },
      ]);
      expect(moves()).toHaveLength(0);
    } finally { wrapper.unmount(); }
  });

  it("moves distinct sharp-s and SS names without a needless review", async () => {
    const { wrapper, shortcut, moves } = await cutBatch(["东/straße.txt", "西/STRASSE.txt", "北/报告.txt"]);
    try {
      await shortcut("v");
      await flushPromises();
      expect(moves()).toHaveLength(1);
      expect(moves()[0]?.[0].params.entries).toMatchObject([
        { expectedPath: "东/straße.txt" }, { expectedPath: "西/STRASSE.txt" }, { expectedPath: "北/报告.txt" },
      ]);
      expect(document.querySelector('[data-testid="file-move-dialog"]')).toBeNull();
    } finally { wrapper.unmount(); }
  });

  it("keeps drafts and offers manual retry if a late conflict is already gone", async () => {
    const { wrapper, shortcut, dialog, request, moves, submit, correct } = await cutBatch();
    try {
      await shortcut("v");
      await flushPromises();
      await correct();
      request.mockRejectedValueOnce(Object.assign(Error("race"), { code: "filehistory.path_conflict" }));
      await submit().trigger("click");
      await flushPromises();
      expect(moves()).toHaveLength(1);
      expect(dialog().text()).toContain("原件未移动");
      expect(dialog().text()).toContain("可以移动 3 项");
      expect(dialog().text()).not.toContain("请修改重名项");
      expect(submit().element.disabled).toBe(false);
      await submit().trigger("click");
      await flushPromises();
      expect(moves()).toHaveLength(2);
      expect(moves()[1]?.[0].params).toEqual(moves()[0]?.[0].params);
    } finally { wrapper.unmount(); }
  });

  it("keeps drafts after a late name conflict and discards the old warning after correcting it", async () => {
    const { wrapper, shortcut, dialog, request, moves, submit, correct } = await cutBatch();
    try {
      await shortcut("v");
      await flushPromises();
      await correct();
      request.mockRejectedValueOnce(Object.assign(Error("race"), { code: "filehistory.path_conflict" }))
        .mockResolvedValueOnce({ targets: [2, 1, 0].map(n => ({
          documentId: "id-" + n, duplicate: false, occupied: n === 1,
        })) });
      await submit().trigger("click");
      await flushPromises();
      expect(submit().element.disabled).toBe(true);
      expect(dialog().text()).toContain("原件未移动");
      const name = dialog().get<HTMLInputElement>('[data-document-id="id-1"] input');
      expect(name.element.value).toBe("西岸说明");
      await name.setValue("西岸确认");
      expect(submit().element.disabled).toBe(true);
      await vi.waitFor(() => expect(submit().element.disabled).toBe(false));
      expect(dialog().text()).not.toContain("原件未移动");
      await submit().trigger("click");
      await flushPromises();
      expect(moves()).toHaveLength(2);
      expect(moves()[1]?.[0].params.entries.map((e: { targetName?: string }) => e.targetName))
        .toEqual([undefined, "西岸确认.txt", "入库报告.txt"]);
    } finally { wrapper.unmount(); }
  });

  it("reports only documents that changed location while checking every member of the cut", async () => {
    const { wrapper, shortcut, dialog, moves, submit, correct } = await cutBatch(["归档/说明.TXT", "西/说明.txt", "北/报告.txt"]);
    try {
      await shortcut("v");
      await flushPromises();
      await correct();
      expect(dialog().text()).toContain("保持原位");
      expect(dialog().text()).toContain("可以移动 2 项");
      await submit().trigger("click");
      await flushPromises();
      expect(moves()[0]?.[0].params.entries).toHaveLength(3);
      expect(wrapper.text()).toContain("已移动 2 项");
    } finally { wrapper.unmount(); }
  });

  it.each(["clipboard", "workspace", "readonly"])("does not confirm a superseded batch (%s)", async reason => {
    const { wrapper, session, clipboard, moves, submit, correct } = await cutBatch();
    try {
      await wrapper.get('[data-testid="file-move-review"]').trigger("click");
      await flushPromises();
      await correct();
      let resolve!: (value: { count: number }) => void;
      clipboard.mockReturnValueOnce(new Promise(r => { resolve = r; }));
      await submit().trigger("click");
      expect(clipboard.mock.calls.at(-1)?.[1]).toMatchObject({ action: "checkCut" });
      if (reason === "workspace") session.sessionEpoch++;
      if (reason === "readonly") session.writable = false;
      resolve({ count: reason === "clipboard" ? 0 : 1 });
      await flushPromises();
      expect(moves()).toHaveLength(0);
      expect(clipboard.mock.calls.at(-1)?.[1]).toMatchObject({ action: "checkCut" });
      expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(false);
    } finally { wrapper.unmount(); }
  });

  it.each([
    ["review", "cut"], ["review", "copy"], ["review", "menu"], ["review", "select only"],
    ["paste", "cut"], ["paste", "late failure"],
  ])("keeps the right cut while checking ownership for %s (%s)", async (stage, action) => {
    const { wrapper, clipboard, shortcut, moves } = await cutBatch(["东/一.txt", "西/二.txt", "北/三.txt"]);
    try {
      let resolve!: (value: { count: number }) => void;
      let reject!: (error: Error) => void;
      const check = new Promise<{ count: number }>((ok, fail) => { resolve = ok; reject = fail; });
      clipboard.mockReturnValueOnce(check);
      if (stage === "paste") await shortcut("v");
      else await wrapper.get('[data-testid="file-move-review"]').trigger("click");
      expect(clipboard.mock.calls.at(-1)?.[1]).toEqual({ action: "checkCut", handles: [] });

      const store = useDocumentWorkspaceStore();
      store.setEntries([entry({
        documentId: "other", entryHandle: "another", displayName: "其他.txt", relativePath: "其他.txt",
        effectiveRevisionId: "rev-other", capabilities: ["unlink", "dragOut"],
      })]);
      await flushPromises();
      const other = wrapper.get('[data-testid="document-row-another"]');
      await other.trigger("click");
      if (action === "menu") {
        await other.trigger("contextmenu", { clientX: 20, clientY: 30 });
        await flushPromises();
        await contextMenuItem("剪切").trigger("click");
      } else if (action !== "select only") {
        await shortcut(action === "copy" ? "c" : "x");
      }
      if (action === "late failure") reject(Error("late check"));
      else resolve({ count: 1 });
      await flushPromises();
      expect(clipboard).toHaveBeenCalledTimes(2);
      expect(moves()).toHaveLength(0);
      const dialog = document.querySelector('[data-testid="file-move-dialog"]');
      if (action === "select only") {
        expect(dialog?.textContent).toContain("东/一.txt");
        expect(dialog?.textContent).not.toContain("其他.txt");
        return;
      }
      expect(dialog).toBeNull();
      expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("重新剪切");
      await shortcut("v");
      await flushPromises();
      expect(clipboard.mock.calls.at(-1)?.[1]).toMatchObject({ action: "paste" });
      expect(moves()).toHaveLength(0);
    } finally { wrapper.unmount(); }
  });

  it("keeps the result of a move already sent when another cut is attempted", async () => {
    const { wrapper, clipboard, shortcut, request, moves } = await cutBatch(["东/一.txt", "西/二.txt", "北/三.txt"]);
    try {
      let finish!: (value: { count: number }) => void;
      request.mockReturnValueOnce(new Promise(r => { finish = r; }));
      await shortcut("v");
      await flushPromises();
      expect(moves()).toHaveLength(1);
      await shortcut("x");
      finish({ count: 3 });
      await flushPromises();
      expect(clipboard).toHaveBeenCalledTimes(2);
      expect(wrapper.text()).toContain("已移动 3 项");
      expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(false);
    } finally { wrapper.unmount(); }
  });

  it("explains an occupied destination folder and keeps the cut for another folder", async () => {
    const { wrapper, request, shortcut, dialog, submit, moves } = await cutBatch(["东/一.txt", "西/二.txt", "北/三.txt"]);
    try {
      const occupied = Object.assign(Error("internal"), { code: "filehistory.path_conflict" });
      request.mockRejectedValueOnce(occupied).mockRejectedValueOnce(occupied);
      await shortcut("v");
      await flushPromises();
      expect(submit().element.disabled).toBe(true);
      expect(dialog().get('[role="alert"]').text()).toMatch(/目标目录.*占用.*取消.*其他目录/);
      const first = moves()[0]![0].params;
      document.querySelector<HTMLButtonElement>('[data-testid="file-move-cancel"]')!.click();
      await flushPromises();
      wrapper.findAllComponents(NSelect).find(s => s.classes().includes("destination-folder"))!.vm.$emit("update:value", "");
      await flushPromises();
      await shortcut("v");
      await flushPromises();
      expect(moves().map(([q]) => q.params)).toEqual([first, { ...first, folder: "" }]);
      expect(wrapper.text()).toContain("已移动 3 项");
    } finally { wrapper.unmount(); }
  });

  it.each(["shortcut", "context menu", "copy", "only select", "repeat"])(
    "handles another selection while the first cut is waiting (%s)", async action => {
      const session = useWorkspaceSessionStore();
      session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
      session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
      session.writable = true;
      let finish!: (value: { count: number }) => void;
      const delayed = new Promise<{ count: number }>(resolve => { finish = resolve; });
      const clipboard = vi.spyOn(useHostBridge(), "request").mockReturnValueOnce(delayed).mockResolvedValue({ count: 1 });
      const request = vi.fn().mockImplementation(async ({ method }) => method === "fileHistory.folders" ? { folders: [] } : { count: 1 });
      setWorkspaceV2UiPort({ request });
      useDocumentWorkspaceStore().setEntries(["a", "b"].map(id => entry({
        documentId: id, entryHandle: id, displayName: id + ".txt", relativePath: "in/" + id + ".txt",
        capabilities: ["unlink", "dragOut"], effectiveRevisionId: "rev-" + id,
      })));
      const wrapper = mount(FileWorkspaceView, { attachTo: document.body });
      const row = (id: string) => wrapper.get('[data-testid="document-row-' + id + '"]');
      const shortcut = (key: string) => wrapper.trigger("keydown", { ctrlKey: true, key });
      try {
        await flushPromises();
        await row("a").trigger("click");
        await shortcut("x");
        expect(clipboard.mock.calls[0]?.[1]).toEqual({ action: "cut", handles: ["a"] });
        if (action !== "repeat") await row("b").trigger("click");
        if (action === "context menu") {
          await row("b").trigger("contextmenu", { clientX: 20, clientY: 30 });
          await flushPromises();
          await contextMenuItem("剪切").trigger("click");
        } else if (action !== "only select") {
          await shortcut(action === "copy" ? "c" : "x");
        }
        finish({ count: 1 });
        await flushPromises();
        const replacing = action !== "only select" && action !== "repeat";
        expect(clipboard).toHaveBeenCalledTimes(1);
        if (replacing) {
          expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(false);
          expect(wrapper.text()).toContain("重新剪切");
          await shortcut("x");
          await flushPromises();
          expect(clipboard.mock.calls.at(-1)?.[1]).toEqual({ action: "cut", handles: ["b"] });
        }
        expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(true);
        await shortcut("v");
        await flushPromises();
        const id = replacing ? "b" : "a";
        expect(request.mock.calls.filter(([q]) => q.method === "fileHistory.organize").map(([q]) => q.params.entries)).toEqual([[
          { documentId: id, expectedRevisionId: "rev-" + id, expectedPath: "in/" + id + ".txt" },
        ]]);
      } finally { wrapper.unmount(); }
    },
  );

  async function largeFileSelection() {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
    session.writable = true;
    const request = vi.fn().mockResolvedValue({ folders: [] });
    setWorkspaceV2UiPort({ request });
    const transfer = vi.spyOn(useHostBridge(), "request").mockResolvedValue({ count: 1 });
    const store = useDocumentWorkspaceStore();
    const items = Array.from({ length: 503 }, (_, i) => entry({
      documentId: "doc-" + i, entryHandle: "h" + i, displayName: "说明.txt", relativePath: i + "/说明.txt",
      capabilities: ["dragOut", "unlink"], effectiveRevisionId: "rev-" + i,
    }));
    store.setEntries(items);
    const wrapper = mount(FileWorkspaceView, { attachTo: document.body, global: { stubs: { DocumentList: true } } });
    await flushPromises();
    const button = (label: string) => wrapper.get(".file-selection-actions").findAll("button")
      .find(item => item.text() === label)!;
    const shortcut = (key: string) => wrapper.trigger("keydown", { ctrlKey: true, key });
    const selectBatch = async () => {
      // Start at the bottom and leave two gaps. The first selected row is outside the first batch.
      store.selectAt(502);
      store.selectAt(500, { toggle: true });
      store.selectAt(0, { toggle: true, range: true });
      store.selectAt(1, { toggle: true });
      await flushPromises();
      expect(store.selectedHandles).toHaveLength(501);
    };
    return { wrapper, store, items, request, transfer, shortcut, button, selectBatch };
  }

  it("hands off nested originals together by handle and keeps them selected on conflict", async () => {
    const { wrapper, store, transfer, button } = await largeFileSelection();
    try {
      store.selectAt(1);
      store.selectAt(0, { toggle: true });
      await flushPromises();
      transfer.mockRejectedValueOnce(Object.assign(Error("private-path"), { code: "DOCUMENT_EXPORT_DUPLICATE" }));
      await button("导出到…").trigger("click");
      await flushPromises();
      expect(wrapper.get(".file-selection-actions > span[role='status']").text()).toContain("按原目录导出");
      const pick = () => button("按原目录导出…").trigger("click");
      transfer.mockRejectedValueOnce(Object.assign(Error("private-path"), { code: "DOCUMENT_EXPORT_OCCUPIED" }));
      await pick();
      await flushPromises();
      expect(wrapper.text()).toContain("其他文件夹");
      expect(wrapper.text()).not.toContain("private-path");
      expect(store.selectedHandles).toEqual(["h1", "h0"]);
      transfer.mockResolvedValueOnce({ action: "exportFolders", count: 2 });
      await pick();
      await flushPromises();
      expect(transfer.mock.calls.slice(-2)).toEqual(Array.from({ length: 2 }, () => [
        "document.transferRequested", { action: "exportFolders", handles: ["h1", "h0"] },
      ]));
      expect(wrapper.text()).toContain("已按原目录导出 2 个文件");
      transfer.mockResolvedValueOnce({ count: 0 });
      await pick();
      await flushPromises();
      expect(wrapper.text()).not.toContain("已按原目录导出");
      expect(store.selectedHandles).toEqual(["h1", "h0"]);
    } finally { wrapper.unmount(); }
  });

  it("guards folder export size and does not confirm an incomplete or retired handoff", async () => {
    const { wrapper, store, transfer, button, selectBatch } = await largeFileSelection();
    try {
      await selectBatch();
      const exportButton = () => button("按原目录导出…");
      expect(exportButton().attributes("disabled")).toBeDefined();
      expect(transfer).not.toHaveBeenCalled();
      store.selectAt(0, { toggle: true });
      await flushPromises();
      expect(store.selectedHandles).toHaveLength(500);
      expect(exportButton().attributes("disabled")).toBeUndefined();
      transfer.mockResolvedValueOnce({ count: 1 });
      await exportButton().trigger("click");
      await flushPromises();
      expect(wrapper.text()).toContain("核对目标文件夹");
      let finish!: (value: { count: number }) => void;
      transfer.mockReturnValueOnce(new Promise<{ count: number }>(resolve => { finish = resolve; }));
      await exportButton().trigger("click");
      useWorkspaceSessionStore().sessionEpoch++;
      finish({ count: 500 });
      await flushPromises();
      expect(transfer).toHaveBeenCalledTimes(2);
      expect(wrapper.text()).not.toContain("已按原目录导出");
    } finally { wrapper.unmount(); }
  });

  it("a large transfer keeps a pending cut only until another clipboard action", async () => {
    const { wrapper, store, transfer, shortcut, request, selectBatch } = await largeFileSelection();
    try {
      let finish!: (value: { count: number }) => void;
      transfer.mockReturnValueOnce(new Promise<{ count: number }>(resolve => { finish = resolve; }));
      store.selectAt(1);
      await shortcut("x");
      await selectBatch();
      await shortcut("x");
      finish({ count: 1 });
      await flushPromises();
      expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("重新剪切");
      await shortcut("v");
      await flushPromises();
      expect(transfer.mock.calls.map(([, payload]) => payload)).toEqual([
        { action: "cut", handles: ["h1"] }, { action: "paste", handles: [], folder: "" },
      ]);
      expect(request.mock.calls.some(([q]) => q.method === "fileHistory.organize")).toBe(false);
    } finally { wrapper.unmount(); }
  });

  it("a large transfer selection does not prevent pasting the existing cut", async () => {
    const { wrapper, store, transfer, shortcut, request, selectBatch } = await largeFileSelection();
    try {
      store.selectAt(1);
      await shortcut("x");
      await flushPromises();
      await selectBatch();
      request.mockResolvedValueOnce({ count: 1 });
      await shortcut("v");
      await flushPromises();
      expect(transfer.mock.calls.map(([, payload]) => payload)).toEqual([
        { action: "cut", handles: ["h1"] }, { action: "checkCut", handles: [] },
      ]);
      expect(request).toHaveBeenLastCalledWith({
        method: "fileHistory.organize",
        params: { folder: "", entries: [{ documentId: "doc-1", expectedPath: "1/说明.txt", expectedRevisionId: "rev-1" }] },
      });
      expect(store.selectedHandles).toHaveLength(501);
      expect(wrapper.text()).toContain("已移动 1 项");
    } finally { wrapper.unmount(); }
  });

  it("a large transfer can use the focused shortcut immediately after keeping the first batch", async () => {
    const { wrapper, store, transfer, shortcut, selectBatch } = await largeFileSelection();
    try {
      store.selectAt(1);
      await shortcut("x");
      await flushPromises();
      await selectBatch();
      const shrink = wrapper.get<HTMLButtonElement>('[data-testid="file-first-batch"]');
      shrink.element.focus();
      shrink.element.click();
      await flushPromises();
      const kept = [...store.selectedHandles];
      expect(kept).toHaveLength(500);
      expect(kept).not.toContain("h1");
      transfer.mockResolvedValueOnce({ count: 500 });
      const key = new KeyboardEvent("keydown", { key: "x", ctrlKey: true, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(key);
      await flushPromises();
      expect(key.defaultPrevented).toBe(true);
      expect(transfer.mock.calls.map(([, payload]) => payload)).toEqual([
        { action: "cut", handles: ["h1"] }, { action: "cut", handles: kept },
      ]);
    } finally { wrapper.unmount(); }
  });

  it.each(["x", "c", "selection only"])(
    "a large transfer during export keeps an older cut only without a replacement (%s)", async key => {
      const { wrapper, store, transfer, shortcut, button, request, selectBatch } = await largeFileSelection();
      try {
        store.selectAt(1);
        await shortcut("x");
        await flushPromises();
        let finish!: (value: { count: number }) => void;
        transfer.mockReturnValueOnce(new Promise<{ count: number }>(resolve => { finish = resolve; }));
        await button("导出到…").trigger("click");
        await selectBatch();
        if (key !== "selection only") await shortcut(key);
        finish({ count: 1 });
        await flushPromises();
        expect(wrapper.text()).toContain("已导出 1 个文件");
        request.mockResolvedValueOnce({ count: 1 });
        await shortcut("v");
        await flushPromises();
        const moves = request.mock.calls.filter(([q]) => q.method === "fileHistory.organize");
        expect(moves).toHaveLength(key === "selection only" ? 1 : 0);
        expect(transfer.mock.calls.map(([, payload]) => payload)).toEqual([
          { action: "cut", handles: ["h1"] },
          { action: "export", handles: ["h1"], folder: "" },
          key === "selection only" ? { action: "checkCut", handles: [] } : { action: "paste", handles: [], folder: "" },
        ]);
      } finally { wrapper.unmount(); }
    },
  );

  it("a large transfer replacement cannot swallow a submitted move receipt", async () => {
    const { wrapper, store, shortcut, request, selectBatch } = await largeFileSelection();
    try {
      store.selectAt(1);
      await shortcut("x");
      await flushPromises();
      let finish!: (value: { count: number }) => void;
      request.mockReturnValueOnce(new Promise<{ count: number }>(resolve => { finish = resolve; }));
      await shortcut("v");
      await flushPromises();
      expect(request.mock.calls.at(-1)?.[0].method).toBe("fileHistory.organize");
      await selectBatch();
      await shortcut("x");
      finish({ count: 1 });
      await flushPromises();
      expect(wrapper.text()).toContain("已移动 1 项");
      expect(wrapper.text()).toContain("重新剪切");
      expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(false);
    } finally { wrapper.unmount(); }
  });

  it.each(["x", "c", "selection only"])(
    "a large transfer supersedes a move even when its conflict arrives late (%s)", async key => {
      const { wrapper, store, shortcut, request, transfer, selectBatch } = await largeFileSelection();
      try {
        store.selectAt(1);
        await shortcut("x");
        await flushPromises();
        await selectBatch();
        let rejectMove!: (reason: Error) => void;
        request.mockReturnValueOnce(new Promise<never>((_, reject) => { rejectMove = reject; }));
        await shortcut("v");
        await flushPromises();
        const moves = () => request.mock.calls.filter(([q]) => q.method === "fileHistory.organize");
        expect(moves()).toHaveLength(1);
        if (key !== "selection only") await shortcut(key);
        rejectMove(Object.assign(Error("private"), { code: "filehistory.path_conflict" }));
        await flushPromises();
        const message = wrapper.text();
        const folder = wrapper.findAllComponents(NSelect).find(select => select.classes().includes("destination-folder"))!;
        folder.vm.$emit("update:value", "target");
        await flushPromises();
        request.mockResolvedValueOnce({ count: 1 });
        await shortcut("v");
        await flushPromises();
        if (key === "selection only") {
          expect(message).toContain("所选文件仍在原处");
          expect(moves()).toHaveLength(2);
          expect(moves()[1]?.[0].params).toMatchObject({ folder: "target", entries: [{ documentId: "doc-1" }] });
        } else {
          expect(moves()).toHaveLength(1);
          expect(transfer.mock.calls.at(-1)?.[1]).toEqual({ action: "paste", handles: [], folder: "target" });
          expect(message).toContain("所选文件仍在原处");
          expect(message).toContain("重新剪切");
        }
      } finally { wrapper.unmount(); }
    },
  );

  it.each(["toolbar", "context menu", "destination"])(
    "a large transfer can replace the cut without refocusing after paste from the %s", async source => {
      const { wrapper, items, store, shortcut, button, request, selectBatch } = await largeFileSelection();
      try {
        store.selectAt(1);
        await shortcut("x");
        await flushPromises();
        await selectBatch();
        let rejectMove!: (reason: Error) => void;
        request.mockReturnValueOnce(new Promise<never>((_, reject) => { rejectMove = reject; }));
        if (source === "context menu") {
          wrapper.getComponent({ name: "DocumentList" }).vm.$emit("context", items[3], { x: 20, y: 20 });
          await flushPromises();
          await contextMenuItem("粘贴").trigger("click");
        } else if (source === "destination") {
          const destination = wrapper.get<HTMLElement>(".destination-folder [tabindex='0']").element;
          destination.focus();
          expect(document.activeElement).toBe(destination);
          destination.dispatchEvent(new KeyboardEvent("keydown", {
            key: "v", ctrlKey: true, bubbles: true, cancelable: true,
          }));
        } else {
          const paste = button("粘贴").element;
          paste.focus();
          paste.click();
        }
        await flushPromises();
        expect(request.mock.calls.at(-1)?.[0].method).toBe("fileHistory.organize");
        // WebView2 blurs a disabled button or a focus target that loses tabindex.
        expect(document.activeElement?.matches(":disabled")).toBe(false);
        expect(document.activeElement?.closest(".destination-folder")).toBeNull();
        const key = new KeyboardEvent("keydown", { key: "x", ctrlKey: true, bubbles: true, cancelable: true });
        document.activeElement!.dispatchEvent(key);
        rejectMove(Object.assign(Error("private"), { code: "filehistory.path_conflict" }));
        await flushPromises();
        expect(key.defaultPrevented).toBe(true);
        expect(wrapper.text()).toContain("所选文件仍在原处");
        expect(wrapper.text()).toContain("重新剪切");
        expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(false);
      } finally { wrapper.unmount(); }
    },
  );

  it.each(["x", "c"])("a large transfer replaces a cut directly from the review button (%s)", async key => {
    const { wrapper, store, shortcut, transfer, selectBatch } = await largeFileSelection();
    try {
      store.selectAt(1);
      await shortcut("x");
      await flushPromises();
      await selectBatch();
      let finish!: (result: { count: number }) => void;
      transfer.mockReturnValueOnce(new Promise<{ count: number }>(resolve => { finish = resolve; }));
      const review = wrapper.get<HTMLButtonElement>('[data-testid="file-move-review"]').element;
      review.focus();
      review.click();
      await flushPromises();
      expect(transfer.mock.calls.at(-1)?.[1]).toEqual({ action: "checkCut", handles: [] });
      expect(document.activeElement?.matches(":disabled")).toBe(false);
      const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(event);
      finish({ count: 1 });
      await flushPromises();
      expect(event.defaultPrevented).toBe(true);
      expect(document.querySelector('[data-testid="file-move-dialog"]')).toBeNull();
      expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(false);
      expect(wrapper.text()).toContain("重新剪切");
      expect(transfer).toHaveBeenCalledTimes(2);
    } finally { wrapper.unmount(); }
  });

  it("a large transfer waits for renewed handles and resets the range anchor", async () => {
    const { wrapper, store, items, transfer, selectBatch } = await largeFileSelection();
    try {
      await selectBatch();
      const action = wrapper.get('[data-testid="file-first-batch"]');
      store.renewingGrants = true;
      await flushPromises();
      expect(action.attributes("disabled")).toBeDefined();
      await action.trigger("click");
      expect(store.selectedHandles).toHaveLength(501);
      const refreshed = items.map(item => ({ ...item, entryHandle: item.entryHandle + "-new" }));
      store.setPage(refreshed, "next", 2, false, true);
      store.renewingGrants = false;
      await flushPromises();
      await action.trigger("click");
      expect(store.selectedHandles).toHaveLength(500);
      expect(store.selectedHandles.every(handle => handle.endsWith("-new"))).toBe(true);
      store.setPage([entry({ documentId: "added", displayName: "新页.txt", entryHandle: "fresh" })], null, 2, true);
      expect(store.selectedHandles).toHaveLength(500);
      expect(store.selectedHandles).not.toContain("fresh");
      store.selectAt(2, { range: true });
      expect(store.selectedHandles).toEqual(["h0-new", "h1-new", "h2-new"]);
      expect(transfer).not.toHaveBeenCalled();
    } finally { wrapper.unmount(); }
  });

  it("offers the first 500 selected files in list order before a large transfer", async () => {
    const { wrapper, store, items, transfer, button, selectBatch } = await largeFileSelection();
    try {
      await selectBatch();
      const bar = wrapper.get(".file-selection-actions");
      expect(bar.text()).toContain("已选择 501 项");
      expect(bar.find('[data-testid="file-batch-rename"]').exists()).toBe(false);
      expect(bar.text()).toContain("最多 500 项");
      for (const label of ["剪切", "复制", "导出到…"]) expect(button(label).attributes("disabled")).toBeDefined();
      expect(button("粘贴").attributes("disabled")).toBeUndefined();
      const shrink = bar.get('[data-testid="file-first-batch"]');
      expect(shrink.text()).toContain("前 500 项");
      await shrink.trigger("click");
      const expected = items.slice(0, 501).filter((_, i) => i !== 1).map(x => x.entryHandle);
      expect(store.selectedHandles).toEqual(expected);
      expect(expected).toContain(store.primaryHandle);
      expect(store.entries).toHaveLength(503);
      expect(transfer).not.toHaveBeenCalled();
      expect(bar.text()).not.toContain("最多 500 项");
      for (const label of ["剪切", "复制", "导出到…"]) expect(button(label).attributes("disabled")).toBeUndefined();
      transfer.mockResolvedValueOnce({ count: 500 });
      await button("导出到…").trigger("click");
      await flushPromises();
      expect(transfer).toHaveBeenCalledExactlyOnceWith("document.transferRequested", {
        action: "export", handles: expected, folder: "",
      });
    } finally { wrapper.unmount(); }
  });

  it("limits a large transfer from the context menu only when it targets the selection", async () => {
    const { wrapper, items, transfer, selectBatch } = await largeFileSelection();
    try {
      await selectBatch();
      for (const index of [2, 1]) {
        wrapper.getComponent({ name: "DocumentList" }).vm.$emit("context", items[index], { x: 20, y: 20 });
        await flushPromises();
        const menu = wrapper.getComponent(DocumentContextMenu);
        await contextMenuItem("复制").trigger("click");
        await flushPromises();
        if (index === 2) {
          expect(menu.emitted("action")).toBeUndefined();
          expect(transfer).not.toHaveBeenCalled();
          menu.vm.$emit("close");
          await flushPromises();
        }
      }
      expect(transfer).toHaveBeenCalledExactlyOnceWith("document.transferRequested", {
        action: "copy", handles: ["h1"], folder: "",
      });
    } finally { wrapper.unmount(); }
  });

  it.each(["x", "c"])("a large transfer shortcut (%s) cannot leave a previous cut armed", async key => {
    const { wrapper, store, transfer, request, shortcut, selectBatch } = await largeFileSelection();
    try {
      store.selectAt(1);
      await shortcut("x");
      await flushPromises();
      await selectBatch();
      expect(wrapper.find('[data-testid="file-move-review"]').exists()).toBe(true);
      await shortcut(key);
      await flushPromises();
      await shortcut("v");
      await flushPromises();
      expect(transfer.mock.calls.map(([, payload]) => payload)).toEqual([
        { action: "cut", handles: ["h1"] }, { action: "paste", handles: [], folder: "" },
      ]);
      expect(request.mock.calls.some(([q]) => q.method === "fileHistory.organize")).toBe(false);
    } finally { wrapper.unmount(); }
  });

  it("does not move an earlier selection after a subsequent cut loses its revision", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
    session.writable = true;
    const clipboard = vi.spyOn(useHostBridge(), "request").mockResolvedValue({ count: 1 });
    const request = vi.fn().mockResolvedValue({ folders: [] });
    setWorkspaceV2UiPort({ request });
    useDocumentWorkspaceStore().setEntries([
      entry({ documentId: "first", entryHandle: "a", displayName: "a.txt", capabilities: ["unlink"], effectiveRevisionId: "r1" }),
      entry({ documentId: "second", entryHandle: "b", displayName: "b.txt", capabilities: ["unlink"] }),
    ]);
    const wrapper = mount(FileWorkspaceView);
    try {
      await flushPromises();
      for (const handle of ["a", "b"]) {
        await wrapper.get(`[data-testid="document-row-${handle}"]`).trigger("click");
        await wrapper.trigger("keydown", { ctrlKey: true, key: "x" });
        await flushPromises();
      }
      expect(wrapper.text()).toContain("所选文件已变化");
      expect(clipboard).toHaveBeenCalledTimes(1);
      await wrapper.trigger("keydown", { ctrlKey: true, key: "v" });
      await flushPromises();
      expect(request.mock.calls.some(([action]) => action.method === "fileHistory.organize")).toBe(false);
      expect(clipboard.mock.calls.at(-1)?.[1]).toMatchObject({ action: "paste" });
    } finally {
      wrapper.unmount();
    }
  });

  it("retires a pending cut check without moving files across workspace epochs", async () => {
    let finish!: (value: { count: number }) => void;
    const check = new Promise<{ count: number }>(resolve => { finish = resolve; });
    const clipboard = vi.spyOn(useHostBridge(), "request")
      .mockResolvedValueOnce({ count: 1 }).mockReturnValueOnce(check).mockResolvedValue({ count: 1 });
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
    session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
    session.writable = true;
    const request = vi.fn().mockResolvedValue({ folders: [] });
    setWorkspaceV2UiPort({ request });
    const wrapper = mount(FileWorkspaceView);
    const store = useDocumentWorkspaceStore();
    store.setEntries([entry({
      documentId: session.activeWorkspaceId, entryHandle: "selected", displayName: "draft.txt",
      capabilities: ["unlink"], effectiveRevisionId: "22222222-2222-4222-8222-222222222222",
    })]);
    store.selectAt(0);
    await flushPromises();
    await wrapper.trigger("keydown", { ctrlKey: true, key: "x" });
    await flushPromises();
    await wrapper.trigger("keydown", { ctrlKey: true, key: "v" });
    expect(clipboard.mock.calls.at(-1)?.[1]).toEqual({ action: "checkCut", handles: [] });
    session.sessionEpoch++;
    await wrapper.trigger("keydown", { ctrlKey: true, key: "v" });
    await flushPromises();
    expect(wrapper.text()).toContain("已粘贴 1 个文件");
    finish({ count: 1 });
    await flushPromises();
    expect(clipboard).toHaveBeenCalledTimes(3);
    expect(request.mock.calls.some(([message]) => message.method === "fileHistory.organize")).toBe(false);
    expect(wrapper.text()).toContain("已粘贴 1 个文件");
    wrapper.unmount();
  });

  it.each(["ordinary", "unlinked", "unlinked next page"])(
    "keeps the partial folder import retry when the %s list fails", async mode => {
      const postMessage = vi.fn();
      let receive!: (event: { data: unknown }) => void;
      const bridge = createHostBridge({ webview: {
        postMessage, addEventListener: (_, listener) => { receive = listener; }, removeEventListener: vi.fn(),
      } });
      bridge.start();
      setHostBridgeForTesting(bridge);
      const scope = effectScope();
      const service = scope.run(() => useDocumentWorkspaceService())!;
      const wrapper = mount(FileWorkspaceView, { attrs: { onIntent: service.dispatch } });
      const deliverPage = async () => {
        receive({ data: { type: "document.listLoaded", requestId: postMessage.mock.lastCall![0].requestId,
          payload: { topologyRevision: 1, nextCursor: "more", entries: [entry({
            documentId: "11111111-1111-4111-8111-111111111111", entryHandle: "old", displayName: "交接.txt",
            capabilities: ["open"],
          })] } } });
        await flushPromises();
      };
      try {
        await deliverPage();
        if (mode !== "ordinary") {
          const filter = wrapper.findAllComponents(NSelect).find(item => item.attributes("data-testid") === "file-reference-filter")!;
          filter.vm.$emit("update:value", "unlinked");
          await deliverPage();
        }
        await wrapper.get('[data-testid="document-row-old"]').trigger("click");
        service.dispatch({ type: "document.importRequested", scope: { kind: "global" }, mode: "folder", folder: "原目录" });
        const { originId } = postMessage.mock.lastCall![0].payload;
        receive({ data: { type: "document.workspaceChanged", payload: { reason: "import", affectedCount: 1, originId } } });
        if (mode === "unlinked next page") {
          await deliverPage();
          await wrapper.get('[data-testid="document-load-more"]').trigger("click");
        }
        const list = postMessage.mock.lastCall![0];
        expect(list.type).toBe("document.listRequested");
        expect(list.payload.query.cursor).toBe(mode === "unlinked next page" ? "more" : null);
        expect(list.payload.query.referenceState).toBe(mode === "ordinary" ? undefined : "unlinked");
        receive({ data: { type: "document.operationFailed", payload: {
          originId, code: "DOCUMENT_FOLDER_IMPORT_FAILED", message: "已导入 1 项。文件夹导入未完成。",
          retryImport: false, importFolder: "原目录",
        } } });
        await flushPromises();
        const importError = () => wrapper.findAll(".file-error").find(alert => alert.find(".import-target").exists())!;
        expect(importError().get<HTMLButtonElement>("button").element.disabled).toBe(true);
        receive({ data: { type: "operation.failed", requestId: list.requestId, payload: { message: "列表读取失败" } } });
        await flushPromises();
        expect(wrapper.text()).toContain("列表读取失败");
        const oldRow = wrapper.find('[data-testid="document-row-old"]');
        if (mode === "ordinary") expect(oldRow.element.closest("[inert]")).not.toBeNull();
        else {
          expect(oldRow.exists()).toBe(false);
          expect(useDocumentWorkspaceStore().primaryEntry).toBeNull();
          expect(wrapper.find('[data-testid="document-load-more"]').exists()).toBe(false);
        }
        expect(wrapper.text()).toContain("已导入 1 项");
        expect(importError().text()).toContain("原目录");
        if (mode !== "unlinked next page") {
          // Inspect what arrived before choosing the files to retry.
          await wrapper.findAll("button").find(button => button.text() === "重试")!.trigger("click");
          expect(postMessage.mock.lastCall![0]).toMatchObject({ type: "document.listRequested", payload: list.payload });
          await deliverPage();
          expect(wrapper.text()).not.toContain("列表读取失败");
          expect(wrapper.text()).toContain("已导入 1 项");
          expect(importError().text()).toContain("原目录");
          expect(postMessage.mock.calls.filter(([item]) => item.type === "document.importRequested")).toHaveLength(1);
        }
        await importError().get("button").trigger("click");
        expect(postMessage.mock.lastCall![0]).toMatchObject({
          type: "document.importRequested", payload: { mode: "folder", folder: "原目录", originId },
        });
        receive({ data: { type: "document.workspaceChanged", payload: { reason: "import", affectedCount: 1, originId } } });
        await deliverPage();
        expect(wrapper.text()).not.toContain("已导入 1 项");
        expect(wrapper.find(".import-target").exists()).toBe(false);
      } finally {
        wrapper.unmount();
        scope.stop();
        bridge.stop();
        setHostBridgeForTesting(null);
      }
    },
  );

  it.each(["success", "failure", "partial import"])("disables manual refresh only while replacing visible grants (%s)", async outcome => {
    const original = entry({ documentId: "11111111-1111-4111-8111-111111111111",
      entryHandle: "old", displayName: "交接.txt", capabilities: ["open"] });
    const page = (handle: string) => ({ topologyRevision: 1, nextCursor: null, entries: [{ ...original, entryHandle: handle }] });
    const handlers = new Map<string, (payload: never) => void>();
    const notify = vi.fn();
    let retire!: () => void;
    let settle!: () => void;
    const request = vi.fn().mockResolvedValueOnce(page("old"));
    if (outcome === "partial import") {
      request.mockReturnValueOnce(new Promise(resolve => { retire = () => resolve(page("retired")); }));
    }
    request.mockReturnValueOnce(new Promise((resolve, reject) => {
      settle = () => outcome === "failure" ? reject(new Error("读取失败")) : resolve(page("auto"));
    })).mockResolvedValueOnce(page("manual"));
    setHostBridgeForTesting({ request, notify,
      on: (type: string, handler: (payload: never) => void) => {
        handlers.set(type, handler);
        return () => handlers.delete(type);
      },
    } as unknown as HostBridge);
    const scope = effectScope();
    const service = scope.run(() => useDocumentWorkspaceService())!;
    useDocumentWorkspaceStore().setQuery("交接");
    const wrapper = mount(FileWorkspaceView, { attachTo: document.body, attrs: { onIntent: service.dispatch } });
    try {
      await flushPromises();
      const refresh = wrapper.get<HTMLButtonElement>('[data-testid="document-refresh"]');
      expect(refresh.element.disabled).toBe(false);
      refresh.element.focus();
      expect(document.activeElement).toBe(refresh.element);
      service.refreshChangedDocuments();
      if (outcome === "partial import") {
        // The host publishes the successfully imported files before reporting the failure.
        service.dispatch({ type: "document.importRequested", scope: { kind: "global" } });
        const { originId } = notify.mock.lastCall![1];
        handlers.get("document.workspaceChanged")!({ reason: "import", affectedCount: 1, originId } as never);
        handlers.get("document.operationFailed")!({
          message: "部分文件导入失败", code: "DOCUMENT_IMPORT_FAILED", originId, retryImport: true,
        } as never);
        retire();
      }
      await flushPromises();
      const reads = outcome === "partial import" ? 3 : 2;
      expect(wrapper.get('[data-testid="document-row-old"]').element.closest("[inert]")).not.toBeNull();
      expect(refresh.element.disabled).toBe(true);
      refresh.element.click();
      expect(request).toHaveBeenCalledTimes(reads);
      // jsdom ignores blur() on a disabled control. Model the browser fallback
      // to the body without changing either of the button's disabled states.
      const priorTabIndex = document.body.getAttribute("tabindex");
      document.body.tabIndex = -1;
      document.body.focus();
      if (priorTabIndex === null) document.body.removeAttribute("tabindex");
      else document.body.setAttribute("tabindex", priorTabIndex);
      const search = wrapper.get<HTMLInputElement>(".file-search input").element;
      if (outcome === "partial import") search.focus();
      expect(document.activeElement).not.toBe(refresh.element);
      settle();
      await flushPromises();
      expect(refresh.element.disabled).toBe(false);
      expect(document.activeElement).toBe(outcome === "partial import" ? search : refresh.element);
      if (outcome === "failure") {
        expect(wrapper.get('[data-testid="document-row-old"]').element.closest("[inert]")).not.toBeNull();
      } else expect(wrapper.find('[data-testid="document-row-auto"]').exists()).toBe(true);
      if (outcome === "partial import") {
        expect(wrapper.get(".file-error").text()).toContain("部分文件导入失败");
        expect(useDocumentWorkspaceStore().retryImport).toBe(true);
      }
      refresh.element.click();
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(reads + 1);
      expect(request.mock.calls[reads]).toEqual(request.mock.calls[0]);
      expect(request.mock.calls[reads]?.[1].query.filters).toEqual([{ field: "displayName", operator: "contains", value: "交接" }]);
      expect(wrapper.get('[data-testid="document-row-manual"]').element.closest("[inert]")).toBeNull();
    } finally {
      wrapper.unmount();
      scope.stop();
      setHostBridgeForTesting(null);
    }
  });

  it("distinguishes loaded results from a selection when another page arrives", async () => {
    const first = entry({ documentId: "11111111-1111-4111-8111-111111111111", entryHandle: "first",
      displayName: "报告.txt", relativePath: "甲/报告.txt" });
    const last = entry({ documentId: "22222222-2222-4222-8222-222222222222", entryHandle: "last",
      displayName: "报告.txt", relativePath: "乙/报告.txt" });
    const request = vi.fn()
      .mockResolvedValueOnce({ topologyRevision: 1, entries: [first], nextCursor: "more" })
      .mockResolvedValueOnce({ topologyRevision: 1, entries: [last], nextCursor: null });
    setHostBridgeForTesting({ request, on: vi.fn(() => () => {}) } as unknown as HostBridge);
    const scope = effectScope();
    const service = scope.run(() => useDocumentWorkspaceService())!;
    const wrapper = mount(FileWorkspaceView, { attrs: { onIntent: service.dispatch } });
    const store = useDocumentWorkspaceStore();
    const summary = '[data-testid="file-result-summary"]';
    const selectAll = () => wrapper.get('[data-testid="document-row-first"]')
      .trigger("keydown", { ctrlKey: true, key: "a" });
    try {
      await flushPromises();
      expect(wrapper.get(summary).text()).toBe("已加载 1 项 · 还有更多");
      await selectAll();
      expect(wrapper.get(".selection-count").text()).toBe("已选择 1 项");
      await wrapper.get('[data-testid="document-load-more"]').trigger("click");
      await flushPromises();
      expect(wrapper.get(summary).text()).toBe("已加载 2 项");
      expect(wrapper.get(".selection-count").text()).toBe("已选择 1 项");
      expect(store.selectedHandles).toEqual(["first"]);
      await selectAll();
      expect(wrapper.get(".selection-count").text()).toBe("已选择 2 项");
      expect(store.selectedHandles).toEqual(["first", "last"]);
      expect(request.mock.calls.filter(([type]) => type === "document.listRequested")).toHaveLength(2);
      store.setQuery("其他");
      await wrapper.vm.$nextTick();
      expect(wrapper.find(summary).exists()).toBe(false);
      store.beginLoad();
      store.setFailed("读取失败");
      await flushPromises();
      expect(wrapper.find(summary).exists()).toBe(false);
      expect(wrapper.text()).toContain("读取失败");
    } finally {
      wrapper.unmount();
      scope.stop();
      setHostBridgeForTesting(null);
    }
  });

  it("keeps a 101-file selection visible but inoperable until all its grants are refreshed", async () => {
    const first = Array.from({ length: 100 }, (_, i) => entry({
      documentId: "11111111-1111-4111-8111-" + String(i).padStart(12, "0"),
      entryHandle: "old-" + i, displayName: "报告" + i + ".txt", capabilities: ["open"],
    }));
    const last = entry({ documentId: "22222222-2222-4222-8222-222222222222", entryHandle: "tail",
      displayName: "旧名.txt", capabilities: ["open"] });
    let finish!: (page: unknown) => void;
    const request = vi.fn()
      .mockResolvedValueOnce({ topologyRevision: 1, entries: first, nextCursor: "more" })
      .mockResolvedValueOnce({ topologyRevision: 1, entries: [last], nextCursor: null })
      .mockResolvedValueOnce({ topologyRevision: 2, nextCursor: "fresh",
        entries: first.map((item, i) => ({ ...item, entryHandle: "fresh-" + i })) })
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    setHostBridgeForTesting({ request, on: vi.fn(() => () => {}) } as unknown as HostBridge);
    const scope = effectScope();
    const service = scope.run(() => useDocumentWorkspaceService())!;
    const wrapper = mount(FileWorkspaceView, { attrs: { onIntent: service.dispatch } });
    const store = useDocumentWorkspaceStore();
    try {
      await flushPromises();
      await wrapper.get('[data-testid="document-load-more"]').trigger("click");
      await flushPromises();
      await wrapper.get('[data-testid="document-row-tail"]').trigger("click");
      service.refreshChangedDocuments();
      await flushPromises();
      expect(request).toHaveBeenLastCalledWith("document.listRequested",
        expect.objectContaining({ query: expect.objectContaining({ cursor: "fresh" }) }));
      expect(store.primaryHandle).toBe("tail");
      const row = wrapper.get('[data-testid="document-row-old-0"]');
      expect(row.element.closest("[inert]")).not.toBeNull();
      expect(wrapper.get(".file-selection-actions").attributes("inert")).toBeDefined();
      // Synthetic events bypass inert in jsdom. Guard the action at dispatch too.
      await row.trigger("dblclick");
      expect(request.mock.calls.some(([type]) => type === "document.openRequested")).toBe(false);
      finish({ topologyRevision: 2, nextCursor: null,
        entries: [{ ...last, entryHandle: "current", displayName: "新名.txt", relativePath: "新名.txt" }] });
      await flushPromises();
      expect(store.primaryHandle).toBe("current");
      const renamed = wrapper.get('[data-testid="document-row-current"]');
      expect(renamed.element.closest("[inert]")).toBeNull();
      await renamed.trigger("dblclick");
      expect(request).toHaveBeenLastCalledWith("document.openRequested", { entryHandle: "current" });
    } finally {
      wrapper.unmount();
      scope.stop();
      setHostBridgeForTesting(null);
    }
  });

  it("keeps single click for selection and double-click for open", async () => {
    const store = useDocumentWorkspaceStore();
    store.setEntries([
      entry({ documentId: "11111111-1111-4111-8111-111111111111", entryHandle: "doc-1", displayName: "方案.docx", extension: "docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", capabilities: ["open", "preview", "reveal", "history"] }),
    ]);
    const wrapper = mount(FileWorkspaceView);
    expect(wrapper.emitted("intent")?.[0]).toEqual([{
      type: "document.listRequested",
      scope: { kind: "global" },
      authority: "workspace",
      query: expect.objectContaining({ logic: "and", limit: 100, cursor: null }),
    }]);
    const row = wrapper.get('[data-testid="document-row-doc-1"]');
    const countBeforeClick = wrapper.emitted("intent")?.length ?? 0;
    await row.trigger("click");
    expect(store.selectedHandles).toEqual(["doc-1"]);
    expect(wrapper.emitted("intent")?.length).toBe(countBeforeClick);
    await row.trigger("dblclick");
    expect(wrapper.emitted("intent")?.at(-1)).toEqual([{ type: "document.openRequested", entryHandle: "doc-1" }]);
  });

  it("moves the Inspector tab stop through the closed history capability", async () => {
    const store = useDocumentWorkspaceStore();
    const protection = useWorkspaceProtectionStore();
    const selected = entry({
      documentId: "17171717-1717-4717-8717-171717171717",
      entryHandle: "keyboard-history",
      displayName: "键盘历史.txt",
      capabilities: ["preview", "history"],
    });
    const revision = fileRevision(
      selected.documentId,
      "18181818-1818-4818-8818-181818181818",
    );
    store.setEntries([selected]);
    protection.setFileTree({
      documentId: selected.documentId,
      effectiveRevisionId: revision.revisionId,
      revisions: [revision],
    });
    const wrapper = mount(FileWorkspaceView, { attachTo: document.body });
    await wrapper.get('[data-testid="document-row-keyboard-history"]').trigger("click");
    const tabs = wrapper.get('[role="tablist"]').findAll('[role="tab"]');
    const [previewTab, historyTab] = tabs;

    expect(tabs).toHaveLength(2);
    expect(previewTab.attributes("tabindex")).toBe("0");
    expect(historyTab.attributes("tabindex")).toBe("-1");
    (previewTab.element as HTMLElement).focus();

    await previewTab.trigger("keydown", { key: "ArrowRight" });
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();

    expect(document.activeElement).toBe(historyTab.element);
    expect(previewTab.attributes("aria-selected")).toBe("false");
    expect(previewTab.attributes("tabindex")).toBe("-1");
    expect(historyTab.attributes("aria-selected")).toBe("true");
    expect(historyTab.attributes("tabindex")).toBe("0");
    expect(store.inspectorTab).toBe("history");
    expect(wrapper.find(`[data-revision-id="${revision.revisionId}"]`).exists()).toBe(true);
    expect(wrapper.emitted("workspaceV2Action")).toEqual([[
      {
        method: "fileHistory.readTree",
        params: { documentId: selected.documentId },
      },
    ]]);

    await historyTab.trigger("keydown", { key: "ArrowLeft" });
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();

    expect(document.activeElement).toBe(previewTab.element);
    expect(previewTab.attributes("aria-selected")).toBe("true");
    expect(previewTab.attributes("tabindex")).toBe("0");
    expect(historyTab.attributes("aria-selected")).toBe("false");
    expect(historyTab.attributes("tabindex")).toBe("-1");
    expect(store.inspectorTab).toBe("preview");
    expect(wrapper.find(`[data-revision-id="${revision.revisionId}"]`).exists()).toBe(false);
    expect(wrapper.emitted("workspaceV2Action")).toHaveLength(1);

    await previewTab.trigger("click");
    expect(store.inspectorTab).toBe("preview");

    await previewTab.trigger("keydown", { key: "ArrowLeft" });
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    expect(document.activeElement).toBe(historyTab.element);
    expect(store.inspectorTab).toBe("history");
    expect(wrapper.emitted("workspaceV2Action")).toHaveLength(2);

    await historyTab.trigger("keydown", { key: "ArrowRight" });
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();
    expect(document.activeElement).toBe(previewTab.element);
    expect(store.inspectorTab).toBe("preview");
    expect(wrapper.emitted("workspaceV2Action")).toHaveLength(2);
  });

  it("keeps a primary document's multi-selection when its inspector opens history", async () => {
    const store = useDocumentWorkspaceStore();
    const first = entry({
      documentId: "12121212-1212-4212-8212-121212121212",
      entryHandle: "multi-first",
      displayName: "第一份文档.txt",
      capabilities: ["history"],
    });
    const second = entry({
      documentId: "13131313-1313-4313-8313-131313131313",
      entryHandle: "multi-second",
      displayName: "第二份文档.txt",
      capabilities: ["history"],
    });
    store.setEntries([first, second]);
    const wrapper = mount(FileWorkspaceView);
    await wrapper.get('[data-testid="document-row-multi-first"]').trigger("click");
    await wrapper.get('[data-testid="document-row-multi-second"]').trigger("click", { ctrlKey: true });
    expect(store.selectedHandles).toEqual([first.entryHandle, second.entryHandle]);

    const historyTab = wrapper.get('[role="tablist"]')
      .findAll('[role="tab"]')
      .find((tab) => tab.text().includes("版本历史"));
    expect(historyTab).toBeDefined();
    await historyTab!.trigger("click");
    await wrapper.vm.$nextTick();

    expect(store.selectedHandles).toEqual([first.entryHandle, second.entryHandle]);
    expect(wrapper.emitted("workspaceV2Action")?.at(-1)).toEqual([{
      method: "fileHistory.readTree",
      params: { documentId: second.documentId },
    }]);
  });

  it("aligns history selection and projection when invoked for a non-primary document", async () => {
    const store = useDocumentWorkspaceStore();
    const protection = useWorkspaceProtectionStore();
    const first = entry({
      documentId: "14141414-1414-4414-8414-141414141414",
      entryHandle: "context-first",
      displayName: "主文档.txt",
      capabilities: ["history"],
    });
    const second = entry({
      documentId: "15151515-1515-4515-8515-151515151515",
      entryHandle: "context-second",
      displayName: "右键文档.txt",
      capabilities: ["history"],
    });
    const secondRevision = fileRevision(
      second.documentId,
      "16161616-1616-4616-8616-161616161616",
    );
    store.setEntries([first, second]);
    protection.setFileTree({
      documentId: second.documentId,
      effectiveRevisionId: secondRevision.revisionId,
      revisions: [secondRevision],
    });
    const wrapper = mount(FileWorkspaceView);
    await wrapper.get('[data-testid="document-row-context-second"]').trigger("click");
    await wrapper.get('[data-testid="document-row-context-first"]')
      .trigger("click", { ctrlKey: true });
    expect(store.primaryHandle).toBe(first.entryHandle);
    expect(store.selectedHandles).toEqual([second.entryHandle, first.entryHandle]);

    await wrapper.get('[data-testid="document-row-context-second"]')
      .trigger("contextmenu", { clientX: 20, clientY: 30 });
    await flushPromises();
    const historyAction = contextMenuItem("历史");
    await historyAction.trigger("click");
    await wrapper.vm.$nextTick();

    expect(store.primaryHandle).toBe(second.entryHandle);
    expect(store.selectedHandles).toEqual([second.entryHandle]);
    expect(wrapper.emitted("workspaceV2Action")?.at(-1)).toEqual([{
      method: "fileHistory.readTree",
      params: { documentId: second.documentId },
    }]);
    expect(wrapper.find(`[data-revision-id="${secondRevision.revisionId}"]`).exists()).toBe(true);
  });

  it("uses the same timestamp in file properties and the list when a revision has no valid clock", async () => {
    const store = useDocumentWorkspaceStore();
    store.setEntries([entry({ documentId: "11111111-1111-4111-8111-111111111111",
      entryHandle: "old", displayName: "旧档案.txt", effectiveRevisionCreatedAt: "unknown" })]);
    const wrapper = mount(FileWorkspaceView);
    try {
      const row = wrapper.get('[data-testid="document-row-old"]');
      await row.trigger("contextmenu", { clientX: 20, clientY: 30 });
      await flushPromises();
      await contextMenuItem("属性").trigger("click");
      await flushPromises();
      const properties = document.body.querySelector(".document-properties");
      expect(row.get(".file-time").text()).toBe("—");
      expect(properties?.querySelector("dd:last-child")?.textContent).toBe(row.get(".file-time").text());
    } finally {
      wrapper.unmount();
    }
  });

  it("offers relink instead of reveal for a missing workspace document", async () => {
    const store = useDocumentWorkspaceStore();
    store.setEntries([
      entry({ documentId: "22222222-2222-4222-8222-222222222222", entryHandle: "missing", displayName: "预算.xlsx", availability: "missing", capabilities: ["relink", "history"] }),
    ]);
    const wrapper = mount(FileWorkspaceView);
    await wrapper.get('[data-testid="document-row-missing"]').trigger("contextmenu", { clientX: 20, clientY: 30 });
    await flushPromises();
    const menu = contextMenu();
    expect(menu.text()).toContain("重新定位");
    expect(menu.text()).not.toContain("在资源管理器中显示");
    await contextMenuItem("重新定位").trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)).toEqual([{
      type: "document.relinkRequested",
      handle: "missing",
    }]);
  });

  it("opens the revision tree for a missing document with history capability", async () => {
    const store = useDocumentWorkspaceStore();
    const protection = useWorkspaceProtectionStore();
    const missingDocument = entry({
      documentId: "25252525-2525-4252-8252-252525252525",
      entryHandle: "missing-history",
      displayName: "已删除的方案.docx",
      availability: "missing",
      capabilities: ["relink", "history"],
    });
    const revision = fileRevision(
      missingDocument.documentId,
      "24242424-2424-4242-8242-242424242424",
      { deviceId: "23232323-2323-4232-8232-232323232323" },
    );
    store.setEntries([missingDocument]);
    protection.setFileTree({
      documentId: missingDocument.documentId,
      effectiveRevisionId: revision.revisionId,
      revisions: [revision],
    });
    const wrapper = mount(FileWorkspaceView);
    const row = wrapper.get('[data-testid="document-row-missing-history"]');

    await row.trigger("contextmenu", { clientX: 20, clientY: 30 });
    await flushPromises();
    const historyAction = contextMenuItem("历史");
    await historyAction.trigger("click");
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("workspaceV2Action")?.at(-1)).toEqual([{
      method: "fileHistory.readTree",
      params: { documentId: missingDocument.documentId },
    }]);
    expect(wrapper.find(`[data-revision-id="${revision.revisionId}"]`).exists()).toBe(true);
  });

  it("does not offer history or read a tree for a missing document without history capability", async () => {
    const store = useDocumentWorkspaceStore();
    const missingDocument = entry({
      documentId: "26262626-2626-4262-8262-262626262626",
      entryHandle: "missing-without-history",
      displayName: "无历史的缺失文件.txt",
      availability: "missing",
      capabilities: ["relink"],
    });
    store.setEntries([missingDocument]);
    const wrapper = mount(FileWorkspaceView);
    await wrapper.get('[data-testid="document-row-missing-without-history"]').trigger("click");

    const previewTab = wrapper.get('[role="tablist"] [role="tab"]');
    expect(previewTab.text()).not.toContain("版本历史");
    expect(previewTab.attributes("tabindex")).toBe("0");
    await previewTab.trigger("keydown", { key: "ArrowRight" });
    await wrapper.vm.$nextTick();
    expect(store.inspectorTab).toBe("preview");
    await wrapper.get('[data-testid="document-row-missing-without-history"]')
      .trigger("contextmenu", { clientX: 20, clientY: 30 });
    await flushPromises();
    expect(contextMenu().text()).not.toContain("版本历史");
    expect(wrapper.emitted("workspaceV2Action")?.some(
      ([action]) => (action as { method: string }).method === "fileHistory.readTree",
    )).not.toBe(true);
  });

  it.each(["revoked", "removed"] as const)(
    "rejects a stale history menu after the host has %s its authority entry",
    async (hostChange) => {
      const store = useDocumentWorkspaceStore();
      const document = entry({
        documentId: "30303030-3030-4030-8030-303030303030",
        entryHandle: "stale-history-menu",
        displayName: "旧菜单.txt",
        capabilities: ["history"],
      });
      store.setEntries([document]);
      const wrapper = mount(FileWorkspaceView);
      const row = wrapper.get('[data-testid="document-row-stale-history-menu"]');
      await row.trigger("click");
      await row.trigger("contextmenu", { clientX: 20, clientY: 30 });
      await flushPromises();
      const staleHistoryAction = contextMenuItem("历史");
      expect(staleHistoryAction).toBeDefined();

      store.setEntries(hostChange === "revoked" ? [{ ...document, capabilities: [] }] : []);
      await wrapper.vm.$nextTick();
      const actionCount = wrapper.emitted("workspaceV2Action")?.length ?? 0;
      await staleHistoryAction!.trigger("click");
      await wrapper.vm.$nextTick();

      expect(wrapper.emitted("workspaceV2Action") ?? []).toHaveLength(actionCount);
      expect(store.inspectorTab).toBe("preview");
    },
  );

  it("falls back to preview when a host refresh revokes the active history capability", async () => {
    const store = useDocumentWorkspaceStore();
    const protection = useWorkspaceProtectionStore();
    const documentId = "27272727-2727-4272-8272-272727272727";
    const revisionId = "28282828-2828-4282-8282-282828282828";
    const documentWithHistory = entry({
      documentId,
      entryHandle: "history-revoked",
      displayName: "历史被撤销.txt",
      effectiveRevisionId: revisionId,
      capabilities: ["history"],
    });
    const revision = fileRevision(documentId, revisionId, {
      deviceId: "29292929-2929-4292-8292-292929292929",
    });
    store.setEntries([documentWithHistory]);
    protection.setFileTree({ documentId, effectiveRevisionId: revisionId, revisions: [revision] });
    const wrapper = mount(FileWorkspaceView);
    const row = wrapper.get('[data-testid="document-row-history-revoked"]');
    await row.trigger("click");
    await row.trigger("contextmenu", { clientX: 20, clientY: 30 });
    await flushPromises();
    const historyAction = contextMenuItem("历史");
    await historyAction.trigger("click");
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[role="tab"][aria-selected="true"]').text()).toContain("版本历史");
    expect(wrapper.find(`[data-revision-id="${revisionId}"]`).exists()).toBe(true);

    store.setEntries([{ ...documentWithHistory, capabilities: [] }]);
    await wrapper.vm.$nextTick();

    expect(store.inspectorTab).toBe("preview");
    expect(wrapper.get('[role="tab"][aria-selected="true"]').text()).toContain("预览");
    expect(wrapper.get('[role="tablist"]').text()).not.toContain("版本历史");
    expect(wrapper.find(`[data-revision-id="${revisionId}"]`).exists()).toBe(false);

    const actionCount = wrapper.emitted("workspaceV2Action")?.length ?? 0;
    store.setEntries([documentWithHistory]);
    await wrapper.vm.$nextTick();

    expect(store.inspectorTab).toBe("preview");
    expect(wrapper.get('[role="tab"][aria-selected="true"]').text()).toContain("预览");
    expect(wrapper.find(`[data-revision-id="${revisionId}"]`).exists()).toBe(false);
    expect(wrapper.emitted("workspaceV2Action") ?? []).toHaveLength(actionCount);
  });

  it("exposes import and forwards dropped DOM Files without reading them", async () => {
    const wrapper = mount(FileWorkspaceView);
    await wrapper.get('[data-testid="document-import"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)).toEqual([{
      type: "document.importRequested",
      scope: { kind: "global" },
    }]);

    const droppedFile = new File(["not-read-by-web"], "private-name.txt", { type: "text/plain" });
    const dataTransfer = {
      types: ["Files"],
      dropEffect: "none",
      files: [droppedFile],
    };
    await wrapper.get('[data-testid="file-workspace"]').trigger("dragenter", { dataTransfer });
    expect(wrapper.find('[data-testid="external-drop-zone"]').exists()).toBe(true);
    await wrapper.get('[data-testid="file-workspace"]').trigger("drop", { dataTransfer });
    const dropIntent = wrapper.emitted("intent")?.at(-1)?.[0] as {
      type: string;
      scope: { kind: string };
      files: readonly File[];
    };
    expect(dropIntent.type).toBe("document.externalDropRequested");
    expect(dropIntent.scope).toEqual({ kind: "global" });
    expect(dropIntent.files).toEqual([droppedFile]);
    expect(wrapper.find('[data-testid="drop-feedback"]').exists()).toBe(true);
  });

  it("turns an eligible row drag gesture into an opaque drag-out intent", async () => {
    const store = useDocumentWorkspaceStore();
    store.setEntries([
      entry({ documentId: "33333333-3333-4333-8333-333333333333", entryHandle: "drag-1", displayName: "brief.pdf", capabilities: ["open", "dragOut"] }),
    ]);
    const wrapper = mount(FileWorkspaceView);
    const row = wrapper.get('[data-testid="document-row-drag-1"]');
    expect(row.attributes("draggable")).toBe("true");
    await row.trigger("dragstart", { dataTransfer: { types: [], dropEffect: "none" } });
    expect(wrapper.emitted("intent")?.at(-1)).toEqual([{
      type: "document.dragOutRequested",
      handle: "drag-1",
    }]);
  });

  it("aligns the primary selection before dragging a different document", async () => {
    const store = useDocumentWorkspaceStore();
    const first = entry({
      documentId: "34343434-3434-4434-8434-343434343434",
      entryHandle: "drag-primary",
      displayName: "primary.txt",
      capabilities: ["dragOut"],
    });
    const second = entry({
      documentId: "35353535-3535-4535-8535-353535353535",
      entryHandle: "drag-target",
      displayName: "target.txt",
      capabilities: ["dragOut"],
    });
    store.setEntries([first, second]);
    const wrapper = mount(FileWorkspaceView);
    await wrapper.get('[data-testid="document-row-drag-primary"]').trigger("click");

    await wrapper.get('[data-testid="document-row-drag-target"]')
      .trigger("dragstart", { dataTransfer: { setData: vi.fn(), types: [] } });

    expect(store.primaryHandle).toBe(second.entryHandle);
    expect(store.selectedHandles).toEqual([second.entryHandle]);
    expect(wrapper.emitted("intent")?.at(-1)).toEqual([{
      type: "document.dragOutRequested",
      handle: second.entryHandle,
    }]);
  });

  it("forwards the busy diff cancel button to the closed host cancel intent", async () => {
    const store = useDocumentWorkspaceStore();
    store.setEntries([entry({
      documentId: "33333333-3333-4333-8333-333333333333",
      entryHandle: "diff-1",
      displayName: "compare.txt",
      effectiveRevisionId: "55555555-5555-4555-8555-555555555555",
      capabilities: ["history", "diff"],
    })]);
    const wrapper = mount(FileWorkspaceView);
    store.selectAt(0);
    store.showInspector("history");
    store.beginDiff(
      "diff-1",
      "44444444-4444-4444-8444-444444444444",
      "55555555-5555-4555-8555-555555555555",
    );
    await wrapper.vm.$nextTick();

    await wrapper.get('[data-testid="diff-busy"] button').trigger("click");

    expect(wrapper.emitted("intent")?.at(-1)).toEqual([{
      type: "document.diffCancelRequested",
      entryHandle: "diff-1",
      operationId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
    }]);
  });

  it("exports only an exportable ready comparison and copies real locations through the clipboard bridge", async () => {
    const sessionId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const historicalRevisionId = "33333333-3333-4333-8333-333333333333";
    const effectiveRevisionId = "55555555-5555-4555-8555-555555555555";
    const request = vi.fn(async (type: string): Promise<unknown> => {
      if (type === "clipboard.writeText") return { written: true };
      throw new Error(`unexpected bridge request: ${type}`);
    });
    setHostBridgeForTesting({ request, on: () => () => undefined } as unknown as HostBridge);
    const store = useDocumentWorkspaceStore();
    store.setEntries([entry({
      documentId: "33333333-3333-4333-8333-333333333333",
      entryHandle: "diff-2",
      displayName: "报价表.xlsx",
      relativePath: "docs/报价表.xlsx",
      effectiveRevisionId,
      capabilities: ["history", "diff"],
    })]);
    const wrapper = mount(FileWorkspaceView);
    store.selectAt(0);
    store.showInspector("history");
    const session = {
      contractVersion: "2.0", sessionId, entryHandle: "diff-2", historicalRevisionId, effectiveRevisionId,
      format: "xlsx", provider: "xlsxBuiltIn", fidelity: "structural",
      summary: { totalChangeGroups: 1, rawRevisionCount: 1, insertions: 0, deletions: 0, replacements: 1,
        moves: 0, formattingChanges: 0, tableChanges: 0, commentChanges: 0, otherChanges: 0 },
      coverage: { truncated: false, areas: [{ area: "worksheetValues", status: "covered" }, { area: "images", status: "notCovered" }] },
      warnings: ["partialCoverage"], canOpenComparisonArtifact: false, canExportComparisonArtifact: true,
    };
    const change: DocumentDiffChange = { changeId: "99999999-9999-4999-8999-999999999999", kind: "replace",
      location: { part: "worksheet", paragraphIndex: null, sectionIndex: null, nearestHeading: null, tableIndex: null,
        rowIndex: null, columnIndex: null, sheetName: "报价表", cellAddress: "D2" },
      before: { runs: [{ text: "=B2*C2", role: "context", bold: null, italic: null, underline: null, strike: null,
        fontSizePt: null, fontFamily: null, foreground: null, background: null, styleName: null }] },
      after: { runs: [{ text: "=B2*C2*(1-E2)", role: "inserted", bold: null, italic: null, underline: null, strike: null,
        fontSizePt: null, fontFamily: null, foreground: null, background: null, styleName: null }] }, confidence: "exact" };
    try {
      const generation = store.beginDiff("diff-2", historicalRevisionId, effectiveRevisionId);
      store.completeDiff(generation, parseDocumentDiffSessionResult({ outcome: "ready", failure: null, session }));
      store.completeDiffPage(generation, { outcome: "ready", failure: null, page: { sessionId, changes: [change], nextCursor: null } });
      await wrapper.vm.$nextTick();

      const exports = () => wrapper.emitted("intent")?.map((events) => events[0])
        .filter((intent) => (intent as { type: string }).type === "document.diffExportRequested");
      await wrapper.get('[data-testid="diff-export-html"]').trigger("click");
      await wrapper.get('[data-testid="diff-export-json"]').trigger("click");
      expect(exports()).toEqual([
        { type: "document.diffExportRequested", sessionId, format: "html" },
        { type: "document.diffExportRequested", sessionId, format: "json" },
      ]);
      expect(request).not.toHaveBeenCalled();

      await wrapper.get('[data-testid="diff-copy-location"]').trigger("click");
      await flushPromises();
      expect(request).toHaveBeenCalledExactlyOnceWith("clipboard.writeText", {
        text: "docs/报价表.xlsx · 工作表 · 报价表 · D2 · part=worksheet sheetName=报价表 cellAddress=D2",
      });
      expect(wrapper.get('[data-testid="diff-copy-location"]').text()).toBe("已复制位置");

      // A session without a host-declared export path exposes no export intent even if asked directly.
      store.completeDiff(generation, parseDocumentDiffSessionResult({ outcome: "ready", failure: null,
        session: { ...session, sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", canExportComparisonArtifact: false } }));
      await wrapper.vm.$nextTick();
      expect(wrapper.find('[data-testid="diff-export-html"]').exists()).toBe(false);
      wrapper.getComponent(DocumentInspector).vm.$emit("exportFileDiff", "html");
      await flushPromises();
      expect(wrapper.emitted("intent")?.map((events) => (events[0] as { type: string }).type)
        .filter((type) => type === "document.diffExportRequested")).toHaveLength(2);
    } finally {
      wrapper.unmount();
      setHostBridgeForTesting(null);
    }
  });

  it("confirms a recoverable unlink with the current effective revision CAS", async () => {
    const store = useDocumentWorkspaceStore();
    store.setEntries([entry({
      documentId: "44444444-4444-4444-8444-444444444444",
      entryHandle: "unlink-1",
      displayName: "可恢复.txt",
      effectiveRevisionId: "55555555-5555-4555-8555-555555555555",
      capabilities: ["open", "history", "unlink"],
    })]);
    const wrapper = mount(FileWorkspaceView, {
      global: {
        stubs: {
          teleport: true,
          transition: false,
        },
      },
    });
    await wrapper.get('[data-testid="document-row-unlink-1"]')
      .trigger("contextmenu", { clientX: 20, clientY: 30 });
    await wrapper.get('[data-testid="document-unlink"]').trigger("click");
    expect(wrapper.text()).toContain("版本历史会按保留策略保存");
    await wrapper.get('[data-testid="document-unlink-confirm"]').trigger("click");
    expect(wrapper.emitted("workspaceV2Action")?.at(-1)).toEqual([{
      method: "fileHistory.unlink",
      params: {
        documentId: "44444444-4444-4444-8444-444444444444",
        expectedEffectiveRevisionId: "55555555-5555-4555-8555-555555555555",
      },
    }]);
  });

  it("shows only the local workspace source without a second placeholder source", () => {
    const wrapper = mount(FileWorkspaceView);
    expect(wrapper.find(".authority-switch").exists()).toBe(false);
  });

  it("requires an explicit identity decision for ambiguous external changes", async () => {
    const store = useDocumentWorkspaceStore();
    const protection = useWorkspaceProtectionStore();
    store.setEntries([entry({
      documentId: "11111111-1111-4111-8111-111111111111",
      entryHandle: "candidate-1",
      displayName: "原方案.docx",
      effectiveRevisionId: "22222222-2222-4222-8222-222222222222",
      capabilities: ["open", "history"],
    })]);
    protection.setPendingFileChanges([{
      changeId: "33333333-3333-4333-8333-333333333333",
      relativePath: "归档/方案.docx",
      missing: false,
      observedHash: `sha256:${"ab".repeat(32)}`,
      observedSize: 1024,
      reason: "ambiguous identity",
      candidateDocumentIds: ["11111111-1111-4111-8111-111111111111"],
      createdAt: "2026-07-28T09:00:00Z",
      updatedAt: "2026-07-28T09:00:00Z",
    }]);
    const wrapper = mount(FileWorkspaceView, {
      global: {
        stubs: {
          teleport: true,
          transition: false,
        },
      },
    });

    expect(wrapper.get('[data-testid="pending-file-change-alert"]').text())
      .toContain("1");
    await wrapper.get('[data-testid="pending-file-change-alert"] button')
      .trigger("click");
    expect(wrapper.text()).toContain("VibeTable 不会猜测文件身份");
    await wrapper.get(
      '[data-testid="pending-move-33333333-3333-4333-8333-333333333333"]',
    ).trigger("click");

    expect(wrapper.emitted("workspaceV2Action")?.at(-1)).toEqual([{
      method: "fileHistory.applyPendingChange",
      params: {
        changeId: "33333333-3333-4333-8333-333333333333",
        action: "move",
        documentId: "11111111-1111-4111-8111-111111111111",
        expectedEffectiveRevisionId: "22222222-2222-4222-8222-222222222222",
      },
    }]);
  });

  it("submits a pending file search once on Enter or refresh, ignoring IME confirmation", async () => {
    vi.useFakeTimers();
    const store = useDocumentWorkspaceStore();
    const wrapper = mount(FileWorkspaceView);
    store.setPage([], "previous", 1, false);
    const input = wrapper.get(".file-search input");
    await input.setValue("发票");
    await input.trigger("keydown", { key: "Enter", isComposing: true });
    expect(wrapper.emitted("intent")).toHaveLength(1);
    expect(wrapper.find('[data-testid="document-load-more"]').exists()).toBe(false);
    await input.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("intent")).toHaveLength(2);
    vi.advanceTimersByTime(300);
    await input.setValue("收据");
    await wrapper.get('[data-testid="document-refresh"]').trigger("click");
    vi.advanceTimersByTime(300);
    expect(wrapper.emitted("intent")).toHaveLength(3);
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
      query: { cursor: null, filters: expect.arrayContaining([{ field: "displayName", operator: "contains", value: "收据" }]) },
    });
    wrapper.unmount();
  });

  it("scopes the full query to direct references and never shows a previous list after a failed change", async () => {
    const store = useDocumentWorkspaceStore();
    store.setQuery("report");
    const wrapper = mount(FileWorkspaceView);
    const select = wrapper.findAllComponents(NSelect).find(item => item.attributes("data-testid") === "file-reference-filter")!;
    const query = () => (wrapper.emitted("intent")!.at(-1)![0] as { query: unknown }).query;
    expect(query()).not.toHaveProperty("referenceState");
    store.setPage([entry({ entryHandle: "old", displayName: "report.txt", documentId: "one" })], "old-page", 1, false);
    select.vm.$emit("update:value", "unlinked");
    await wrapper.vm.$nextTick();
    expect(query()).toMatchObject({
      referenceState: "unlinked", cursor: null, filters: [{ field: "displayName", value: "report" }],
    });
    expect(store.entries).toHaveLength(0);
    store.setFailed("无法读取记录引用");
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".file-empty").text()).toContain("无法读取记录引用");
    await wrapper.get(".file-empty button").trigger("click");
    expect(query()).toMatchObject({ referenceState: "unlinked", cursor: null });
    store.setPage([entry({ entryHandle: "fresh", displayName: "report.txt", documentId: "two" })], "page-two", 1, false);
    await wrapper.vm.$nextTick();
    await wrapper.get('[data-testid="document-load-more"]').trigger("click");
    expect(query()).toMatchObject({ referenceState: "unlinked", cursor: "page-two" });
    select.vm.$emit("update:value", "linked");
    expect(query()).toMatchObject({ referenceState: "linked", cursor: null });
    store.setEntries([]);
    await wrapper.vm.$nextTick();
    await wrapper.get(".file-empty button").trigger("click");
    expect(select.props("value")).toBe("all");
    expect(query()).not.toHaveProperty("referenceState");
    wrapper.unmount();
  });

  it("shows invalid byte values, normalizes extensions and offers recovery for empty filters", async () => {
    const wrapper = mount(FileWorkspaceView);
    await wrapper.get('[data-testid="file-filter-toggle"]').trigger("click");
    const field = wrapper.getComponent('[data-testid="file-filter-field"]') as VueWrapper;
    field.vm.$emit("update:value", "sizeBytes");
    await wrapper.vm.$nextTick();
    const input = wrapper.get('[data-testid="file-filter-value"] input');
    for (const bad of ["-1", "0.5", "1e4", "9007199254740992"]) {
      await input.setValue(bad);
      await wrapper.get('[data-testid="file-filter-add"]').trigger("click");
      expect(wrapper.get('[role="alert"]').text()).toContain("整数");
      expect(wrapper.emitted("intent")).toHaveLength(1);
    }
    field.vm.$emit("update:value", "extension");
    await wrapper.vm.$nextTick();
    await input.setValue(" .PDF ");
    await wrapper.get('[data-testid="file-filter-add"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
      query: { filters: [{ field: "extension", operator: "eq", value: "pdf" }] },
    });
    useDocumentWorkspaceStore().setEntries([]);
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".file-empty").text()).toContain("没有匹配的文件");
    await wrapper.get(".file-empty button").trigger("click");
    expect(wrapper.find('[data-testid="file-filter-chip-0"]').exists()).toBe(false);
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
      query: { filters: [{ field: "status", operator: "eq", value: "active" }] },
    });
    wrapper.unmount();
  });

  it("constrains status and revision filters and labels the selected UTC instant", async () => {
    const wrapper = mount(FileWorkspaceView);
    await wrapper.get('[data-testid="file-filter-toggle"]').trigger("click");
    const field = wrapper.getComponent('[data-testid="file-filter-field"]') as VueWrapper;
    const add = wrapper.get('[data-testid="file-filter-add"]');
    field.vm.$emit("update:value", "status");
    await wrapper.vm.$nextTick();
    const status = wrapper.getComponent('[data-testid="file-filter-value"]') as VueWrapper;
    status.vm.$emit("update:value", "deleted");
    await add.trigger("click");
    expect(wrapper.get('[data-testid="file-filter-chip-0"]').text()).toContain("已删除");
    field.vm.$emit("update:value", "effectiveRevisionCreatedAt");
    await wrapper.vm.$nextTick();
    await add.trigger("click");
    expect(wrapper.get('[role="alert"]').text()).toContain("UTC");
    (wrapper.getComponent('[data-testid="file-filter-operator"]') as VueWrapper).vm.$emit("update:value", "before");
    await wrapper.get('input[type="datetime-local"]').setValue("2026-08-12T11:27:45");
    await add.trigger("click");
    expect(wrapper.get('[data-testid="file-filter-chip-1"]').text()).toContain("2026-08-12 11:27:45 UTC");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
      query: { filters: [
        { field: "status", operator: "eq", value: "deleted" },
        { field: "effectiveRevisionCreatedAt", operator: "before", value: "2026-08-12T11:27:45.000Z" },
      ] },
    });
    wrapper.unmount();
  });

  it("builds typed metadata queries, debounces search, and preserves pagination cursors", async () => {
    vi.useFakeTimers();
    const store = useDocumentWorkspaceStore();
    const wrapper = mount(FileWorkspaceView);
    const countAfterMount = wrapper.emitted("intent")?.length ?? 0;
    expect(wrapper.find('[data-testid="file-filter-field"]').exists()).toBe(false);
    await wrapper.get('[data-testid="file-filter-toggle"]').trigger("click");
    const field = wrapper.getComponent('[data-testid="file-filter-field"]') as VueWrapper;
    const value = wrapper.getComponent('[data-testid="file-filter-value"]') as VueWrapper;
    field.vm.$emit("update:value", "sizeBytes");
    await wrapper.vm.$nextTick();
    (wrapper.getComponent('[data-testid="file-filter-operator"]') as VueWrapper)
      .vm.$emit("update:value", "gte");

    value.vm.$emit("update:value", "not-a-number");
    await wrapper.get('[data-testid="file-filter-add"]').trigger("click");
    expect(wrapper.emitted("intent")).toHaveLength(countAfterMount);

    value.vm.$emit("update:value", "2048");
    await wrapper.get('[data-testid="file-filter-add"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
      type: "document.listRequested",
      query: { logic: "and", filters: [{ field: "sizeBytes", operator: "gte", value: 2048 }] },
    });

    store.setQuery("  report  ");
    await wrapper.vm.$nextTick();
    vi.advanceTimersByTime(220);
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
      query: { filters: [
        { field: "displayName", operator: "contains", value: "report" },
        { field: "sizeBytes", operator: "gte", value: 2048 },
      ] },
    });

    const logic = wrapper.getComponent('[data-testid="file-filter-logic"]') as VueWrapper;
    logic.vm.$emit("update:value", "or");
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({ query: { logic: "or" } });

    store.setPage([], "opaque-cursor", 9, false);
    await wrapper.vm.$nextTick();
    await wrapper.get('[data-testid="document-load-more"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
      query: { cursor: "opaque-cursor" },
    });
    store.beginLoad();
    const beforeBusyPage = wrapper.emitted("intent")?.length;
    await wrapper.get('[data-testid="document-load-more"]').trigger("click");
    expect(wrapper.emitted("intent")).toHaveLength(beforeBusyPage!);

    store.setPage([], null, 10, false);
    await wrapper.get('[data-testid="file-filter-chip-0"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
      query: { filters: [{ field: "displayName", value: "report" }] },
    });
    wrapper.unmount();
  });

  it("ignores non-file drags and tracks nested native file drag state", async () => {
    vi.useFakeTimers();
    const wrapper = mount(FileWorkspaceView);
    const workspace = wrapper.get('[data-testid="file-workspace"]');
    const nonFile = { types: ["text/plain"], dropEffect: "none", files: [] };
    await workspace.trigger("dragenter", { dataTransfer: nonFile });
    await workspace.trigger("dragover", { dataTransfer: nonFile });
    await workspace.trigger("dragleave", { dataTransfer: nonFile });
    await workspace.trigger("drop", { dataTransfer: nonFile });
    expect(wrapper.find('[data-testid="external-drop-zone"]').exists()).toBe(false);

    const transfer = { types: ["Files"], dropEffect: "none", files: [] as File[] };
    await workspace.trigger("dragenter", { dataTransfer: transfer });
    await workspace.trigger("dragenter", { dataTransfer: transfer });
    await workspace.trigger("dragover", { dataTransfer: transfer });
    expect(transfer.dropEffect).toBe("copy");
    await workspace.trigger("dragleave", { dataTransfer: transfer });
    expect(wrapper.find('[data-testid="external-drop-zone"]').exists()).toBe(true);
    await workspace.trigger("dragleave", { dataTransfer: transfer });
    expect(wrapper.find('[data-testid="external-drop-zone"]').exists()).toBe(false);

    await workspace.trigger("drop", { dataTransfer: transfer });
    expect(wrapper.find('[data-testid="drop-feedback"]').exists()).toBe(true);
    vi.advanceTimersByTime(3_200);
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="drop-feedback"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("dismisses an open menu when the host replaces the list grants", async () => {
    const store = useDocumentWorkspaceStore();
    const selected = entry({ documentId: "d", entryHandle: "old", displayName: "report.txt", capabilities: ["open"] });
    store.setEntries([selected]);
    const wrapper = mount(FileWorkspaceView);
    try {
      await wrapper.get('[data-testid="document-row-old"]').trigger("contextmenu", { clientX: 1, clientY: 2 });
      await flushPromises();
      expect(contextMenuItem("选择应用打开").exists()).toBe(true);
      store.setEntries([{ ...selected, entryHandle: "new", capabilities: [] }]);
      await flushPromises();
      expect(wrapper.findComponent(DocumentContextMenu).exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it("opens the application chooser with only the selected file grant", async () => {
    const bridge = vi.spyOn(useHostBridge(), "request").mockResolvedValue({});
    useDocumentWorkspaceStore().setEntries([
      entry({ documentId: "d", entryHandle: "approved", displayName: "report.txt", capabilities: ["open"] }),
    ]);
    const wrapper = mount(FileWorkspaceView);
    try {
      await wrapper.get('[data-testid="document-row-approved"]').trigger("contextmenu", { clientX: 1, clientY: 2 });
      await flushPromises();
      await contextMenuItem("选择应用打开").trigger("click");
      await flushPromises();
      expect(bridge).toHaveBeenCalledWith("document.openRequested", {
        entryHandle: "approved", mode: "chooseApplication",
      });
    } finally {
      wrapper.unmount();
    }
  });

  it("routes context actions and revision operations through closed intents", async () => {
    const store = useDocumentWorkspaceStore();
    const protection = useWorkspaceProtectionStore();
    const selected = entry({
      documentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      entryHandle: "history-1",
      displayName: "history.txt",
      effectiveRevisionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      capabilities: ["open", "preview", "reveal", "relink", "history", "unlink", "dragOut", "diff"],
    });
    store.setEntries([selected]);
    store.selectAt(0);
    const revision = fileRevision(
      selected.documentId,
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      { deviceId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
    );
    protection.setFileTree({
      documentId: selected.documentId,
      effectiveRevisionId: selected.effectiveRevisionId!,
      revisions: [revision],
    });
    const wrapper = mount(FileWorkspaceView);
    store.selectAt(0);
    await wrapper.vm.$nextTick();

    for (const action of ["open", "preview", "reveal", "relink", "dragOut", "history"] as const) {
      await wrapper.get('[data-testid="document-row-history-1"]')
        .trigger("contextmenu", { clientX: 1, clientY: 2 });
      wrapper.getComponent(DocumentContextMenu).vm.$emit("action", action, selected);
      await wrapper.vm.$nextTick();
    }
    expect(wrapper.emitted("intent")?.map((events) => (events[0] as { type: string }).type))
      .toEqual(expect.arrayContaining([
        "document.openRequested", "document.previewRequested", "document.revealRequested",
        "document.relinkRequested", "document.dragOutRequested",
      ]));
    expect(wrapper.emitted("workspaceV2Action")?.at(-1)?.[0]).toMatchObject({
      method: "fileHistory.readTree",
    });

    const inspector = wrapper.getComponent(DocumentInspector);
    inspector.vm.$emit("restoreFileRevision", selected, revision);
    inspector.vm.$emit("upgradeFileRevision", selected, revision);
    inspector.vm.$emit("activateFileRevision", selected, revision);
    inspector.vm.$emit("compareFileRevision", selected, revision);
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("workspaceV2Action")?.slice(-3).map((events) => (events[0] as { method: string }).method))
      .toEqual(["fileHistory.restore", "fileHistory.upgrade", "fileHistory.activateLeaf"]);
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
      type: "document.diffRequested",
      historicalRevisionId: revision.revisionId,
      expectedEffectiveRevisionId: selected.effectiveRevisionId,
    });

    protection.setFileTree({
      documentId: selected.documentId,
      effectiveRevisionId: revision.revisionId,
      revisions: [revision],
    });
    const beforeNoop = wrapper.emitted("intent")?.length;
    inspector.vm.$emit("compareFileRevision", selected, revision);
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("intent")).toHaveLength(beforeNoop!);
  });

  it("routes visible diff paging, close, and cancellation through the Inspector", async () => {
    const store = useDocumentWorkspaceStore();
    const protection = useWorkspaceProtectionStore();
    const selected = entry({
      documentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      entryHandle: "diff-controls",
      displayName: "changes.txt",
      effectiveRevisionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      capabilities: ["history", "diff"],
    });
    const historical = fileRevision(selected.documentId, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
    store.setEntries([selected]);
    protection.setFileTree({
      documentId: selected.documentId,
      effectiveRevisionId: selected.effectiveRevisionId!,
      revisions: [historical],
    });
    const wrapper = mount(FileWorkspaceView);
    store.selectAt(0);
    store.showInspector("history");
    const generation = store.beginDiff(selected.entryHandle, historical.revisionId, selected.effectiveRevisionId!);
    const sessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    expect(store.completeDiff(generation, {
      outcome: "ready", failure: null,
      session: {
        contractVersion: "2.0", sessionId, entryHandle: selected.entryHandle,
        historicalRevisionId: historical.revisionId,
        effectiveRevisionId: selected.effectiveRevisionId!,
        format: "text", provider: "builtIn", fidelity: "structural",
        summary: {
          totalChangeGroups: 2, rawRevisionCount: 2, insertions: 2, deletions: 0,
          replacements: 0, moves: 0, formattingChanges: 0, tableChanges: 0,
          commentChanges: 0, otherChanges: 0,
        },
        coverage: { truncated: false, areas: [{ area: "visibleText", status: "covered" }] },
        warnings: [], canOpenComparisonArtifact: false, canExportComparisonArtifact: false,
      },
    })).toBe(true);
    store.diffNextCursor = "opaque-next-page";
    await wrapper.vm.$nextTick();
    await wrapper.get('[data-testid="diff-next-page"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toEqual({
      type: "document.diffPageRequested", sessionId, cursor: "opaque-next-page", limit: 50,
    });
    await wrapper.get('[data-testid="diff-close"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)).toEqual([
      { type: "document.diffCloseRequested", sessionId },
    ]);
    store.beginDiff(selected.entryHandle, historical.revisionId, selected.effectiveRevisionId!);
    const operationId = store.diffTarget!.operationId;
    await wrapper.vm.$nextTick();
    await wrapper.get('[data-testid="diff-cancel"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toEqual({
      type: "document.diffCancelRequested", entryHandle: selected.entryHandle, operationId,
    });
    wrapper.unmount();
  });
  it("offers every fail-closed pending-file decision and closes when the queue drains", async () => {
    const store = useDocumentWorkspaceStore();
    const protection = useWorkspaceProtectionStore();
    const candidate = entry({
      documentId: "11111111-1111-4111-8111-111111111111",
      entryHandle: "candidate",
      displayName: "candidate.txt",
      effectiveRevisionId: "22222222-2222-4222-8222-222222222222",
    });
    store.setEntries([candidate]);
    const baseChange = {
      observedHash: `sha256:${"ab".repeat(32)}`,
      reason: "ambiguous",
      createdAt: "2026-08-12T00:00:00Z",
      updatedAt: "2026-08-12T00:00:00Z",
    } as const;
    protection.setPendingFileChanges([
      { ...baseChange, changeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", relativePath: "tiny.txt", missing: false, observedSize: 12, candidateDocumentIds: [] },
      { ...baseChange, changeId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", relativePath: "large.bin", missing: false, observedSize: 2 * 1024 * 1024, candidateDocumentIds: [candidate.documentId] },
      { ...baseChange, changeId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", relativePath: "gone.txt", missing: true, observedSize: 0, candidateDocumentIds: [candidate.documentId] },
    ]);
    const wrapper = mount(FileWorkspaceView, { global: { stubs: { teleport: true, transition: false } } });
    await wrapper.get('[data-testid="pending-file-change-alert"] button').trigger("click");
    expect(wrapper.text()).toContain("12 B");
    expect(wrapper.text()).toContain("2.0 MB");

    await wrapper.get('[data-testid="pending-new-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]').trigger("click");
    await wrapper.get('[data-testid="pending-dismiss-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]').trigger("click");
    const single = wrapper.get('[data-testid="pending-candidate-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"]');
    expect(single.text()).toContain(candidate.relativePath);
    expect(single.find("input[type=radio]").exists()).toBe(false);
    await wrapper.get('[data-testid="pending-copy-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"]').trigger("click");
    await wrapper.get('[data-testid="pending-delete-cccccccc-cccc-4ccc-8ccc-cccccccccccc"]').trigger("click");

    const actions = wrapper.emitted("workspaceV2Action")!.map((events) => events[0] as { params: { action: string; documentId: string | null } });
    expect(actions.map((action) => action.params.action)).toEqual(["new", "dismiss", "copy", "delete"]);
    expect(actions[0]!.params.documentId).toBeNull();
    expect(actions.at(-1)!.params.documentId).toBe(candidate.documentId);

    protection.setPendingFileChanges([]);
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="pending-change-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]').exists()).toBe(false);
  });

  it("renders loading and both failure recovery states", async () => {
    const store = useDocumentWorkspaceStore();
    store.beginLoad();
    const wrapper = mount(FileWorkspaceView);
    expect(wrapper.find(".file-skeleton").exists()).toBe(true);
    store.setFailed("offline");
    await wrapper.vm.$nextTick();
    expect(wrapper.find(".file-empty").text()).toContain("offline");
    await wrapper.find(".file-empty button").trigger("click");

    store.setEntries([entry({ documentId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", entryHandle: "one", displayName: "one.txt" })]);
    store.setFailed("stale");
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".file-error").text()).toContain("stale");
    await wrapper.get(".file-error button").trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({ type: "document.listRequested" });
  });

  // S40 depth-4096 regression: entering history shows a read in flight before
  // mounting the cached tree. In the app, the workspaceV2Action handler marks
  // fileHistory.readTree busy synchronously while the click flips the tab, so
  // every NEW history mount (first entry and re-entry after leaving the tab)
  // must defer the cached projection behind the loading state and mount the
  // fresh tree exactly once.
  it("defers each new history mount behind the readTree loading state", async () => {
    const store = useDocumentWorkspaceStore();
    const protection = useWorkspaceProtectionStore();
    const selected = entry({
      documentId: "45454545-4545-4545-8545-454545454545",
      entryHandle: "deferred-history",
      displayName: "深度历史.txt",
      capabilities: ["preview", "history"],
    });
    const cached = fileRevision(selected.documentId, "46464646-4646-4646-8646-464646464646");
    const fresh = fileRevision(
      selected.documentId,
      "47474747-4747-4747-8747-474747474747",
      { parentRevisionId: cached.revisionId, revisionOrdinal: 2, formalVersion: 2 },
    );
    store.setEntries([selected]);
    protection.setFileTree({
      documentId: selected.documentId,
      effectiveRevisionId: cached.revisionId,
      revisions: [cached],
    });
    const wrapper = mount(FileWorkspaceView, { attachTo: document.body });
    await wrapper.get('[data-testid="document-row-deferred-history"]').trigger("click");
    store.showInspector("history");
    const lease = protection.beginOperation("fileHistory.readTree");
    await wrapper.vm.$nextTick();

    expect(wrapper.get('[data-testid="file-history-loading"]').attributes("role")).toBe("status");
    expect(wrapper.find('[data-testid="file-revision-tree"]').exists()).toBe(false);
    expect(wrapper.find(`[data-revision-id="${cached.revisionId}"]`).exists()).toBe(false);

    protection.setFileTree({
      documentId: selected.documentId,
      effectiveRevisionId: fresh.revisionId,
      revisions: [cached, fresh],
    });
    protection.finishOperation(lease!);
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="file-history-loading"]').exists()).toBe(false);
    expect(wrapper.get(`[data-revision-id="${fresh.revisionId}"]`).attributes("aria-current"))
      .toBe("true");
    expect(wrapper.find(`[data-revision-id="${cached.revisionId}"]`).exists()).toBe(true);

    // While the tree stays mounted, a refresh read keeps the interactive tree.
    const refreshLease = protection.beginOperation("fileHistory.readTree");
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="file-history-loading"]').exists()).toBe(false);
    expect(wrapper.find(`[data-revision-id="${fresh.revisionId}"]`).exists()).toBe(true);
    protection.finishOperation(refreshLease!);

    // Leaving the tab unmounts the tree; re-entering the same document defers
    // the cached tree again instead of re-rendering it twice.
    store.showInspector("preview");
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="file-revision-tree"]').exists()).toBe(false);
    store.showInspector("history");
    const reentryLease = protection.beginOperation("fileHistory.readTree");
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="file-history-loading"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="file-revision-tree"]').exists()).toBe(false);

    const refreshed = fileRevision(
      selected.documentId,
      "50505050-5050-4050-8050-505050505050",
      { parentRevisionId: fresh.revisionId, revisionOrdinal: 3, formalVersion: 3 },
    );
    protection.setFileTree({
      documentId: selected.documentId,
      effectiveRevisionId: refreshed.revisionId,
      revisions: [cached, fresh, refreshed],
    });
    protection.finishOperation(reentryLease!);
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="file-history-loading"]').exists()).toBe(false);
    expect(wrapper.get(`[data-revision-id="${refreshed.revisionId}"]`).attributes("aria-current"))
      .toBe("true");
    wrapper.unmount();
  });

  it("recovers the cached history tree when a first readTree fails", async () => {
    const store = useDocumentWorkspaceStore();
    const protection = useWorkspaceProtectionStore();
    const selected = entry({
      documentId: "48484848-4848-4484-8848-484848484848",
      entryHandle: "failed-history",
      displayName: "失败恢复.txt",
      capabilities: ["history"],
    });
    const cached = fileRevision(selected.documentId, "49494949-4949-4949-8949-494949494949");
    store.setEntries([selected]);
    protection.setFileTree({
      documentId: selected.documentId,
      effectiveRevisionId: cached.revisionId,
      revisions: [cached],
    });
    const wrapper = mount(FileWorkspaceView, { attachTo: document.body });
    await wrapper.get('[data-testid="document-row-failed-history"]').trigger("click");
    store.showInspector("history");
    const lease = protection.beginOperation("fileHistory.readTree");
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="file-history-loading"]').exists()).toBe(true);

    protection.finishOperation(lease!, "workspace.read_failed");
    await wrapper.vm.$nextTick();

    expect(wrapper.find('[data-testid="file-history-loading"]').exists()).toBe(false);
    expect(wrapper.get(`[data-revision-id="${cached.revisionId}"]`).attributes("aria-current"))
      .toBe("true");
    wrapper.unmount();
  });
});
