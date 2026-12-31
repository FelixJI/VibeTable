import { createPinia, setActivePinia } from "pinia";
import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent, h, ref } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import type { TabulatorFull } from "tabulator-tables";
import { useTableStore } from "@/stores/tableStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useTabulator } from "./useTabulator";
import { ROW_NUMBER_FIELD } from "@/grid/createGrid";

import { applyDataSourceView, createTabulatorDataSourceViewAdapter, placeCreatedColumn } from "@/grid/dataSourceViewState";
import { createTabulatorInteractionAdapter } from "@/workspace/workspaceTableInteractionController";

const entry = { rowKey: "lease-b", title: "铺位 B" };
const leases = [{ rowKey: "lease-a", title: "铺位 A" }, entry, { rowKey: "lease-c", title: "铺位 C" }];

async function mountLeases(rows: typeof leases, hasLocatedRow = () => false, editTitle = false) {
  setActivePinia(createPinia());
  useWorkspaceStore().selectTable("leases");
  const table = useTableStore();
  const update = (rows: { rowKey: string; title: string }[]) => table.setDatasetReady({
    table: "leases", columns: ["title", "notes"].map(name => ({
      name, title: name, dataType: "text", editable: editTitle && name === "title", nullable: false,
    })),
    rows, offset: 0, limit: 10, totalRows: rows.length, mode: "remote",
  });
  const grid = ref<TabulatorFull | null>(null);
  const change = vi.fn();
  const presentationChanged = vi.fn();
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
      return useTabulator(ref(host), {
        tabulator: grid, onRangeSelectionChanged: change, hasLocatedRow,
        onPresentationChanged: presentationChanged, onPresentationRestore: restore,
      });
    },
    render: () => h("div"),
  }));
  onTestFinished(() => {
    if (wrapper.exists()) wrapper.unmount();
    host.remove();
    vi.restoreAllMocks();
  });
  if (editTitle) {
    table.setEditSchema([{
      name: "title", storageName: "title", dataType: "text", editable: true, nullable: false,
      primaryKey: false, editor: { kind: "text" }, validation: [],
    }], { databaseSessionId: "s", schemaRevision: "sr", dataRevision: 1 });
  }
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
  return {
    change, chooseB, grid, host, update, selection, view, restore, presentationChanged, unmount: () => wrapper.unmount(),
    clearUserRange: wrapper.vm.clearUserRange, token: wrapper.vm.currentRangeToken,
  };
}

function leftMouse(target: EventTarget, type: "mousedown" | "mouseup" | "mousemove", buttons: number) {
  const event = new MouseEvent(type, { button: 0, buttons, bubbles: true });
  // jsdom does not derive the legacy button code used by Tabulator.
  Object.defineProperty(event, "which", { value: 1 });
  target.dispatchEvent(event);
}

async function dragHeader(host: HTMLElement, duringDrag: () => void) {
  const title = host.querySelector<HTMLElement>(".tabulator-col[tabulator-field=title]")!;
  leftMouse(title, "mousedown", 1);
  try {
    await vi.waitFor(() => expect(host.querySelector(".tabulator-col.tabulator-moving")).toBeTruthy());
    duringDrag();
  } finally {
    leftMouse(document.body, "mouseup", 0);
  }
  await flushPromises();
  expect(host.querySelector(".tabulator-col.tabulator-moving")).toBeNull();
}

function startHeaderPress(host: HTMLElement) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    leftMouse(document.body, "mouseup", 0);
    vi.useRealTimers();
  });
  leftMouse(host.querySelector(".tabulator-col[tabulator-field=title]")!, "mousedown", 1);
  vi.advanceTimersByTime(50);
}

it.each([".tabulator-cell[tabulator-field=notes]", ".tabulator-col[tabulator-field=notes] .vt-header-menu-trigger"])(
  "keeps the chosen cells and layout after releasing a header early over %s", async selector => {
    const { host, chooseB, token, presentationChanged, selection } = await mountLeases(leases);
    await chooseB();
    const before = token();
    expect(before).not.toBeNull();
    presentationChanged.mockClear();
    startHeaderPress(host);
    const target = host.querySelector(selector)!;
    target.addEventListener("mouseup", event => event.stopPropagation(), { once: true });
    leftMouse(target, "mouseup", 0);
    vi.advanceTimersByTime(250);
    leftMouse(host.querySelector(".tabulator-col[tabulator-field=notes]")!, "mousemove", 0);
    expect(host.querySelector(".tabulator-moving, .tabulator-col-placeholder")).toBeNull();
    leftMouse(document.body, "mouseup", 0);
    expect(presentationChanged).not.toHaveBeenCalled();
    expect(token()).toBe(before);
    expect(selection.readActiveRange()).toMatchObject({ rows: [{ rowKey: "lease-b" }], fields: ["title"] });
  },
);

it.each(["blur", "pointercancel", "Escape", "buttons released"])(
  "cancels a pending header drag on %s", async reason => {
    const { host } = await mountLeases(leases);
    startHeaderPress(host);
    if (reason === "Escape") host.dispatchEvent(new KeyboardEvent("keydown", { key: reason, bubbles: true }));
    else if (reason === "buttons released") leftMouse(document.body, "mousemove", 0);
    else window.dispatchEvent(new Event(reason));
    vi.advanceTimersByTime(250);
    expect(host.querySelector(".tabulator-moving")).toBeNull();
  },
);

it("waits the full hold time for a second header and saves only its move", async () => {
  const { host, grid, presentationChanged } = await mountLeases(leases);
  presentationChanged.mockClear();
  startHeaderPress(host);
  leftMouse(host.querySelector(".tabulator-col[tabulator-field=notes]")!, "mousedown", 1);
  vi.advanceTimersByTime(249);
  expect(host.querySelector(".tabulator-moving")).toBeNull();
  vi.advanceTimersByTime(1);
  expect(host.querySelector(".tabulator-moving")?.getAttribute("tabulator-field")).toBe("notes");
  leftMouse(host.querySelector(".tabulator-col[tabulator-field=title]")!, "mousemove", 1);
  leftMouse(document.body, "mouseup", 0);
  expect(host.querySelector(".tabulator-moving, .tabulator-col-placeholder")).toBeNull();
  expect(grid.value!.getColumns().map(column => column.getField())).toEqual([ROW_NUMBER_FIELD, "notes", "title"]);
  expect(presentationChanged).toHaveBeenCalledTimes(1);
});

it.each(["rebuild", "unmount"])("drops the pending header on %s", async action => {
  const { host, grid, unmount } = await mountLeases(leases);
  startHeaderPress(host);
  if (action === "rebuild") {
    grid.value!.setColumns(["title", "notes"].map(field => ({ field, headerSort: false })));
  } else {
    unmount();
  }
  vi.advanceTimersByTime(250);
  expect(host.classList.contains("tabulator-block-select")).toBe(false);
  expect(host.querySelector(".tabulator-moving")).toBeNull();
});

function pressCell(cell: HTMLElement, button = 0, ctrlKey = false): void {
  for (const type of ["pointerdown", "mousedown", "mouseup"]) {
    cell.dispatchEvent(new MouseEvent(type, { bubbles: true, button, ctrlKey }));
  }
}

it.each(["row", "body"])("keeps header drags out of the first right-click after a %s gesture", async gesture => {
  const { host, selection, token } = await mountLeases(leases);
  const notes = host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=notes]");
  if (gesture === "row") {
    pressCell(host.querySelectorAll<HTMLElement>(".tabulator-cell.tabulator-range-row-header")[1]!);
    // A real selection keeps its full extent on a context click inside it.
    pressCell(notes[1]!, 2);
    expect(selection.readActiveRange()?.fields).toEqual(["title", "notes"]);
    expect(selection.readActiveRange()?.rows.map(row => row.rowKey)).toEqual(["lease-b"]);
  }

  await dragHeader(host, () => {
    if (gesture === "body") {
      notes[2]!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1 }));
    }
  });
  expect(token()).toBeNull();
  const filled = ".tabulator-cell.tabulator-range-selected:not(.tabulator-range-only-cell-selected)";
  expect.soft(host.querySelectorAll(filled)).toHaveLength(0);
  expect.soft(host.querySelectorAll(".tabulator-row.tabulator-range-selected")).toHaveLength(0);
  const target = gesture === "row" ? 0 : 2;
  pressCell(notes[target]!, 2);
  await flushPromises();
  expect(token()).not.toBeNull();
  expect.soft(selection.readActiveRange()?.rows.map(row => row.rowKey)).toEqual([leases[target]!.rowKey]);
  expect(selection.readActiveRange()?.fields).toEqual(["notes"]);
});

it.each(["plain", "context", "extend"])("does not transfer a %s choice to the default row when dragging a column", async action => {
  const { host, chooseB, change, token } = await mountLeases(leases);
  await chooseB();
  expect(token()).not.toBeNull();
  // Let Tabulator finish its deferred initBounds for the first click.
  await new Promise(resolve => setTimeout(resolve, 0));
  if (action !== "plain") {
    const selected = host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=title]")[1]!;
    for (const type of ["pointerdown", "mousedown", "mouseup"]) {
      selected.dispatchEvent(new MouseEvent(type, {
        bubbles: true, button: action === "context" ? 2 : 0, shiftKey: action === "extend",
      }));
    }
    expect(token()).not.toBeNull();
  }
  change.mockClear();

  await dragHeader(host, () => expect.soft(token()).toBeNull());
  expect(token()).toBeNull();
  expect(change).toHaveBeenLastCalledWith({ rowKeys: [], fields: [] });
  expect(change).not.toHaveBeenCalledWith(expect.objectContaining({ rowKeys: ["lease-a"] }));
  await chooseB();
  expect(token()).not.toBeNull();
});

it.each(["input", "button", "a"] as const)("leaves keys with a focused %s in a cell", async tag => {
  const { host, chooseB, token } = await mountLeases(leases, undefined, true);
  const notes = host.querySelectorAll(".tabulator-cell[tabulator-field=notes]")[2]!;
  const control = document.createElement(tag);
  if (control instanceof HTMLInputElement) control.type = "checkbox";
  if (control instanceof HTMLAnchorElement) control.href = "#source";
  notes.append(control);
  const press = (key: string, keyCode: number) => {
    const event = new KeyboardEvent("keydown", { key, keyCode, bubbles: true, cancelable: true });
    control.dispatchEvent(event);
    control.dispatchEvent(new KeyboardEvent("keyup", { key, keyCode, bubbles: true }));
    return !event.defaultPrevented;
  };

  control.focus();
  expect(press("Enter", 13)).toBe(true);
  expect(host.querySelector(".tabulator-editing")).toBeNull();
  expect(document.activeElement).toBe(control);
  expect(token()).toBeNull();

  await chooseB();
  control.focus();
  const previous = token();
  expect(press("Tab", 9)).toBe(true);
  expect(press("Enter", 13)).toBe(true);
  expect(press("a", 65)).toBe(true);
  expect(press("Delete", 46)).toBe(true);
  expect(host.querySelector(".tabulator-editing")).toBeNull();
  expect(token()).toBe(previous);
});

it.each(["Enter", "F2", "k"])("edits the title reached from a native tab stop with %s", async key => {
  const { host, chooseB, token, selection } = await mountLeases(leases, undefined, true);
  await chooseB();
  const previous = token();
  const title = host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=title]")[2]!;
  title.focus();
  expect(document.activeElement).toBe(title);
  expect(token()).toBe(previous);
  const shortcut = () => selection.editActiveCell();
  if (key === "F2") document.addEventListener("keydown", shortcut, { once: true });
  try {
    title.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await flushPromises();
    expect(host.querySelector(".tabulator-cell.tabulator-editing")).toBe(title);
    expect(title.querySelector<HTMLInputElement>("input")?.value).toBe(leases[2]!.title);
    expect(token()).not.toBe(previous);
  } finally {
    document.removeEventListener("keydown", shortcut);
  }
});

function shrinkFromFocus(key: "ArrowUp" | "ArrowDown"): void {
  for (const type of ["keydown", "keyup"]) {
    document.activeElement!.dispatchEvent(new KeyboardEvent(type, {
      key, keyCode: key === "ArrowUp" ? 38 : 40, shiftKey: true, bubbles: true, cancelable: true,
    }));
  }
}

it("shrinks an explicit select-all from its far corner even when a title had focus", async () => {
  const { host, chooseB, selection, change } = await mountLeases(leases, undefined, true);
  await chooseB();
  const last = host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=title]")[2]!;
  last.focus();
  expect(document.activeElement).toBe(last);
  selection.selectAll();
  expect(selection.readActiveRange()?.rows).toHaveLength(3);
  shrinkFromFocus("ArrowUp");
  await flushPromises();
  const expected = { rowKeys: ["lease-a", "lease-b"], fields: ["title", "notes"] };
  expect(selection.readActiveRange()?.rows.map(row => row.rowKey)).toEqual(expected.rowKeys);
  expect(selection.readActiveRange()?.fields).toEqual(expected.fields);
  expect(change).toHaveBeenLastCalledWith(expected);
});

it.each([0, 2])("continues a mouse range after dragging from title %i without a cell click", async start => {
  const { host, selection } = await mountLeases(leases, undefined, true);
  const cells = host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=title]");
  const anchor = cells[start]!;
  const end = cells[2 - start]!;
  for (const type of ["pointerdown", "mousedown"]) {
    anchor.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, buttons: 1 }));
  }
  anchor.focus();
  end.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 1 }));
  end.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
  await flushPromises();
  expect(selection.readActiveRange()?.rows).toHaveLength(3);
  shrinkFromFocus(start ? "ArrowDown" : "ArrowUp");
  await flushPromises();
  expect(selection.readActiveRange()?.rows.map(row => row.rowKey))
    .toEqual(start ? ["lease-b", "lease-c"] : ["lease-a", "lease-b"]);
  expect(selection.readActiveRange()?.fields).toEqual(["title"]);
});

it("starts keyboard movement from a title reached after an earlier select-all", async () => {
  const { host, selection } = await mountLeases(leases, undefined, true);
  selection.selectAll();
  const last = host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=title]")[2]!;
  last.focus();
  shrinkFromFocus("ArrowUp");
  await flushPromises();
  expect(selection.readActiveRange()?.rows.map(row => row.rowKey)).toEqual(["lease-b", "lease-c"]);
  expect(selection.readActiveRange()?.fields).toEqual(["title"]);
});

it("keeps native Tab and rejects commands for a different row when tabbing through titles", async () => {
  const { host, chooseB, token } = await mountLeases(leases, undefined, true);
  await chooseB();
  const previous = token();
  const title = host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=title]")[2]!;
  title.focus();
  const received = vi.fn();
  document.addEventListener("keydown", received);
  try {
    for (const key of ["Tab", "Delete", "Backspace", "v", "c"]) {
      const event = new KeyboardEvent("keydown", {
        key, keyCode: key === "Tab" ? 9 : 0, ctrlKey: key === "v" || key === "c", bubbles: true, cancelable: true,
      });
      title.dispatchEvent(event);
      if (key === "Tab") expect(event.defaultPrevented).toBe(false);
    }
    expect(received).not.toHaveBeenCalled();
    expect(token()).toBe(previous);
    expect(document.activeElement).toBe(title);
  } finally {
    document.removeEventListener("keydown", received);
  }
});

it("retires commands if a redraw drops a tab stop to the document", async () => {
  const { host, chooseB, change, token } = await mountLeases(leases, undefined, true);
  await chooseB();
  const title = host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=title]")[2]!;
  const previous = token();
  const control = document.createElement("button");
  title.append(control);
  control.focus();
  title.focus();
  await flushPromises();
  expect(token()).toBe(previous);

  // Chromium sends focusout with no new target when virtual rows detach.
  title.blur();
  await flushPromises();
  expect(document.activeElement).toBe(document.body);
  expect(token()).toBeNull();
  expect(change).toHaveBeenLastCalledWith({ rowKeys: [], fields: [] });
  await chooseB();
  control.focus();
  control.blur();
  await flushPromises();
  expect(token()).toBeNull();
});

it("restores a single cell and a whole row independently after reordering", async () => {
  const { grid, host, update, selection } = await mountLeases(leases);
  pressCell(host.querySelector<HTMLElement>(".tabulator-cell[tabulator-field=title]")!);
  const header = host.querySelectorAll<HTMLElement>(".tabulator-cell.tabulator-range-row-header")[1]!;
  pressCell(header, 0, true);
  const areas = () => grid.value!.getRanges().map(range => ({
    rows: range.getRows().map(row => row.getData().rowKey),
    fields: range.getColumns().map(column => column.getField()),
  }));
  const expected = [
    { rows: ["lease-a"], fields: ["title"] },
    { rows: ["lease-b"], fields: ["title", "notes"] },
  ];
  expect(areas()).toEqual(expected);
  update([...leases].reverse());
  await vi.waitFor(() => expect(grid.value!.getRows("active")[0]!.getData().rowKey).toBe("lease-c"));
  await flushPromises();
  expect(areas()).toEqual(expected);
  expect(host.querySelectorAll(".tabulator-cell.tabulator-range-selected")).toHaveLength(3);
  expect(selection.readActiveRange()?.rows.map(row => row.rowKey)).toEqual(["lease-b"]);
});

it("retires whole row mode when the selected record leaves the page", async () => {
  const { grid, host, update, token } = await mountLeases(leases);
  pressCell(host.querySelectorAll<HTMLElement>(".tabulator-cell.tabulator-range-row-header")[1]!);
  expect(token()).not.toBeNull();
  update(leases.filter(item => item !== entry));
  await vi.waitFor(() => expect(grid.value!.getRows("active")).toHaveLength(2));
  await flushPromises();
  expect(token()).toBeNull();
  expect(host.querySelectorAll(".tabulator-row.tabulator-range-selected")).toHaveLength(0);
  const filled = ".tabulator-cell.tabulator-range-selected:not(.tabulator-range-only-cell-selected)";
  expect(host.querySelectorAll(filled)).toHaveLength(0);
});

it("keeps the surviving Ctrl selection exact and retires the previous command token", async () => {
  const { grid, host, update, token, change, selection } = await mountLeases(leases);
  pressCell(host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=title]")[2]!);
  const header = host.querySelectorAll<HTMLElement>(".tabulator-cell.tabulator-range-row-header")[1]!;
  pressCell(header, 0, true);
  expect(grid.value!.getRanges()).toHaveLength(2);
  const previous = token();
  expect(previous).not.toBeNull();
  update(leases.filter(item => item !== entry));
  await vi.waitFor(() => expect(grid.value!.getRows("active")).toHaveLength(2));
  await flushPromises();
  expect(token()).not.toBeNull();
  expect(token()).not.toBe(previous);
  expect(selection.readActiveRange()?.rows.map(row => row.rowKey)).toEqual(["lease-c"]);
  expect(selection.readActiveRange()?.fields).toEqual(["title"]);
  expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-c"], fields: ["title"] });
});

it("starts a one-column keyboard extension after explicitly retiring a whole row", async () => {
  const { host, clearUserRange, selection } = await mountLeases(leases);
  pressCell(host.querySelectorAll<HTMLElement>(".tabulator-cell.tabulator-range-row-header")[1]!);
  expect(selection.readActiveRange()?.fields).toEqual(["title", "notes"]);
  clearUserRange();
  const holder = host.querySelector<HTMLElement>(".tabulator-tableholder")!;
  for (const type of ["keydown", "keyup"]) {
    holder.dispatchEvent(new KeyboardEvent(type, {
      key: "ArrowDown", keyCode: 40, shiftKey: true, bubbles: true, cancelable: true,
    }));
  }
  await flushPromises();
  expect(selection.readActiveRange()?.rows.map(row => row.rowKey)).toEqual(["lease-a", "lease-b"]);
  expect(selection.readActiveRange()?.fields).toEqual(["title"]);
});

it("retires a choice when placing a new column to the left of its field", async () => {
  const { change, chooseB, grid, selection, token } = await mountLeases(leases);
  await chooseB();
  expect(token()).not.toBeNull();
  expect(selection.readActiveRange()?.fields).toEqual(["title"]);

  expect(placeCreatedColumn(grid.value!, "notes", "title", "left")).toBe(true);
  await flushPromises();
  expect(token()).toBeNull();
  expect(change).toHaveBeenLastCalledWith({ rowKeys: [], fields: [] });
  await chooseB();
  expect(token()).not.toBeNull();
  expect(selection.readActiveRange()?.fields).toEqual(["title"]);
});

it("does not grant a command target for an aborted pointer gesture", async () => {
  const { host, token } = await mountLeases(leases);
  const cell = host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=title]")[1]!;
  for (const type of ["pointerdown", "pointercancel"]) {
    cell.dispatchEvent(new MouseEvent(type, { bubbles: true }));
  }
  expect(token()).toBeNull();
});

it("F2 opens the editor for the chosen text cell in the shared grid", async () => {
  const { host, chooseB, selection, view } = await mountLeases(leases, undefined, true);
  await applyDataSourceView(view, {
    columns: [{ name: "notes", visible: false }, { name: "title" }],
    layout: "table", search: "", sorts: [], filters: [],
  });
  await flushPromises();
  await chooseB();
  selection.editActiveCell();
  await flushPromises();
  const selected = host.querySelectorAll('.tabulator-cell[tabulator-field="title"]')[1]!;
  expect(selected.querySelector<HTMLInputElement>("input")?.value).toBe(entry.title);
});

it("keeps a selected read-only cell out of keyboard editing", async () => {
  const { host, change, selection } = await mountLeases(leases, undefined, true);
  const cell = host.querySelectorAll<HTMLElement>(".tabulator-cell[tabulator-field=notes]")[1]!;
  for (const type of ["pointerdown", "mousedown", "mouseup"]) {
    cell.dispatchEvent(new MouseEvent(type, { bubbles: true }));
  }
  await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-b"], fields: ["notes"] }));
  expect(() => selection.editActiveCell()).not.toThrow();
  const holder = host.querySelector<HTMLElement>(".tabulator-tableholder")!;
  for (const key of ["a", "Process", "Enter"]) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    holder.dispatchEvent(event);
    if (key === "Enter") expect(event.defaultPrevented).toBe(true);
  }
  await flushPromises();
  expect(host.querySelector(".tabulator-editing")).toBeNull();
  expect(selection.readActiveRange()?.fields).toEqual(["notes"]);
});

it.each(["title", "notes"])("Enter respects the starting cell of a range extended from %s", async start => {
  const { host, change } = await mountLeases(leases, undefined, true);
  const point = (field: string, shiftKey: boolean) => {
    const cell = host.querySelectorAll<HTMLElement>(`.tabulator-cell[tabulator-field="${field}"]`)[1]!;
    for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
      cell.dispatchEvent(new MouseEvent(type, { bubbles: true, shiftKey }));
    }
  };
  point(start, false);
  await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-b"], fields: [start] }));
  point(start === "title" ? "notes" : "title", true);
  await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-b"], fields: ["title", "notes"] }));
  const holder = host.querySelector<HTMLElement>(".tabulator-tableholder")!;
  holder.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await flushPromises();
  const editing = host.querySelector(".tabulator-cell.tabulator-editing");
  if (start === "title") {
    expect(editing?.getAttribute("tabulator-field")).toBe("title");
    expect(editing?.querySelector("input")?.value).toBe(entry.title);
  } else {
    expect(editing).toBeNull();
  }
});

it.each(["Enter", "a", "Process"])("starts editing with %s only after choosing a cell", async key => {
  const { host, chooseB } = await mountLeases(leases, undefined, true);
  const holder = host.querySelector<HTMLElement>(".tabulator-tableholder")!;
  const press = () => holder.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  holder.focus();
  press();
  await flushPromises();
  expect(host.querySelector(".tabulator-editing")).toBeNull();

  await chooseB();
  press();
  await flushPromises();
  const selected = host.querySelectorAll('.tabulator-cell[tabulator-field="title"]')[1]!;
  expect(selected.querySelector<HTMLInputElement>("input")?.value).toBe(entry.title);
});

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

it.each([
  { rows: leases, key: "ArrowDown", code: 40, field: "title" },
  { rows: [entry], key: "ArrowRight", code: 39, field: "notes" },
  { rows: [entry], key: "ArrowLeft", code: 37, field: "title" },
])("navigates with $key after retiring a range without a data reload", async ({ rows, key, code, field }) => {
  const { change, host, clearUserRange } = await mountLeases(rows);
  const last = host.querySelectorAll<HTMLElement>('.tabulator-cell[tabulator-field="title"]')[rows.length - 1]!;
  last.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  last.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  last.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({ rowKeys: [rows.at(-1)!.rowKey], fields: ["title"] }));
  change.mockClear();
  clearUserRange();
  const holder = host.querySelector<HTMLElement>(".tabulator-tableholder")!;
  holder.focus();
  await flushPromises();
  expect(change).not.toHaveBeenCalled();
  holder.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode: code, bubbles: true, cancelable: true }));
  holder.dispatchEvent(new KeyboardEvent("keyup", { key, keyCode: code, bubbles: true }));
  await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-b"], fields: [field] }));
});

it.each([
  { rows: [entry], modifier: "shiftKey", initial: false },
  { rows: leases, modifier: "shiftKey", initial: false },
  { rows: leases, modifier: "ctrlKey", initial: false },
  { rows: leases, modifier: "shiftKey", initial: true },
  { rows: leases, modifier: "ctrlKey", initial: true },
])("starts a usable range with $modifier on a $rows.length-row page (initial $initial)", async ({ rows, modifier, initial }) => {
  const { change, host, grid, clearUserRange } = await mountLeases(rows);
  if (!initial) clearUserRange();
  const point = (index: number, field: string, key: string) => {
    const cell = host.querySelectorAll<HTMLElement>(`.tabulator-cell[tabulator-field="${field}"]`)[index]!;
    for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
      cell.dispatchEvent(new MouseEvent(type, { bubbles: true, [key]: true }));
    }
  };
  point(rows.indexOf(entry), "notes", modifier);
  const holder = host.querySelector<HTMLElement>(".tabulator-tableholder")!;
  await flushPromises();
  const current = () => grid.value!.getRanges().map(range => range.getRows().map(row => row.getData().rowKey));
  expect.soft(current()).toEqual([["lease-b"]]);
  holder.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", keyCode: 37, bubbles: true, cancelable: true }));
  holder.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowLeft", keyCode: 37, bubbles: true }));
  await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-b"], fields: ["title"] }));
  if (rows.length > 1) {
    point(2, "title", "shiftKey");
    await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-b", "lease-c"], fields: ["title"] }));
    point(0, "notes", "ctrlKey");
    expect(current()).toEqual([["lease-b", "lease-c"], ["lease-a"]]);
  }
});

it("repaints and publishes only the surviving cell when Down collapses two ranges at the last row", async () => {
  const { change, chooseB, grid, host } = await mountLeases(leases);
  await chooseB();
  const cell = host.querySelectorAll<HTMLElement>('.tabulator-cell[tabulator-field="notes"]')[2]!;
  for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
    cell.dispatchEvent(new MouseEvent(type, { bubbles: true, ctrlKey: true }));
  }
  const selected = () => Array.from(host.querySelectorAll(".tabulator-cell.tabulator-range-selected"));
  const holder = host.querySelector<HTMLElement>(".tabulator-tableholder")!;
  const press = async (key: string, keyCode: number) => {
    for (const type of ["keydown", "keyup"]) {
      holder.dispatchEvent(new KeyboardEvent(type, { key, keyCode, bubbles: true, cancelable: true }));
    }
    await flushPromises();
  };
  await vi.waitFor(() => expect(grid.value!.getRanges()).toHaveLength(2));
  await flushPromises();
  expect(selected()).toHaveLength(2);
  change.mockClear();

  await press("ArrowDown", 40);
  const ranges = grid.value!.getRanges();
  expect(ranges).toHaveLength(1);
  expect(ranges[0]!.getRows().map(row => row.getData().rowKey)).toEqual(["lease-c"]);
  expect(ranges[0]!.getColumns().map(column => column.getField())).toEqual(["notes"]);
  expect.soft(selected()).toEqual([cell]);
  expect.soft(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-c"], fields: ["notes"] });

  await press("ArrowUp", 38);
  expect(selected()).toEqual([host.querySelectorAll('.tabulator-cell[tabulator-field="notes"]')[1]]);
  expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-b"], fields: ["notes"] });
});

it("does not treat an uninitialized range as a right-click selection on the first column", async () => {
  const { grid, host, clearUserRange } = await mountLeases([entry]);
  clearUserRange();
  const cell = host.querySelector<HTMLElement>('.tabulator-cell[tabulator-field="title"]')!;
  for (const type of ["pointerdown", "mousedown", "mouseup", "contextmenu"]) {
    cell.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 2 }));
  }
  await flushPromises();
  expect(grid.value!.getRanges()[0]!.getRows().map(row => row.getData().rowKey)).toEqual(["lease-b"]);
  expect(grid.value!.getRanges()[0]!.getColumns().map(col => col.getField())).toEqual(["title"]);
});

it("keeps header punctuation from changing the range used by the next copy", async () => {
  const { host, chooseB, selection, token } = await mountLeases(leases);
  await chooseB();
  await flushPromises();
  const filter = host.querySelector<HTMLButtonElement>(".vt-header-menu-trigger")!;
  const press = (key: string, modifiers: KeyboardEventInit = {}) => {
    for (const type of ["keydown", "keyup"]) {
      filter.dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...modifiers }));
    }
  };
  filter.focus();
  const original = token();
  expect(original).not.toBeNull();
  for (const key of ["(", "'"]) {
    press(key, { shiftKey: key === "(" });
    await flushPromises();
    expect(document.activeElement).toBe(filter);
    expect(selection.readActiveRange()).toMatchObject({ rows: [{ rowKey: "lease-b" }], fields: ["title"] });
    expect(token()).toBe(original);
  }

  const global = vi.fn();
  host.addEventListener("keydown", global);
  press("?", { shiftKey: true });
  press("z", { ctrlKey: true });
  press("Escape");
  expect(global.mock.calls.map(([event]) => event.key)).toEqual(["?", "z", "Escape"]);
});

it("lets Tab leave the header without moving the cell range or converting it to a record", async () => {
  const { change, host, clearUserRange } = await mountLeases(leases);
  const header = host.querySelector<HTMLElement>(".tabulator-header")!;
  for (const cleared of [false, true]) {
    if (cleared) clearUserRange();
    header.focus();
    expect(header.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }))).toBe(true);
    header.dispatchEvent(new KeyboardEvent("keyup", { key: "Tab", bubbles: true }));
  }
  await flushPromises();
  expect(change).not.toHaveBeenCalled();
});

it("skips hidden fields when restarting keyboard navigation and leaves an empty grid alone", async () => {
  const { change, host, clearUserRange, view, update, grid } = await mountLeases(leases);
  await applyDataSourceView(view, {
    columns: [{ name: "title", visible: false }, { name: "notes" }],
    layout: "table", search: "", sorts: [], filters: [],
  });
  const holder = host.querySelector<HTMLElement>(".tabulator-tableholder")!;
  const down = () => {
    holder.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    holder.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowDown", bubbles: true }));
  };
  clearUserRange();
  down();
  await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-b"], fields: ["notes"] }));
  update([]);
  await vi.waitFor(() => expect(grid.value?.getRows("active")).toHaveLength(0));
  clearUserRange();
  change.mockClear();
  down();
  await flushPromises();
  expect(change).not.toHaveBeenCalled();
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

it("continues from the selected row after a same-table edit reloads the grid", async () => {
  const { host, chooseB, update, token, change } = await mountLeases(leases);
  // Tabulator refreshes a mounted row's cell objects on setColumns only
  // when it has a layout parent. jsdom doesn't compute one.
  vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) {
    return this.isConnected ? this.parentElement : null;
  });
  await chooseB();
  const holder = host.querySelector<HTMLElement>(".tabulator-tableholder")!;
  holder.focus();
  const previous = token();
  expect(previous).not.toBeNull();

  useTableStore().beginLoad();
  await flushPromises();
  update(leases.map(row => row === entry ? { ...row, title: "铺位 B2" } : row));
  await vi.waitFor(() => expect(token()).not.toBeNull());
  expect(token()).not.toBe(previous);
  expect(document.activeElement).toBe(holder);
  for (const type of ["keydown", "keyup"]) {
    document.activeElement!.dispatchEvent(new KeyboardEvent(type, {
      key: "ArrowDown", keyCode: 40, bubbles: true, cancelable: true,
    }));
  }
  await vi.waitFor(() => expect(change).toHaveBeenLastCalledWith({ rowKeys: ["lease-c"], fields: ["title"] }));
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

it("gives the row numbers more space when a same-table refresh adds two digits", async () => {
  const { host, chooseB, selection } = await mountLeases(leases);
  // jsdom reports every row as hidden. Tabulator only relays column changes
  // immediately to rows with a layout parent, like the visible rows here.
  vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(function (this: HTMLElement) {
    return this.parentElement;
  });
  const width = () => parseFloat(host.querySelector<HTMLElement>(".tabulator-cell.vt-row-number")!.style.width);
  const before = width();
  await chooseB();
  const store = useTableStore();
  store.setDatasetReady({ ...store.pages[0]!, totalRows: 10_000 });
  await vi.waitFor(() => expect(width()).toBeGreaterThan(before));
  expect(selection.readActiveRange()?.rows.map(row => row.rowKey)).toEqual(["lease-b"]);
});

it("numbers the retained cursor rows within the full result and resets on a new query", async () => {
  const { host, update } = await mountLeases(leases);
  const store = useTableStore();
  const result = {
    ...store.pages[0]!, totalRows: 10_000, nextCursor: "next", hasMore: true,
    querySnapshot: {
      table: "leases", databaseId: "db", snapshotId: "q1", digest: "query",
      schemaRevision: "s1", dataRevision: 1, normalizedQuery: {},
    },
  };
  store.setDatasetReady(result);
  const numbers = () => Array.from(host.querySelectorAll<HTMLElement>(".tabulator-cell.vt-row-number span"),
    cell => String(cell.innerText));
  await vi.waitFor(() => expect(numbers()).toEqual(["1", "2", "3"]));
  for (let n = 4; n <= 8; n++) {
    expect(store.appendWindow({
      ...result, rows: [{ rowKey: "lease-" + n, title: "铺位 " + n }],
    })).toBe(true);
  }
  await vi.waitFor(() => expect(host.textContent).toContain("铺位 8"));
  expect(numbers()).toEqual(["4", "5", "6", "7", "8"]);
  update([entry]);
  await vi.waitFor(() => expect(numbers()).toEqual(["1"]));
});
