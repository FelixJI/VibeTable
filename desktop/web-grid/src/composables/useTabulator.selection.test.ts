import { createPinia, setActivePinia } from "pinia";
import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent, h, ref, shallowRef } from "vue";
import { expect, it, vi } from "vitest";
import type { TabulatorFull } from "tabulator-tables";
import { useTableStore } from "@/stores/tableStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useTabulator } from "./useTabulator";

it("keeps automatic first cells out of record selection when a filtered row returns", async () => {
  setActivePinia(createPinia());
  useWorkspaceStore().selectTable("leases");
  const table = useTableStore();
  const update = (rows: { rowKey: string; title: string }[]) => table.setDatasetReady({
    table: "leases", columns: [{ name: "title", title: "名称", dataType: "text", editable: false, nullable: false }],
    rows, offset: 0, limit: 10, totalRows: rows.length, mode: "remote",
  });
  const entry = { rowKey: "lease-b", title: "铺位 B" };
  const grid = shallowRef<TabulatorFull | null>(null);
  const change = vi.fn();
  const host = document.createElement("div");
  // Give the real virtual renderer a measurable viewport in jsdom.
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(460);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(460);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(240);
  document.body.append(host);
  const wrapper = mount(defineComponent({
    setup() {
      useTabulator(ref(host), { tabulator: grid, onRangeSelectionChanged: change });
      return () => h("div");
    },
  }));
  try {
    update([entry]);
    await vi.waitFor(() => expect(host.querySelector(".tabulator-cell[tabulator-field=title]")).not.toBeNull());
    await flushPromises();
    expect(change).not.toHaveBeenCalled();
    const choose = async () => {
      const cell = host.querySelector<HTMLElement>(".tabulator-cell[tabulator-field=title]")!;
      cell.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      cell.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      cell.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      await vi.waitFor(() => expect(change).toHaveBeenCalledWith({ rowKeys: ["lease-b"], fields: ["title"] }));
    };
    await choose();
    update([]);
    await vi.waitFor(() => expect(grid.value?.getRows("active")).toHaveLength(0));
    change.mockClear();
    update([entry]);
    await vi.waitFor(() => expect(grid.value?.getRows("active")).toHaveLength(1));
    await flushPromises();
    expect(change).not.toHaveBeenCalled();
    await choose();
  } finally {
    wrapper.unmount();
    host.remove();
    vi.restoreAllMocks();
  }
});
