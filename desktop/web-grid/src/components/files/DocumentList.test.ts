import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import DocumentList from "./DocumentList.vue";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";
import { getLocale, setLocale, t } from "@/i18n";
import { nextTick } from "vue";

function entry(entryHandle: string, capabilities: DocumentEntry["capabilities"] = []): DocumentEntry {
  return {
    documentId: `${entryHandle}-document`,
    entryHandle,
    authority: "workspace",
    availability: "available",
    capabilities,
    displayName: `${entryHandle}.txt`,
    relativePath: `${entryHandle}.txt`,
    extension: "txt",
    mimeType: "text/plain",
    sizeBytes: 12,
    effectiveRevisionCreatedAt: "2026-08-23T00:00:00Z",
    formalVersion: 1,
    status: "active",
  };
}

describe("DocumentList", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("moves the single grid tab stop and selection with vertical arrows without wrapping", async () => {
    const entries = [entry("document-a"), { ...entry("document-b"), sizeBytes: 2048 }];
    const select = vi.fn();
    const wrapper = mount(DocumentList, {
      attachTo: document.body,
      props: {
        entries,
        selectedHandles: [entries[0]!.entryHandle],
        primaryHandle: entries[0]!.entryHandle,
        onSelect: select,
      },
    });
    const first = wrapper.get('[data-testid="document-row-document-a"]');
    const second = wrapper.get('[data-testid="document-row-document-b"]');

    expect(first.attributes("tabindex")).toBe("0");
    expect(second.attributes("tabindex")).toBe("-1");
    expect(second.text()).toContain("2.0 KB");
    (first.element as HTMLElement).focus();
    await first.trigger("keydown", { key: "ArrowDown" });

    expect(document.activeElement).toBe(second.element);
    expect(select).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenLastCalledWith(1, { toggle: false, range: false });

    await second.trigger("keydown", { key: "ArrowDown" });
    expect(document.activeElement).toBe(second.element);
    expect(select).toHaveBeenCalledTimes(1);

    await second.trigger("keydown", { key: "ArrowUp" });
    expect(document.activeElement).toBe(first.element);
    expect(select).toHaveBeenLastCalledWith(0, { toggle: false, range: false });
    await first.trigger("keydown", { key: "ArrowUp" });
    expect(document.activeElement).toBe(first.element);
    expect(select).toHaveBeenCalledTimes(2);
  });

  it("extends the selection to the end, returns Home and suppresses repeated native opens", async () => {
    const wrapper = mount(DocumentList, {
      attachTo: document.body,
      props: {
        entries: [entry("a", ["open", "preview"]), entry("b"), entry("c")],
        selectedHandles: [], primaryHandle: null,
      },
    });
    const first = wrapper.get('[data-testid="document-row-a"]');
    const last = wrapper.get('[data-testid="document-row-c"]');
    await first.trigger("keydown", { key: "End", shiftKey: true });
    expect(wrapper.emitted("select")).toEqual([[2, { toggle: false, range: true }]]);
    expect(document.activeElement).toBe(last.element);
    await last.trigger("keydown", { key: "Home" });
    expect(document.activeElement).toBe(first.element);
    await first.trigger("keydown", { key: "Enter", isComposing: true });
    await first.trigger("keydown", { key: "Enter" });
    await first.trigger("keydown", { key: "Enter", repeat: true });
    await first.trigger("keydown", { key: " ", repeat: true });
    expect(wrapper.emitted("open")).toHaveLength(1);
    expect(wrapper.emitted("preview")).toBeUndefined();
    wrapper.unmount();
  });

  it("updates translated status, selection and keyboard index on reused file rows", async () => {
    const previousLocale = getLocale();
    const first = { ...entry("a"), availability: "missing" as const };
    const second = entry("b");
    const wrapper = mount(DocumentList, {
      props: { entries: [first, second], selectedHandles: [], primaryHandle: null },
    });
    try {
      const row = wrapper.get('[data-testid="document-row-a"]');
      setLocale(previousLocale === "zh-CN" ? "en-US" : "zh-CN");
      await nextTick();
      expect(row.text()).toContain(t("files.missing"));
      await wrapper.setProps({
        entries: [second, first], selectedHandles: ["a"], primaryHandle: "a",
      });
      expect(row.attributes("aria-selected")).toBe("true");
      await row.trigger("keydown", { key: "ArrowUp" });
      expect(wrapper.emitted("select")).toEqual([[0, { toggle: false, range: false }]]);
    } finally {
      wrapper.unmount();
      setLocale(previousLocale);
    }
  });

  it("aligns an eligible drag target before emitting one opaque drag intent", async () => {
    const entries = [entry("document-a"), entry("document-b", ["dragOut"])];
    const select = vi.fn();
    const dragOut = vi.fn();
    const dataTransfer = { setData: vi.fn(), types: [] as string[] };
    const wrapper = mount(DocumentList, {
      props: {
        entries,
        selectedHandles: [entries[0]!.entryHandle],
        primaryHandle: entries[0]!.entryHandle,
        onSelect: select,
        onDragOut: dragOut,
      },
    });
    const second = wrapper.get('[data-testid="document-row-document-b"]');

    await second.trigger("dragstart", { dataTransfer });

    expect(select).toHaveBeenCalledOnce();
    expect(select).toHaveBeenCalledWith(1, { toggle: false, range: false });
    expect(dragOut).toHaveBeenCalledOnce();
    expect(dragOut).toHaveBeenCalledWith(entries[1]);
    expect(select.mock.invocationCallOrder[0]).toBeLessThan(dragOut.mock.invocationCallOrder[0]!);
    expect(dataTransfer.setData).not.toHaveBeenCalled();
  });

  it("fails closed when drag-out capability is revoked", async () => {
    const draggable = entry("document-b", ["dragOut"]);
    const select = vi.fn();
    const dragOut = vi.fn();
    const dataTransfer = { setData: vi.fn(), types: [] as string[] };
    const wrapper = mount(DocumentList, {
      props: {
        entries: [draggable],
        selectedHandles: [draggable.entryHandle],
        primaryHandle: draggable.entryHandle,
        onSelect: select,
        onDragOut: dragOut,
      },
    });
    expect(wrapper.get('[data-testid="document-row-document-b"]').attributes("draggable"))
      .toBe("true");

    await wrapper.setProps({ entries: [{ ...draggable, capabilities: [] }] });
    const row = wrapper.get('[data-testid="document-row-document-b"]');
    const event = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    row.element.dispatchEvent(event);

    expect(row.attributes("draggable")).toBe("false");
    expect(row.attributes("title")).toBeUndefined();
    expect(event.defaultPrevented).toBe(true);
    expect(select).not.toHaveBeenCalled();
    expect(dragOut).not.toHaveBeenCalled();
    expect(dataTransfer.setData).not.toHaveBeenCalled();
  });

  it("preserves the existing closed keyboard gesture emissions", async () => {
    const document = entry("document-a", ["open", "preview"]);
    const wrapper = mount(DocumentList, {
      props: {
        entries: [document],
        selectedHandles: [document.entryHandle],
        primaryHandle: document.entryHandle,
      },
    });
    const row = wrapper.get('[data-testid="document-row-document-a"]');

    await row.trigger("keydown", { key: "a", ctrlKey: true });
    await row.trigger("keydown", { key: "Enter" });
    await row.trigger("keydown", { key: " " });
    await row.trigger("keydown", { key: "F10", shiftKey: true });

    expect(wrapper.emitted("selectAll")).toHaveLength(1);
    expect(wrapper.emitted("open")).toEqual([[document]]);
    expect(wrapper.emitted("select")).toEqual([[0, { toggle: false, range: false }]]);
    expect(wrapper.emitted("preview")).toEqual([[document]]);
    expect(wrapper.emitted("context")).toEqual([[document, { x: 36, y: 24 }]]);
  });

  it("anchors every row with its stable semantic path for lookup independent of the optional detail line", () => {
    const sameName = entry("document-a");
    const renamedRoot = { ...entry("document-b"), displayName: "报价单", relativePath: "quote-2026.pdf" };
    const missingSubfolder = {
      ...entry("document-c"),
      displayName: "合同.pdf",
      relativePath: "客户/合同.pdf",
      availability: "missing" as const,
    };
    const wrapper = mount(DocumentList, {
      props: {
        entries: [sameName, renamedRoot, missingSubfolder],
        selectedHandles: [],
        primaryHandle: null,
      },
    });

    for (const document of [sameName, renamedRoot, missingSubfolder]) {
      const row = wrapper.get(`[data-testid="document-row-${document.entryHandle}"]`);
      expect(row.attributes("data-path")).toBe(document.relativePath);
    }
    // 根目录同名行没有可选 small 副标题，语义锚点仍必须完整。
    expect(wrapper.get('[data-testid="document-row-document-a"]').find("small").exists()).toBe(false);
  });

  it("omits the detail line only when the path repeats the display name; different root paths and status stay visible", () => {
    const sameName = entry("document-a");
    const renamedRoot = { ...entry("document-b"), displayName: "报价单", relativePath: "quote-2026.pdf" };
    const missingSubfolder = {
      ...entry("document-c"),
      displayName: "合同.pdf",
      relativePath: "客户/合同.pdf",
      availability: "missing" as const,
    };
    const wrapper = mount(DocumentList, {
      props: {
        entries: [sameName, renamedRoot, missingSubfolder],
        selectedHandles: [],
        primaryHandle: null,
      },
    });

    // 根目录同名：路径与显示名重复，整行无详情行。
    const sameRow = wrapper.get('[data-testid="document-row-document-a"] .name-copy');
    expect(sameRow.find("small").exists()).toBe(false);
    // 根目录不同名：非重复路径信息必须保留。
    expect(wrapper.get('[data-testid="document-row-document-b"] .name-copy').text())
      .toContain("quote-2026.pdf");
    // 子目录异常状态：路径与缺失状态同时保留。
    const missingRow = wrapper.get('[data-testid="document-row-document-c"] .name-copy');
    expect(missingRow.text()).toContain("客户/合同.pdf");
    expect(missingRow.text()).toContain(t("files.missing"));
  });
});
