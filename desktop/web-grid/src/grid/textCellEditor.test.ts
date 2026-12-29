import { describe, expect, it, vi } from "vitest";
import { createGrid } from "./createGrid";

describe("editing imported text in the real grid", () => {
  async function withNote(note: string | null, multiline: boolean, check: (
    edit: () => HTMLInputElement | HTMLTextAreaElement,
    read: () => unknown,
    commits: unknown[][],
    grid: { host: HTMLElement; table: ReturnType<typeof createGrid> },
  ) => void) {
    const host = document.createElement("div");
    document.body.append(host);
    const onCellEdited = vi.fn();
    const column = { name: "note", title: "备注", dataType: "text" as const, editable: true, nullable: true };
    const table = createGrid(host, {
      table: "t", columns: [column], offset: 0, limit: 1, totalRows: 1, mode: "remote",
      rows: [{ rowKey: "r", note }],
    }, {
      editSchema: [{ ...column, storageName: "note", primaryKey: false,
        editor: { kind: "text", multiline }, validation: [] }],
      onCellEdited,
    });
    try {
      await vi.waitFor(() => expect(table.getRows()).toHaveLength(1));
      // The virtual renderer has no layout in jsdom. Mount the actual row's cell.
      const row = table.getRows()[0] as unknown as {
        getCell(field: string): { getElement(): HTMLElement; getValue(): unknown; edit(): void };
      };
      const cell = row.getCell("note");
      const el = cell.getElement();
      host.append(el);
      check(() => {
        cell.edit();
        const input = el.querySelector<HTMLInputElement | HTMLTextAreaElement>("input,textarea")!;
        expect(document.activeElement).toBe(input);
        return input;
      }, () => cell.getValue(), onCellEdited.mock.calls, { host, table });
    } finally {
      table.destroy?.();
      host.remove();
    }
  }

  it.each([
    ['东区, "一组"\r\n交接', false], ["来料\n清点", false], ["备注\r换行", false],
    ["原有\r\n长文本", true], [null, false], [null, true],
  ] as const)("does not submit an untouched %j on blur (multiline=%s)", (note, multiline) =>
    withNote(note, multiline, (edit, read, commits) => {
      const input = edit();
      input.blur();
      expect(commits).toEqual([]);
      expect(read()).toBe(note);
    }));

  it("leaves the focused filter button in charge of typing after a text cell was selected", () =>
    withNote("HT-0001", false, (_, read, commits, { host, table }) => {
      const row = table.getRows()[0]!;
      const column = table.getColumn("note");
      if (!column) throw new Error("Missing note column");
      vi.spyOn(table, "getRanges").mockReturnValue([
        { getRows: () => [row], getColumns: () => [column] },
      ]);
      const filter = host.querySelector<HTMLButtonElement>(".vt-header-menu-trigger")!;
      filter.focus();
      expect(document.activeElement).toBe(filter);
      filter.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
      expect(document.activeElement).toBe(filter);
      expect(host.querySelector(".tabulator-editing")).toBeNull();
      expect(commits).toEqual([]);
      expect(read()).toBe("HT-0001");

      const holder = host.querySelector<HTMLElement>(".tabulator-tableholder")!;
      holder.focus();
      holder.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
      expect(document.activeElement?.matches('.tabulator-cell[tabulator-field="note"] input')).toBe(true);
    }));

  it("edits the full contents, keeps the original CRLF convention and supports Escape", () =>
    withNote("原文\r\n交接", false, (edit, read, commits) => {
      const first = edit();
      expect(first).toBeInstanceOf(HTMLTextAreaElement);
      expect(first.value).toBe("原文\n交接");
      first.value = "放弃";
      first.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(read()).toBe("原文\r\n交接");
      expect(commits).toEqual([]);
      const second = edit();
      second.value += "完成";
      second.dispatchEvent(new Event("change"));
      second.blur();
      expect(read()).toBe("原文\r\n交接完成");
      expect(commits).toEqual([["r", "note", "原文\r\n交接", "原文\r\n交接完成", null]]);
    }));

  it("keeps single-line Enter and explicit multiline editing distinct", async () => {
    await withNote("00123", false, (edit, _, commits) => {
      const input = edit();
      expect(input).toBeInstanceOf(HTMLInputElement);
      input.value = "00124";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true }));
      expect(commits).toEqual([]);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      expect(commits).toEqual([["r", "note", "00123", "00124", null]]);
    });
    await withNote("第一行", true, (edit, _, commits) => {
      const input = edit();
      expect(input).toBeInstanceOf(HTMLTextAreaElement);
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      expect(commits).toEqual([]);
      input.value += "\n第二行";
      input.blur();
      expect(commits).toEqual([["r", "note", "第一行", "第一行\n第二行", null]]);
    });
  });
});
