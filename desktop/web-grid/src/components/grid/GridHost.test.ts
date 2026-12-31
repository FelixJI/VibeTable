import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { TabulatorFull } from "tabulator-tables";
import { createTabulatorInteractionAdapter } from "@/workspace/workspaceTableInteractionController";
import { flushPromises } from "@vue/test-utils";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { computed, ref } from "vue";
import GridHost from "./GridHost.vue";
import * as tabulatorRuntime from "@/composables/useTabulator";
import { TABULATOR_INJECTION_KEY } from "./tabulatorInjection";
import { useTableStore } from "@/stores/tableStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useViewQueryStore } from "@/stores/viewQueryStore";
import { useRelationLookupStore } from "@/stores/relationLookupStore";
import { useUiStore } from "@/stores/uiStore";
import type { NormalizedRelationDescriptor } from "@/contracts";
import { buildColumns, ROW_NUMBER_FIELD } from "@/grid/createGrid";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import type { HostBridge } from "@/bridge/hostBridge";

interface FormatterTestCell {
  getField(): string;
  getValue(): unknown;
  setValue(value: unknown): void;
  getRow(): { getData(): Record<string, unknown> };
  getElement(): HTMLElement;
}

function runFormatterOnRendered(
  column: ReturnType<typeof buildColumns>[number] | undefined,
  cell: FormatterTestCell,
): HTMLElement {
  expect(column).toBeDefined();
  expect(typeof column?.formatter).toBe("function");
  const formatter = column?.formatter as (
    formattedCell: FormatterTestCell,
    params: Record<string, unknown>,
    onRendered: (callback: () => void) => void,
  ) => HTMLElement;
  return formatter(cell, {}, (callback) => callback());
}

describe("GridHost history selection", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("starts the empty overlay below the measured header and follows header resizing", async () => {
    let restore: (()=>Promise<void>) | undefined;
    let resize!: ()=>void;
    const disconnect=vi.fn();
    vi.stubGlobal("ResizeObserver",class implements ResizeObserver {
      constructor(callback:ResizeObserverCallback){resize=()=>callback([],this);}
      observe=vi.fn();unobserve=vi.fn();disconnect=disconnect;
    });
    const runtime=vi.spyOn(tabulatorRuntime,"useTabulator").mockImplementation((_element,options)=>{
      restore=options?.onPresentationRestore;
      return {
        tabulator: ref(null), dataApplying: ref(false), renderedGrid: computed(() => null),
        clearHeaderFilterForMenu: vi.fn(), preserveSelection: update => update(), syncUserRange: vi.fn(), clearUserRange: vi.fn(), currentRangeToken: () => null,
      };
    });
    useTableStore().setDatasetReady({table:"empty",columns:[],rows:[],offset:0,limit:100,totalRows:0,mode:"remote"});
    const wrapper=mount(GridHost);
    try {
      const host=wrapper.get(".grid-host").element;
      const header=document.createElement("div");header.className="tabulator-header";
      wrapper.get(".tabulator-mount").element.append(header);
      vi.spyOn(host,"getBoundingClientRect").mockReturnValue(new DOMRect(20,100,400,500));
      const geometry=vi.spyOn(header,"getBoundingClientRect").mockReturnValue(new DOMRect(20,100,400,72));
      await restore?.();await wrapper.vm.$nextTick();
      const overlay=wrapper.get('[data-testid="grid-empty-state"]').element as HTMLElement;
      expect(overlay.style.top).toBe("72px");
      geometry.mockReturnValue(new DOMRect(20,100,400,105));resize();await wrapper.vm.$nextTick();
      expect(overlay.style.top).toBe("105px");
      wrapper.unmount();expect(disconnect).toHaveBeenCalled();
    } finally {wrapper.unmount();runtime.mockRestore();vi.unstubAllGlobals();}
  });

  it("preserves a located row through real Tabulator replacement and teardown without SelectRow warnings", async () => {
    const table = useTableStore();
    useWorkspaceStore().selectTable("orders");
    const page = {
      table: "orders", columns: [{ name: "name", title: "Name", dataType: "text" as const, editable: false, nullable: false }],
      offset: 0, limit: 1, totalRows: 1, mode: "remote" as const,
      revision: { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 1 },
      rows: [{ rowKey: "located", name: "Original" }],
    };
    table.setDatasetReady(page);
    const warnings = vi.spyOn(console, "warn");
    const runtime = vi.spyOn(tabulatorRuntime, "useTabulator");
    const wrapper = mount(GridHost, {
      attachTo: document.body,
      global: { provide: { [TABULATOR_INJECTION_KEY as symbol]: ref(null) } },
    });
    try {
      await vi.waitFor(() => expect(wrapper.vm.renderedGrid).not.toBeNull());
      wrapper.vm.markLocatedRow("located");
      const marked = () => wrapper.vm.renderedGrid?.getRows?.()[0]?.getElement?.();
      const original = marked();
      expect(original?.matches('.tabulator-row.vt-row-selected[aria-selected="true"]')).toBe(true);
      await wrapper.get(".grid-wrapper").trigger("keydown", { key: "Tab" });
      expect(marked()?.matches('.vt-row-selected[aria-selected="true"]')).toBe(true);
      table.setDatasetReady({ ...page, rows: [{ rowKey: "located", name: "Projected" }] });
      await vi.waitFor(() => {
        expect(marked()).toBeDefined();
        expect(marked()).not.toBe(original);
        expect(marked()?.matches('.tabulator-row.vt-row-selected[aria-selected="true"]')).toBe(true);
      });
      // Tabulator can initialize its first cell range after the row projection settles.
      const change = runtime.mock.calls[0]![1]!.onRangeSelectionChanged!;
      const events = wrapper.emitted("selectionChange")?.length ?? 0;
      change({ rowKeys: ["located"], fields: ["name"] });
      expect(wrapper.emitted("selectionChange")?.length ?? 0).toBe(events);
      expect(marked()?.matches('.vt-row-selected[aria-selected="true"]')).toBe(true);
      expect(marked()?.classList.contains("tabulator-selected")).toBe(false);
      await wrapper.get(".grid-wrapper").trigger("pointerdown");
      change({ rowKeys: ["located"], fields: ["name"] });
      expect(wrapper.emitted("selectionChange")?.at(-1)).toEqual([{ scope: "cell", rowKey: "located", field: "name" }]);
      wrapper.unmount();
      expect(warnings.mock.calls.flat().map(String).join("\n")).not.toContain("Deselection Error");
    } finally {
      wrapper.unmount();
      runtime.mockRestore();
      warnings.mockRestore();
    }
  });

  function mountOrderGrid(onDialog?: () => void) {
    const edited = vi.fn();
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(460);
    const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(40);
    const grid = ref<TabulatorFull | null>(null);
    const wrapper = mount(GridHost, {
      attachTo: document.body, props: { onCellEdited: edited, onJsonEdit: onDialog, onAttachmentOpen: onDialog },
      global: { provide: { [TABULATOR_INJECTION_KEY as symbol]: grid } },
    });
    onTestFinished(() => {
      wrapper.unmount();
      width.mockRestore();
      height.mockRestore();
    });
    const host: Element = wrapper.get(".grid-host").element;
    const press = (element: Element) => {
      for (const type of ["pointerdown", "mousedown", "mouseup"]) {
        element.dispatchEvent(new MouseEvent(type, { bubbles: true }));
      }
    };
    return { wrapper, grid, host, edited, press };
  }

  it.each([
    ["metadata", "dblclick"],
    ["metadata", "Enter"],
    ["files", "Enter"],
    ["metadata", "from holder"],
  ])("keeps the selected %s cell across a structured dialog opened via %s", async (field, action) => {
    useWorkspaceStore().selectTable("orders");
    const table = useTableStore();
    const revision = { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 1 };
    const metadata = { name: "metadata", dataType: "json" as const, editable: true, nullable: true };
    table.setDatasetReady({
      table: "orders", columns: [
        { ...metadata, title: "Metadata" },
        { name: "files", fieldId: "files-id", title: "Attachments", kind: "attachment",
          dataType: "text", editable: true, nullable: true,
          attachmentPolicy: { maxFiles: 2, maxBytesPerFile: 1024, allowedMimeTypes: ["text/plain"], thumbnailVariants: [] } },
      ], revision,
      rows: ["first", "last"].map(rowKey => ({ rowKey, metadata: { code: rowKey }, files: [] })),
      offset: 0, limit: 2, totalRows: 2, mode: "remote",
    });
    table.setEditSchema([{
      ...metadata, storageName: "metadata", primaryKey: false, editor: { kind: "json" }, validation: [],
    }], revision);
    // The structured dialog controller releases focus before the modal enters.
    const open = vi.fn(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    const { wrapper, grid, host, press } = mountOrderGrid(open);
    const cells = () => host.querySelectorAll<HTMLElement>(`.tabulator-cell[tabulator-field=${field}]`);
    await vi.waitFor(() => expect(cells()).toHaveLength(2));
    const target = cells()[1]!;
    press(target);
    await flushPromises();
    expect(wrapper.vm.userCellRangeToken()).not.toBeNull();
    if (action === "dblclick") {
      target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    } else {
      const source = action === "from holder" ? host.querySelector<HTMLElement>(".tabulator-tableholder")! : target;
      source.focus();
      source.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter", cancelable: true }));
    }
    await flushPromises();
    expect(open).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ rowKey: "last", trigger: target }));
    target.focus();
    await flushPromises();
    expect(wrapper.vm.userCellRangeToken()).not.toBeNull();
    expect(target.getAttribute("aria-selected")).toBe("true");
    const active = createTabulatorInteractionAdapter(grid).readActiveRange();
    expect(active?.rows.map(row => row.rowKey)).toEqual(["last"]);
    expect(active?.fields).toEqual([field]);
    expect(wrapper.emitted("selectionChange")?.at(-1)?.[0]).toMatchObject({ scope: "cell", rowKey: "last", field });
  });

  async function selectFirstOrder() {
    useWorkspaceStore().selectTable("orders");
    const table = useTableStore();
    const revision = { databaseSessionId: "session-1", schemaRevision: "schema-1", dataRevision: 1 };
    const paid = { name: "paid", dataType: "boolean" as const, editable: true, nullable: false };
    table.setDatasetReady({
      table: "orders", columns: [
        { name: "code", title: "Contract", dataType: "text", editable: true, nullable: false },
        { ...paid, title: "Paid" },
      ], revision,
      rows: [{ rowKey: "first", code: "HT-1", paid: false }, { rowKey: "last", code: "HT-2", paid: false }],
      offset: 0, limit: 2, totalRows: 2, mode: "remote",
    });
    table.setEditSchema([{
      ...paid, storageName: "paid", primaryKey: false, editor: { kind: "boolean" }, validation: [],
    }, {
      name: "code", storageName: "code", dataType: "text", editable: true, nullable: false,
      primaryKey: false, editor: { kind: "text" }, validation: [],
    }], revision);
    const { wrapper, grid, host, edited, press } = mountOrderGrid();
    const boxes = () => host.querySelectorAll<HTMLInputElement>(".vt-cell-checkbox");
    await vi.waitFor(() => expect(boxes()).toHaveLength(2));
    const titles = host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=code]");
    press(titles[0]!);
    const previous = wrapper.vm.userCellRangeToken();
    expect(previous).not.toBeNull();
    return { wrapper, edited, press, previous, boxes, titles, grid };
  }

  it.each(["keyboard", "mouse"])("retires the old command target on %s checkbox activation", async input => {
    const { wrapper, edited, press, previous, boxes } = await selectFirstOrder();
    const box = boxes()[1]!;
    box.focus();
    if (input === "mouse") press(box);
    // Space produces a click with no preceding mousedown.
    box.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: input === "mouse" ? 1 : 0 }));
    await flushPromises();
    expect(edited).toHaveBeenCalledTimes(1);
    expect(edited.mock.calls[0]?.slice(0, 4)).toEqual(["last", "paid", false, true]);
    expect(wrapper.vm.userCellRangeToken()).not.toBe(previous);
    if (input === "keyboard") {
      expect(wrapper.vm.userCellRangeToken()).toBeNull();
      expect(wrapper.emitted("selectionChange")?.at(-1)).toEqual([{ scope: "table" }]);
      expect(wrapper.find('[aria-selected="true"]').exists()).toBe(false);
    } else {
      expect(wrapper.vm.userCellRangeToken()).not.toBeNull();
      expect(wrapper.emitted("selectionChange")?.at(-1)).toEqual([{ scope: "cell", rowKey: "last", field: "paid" }]);
    }
  });

  it("keeps the explicitly chosen checkbox as the command target after F2", async () => {
    const { wrapper, edited, press, boxes, grid } = await selectFirstOrder();
    press(boxes()[1]!.parentElement!);
    const adapter = createTabulatorInteractionAdapter(grid);
    const chosen = wrapper.vm.userCellRangeToken();
    expect(chosen).not.toBeNull();
    adapter.editActiveCell();
    await flushPromises();
    expect(edited.mock.calls[0]?.slice(0, 4)).toEqual(["last", "paid", false, true]);
    expect(wrapper.vm.userCellRangeToken()).toBe(chosen);
    expect(adapter.readActiveRange()?.rows.map(row => row.rowKey)).toEqual(["last"]);
    expect(adapter.readActiveRange()?.fields).toEqual(["paid"]);
    expect(boxes()[1]!.closest(".tabulator-cell")?.getAttribute("aria-selected")).toBe("true");
    adapter.editActiveCell();
    expect(edited.mock.calls[1]?.slice(0, 4)).toEqual(["last", "paid", true, false]);
  });

  it.each(["dismissed", "another input"])("restores parked grid focus only if needed after a pointer menu leads to history (%s)", async destination => {
    const { wrapper, titles } = await selectFirstOrder();
    const target = titles[0]!;
    target.focus();
    await wrapper.setProps({ overlayOpen: true });
    expect(document.activeElement).toBe(wrapper.element);
    const control = document.createElement("button");
    document.body.append(control);
    onTestFinished(() => control.remove());
    control.focus();
    if (destination === "dismissed") control.remove();
    await wrapper.setProps({ overlayOpen: false });
    await flushPromises();
    expect(document.activeElement).toBe(destination === "dismissed" ? target : control);
  });

  it("keeps commands on the focused order when opening its keyboard context menu", async () => {
    const { wrapper, previous, titles, grid } = await selectFirstOrder();
    const target = titles[1]!;
    target.focus();
    target.dispatchEvent(new KeyboardEvent("keydown", {
      key: "F10", shiftKey: true, bubbles: true, cancelable: true,
    }));
    await flushPromises();
    expect(wrapper.emitted("rowContext")?.at(-1)?.[0]).toMatchObject({ rowKey: "last", field: "code" });
    expect(target.getAttribute("aria-selected")).toBe("true");
    const active = createTabulatorInteractionAdapter(grid).readActiveRange();
    expect(active?.rows.map(row => row.rowKey)).toEqual(["last"]);
    expect(active?.fields).toEqual(["code"]);
    expect(wrapper.vm.userCellRangeToken()).not.toBeNull();
    expect(wrapper.vm.userCellRangeToken()).not.toBe(previous);

    await wrapper.setProps({ overlayOpen: true });
    expect(wrapper.get(".grid-host").attributes("inert")).toBeDefined();
    expect(document.activeElement).toBe(wrapper.element);
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {
      key: "ArrowUp", keyCode: 38, bubbles: true, cancelable: true,
    }));
    await wrapper.setProps({ overlayOpen: false });
    await flushPromises();
    expect(wrapper.get(".grid-host").attributes("inert")).toBeUndefined();
    expect(document.activeElement).toBe(target);
    expect(createTabulatorInteractionAdapter(grid).readActiveRange()?.rows.map(row => row.rowKey)).toEqual(["last"]);
  });

  it("mounts Tabulator below the themed grid host instead of on the host itself", () => {
    const wrapper = mount(GridHost);
    expect(wrapper.find(".grid-host > .tabulator-mount").exists()).toBe(true);
  });

  it("applies compact density to the Tabulator geometry scope", async () => {
    const ui = useUiStore();
    ui.setDensity("comfortable");
    const wrapper = mount(GridHost);
    expect(wrapper.get(".grid-wrapper").classes()).toContain("density-comfortable");

    ui.setDensity("compact");
    await wrapper.vm.$nextTick();
    expect(wrapper.get(".grid-wrapper").classes()).toContain("density-compact");
  });

  it("renders a keyboard-focusable first-row CTA and emits insert intent", async () => {
    const store = useTableStore();
    store.setDatasetReady({
      table: "items",
      columns: [],
      rows: [],
      offset: 0,
      limit: 100,
      totalRows: 0,
      mode: "remote",
      revision: {
        databaseSessionId: "session-1",
        schemaRevision: "schema-1",
        dataRevision: 1,
      },
    });
    const wrapper = mount(GridHost, { attachTo: document.body });
    const button = wrapper.get('[data-testid="grid-add-first-row"]');

    expect(button.element.tagName).toBe("BUTTON");
    (button.element as HTMLButtonElement).focus();
    expect(document.activeElement).toBe(button.element);
    await button.trigger("click");
    expect(wrapper.emitted("insertFirstRow")).toHaveLength(1);
    wrapper.unmount();
  });

  it("keeps the Tabulator mount stable while the zero-row CTA appears and disappears", async () => {
    const store = useTableStore();
    store.setDatasetReady({
      table: "items",
      columns: [],
      rows: [],
      offset: 0,
      limit: 100,
      totalRows: 0,
      mode: "remote",
      revision: {
        databaseSessionId: "session-1",
        schemaRevision: "schema-1",
        dataRevision: 1,
      },
    });
    const wrapper = mount(GridHost);
    const mountElement = wrapper.get(".tabulator-mount").element;
    expect(wrapper.find('[data-testid="grid-empty-state"]').exists()).toBe(true);

    store.setDatasetReady({
      table: "items",
      columns: [],
      rows: [{ rowKey: "row-1" }],
      offset: 0,
      limit: 100,
      totalRows: 1,
      mode: "remote",
      revision: {
        databaseSessionId: "session-1",
        schemaRevision: "schema-1",
        dataRevision: 2,
      },
    });
    await wrapper.vm.$nextTick();

    expect(wrapper.get(".tabulator-mount").element).toBe(mountElement);
    expect(wrapper.find('[data-testid="grid-empty-state"]').exists()).toBe(false);
  });

  it("distinguishes the row-number gutter from a single data cell", async () => {
    const rowElement = document.createElement("div");
    const rowNumber = document.createElement("div");
    const statusCell = document.createElement("div");
    rowElement.append(rowNumber, statusCell);
    const fakeGrid = {
      getRows: () => [{
        getData: () => ({ rowKey: 42, status: "done" }),
        getElement: () => rowElement,
        getCells: () => [{
          getField: () => "__vt_row_number",
          getElement: () => rowNumber,
        }, {
          getField: () => "status",
          getElement: () => statusCell,
        }],
      }],
      destroy: () => undefined,
    };
    const wrapper = mount(GridHost, {
      global: {
        provide: {
          [TABULATOR_INJECTION_KEY as symbol]: ref(fakeGrid),
        },
      },
    });
    wrapper.get(".grid-host").element.append(rowElement);

    rowNumber.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("selectionChange")?.[0]).toEqual([{ scope: "row", rowKey: 42 }]);
    expect(rowElement.classList.contains("vt-row-selected")).toBe(true);

    statusCell.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("selectionChange")?.[1]).toEqual([{ scope: "cell", rowKey: 42, field: "status" }]);
    expect(statusCell.classList.contains("vt-cell-selected")).toBe(true);
  });

  it("includes the clicked field in the context-menu intent", async () => {
    const rowElement = document.createElement("div");
    const statusCell = document.createElement("div");
    rowElement.append(statusCell);
    const fakeGrid = {
      getRows: () => [{
        getData: () => ({ rowKey: "row-1" }),
        getElement: () => rowElement,
        getCells: () => [{ getField: () => "status", getElement: () => statusCell }],
      }],
      destroy: () => undefined,
    };
    const wrapper = mount(GridHost, {
      global: { provide: { [TABULATOR_INJECTION_KEY as symbol]: ref(fakeGrid) } },
    });
    wrapper.get(".grid-host").element.append(rowElement);
    statusCell.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      clientX: 12,
      clientY: 24,
    }));
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("rowContext")?.[0]).toEqual([{
      rowKey: "row-1",
      field: "status",
      x: 12,
      y: 24,
    }]);

  });

  it("routes a column-header context menu to field settings without selecting a row", async () => {
    const wrapper = mount(GridHost);
    const header = document.createElement("div");
    header.className = "tabulator-col";
    header.setAttribute("tabulator-field", "status");
    const title = document.createElement("span");
    title.textContent = "Status";
    header.append(title);
    wrapper.get(".tabulator-mount").element.append(header);

    title.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 32,
      clientY: 48,
    }));
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("columnContext")?.[0]).toEqual([{
      field: "status",
      x: 32,
      y: 48,
    }]);
    expect(wrapper.emitted("rowContext")).toBeUndefined();
  });

  it.each(["click", "contextmenu", "Shift+F10"])("preserves the active multi-cell range on %s", async action => {
    const rowElements = [document.createElement("div"), document.createElement("div")];
    const cells = rowElements.map((rowElement) => {
      const status = document.createElement("div");
      const owner = document.createElement("div");
      const notes = document.createElement("div");
      rowElement.append(status, owner, notes);
      return { status, owner, notes };
    });
    const columns = [
      { getField: () => "status" },
      { getField: () => "owner" },
    ];
    const rows = rowElements.map((rowElement, index) => ({
      getData: () => ({ rowKey: `row-${index + 1}` }),
      getElement: () => rowElement,
      getCells: () => [
        { getField: () => "status", getElement: () => cells[index]!.status },
        { getField: () => "owner", getElement: () => cells[index]!.owner },
        { getField: () => "notes", getElement: () => cells[index]!.notes },
      ],
    }));
    const fakeGrid = {
      getRows: () => rows,
      getRanges: () => [{
        getRows: () => rows,
        getColumns: () => columns,
      }],
      destroy: () => undefined,
    };
    const wrapper = mount(GridHost, {
      global: { provide: { [TABULATOR_INJECTION_KEY as symbol]: ref(fakeGrid) } },
    });
    wrapper.get(".grid-host").element.append(...rowElements);
    cells[0]!.status.dispatchEvent(action === "Shift+F10"
      ? new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true })
      : new MouseEvent(action, { button: action === "click" ? 0 : 2, bubbles: true }));
    await wrapper.vm.$nextTick();
    if (action !== "click") {
      expect(wrapper.emitted("rowContext")?.at(-1)).toEqual([expect.objectContaining({
        rowKey: "row-1", field: "status",
      })]);
    }
    expect(wrapper.emitted("selectionChange")).toBeUndefined();
    expect(cells.flatMap(({ status, owner }) => [status, owner])
      .every((cell) => cell.getAttribute("aria-selected") === "true")).toBe(true);
    expect(cells.every(({ notes }) => notes.getAttribute("aria-selected") === null)).toBe(true);
  });

  it("updates accessible cell selection and history scope as a range shrinks", () => {
    const fields = [ROW_NUMBER_FIELD, "status", "owner"];
    const rows = ["first", "second"].map((rowKey) => {
      const cells = fields.map((field) => {
        const element = document.createElement("div");
        return { getField: () => field, getElement: () => element };
      });
      const element = document.createElement("div");
      element.append(...cells.map(cell => cell.getElement()));
      return { getData: () => ({ rowKey }), getCells: () => cells, getElement: () => element };
    });
    const runtime = vi.spyOn(tabulatorRuntime, "useTabulator").mockReturnValue({
      tabulator: ref(null), dataApplying: ref(false), renderedGrid: computed(() => null),
      clearHeaderFilterForMenu: vi.fn(), preserveSelection: update => update(), syncUserRange: vi.fn(), clearUserRange: vi.fn(), currentRangeToken: () => null,
    });
    const wrapper = mount(GridHost, {
      global: { provide: { [TABULATOR_INJECTION_KEY as symbol]: ref({ getRows: () => rows }) } },
    });
    try {
      const host = wrapper.get(".tabulator-mount").element;
      for (const row of rows) host.append(row.getElement());
      const change = runtime.mock.calls[0]![1]!.onRangeSelectionChanged!;
      change({ rowKeys: ["first", "second"], fields });
      expect(host.querySelectorAll('[aria-selected="true"]')).toHaveLength(4);
      expect(wrapper.emitted("selectionChange")?.at(-1)).toEqual([{ scope: "multiple" }]);
      change({ rowKeys: ["second"], fields: ["name", "owner"] });
      expect(wrapper.emitted("selectionChange")?.at(-1)).toEqual([{ scope: "multiple", rowKey: "second" }]);
      change({ rowKeys: ["first", "second"], fields: [ROW_NUMBER_FIELD] });
      expect(wrapper.emitted("selectionChange")?.at(-1)).toEqual([{ scope: "multiple" }]);
      change({ rowKeys: ["second"], fields: [ROW_NUMBER_FIELD] });
      expect(wrapper.emitted("selectionChange")?.at(-1)).toEqual([{ scope: "row", rowKey: "second" }]);
      expect(Array.from(host.querySelectorAll('[aria-selected="true"]'))).toEqual([rows[1]!.getElement()]);
      change({ rowKeys: ["second"], fields: [ROW_NUMBER_FIELD, "owner"] });
      expect(Array.from(host.querySelectorAll('[aria-selected="true"]'))).toEqual([rows[1]!.getCells()[2]!.getElement()]);
      expect(wrapper.emitted("selectionChange")?.at(-1)).toEqual([{ scope: "cell", rowKey: "second", field: "owner" }]);
      change({ rowKeys: [], fields: [] });
      expect(wrapper.emitted("selectionChange")?.at(-1)).toEqual([{ scope: "table" }]);
      expect(host.querySelector('[aria-selected="true"]')).toBeNull();
    } finally {
      wrapper.unmount();
      runtime.mockRestore();
    }
  });

  it("opens the structured JSON editor for an editable JSON cell", async () => {
    const store = useTableStore();
    store.appendPage({
      table: "items",
      columns: [{
        name: "metadata",
        title: "Metadata",
        dataType: "json",
        editable: true,
        nullable: true,
      }],
      rows: [{ rowKey: "row-1", metadata: { nested: [1, true] } }],
      offset: 0,
      limit: 100,
      totalRows: 1,
      mode: "remote",
    });
    store.setEditSchema([{
      name: "metadata",
      storageName: "metadata",
      dataType: "json",
      editable: true,
      nullable: true,
      primaryKey: false,
      editor: { kind: "json" },
      validation: [],
    }], {
      databaseSessionId: "session-1",
      schemaRevision: "schema_0001",
      dataRevision: 1,
    });

    const rowElement = document.createElement("div");
    const jsonCell = document.createElement("div");
    rowElement.append(jsonCell);
    const fakeGrid = {
      getRows: () => [{
        getData: () => ({ rowKey: "row-1", metadata: { nested: [1, true] } }),
        getElement: () => rowElement,
        getCells: () => [{
          getField: () => "metadata",
          getElement: () => jsonCell,
        }],
      }],
      destroy: () => undefined,
    };
    const wrapper = mount(GridHost, {
      attachTo: document.body,
      global: { provide: { [TABULATOR_INJECTION_KEY as symbol]: ref(fakeGrid) } },
    });
    wrapper.get(".grid-host").element.append(rowElement);
    runFormatterOnRendered(
      buildColumns(store.pages[0]!, store.editSchema)[0],
      {
        getField: () => "metadata",
        getValue: () => ({ nested: [1, true] }),
        setValue: () => undefined,
        getRow: () => ({ getData: () => ({ rowKey: "row-1" }) }),
        getElement: () => jsonCell,
      },
    );
    expect(jsonCell.tabIndex).toBe(0);
    jsonCell.focus();
    expect(document.activeElement).toBe(jsonCell);
    jsonCell.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("jsonEdit")?.[0]).toEqual([{
      rowKey: "row-1",
      column: store.schema?.[0],
      value: { nested: [1, true] },
      expectedDigest: null,
      trigger: jsonCell,
    }]);

    const tabulatorKeydown = vi.fn();
    jsonCell.addEventListener("keydown", tabulatorKeydown);
    const enterEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    jsonCell.dispatchEvent(enterEvent);
    await wrapper.vm.$nextTick();
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(tabulatorKeydown).not.toHaveBeenCalled();
    expect(wrapper.emitted("jsonEdit")?.[1]).toEqual([{
      rowKey: "row-1",
      column: store.schema?.[0],
      value: { nested: [1, true] },
      expectedDigest: null,
      trigger: jsonCell,
    }]);
    wrapper.unmount();
  });

  it("opens managed attachments and valid relations with the keyboard", async () => {
    const table = useTableStore();
    const relations = useRelationLookupStore();
    const relation: NormalizedRelationDescriptor = {
      relationId: "orders.customer",
      fieldRef: "customer",
      sourceCollection: "orders",
      kind: "m2o",
      relatedCollection: "customers",
      unique: true,
      nullable: true,
      onDelete: "nullify",
      preset: "standard",
      selfRelation: false,
      managed: true,
      state: "valid",
      displayTemplate: "{{name}}",
      diagnostics: [],
    };
    table.appendPage({
      table: "orders",
      columns: [{
        name: "files",
        title: "附件",
        fieldId: "fld_files",
        kind: "attachment",
        dataType: "text",
        editable: true,
        nullable: true,
        attachmentPolicy: {
          maxFiles: 2,
          maxBytesPerFile: 1024,
          allowedMimeTypes: ["text/plain"],
          thumbnailVariants: [],
        },
      }, {
        name: "customer",
        title: "客户",
        kind: "relation",
        relationId: relation.relationId,
        dataType: "text",
        editable: true,
        nullable: true,
      }],
      rows: [{ rowKey: "row-1", files: [], customer: "customer-1" }],
      offset: 0,
      limit: 100,
      totalRows: 1,
      mode: "remote",
    });
    const generation = relations.beginContext("orders");
    relations.acceptContext(generation, {
      collection: "orders",
      primaryKey: "id",
      columns: [],
      normalizedRelations: [relation],
      schemaRevision: "schema-1",
      permissionRevision: "permission-1",
      capabilityHash: "capability-1",
      lookupRevision: "lookup-1",
    }, [], {
      contract: "vibetable.relation-capabilities.v1",
      relationReadV1: true,
      relationEditV1: true,
      lookupQueryV1: true,
    });

    const rowElement = document.createElement("div");
    const attachmentCell = document.createElement("div");
    const relationCell = document.createElement("div");
    rowElement.append(attachmentCell, relationCell);
    const fakeGrid = {
      getRows: () => [{
        getData: () => ({
          rowKey: "row-1",
          files: [],
          customer: "customer-1",
        }),
        getElement: () => rowElement,
        getCells: () => [{
          getField: () => "files",
          getElement: () => attachmentCell,
        }, {
          getField: () => "customer",
          getElement: () => relationCell,
        }],
      }],
      destroy: () => undefined,
    };
    const wrapper = mount(GridHost, {
      attachTo: document.body,
      global: { provide: { [TABULATOR_INJECTION_KEY as symbol]: ref(fakeGrid) } },
    });
    wrapper.get(".grid-host").element.append(rowElement);
    const columns = buildColumns(
      table.pages[0]!,
      null,
      {
        relations: new Map([[relation.relationId, relation]]),
        lookups: new Map(),
        relationEditAvailable: true,
        lookupQueryAvailable: true,
        onRelationEditRequested: () => undefined,
        onAttachmentOpenRequested: () => undefined,
      },
    );
    const accessibilityCell = (
      field: string,
      value: unknown,
      element: HTMLElement,
    ): FormatterTestCell => ({
      getField: () => field,
      getValue: () => value,
      setValue: () => undefined,
      getRow: () => ({ getData: () => ({ rowKey: "row-1" }) }),
      getElement: () => element,
    });
    runFormatterOnRendered(
      columns[0],
      accessibilityCell("files", [], attachmentCell),
    );
    runFormatterOnRendered(
      columns[1],
      accessibilityCell("customer", "customer-1", relationCell),
    );

    attachmentCell.focus();
    expect(document.activeElement).toBe(attachmentCell);
    attachmentCell.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true,
      key: "Enter",
    }));
    relationCell.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true,
      key: " ",
    }));
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("attachmentOpen")?.[0]).toEqual([{
      rowKey: "row-1",
      column: table.schema?.[0],
      trigger: attachmentCell,
    }]);
    expect(wrapper.emitted("relationEdit")?.[0]).toEqual([{
      rowKey: "row-1",
      field: "customer",
      descriptor: relation,
      value: "customer-1",
    }]);
    attachmentCell.focus();
    attachmentCell.dispatchEvent(new KeyboardEvent("keydown", {
      bubbles: true,
      key: "F10",
      shiftKey: true,
    }));
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("rowContext")?.[0]).toEqual([{
      rowKey: "row-1",
      field: "files",
      x: 0,
      y: 0,
    }]);
    wrapper.unmount();
  });

  it("表头值面板：动态权威取值、空白原始值、应用走 runtime 管道", async () => {
    const store = useTableStore();
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "Orders" });
    workspace.selectTable("orders");
    store.setDatasetReady({
      table: "orders",
      columns: [
        { name: "note", title: "备注", dataType: "text", editable: true, nullable: true },
      ],
      rows: [{ rowKey: "1", note: "a" }],
      offset: 0, limit: 100, totalRows: 1, mode: "remote",
      revision: { databaseSessionId: "s1", schemaRevision: "schema-1", dataRevision: 1 },
    });
    let resolveValues!: (value: unknown) => void;
    const request = vi.fn(async () => new Promise(resolve => { resolveValues = resolve; }));
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mount(GridHost, { attachTo: document.body });

    wrapper.get(".grid-wrapper").element.dispatchEvent(new CustomEvent("vt-header-menu", {
      bubbles: true,
      detail: { field: "note" },
    }));
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="vt-header-menu-loading"]').exists()).toBe(true);
    expect(request).toHaveBeenCalledWith("query.view", {
      tableId: "orders",
      view: {
        query: { limit: 1, offset: 0 },
        groups: [{ field: "note", direction: "asc", bucket: "value" }],
        groupOffset: 0,
        groupLimit: 100,
      },
    });

    resolveValues({
      page: { rows: [], snapshot: { table: "orders" } },
      groupRows: [{ key: ["a"], count: 2, summaries: [] }, { key: [null], count: 1, summaries: [] }],
      groupOffset: 0, hasMoreGroups: false,
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="vt-header-menu-loading"]').exists()).toBe(false);
    expect(wrapper.findAll(".vt-header-menu__option").map(label => label.text())).toEqual(["a2", "（空白）1"]);

    // 全不选：应用禁用；勾选“（空白）+ a”后应用。
    document.querySelector<HTMLElement>('[data-testid="vt-header-menu-none"]')!.click();
    await flushPromises();
    expect(
      (document.querySelector('[data-testid="vt-header-menu-apply"]') as HTMLButtonElement).disabled,
    ).toBe(true);
    document.querySelector<HTMLElement>('[data-testid="vt-header-menu-option-null"]')!.click();
    await flushPromises();
    document.querySelector<HTMLElement>('[data-testid="vt-header-menu-apply"]')!.click();
    await flushPromises();

    const query = wrapper.emitted("viewQueryChange")?.at(-1)?.[0] as {
      headerFilters: readonly import("@/contracts").FilterExpression[];
    };
    expect(query.headerFilters).toEqual([]);
    const viewQuery = useViewQueryStore();
    expect(viewQuery.filters).toEqual([
      { field: "note", operator: "is_null" },
    ]);
    // 真实父链：presetViewController 收到同一 payload 会调 updateRuntime，
    // 同步后的镜像不得把旧条件加回。
    viewQuery.updateRuntime({
      headerFilters: query.headerFilters.map(filter => ({ ...filter })),
      sorts: [], groups: [],
    });
    expect(viewQuery.filters).toEqual([
      { field: "note", operator: "is_null" },
    ]);
    expect(wrapper.find('[data-testid="vt-header-menu"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("动态筛选分页失败后重新打开，显示最新选项并标明不可分组的字段", async () => {
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "Orders" });
    workspace.selectTable("orders");
    useTableStore().setDatasetReady({
      table: "orders",
      columns: [
        { name: "note", title: "备注", dataType: "text", editable: true, nullable: true },
        { name: "detail", title: "详情", dataType: "text", editable: true, nullable: true, groupable: false },
      ],
      rows: [], offset: 0, limit: 100, totalRows: 0, mode: "remote",
    });
    const page = (label: string, hasMoreGroups: boolean) => ({
      page: { rows: [], snapshot: { table: "orders" } },
      groupRows: [{ key: [label], count: 1, summaries: [] }], groupOffset: 0, hasMoreGroups,
    });
    const request = vi.fn().mockResolvedValueOnce(page("北京", true))
      .mockRejectedValueOnce(new Error("查询中断")).mockResolvedValueOnce(page("上海", false));
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mount(GridHost, { attachTo: document.body });
    const open = async (field: string) => {
      wrapper.get(".grid-wrapper").element.dispatchEvent(new CustomEvent("vt-header-menu", {
        bubbles: true, detail: { field },
      }));
      await flushPromises();
    };
    try {
      await open("note");
      await wrapper.get('[data-testid="vt-header-menu-more"]').trigger("click");
      await flushPromises();
      expect(wrapper.get('[data-testid="vt-header-menu-error"]').text()).toContain("加载失败");
      expect(request.mock.calls[1]?.[1]).toMatchObject({ view: { groupOffset: 1 } });
      await open("note");
      expect(wrapper.get(".vt-header-menu__option").text()).toContain("上海");
      expect(wrapper.find('[data-testid="vt-header-menu-more"]').exists()).toBe(false);
      await open("detail");
      expect(wrapper.get('[data-testid="vt-header-menu-unavailable"]').text()).toContain("暂不支持按值筛选");
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      wrapper.unmount();
    }
  });

  it("动态分页面板：未加载的既有勾选值随应用原样保留，不静默丢失", async () => {
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }], { orders: "Orders" });
    workspace.selectTable("orders");
    useTableStore().setDatasetReady({
      table: "orders",
      columns: [{ name: "note", title: "备注", dataType: "text", editable: true, nullable: true }],
      rows: [], offset: 0, limit: 100, totalRows: 0, mode: "remote",
    });
    // 首页只加载 a 与空白，后续分页未取：既有筛选勾选了 a、b、z。
    setHostBridgeForTesting({
      request: vi.fn(async () => ({
        page: { rows: [], snapshot: { table: "orders" } },
        groupRows: [{ key: ["a"], count: 2, summaries: [] }, { key: [null], count: 1, summaries: [] }],
        groupOffset: 0, hasMoreGroups: true,
      })),
    } as unknown as HostBridge);
    const view = useViewQueryStore();
    view.replace("orders", {
      kind: "table", layout: "table",
      filters: [{ field: "note", operator: "in", value: ["a", "b", "z"] }],
      sorts: [], search: "", visibleFields: ["note"],
    }, ["note"]);
    const wrapper = mount(GridHost, {
      attachTo: document.body,
      props: { onViewQueryChange: query => view.updateRuntime(query) },
    });

    wrapper.get(".grid-wrapper").element.dispatchEvent(new CustomEvent("vt-header-menu", {
      bubbles: true, detail: { field: "note" },
    }));
    await flushPromises();
    // 未改动勾选直接应用：b/z 尚未加载，也必须随提交保留。
    document.querySelector<HTMLElement>('[data-testid="vt-header-menu-apply"]')!.click();
    await flushPromises();

    expect(view.filters).toEqual([
      { field: "note", operator: "in", value: ["a", "b", "z"] },
    ]);
    wrapper.unmount();
  });

  it("replaces and clears a checked header value through the real parent runtime callback", async () => {
    const workspace=useWorkspaceStore();
    workspace.setOpened([{collection:"orders",metadata:{}}],{orders:"Orders"});
    workspace.selectTable("orders");
    useTableStore().setDatasetReady({table:"orders",columns:[{
      name:"status",title:"状态",dataType:"text",editable:true,nullable:true,
      filterInput:"select",filterOptions:[{value:"a",label:"A"},{value:"b",label:"B"}],
    }],rows:[],offset:0,limit:100,totalRows:0,mode:"remote"});
    const view=useViewQueryStore();
    view.replace("orders",{kind:"table",layout:"table",filters:[{field:"status",operator:"eq",value:"a"}],sorts:[],search:"",visibleFields:["status"]},["status"]);
    const wrapper=mount(GridHost,{attachTo:document.body,props:{onViewQueryChange:query=>view.updateRuntime(query)}});
    const open=async()=>{
      wrapper.get(".grid-wrapper").element.dispatchEvent(new CustomEvent("vt-header-menu",{bubbles:true,detail:{field:"status"}}));
      await flushPromises();
    };
    await open();
    wrapper.getComponent({name:"HeaderFilterMenu"}).vm.$emit("apply",["s:b"]);
    await flushPromises();
    expect(view.filters).toEqual([{field:"status",operator:"eq",value:"b"}]);
    await open();
    wrapper.getComponent({name:"HeaderFilterMenu"}).vm.$emit("clear");
    await flushPromises();
    expect(view.filters).toEqual([]);
    view.filters=[{field:"status",operator:"eq",value:"a"},{field:"other",operator:"eq",value:"b",logic:"OR"}];
    await open();
    expect(wrapper.text()).toContain("请先在高级筛选中清除或调整条件");
    expect(wrapper.find('[data-testid="vt-header-menu-apply"]').exists()).toBe(false);
    expect(view.filters).toHaveLength(2);
    wrapper.unmount();
  });

  function mountHeaderFilterGrid(request = vi.fn()) {
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }, { collection: "other", metadata: {} }], {});
    workspace.selectTable("orders");
    useTableStore().setDatasetReady({
      table: "orders",
      columns: [
        { name: "contract", title: "合同编号", dataType: "text", editable: true, nullable: true,
          filterInput: "select", filterOptions: [{ value: "HT-0001", label: "HT-0001" }] },
        { name: "paid", title: "已收款", dataType: "text", editable: true, nullable: true },
        { name: "metadata", title: "原件登记版本", dataType: "json", editable: true, nullable: true, groupable: false },
      ],
      rows: [{ rowKey: "first", contract: "HT-0001", paid: "是", metadata: null }],
      offset: 0, limit: 100, totalRows: 1, mode: "remote",
    });
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const { wrapper, host } = mountOrderGrid();
    const control = (testId: string) => wrapper.get<HTMLElement>(`[data-testid="${testId}"]`).element;
    const trigger = (field: string) =>
      host.querySelector<HTMLButtonElement>(`.vt-header-menu-trigger[data-field="${field}"]`);
    const open = async (field: string) => {
      await vi.waitFor(() => expect(trigger(field)).not.toBeNull());
      const button = trigger(field)!;
      button.focus();
      button.click();
      await flushPromises();
      return button;
    };
    const key = (key: string, init?: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
      document.activeElement!.dispatchEvent(event);
      return event;
    };
    return { wrapper, workspace, control, open, key };
  }

  it("从原列表头进入搜索，双向循环 Tab，保留输入法并通过 Esc 放弃草稿", async () => {
    const { wrapper, control, open, key } = mountHeaderFilterGrid();
    const button = await open("contract");
    const search = control("vt-header-menu-search").querySelector("input");
    expect(document.activeElement).toBe(search);

    expect(key("Tab", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(control("vt-header-menu-apply"));
    expect(key("Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search);

    const shortcut = vi.fn();
    document.addEventListener("keydown", shortcut);
    onTestFinished(() => document.removeEventListener("keydown", shortcut));
    for (const name of ["Delete", "F2", "Enter", "a"]) expect(key(name).defaultPrevented).toBe(false);
    expect(shortcut).not.toHaveBeenCalled();
    expect(key("Escape", { isComposing: true }).defaultPrevented).toBe(false);
    expect(wrapper.find('[data-testid="vt-header-menu"]').exists()).toBe(true);

    control("vt-header-menu-none").click();
    await flushPromises();
    expect(key("Tab", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(control("vt-header-menu-cancel"));
    expect(key("Escape").defaultPrevented).toBe(true);
    await flushPromises();
    expect(wrapper.find('[data-testid="vt-header-menu"]').exists()).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(wrapper.emitted("viewQueryChange")).toBeUndefined();
    await open("contract");
    expect(control("vt-header-menu-option-s:HT-0001").getAttribute("aria-checked")).toBe("true");
  });

  it("加载就绪后进入搜索，已移动焦点时保留取消按钮，换列后忽略晚到响应", async () => {
    const pending: { resolve: (value: unknown) => void; reject: (reason: Error) => void }[] = [];
    const request = vi.fn(() => new Promise((resolve, reject) => { pending.push({ resolve, reject }); }));
    const { wrapper, control, open, key } = mountHeaderFilterGrid(request);
    const page = {
      page: { rows: [], snapshot: { table: "orders" } },
      groupRows: [{ key: ["是"], count: 1, summaries: [] }], groupOffset: 0, hasMoreGroups: false,
    };
    const paid = await open("paid");
    expect(control("vt-header-menu").contains(document.activeElement)).toBe(true);
    pending[0]!.resolve(page);
    await flushPromises();
    expect(document.activeElement).toBe(control("vt-header-menu-search").querySelector("input"));
    key("Escape");
    await flushPromises();

    await open("paid");
    expect(key("Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(control("vt-header-menu-cancel"));
    pending[1]!.resolve(page);
    await flushPromises();
    expect(document.activeElement).toBe(control("vt-header-menu-cancel"));
    control("vt-header-menu-cancel").click();
    await flushPromises();
    expect(document.activeElement).toBe(paid);

    await open("paid");
    const metadata = await open("metadata");
    const text = control("json-text-filter");
    expect(document.activeElement).toBe(text);
    pending[2]!.resolve(page);
    await flushPromises();
    expect(document.activeElement).toBe(text);
    expect(wrapper.find('[data-testid="vt-header-menu-search"]').exists()).toBe(false);
    control("vt-header-menu-cancel").click();
    await flushPromises();
    expect(document.activeElement).toBe(metadata);
    expect(wrapper.emitted("viewQueryChange")).toBeUndefined();

    await open("paid");
    pending[3]!.reject(new Error("查询中断"));
    await flushPromises();
    expect(control("vt-header-menu-error").textContent).toContain("加载失败");
    expect(document.activeElement).toBe(control("vt-header-menu-cancel"));
    expect(key("Tab", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(control("vt-header-menu-cancel"));
    paid.disabled = true;
    const restoreFocus = vi.spyOn(paid, "focus");
    key("Escape");
    await flushPromises();
    expect(restoreFocus).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="vt-header-menu"]').exists()).toBe(false);
  });

  it("表头值面板：换表后过期取值响应不回写", async () => {
    const store = useTableStore();
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "orders", metadata: {} }, { collection: "other", metadata: {} }], {});
    workspace.selectTable("orders");
    store.setDatasetReady({
      table: "orders",
      columns: [{ name: "note", title: "备注", dataType: "text", editable: true, nullable: true }],
      rows: [], offset: 0, limit: 100, totalRows: 0, mode: "remote",
      revision: { databaseSessionId: "s1", schemaRevision: "schema-1", dataRevision: 1 },
    });
    let resolveValues!: (value: unknown) => void;
    setHostBridgeForTesting({
      request: vi.fn(async () => new Promise(resolve => { resolveValues = resolve; })),
    } as unknown as HostBridge);
    const wrapper = mount(GridHost, { attachTo: document.body });

    wrapper.get(".grid-wrapper").element.dispatchEvent(new CustomEvent("vt-header-menu", {
      bubbles: true, detail: { field: "note" },
    }));
    await wrapper.vm.$nextTick();
    workspace.selectTable("other");
    await flushPromises();
    resolveValues({
      page: { rows: [], snapshot: { table: "orders" } },
      groupRows: [{ key: ["late"], count: 1, summaries: [] }],
      groupOffset: 0, hasMoreGroups: false,
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="vt-header-menu"]').exists()).toBe(false);
    wrapper.unmount();
  });
});
