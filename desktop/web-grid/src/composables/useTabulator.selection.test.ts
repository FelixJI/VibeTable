import { createPinia, setActivePinia } from "pinia";
import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent, h, ref, shallowRef } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import type { TabulatorFull } from "tabulator-tables";
import { useTableStore } from "@/stores/tableStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useTabulator } from "./useTabulator";

import { applyDataSourceView, createTabulatorDataSourceViewAdapter } from "@/grid/dataSourceViewState";
import { createTabulatorInteractionAdapter } from "@/workspace/workspaceTableInteractionController";

const entry = { rowKey: "lease-b", title: "铺位 B" };
const leases = [{ rowKey: "lease-a", title: "铺位 A" }, entry, { rowKey: "lease-c", title: "铺位 C" }];

async function mountLeases(rows: typeof leases, hasLocatedRow = () => false) {
  setActivePinia(createPinia());
  useWorkspaceStore().selectTable("leases");
  const table = useTableStore();
  const update = (rows: { rowKey: string; title: string }[]) => table.setDatasetReady({
    table: "leases", columns: ["title", "notes"].map(name => ({
      name, title: name, dataType: "text", editable: false, nullable: false,
    })),
    rows, offset: 0, limit: 10, totalRows: rows.length, mode: "remote",
  });
  const grid = shallowRef<TabulatorFull | null>(null);
  const change = vi.fn();
  const restore = vi.fn<() => Promise<void>>();
  const host = document.createElement("div");
  // Give the real virtual renderer a measurable viewport in jsdom.
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(460);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(460);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(240);
  document.body.append(host);
  const wrapper = mount(defineComponent({
    setup() {
      return useTabulator(ref(host), { tabulator: grid, onRangeSelectionChanged: change, hasLocatedRow, onPresentationRestore: restore });
    },
    render: () => h("div"),
  }));
  onTestFinished(() => {
    wrapper.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  update(rows);
  const cells = () => host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=title]");
  await vi.waitFor(() => expect(cells()).toHaveLength(rows.length));
  await flushPromises();
  expect(change).not.toHaveBeenCalled();
  const chooseB = async () => {
    const cell = cells()[rows.indexOf(entry)]!;
    for (const event of ["pointerdown", "mousedown", "mouseup"]) {
      cell.dispatchEvent(new MouseEvent(event, { bubbles: true }));
    }
    await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-b"], fields: ["title"] }));
  };
  const selection = createTabulatorInteractionAdapter(grid, wrapper.vm.syncUserRange);
  const view = createTabulatorDataSourceViewAdapter(grid.value, wrapper.vm.preserveSelection);
  return { change, chooseB, grid, host, update, selection, view, restore, clearUserRange: wrapper.vm.clearUserRange };
}

it.each(["visible", "pending"])("forgets a %s range for a new record choice without disabling the next click", async state => {
  const { change, chooseB, grid, host, update, clearUserRange } = await mountLeases(leases);
  await chooseB();
  if (state === "pending") {
    host.querySelector<HTMLElement>('.tabulator-col[tabulator-field="title"] .vt-header-title__text')!.click();
    await vi.waitFor(() => expect(grid.value?.getRows("active")).toHaveLength(0));
  }
  clearUserRange();
  change.mockClear();
  update([...leases, { rowKey: "lease-d", title: "铺位 D" }]);
  await vi.waitFor(() => expect(grid.value?.getRows("active")).toHaveLength(4));
  await flushPromises();
  expect(change).not.toHaveBeenCalledWith(expect.objectContaining({ rowKeys: ["lease-b"] }));
  await chooseB();
});

it("keeps automatic first cells out of record selection when a filtered row returns", async () => {
  const { change, chooseB, grid, update } = await mountLeases([entry]);
  await chooseB();
  update([]);
  await vi.waitFor(() => expect(grid.value?.getRows("active")).toHaveLength(0));
  change.mockClear();
  update([entry]);
  await vi.waitFor(() => expect(grid.value?.getRows("active")).toHaveLength(1));
  await flushPromises();
  expect(change).not.toHaveBeenCalled();
  await chooseB();
});

it("invalidates the user range when the saved layout hides its selected field", async () => {
  const { change, chooseB, view } = await mountLeases(leases);
  await chooseB();
  change.mockClear();
  await applyDataSourceView(view, {
    columns: [{ name: "title", visible: false }, { name: "notes" }],
    layout: "table", search: "", sorts: [], filters: [],
  });
  await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({ rowKeys: [], fields: [] }));
  expect(change).not.toHaveBeenCalledWith(expect.objectContaining({ rowKeys: ["lease-a"] }));
});

it("keeps the same chosen rows when hiding an unrelated column and reading the page again", async () => {
  const { change, chooseB, grid, host, update, selection, view } = await mountLeases(leases);
  await chooseB();
  const end = host.querySelectorAll(".tabulator-cell[tabulator-field=title]")[2]!;
  for (const event of ["pointerdown", "mousedown", "mouseup"]) {
    end.dispatchEvent(new MouseEvent(event, { bubbles: true, shiftKey: true }));
  }
  const expected = { rowKeys: ["lease-b", "lease-c"], fields: ["title"] };
  await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith(expected));
  change.mockClear();
  await applyDataSourceView(view, {
    columns: [{ name: "title" }, { name: "notes", visible: false }],
    layout: "table", search: "", sorts: [], filters: [],
  });
  await vi.waitFor(() => expect(change).toHaveBeenCalled());
  update(leases.map(row => ({ ...row, title: row.title + "!" })));
  await vi.waitFor(() => expect(grid.value?.getRows("active")[0]?.getData().title).toBe("铺位 A!"));
  await flushPromises();
  expect(change).not.toHaveBeenCalledWith(expect.objectContaining({ rowKeys: ["lease-a"] }));
  expect(change).toHaveBeenLastCalledWith(expected);
  expect(selection.readActiveRange()?.rows.map(row => row.rowKey)).toEqual(expected.rowKeys);
});

it("notifies record actions of select all instead of leaving a prior cell active", async () => {
  const { change, chooseB, grid, host, selection } = await mountLeases(leases);
  await chooseB();
  host.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true }));
  selection.selectAll();
  await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({
    rowKeys: leases.map(row => row.rowKey), fields: ["title", "notes"],
  }));
  expect(grid.value?.getRanges()).toHaveLength(1);
});

it("does not adopt a default cell after keyboard input on the header and a layout change", async () => {
  const { change, host, view } = await mountLeases(leases);
  const header = host.querySelector<HTMLElement>(".tabulator-header")!;
  header.focus();
  header.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
  await applyDataSourceView(view, {
    columns: [{ name: "title" }, { name: "notes", visible: false }],
    layout: "table", search: "", sorts: [], filters: [],
  });
  await flushPromises();
  expect(change).not.toHaveBeenCalled();
});

it("keeps a located record selected during a background column restore", async () => {
  const { change, grid, view, restore } = await mountLeases([entry], () => true);
  restore.mockClear();
  restore.mockImplementation(async () => {
    await applyDataSourceView(view, {
      columns: [{ name: "title" }, { name: "notes" }],
      layout: "table", search: "", sorts: [], filters: [],
    });
  });
  const history = vi.fn();
  const table = grid.value!;
  if (!("on" in table) || typeof table.on !== "function") throw new Error("Tabulator events unavailable");
  table.on("dataLoading", history);
  useTableStore().setEditSchema([{
    name: "title", storageName: "title", dataType: "text", editable: false, nullable: false,
    primaryKey: false, editor: { kind: "text" }, validation: [],
  }], { databaseSessionId: "s", schemaRevision: "sr", dataRevision: 1 });
  await vi.waitFor(() => expect(restore).toHaveBeenCalled());
  await flushPromises();
  expect(history).toHaveBeenCalledWith(null);
  expect(grid.value?.getRows("active").map(row => row.getData().rowKey)).toEqual(["lease-b"]);
  expect(change).not.toHaveBeenCalled();
});

it("reports an empty window when sorting a location without a pointer range", async () => {
  const { change, grid, host } = await mountLeases(leases, () => true);
  change.mockClear();
  const header = host.querySelector<HTMLElement>('.tabulator-col[tabulator-field="title"] .vt-header-title__text')!;
  header.click();
  await vi.waitFor(() => expect(grid.value?.getRows("active")).toHaveLength(0));
  expect(change).toHaveBeenLastCalledWith({ rowKeys: [], fields: [] });
});

it("retires the row during a remote header sort and restores its stable key after reload", async () => {
  const { change, chooseB, grid, host, update, selection } = await mountLeases([...leases].reverse());
  await chooseB();
  const header = host.querySelector<HTMLElement>('.tabulator-col[tabulator-field="title"] .vt-header-title__text')!;
  header.click();
  await vi.waitFor(() => expect(grid.value?.getRows("active")).toHaveLength(0));
  expect(change).toHaveBeenLastCalledWith({ rowKeys: [], fields: [] });
  update(leases);
  await vi.waitFor(() => expect(selection.readActiveRange()?.rows.map(row => row.rowKey)).toEqual(["lease-b"]));
  expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-b"], fields: ["title"] });
});
