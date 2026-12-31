import { describe, expect, it, vi } from "vitest";
import { parseGridStateJson, unavailableJsonCell } from "@/contracts/gridStateJson";

import {
  buildColumns,
  buildEditEventHandlers,
  buildOptions,
  buildTabulatorColumns,
  activateEditorForKeyStroke,
  headerMenuTitleFormatter,
  HEADER_MENU_EVENT,
  jsonHeaderFilter,
  jsonValueFormatter,
  ROW_KEY_FIELD,
  ROW_NUMBER_FIELD,
  shouldStartCellEditOnKey,
} from "./createGrid";
import { isRowIdColumn, isRowIdFieldName } from "./gridState";
import { defaultVisibleFields } from "@/stores/viewQueryStore";
import type { GridColumnDefinition } from "./createGrid";
import type { ColumnEditSchema, TablePage } from "@/contracts";
import type { DisplaySpec } from "@/contracts/generated/schemaV2";

function displaySpec(patch: Partial<DisplaySpec> = {}): DisplaySpec {
  return {
    kind: "number",
    preset: "number",
    displayScale: 2,
    scaleMode: "max",
    trimTrailingZeros: true,
    useGrouping: true,
    currency: "CNY",
    percentStorage: "ratio",
    unit: null,
    precision: "exact",
    timezone: "system",
    mode: "default",
    indent: 0,
    trueLabel: "是",
    falseLabel: "否",
    ...patch,
  };
}

/** A representative Phase-A page: text/integer/decimal/boolean/date + rowKey. */
function samplePage(): TablePage {
  return {
    table: "contracts",
    columns: [
      { name: "id", title: "Id", dataType: "integer", editable: false, nullable: false },
      { name: "name", title: "Name", dataType: "text", editable: false, nullable: false },
      {
        name: "amount",
        title: "Amount",
        dataType: "decimal",
        editable: false,
        nullable: true,
      },
      {
        name: "active",
        title: "Active",
        dataType: "boolean",
        editable: false,
        nullable: false,
      },
      { name: "signed_on", title: "Signed On", dataType: "date", editable: false, nullable: true },
    ],
    rows: [
      // Decimal values must be preserved exactly (no rounding/formatting in
      // the data layer; display formatting happens in Tabulator formatters
      // that read but do not mutate the raw cell).
      { rowKey: 1, id: 1, name: "Alpha", amount: 12.1, active: true, signed_on: "2024-01-01" },
      { rowKey: 2, id: 2, name: "Beta", amount: 0.0, active: false, signed_on: null },
      { rowKey: 3, id: 3, name: "Gamma", amount: 123456.789, active: true, signed_on: "2024-02-02" },
    ],
    offset: 0,
    limit: 50,
    totalRows: 3,
    mode: "remote",
  };
}

it("allows actual column reordering while retaining authoritative remote queries", () => {
  const options = buildOptions(samplePage());
  expect(options.movableColumns).toBe(true);
  expect(options.sortMode).toBe("remote");
  expect(options.filterMode).toBe("remote");
  // 排序三态：升序 → 降序 → 清除。
  expect(buildColumns(samplePage()).every(column => column.headerSortTristate)).toBe(true);
});

describe("header value menu trigger", () => {
  const selectColumn = (extra: Partial<TablePage["columns"][number]> = {}) => ({
    name: "status",
    title: "状态",
    dataType: "text" as const,
    editable: false,
    nullable: true,
    display: displaySpec({ kind: "select", preset: "standard" }),
    enumOptions: [
      { optionId: "open", label: "进行中", color: "", order: 0, state: "active" as const },
      { optionId: "done", label: "完成", color: "", order: 1, state: "active" as const },
    ],
    ...extra,
  });

  it("每个数据列都在字段名旁生成值筛选按钮", () => {
    const page: TablePage = {
      ...samplePage(),
      columns: [selectColumn(), ...samplePage().columns.slice(1)],
    };
    const columns = buildTabulatorColumns(page);
    const status = columns.find(column => column.field === "status");
    const name = columns.find(column => column.field === "name");
    expect(typeof status?.titleFormatter).toBe("function");
    expect(status?.titleFormatterParams).toEqual({ field: "status" });
    expect(typeof name?.titleFormatter).toBe("function");
    expect(name?.titleFormatterParams).toEqual({ field: "name" });
    const rowNumber = columns.find(column => column.field === "__vt_row_number");
    expect(rowNumber?.titleFormatter).toBeUndefined();
  });

  it("按钮点击只冒泡菜单事件，不触发排序；按 mock cell 入参取标题", () => {
    // Tabulator（Format.js）以 mock cell 调用 titleFormatter：
    // cell.getValue() 返回标题，直接按 string 入参会渲染 [object Object]。
    const element = headerMenuTitleFormatter(
      { getValue: () => "状态" },
      { field: "status" },
    );
    const heading = element.querySelector<HTMLElement>(".vt-header-title__text");
    expect(heading?.textContent).toBe("状态");
    expect(heading?.title).toBe("状态");
    const trigger = element.querySelector<HTMLButtonElement>(".vt-header-menu-trigger");
    expect(trigger).not.toBeNull();
    expect(trigger!.dataset.field).toBe("status");
    const events: CustomEvent[] = [];
    element.addEventListener(HEADER_MENU_EVENT, event => events.push(event as CustomEvent));
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    trigger!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]!.detail).toEqual({ field: "status" });
  });
});

describe("authoritative column display formatting", () => {
  function numericColumn(display: DisplaySpec) {
    const page: TablePage = {
      ...samplePage(),
      columns: [{
        name: "amount", title: "Amount", dataType: "decimal",
        editable: false, nullable: true, display,
      }],
    };
    const column = buildColumns(page)[0];
    return column?.formatter as (cell: { getValue(): unknown }) => HTMLElement;
  }

  it("renders fixed/max/grouping from the column display without mutating raw values (AC2)", () => {
    const fixed = numericColumn(displaySpec({ scaleMode: "fixed", trimTrailingZeros: false }));
    expect(fixed({ getValue: () => 1234.56789 }).textContent).toBe("1,234.57");
    expect(fixed({ getValue: () => 12 }).textContent).toBe("12.00");
    const max = numericColumn(displaySpec({ scaleMode: "max" }));
    expect(max({ getValue: () => 12 }).textContent).toBe("12");
    const noGrouping = numericColumn(displaySpec({ scaleMode: "fixed", trimTrailingZeros: false, useGrouping: false }));
    expect(noGrouping({ getValue: () => 1234.56789 }).textContent).toBe("1234.57");
    // Display never rewrites the stored value.
    const value = 1234.56789;
    fixed({ getValue: () => value });
    expect(value).toBe(1234.56789);
  });

  it("keeps raw rendering for non-numeric values even with a display spec (AC4)", () => {
    const formatter = numericColumn(displaySpec());
    expect(formatter({ getValue: () => null }).textContent).toBe("—");
    expect(formatter({ getValue: () => "12.5" }).textContent).toBe("12.5");
    expect(formatter({ getValue: () => Number.NaN }).textContent).toBe("NaN");
  });

  it("attaches currency/unit/percent presentations from the display spec (AC2)", () => {
    const currency = numericColumn(displaySpec({ preset: "currency", scaleMode: "fixed", trimTrailingZeros: false }));
    expect(currency({ getValue: () => 1234.56789 }).textContent).toBe("¥1,234.57");
    const unit = numericColumn(displaySpec({ unit: "kg" }));
    expect(unit({ getValue: () => 1234.56789 }).textContent).toBe("1,234.57kg");
    const percent = numericColumn(displaySpec({ preset: "percent" }));
    expect(percent({ getValue: () => 0.125 }).textContent).toBe("12.5%");
  });

  it("formats authoritative Formula numeric lists in bare query values and ready envelopes", () => {
    const column = {
      name: "numbers", title: "Numbers", kind: "formula" as const, dataType: "json" as const,
      resultElementType: "number" as const, editable: false, nullable: true,
      display: displaySpec({ preset: "currency", scaleMode: "fixed", trimTrailingZeros: false }),
    };
    const formatter = buildColumns({ ...samplePage(), columns: [column] })[0]?.formatter as (cell: { getValue(): unknown }) => HTMLElement;
    const raw = Object.freeze([1234.56789, null, 0]);
    expect(formatter({ getValue: () => raw }).textContent).toBe("¥1,234.57 ·  · ¥0.00");
    expect(formatter({ getValue: () => ({ state: "ready", value: raw }) }).textContent).toBe("¥1,234.57 ·  · ¥0.00");
    expect(raw).toEqual([1234.56789, null, 0]);
    expect(formatter({ getValue: () => [] }).textContent).toBe("");
    expect(formatter({ getValue: () => null }).textContent).toBe("—");
    expect(formatter({ getValue: () => 1234.56789 }).textContent).toBe("1234.56789");
    expect(formatter({ getValue: () => ({ state: "updating", value: raw }) }).textContent).toBe("计算中");
    const untyped = buildColumns({ ...samplePage(), columns: [{ ...column, resultElementType: undefined }] })[0]?.formatter as (cell: { getValue(): unknown }) => HTMLElement;
    expect(untyped({ getValue: () => raw }).textContent).toBe("1234.56789,,0");
  });

  it("formats ready formula numbers by declared result type, never by runtime shape", () => {
    const page: TablePage = {
      ...samplePage(),
      columns: [{
        name: "total", title: "Total", kind: "formula", dataType: "decimal",
        editable: false, nullable: true,
        display: displaySpec({ scaleMode: "fixed", trimTrailingZeros: false }),
      }],
    };
    const formatter = buildColumns(page)[0]?.formatter as (cell: { getValue(): unknown }) => HTMLElement;
    expect(formatter({ getValue: () => ({ state: "ready", value: 1234.56789 }) }).textContent)
      .toBe("1,234.57");
    // The Go query port delivers ready formula results as bare values; the
    // bare number must take the same authoritative formatting path.
    expect(formatter({ getValue: () => 1234.56789 }).textContent).toBe("1,234.57");
    expect(formatter({ getValue: () => 12 }).textContent).toBe("12.00");
    // A JSON-result formula keeps raw rendering even when the ready value is
    // a number: the authoritative result type decides, not the observed value.
    const jsonPage: TablePage = {
      ...samplePage(),
      columns: [{
        name: "payload", title: "Payload", kind: "formula", dataType: "json",
        editable: false, nullable: true,
        display: displaySpec({ preset: "currency", scaleMode: "fixed", trimTrailingZeros: false }),
      }],
    };
    const jsonFormatter = buildColumns(jsonPage)[0]?.formatter as (cell: { getValue(): unknown }) => HTMLElement;
    expect(jsonFormatter({ getValue: () => ({ state: "ready", value: 1234 }) }).textContent)
      .toBe("1234");
    expect(jsonFormatter({ getValue: () => 1234 }).textContent).toBe("1234");
    // Non-fresh states still render their state labels with display attached.
    expect(formatter({ getValue: () => ({ state: "updating", value: 1234.5 }) }).textContent)
      .toBe("计算中");
    // Bare null keeps the empty marker.
    expect(formatter({ getValue: () => null }).textContent).toBe("—");
  });
});

describe("buildColumns (read-only Tabulator column defs)", () => {
  it.each([
    ["updating", "计算中"],
    ["failed", "计算失败"],
    ["cancelled", "计算已取消"],
    ["invalid", "公式无效"],
    ["too_expensive", "计算成本过高"],
  ])("renders formula %s state and diagnostic instead of a stale value", (state, label) => {
    const page: TablePage = {
      ...samplePage(),
      columns: [{
        name: "total", title: "Total", kind: "formula", dataType: "decimal",
        editable: false, nullable: true,
      }],
    };
    const column = buildColumns(page)[0];
    const formatter = column?.formatter as (cell: { getValue(): unknown }) => HTMLElement;
    const rendered = formatter({ getValue: () => ({
      state, value: null,
      diagnostic: { code: `calculation.${state}`, message: "detail" },
    }) });

    expect(rendered.textContent).toBe(label);
    expect(rendered.className).toContain(`vt-lookup-state--${state}`);
    expect(rendered.title).toBe("detail");
  });

  it("unwraps a ready formula envelope", () => {
    const page: TablePage = {
      ...samplePage(),
      columns: [{
        name: "total", title: "Total", kind: "formula", dataType: "decimal",
        editable: false, nullable: true,
      }],
    };
    const column = buildColumns(page)[0];
    const formatter = column?.formatter as (cell: { getValue(): unknown }) => HTMLElement;

    expect(formatter({ getValue: () => ({ state: "ready", value: 12.5 }) }).textContent)
      .toBe("12.5");
  });

  it("emits one Tabulator column per TablePage column", () => {
    const cols = buildColumns(samplePage());
    expect(cols).toHaveLength(5);
    expect(cols.map((c) => (c as { field: string }).field)).toEqual([
      "id",
      "name",
      "amount",
      "active",
      "signed_on",
    ]);
  });

  it("forces editable:false on every column regardless of input", () => {
    // Even if a (misconfigured) column claims editable:true, Phase A forces it off.
    const page: TablePage = {
      ...samplePage(),
      columns: [
        { name: "x", title: "X", dataType: "text", editable: true, nullable: false },
      ],
    };
    const cols = buildColumns(page);
    expect(cols).toHaveLength(1);
    expect((cols[0] as { editable: boolean }).editable).toBe(false);
  });

  it("sets readable field-family minimum widths so dense grids scroll horizontally", () => {
    const page: TablePage = {
      ...samplePage(),
      columns: [
        { name: "enabled", title: "Enabled", dataType: "boolean", editable: false, nullable: false },
        { name: "count", title: "Count", dataType: "integer", editable: false, nullable: false },
        { name: "due", title: "Due", dataType: "date", editable: false, nullable: false },
        { name: "created", title: "Created", dataType: "datetime", editable: false, nullable: false },
        { name: "name", title: "Name", dataType: "text", editable: false, nullable: false },
        { name: "payload", title: "Payload", dataType: "json", editable: false, nullable: false },
        {
          name: "files",
          title: "Files",
          dataType: "json",
          kind: "attachment",
          editable: false,
          nullable: false,
        },
      ],
      rows: [],
    };

    expect(buildColumns(page).map(({ minWidth }) => minWidth))
      .toEqual([84, 104, 116, 156, 136, 168, 170]);
    expect(buildOptions(page).layout).toBe("fitColumns");
  });

  it("gives new columns a compact default width that fitColumns cannot stretch", () => {
    const page: TablePage = {
      ...samplePage(),
      columns: [
        { name: "enabled", title: "Enabled", dataType: "boolean", editable: false, nullable: false },
        { name: "name", title: "Name", dataType: "text", editable: false, nullable: false },
        { name: "created", title: "Created", dataType: "datetime", editable: false, nullable: false },
      ],
      rows: [],
    };
    const defs = buildColumns(page);
    // 筛选和排序占去约 65px。给短状态标题留出空间，同时保留旧视图的窄列。
    expect(defs[0]?.width).toBeGreaterThanOrEqual(65 + 51);
    expect(defs[0]?.width).toBeLessThan(136);
    expect(defs[0]?.minWidth).toBe(84);
    expect(defs.slice(1).map(({ width }) => width)).toEqual([136, 156]);
    expect(defs.every(({ widthGrow }) => widthGrow === 0)).toBe(true);
    // 行号列保持固定窄列，其余数据列均带默认宽度且不可拉伸。
    const tabulatorColumns = buildTabulatorColumns(page);
    expect(tabulatorColumns[0]?.field).toBe(ROW_NUMBER_FIELD);
    expect(tabulatorColumns.slice(1).every(column => column.widthGrow === 0)).toBe(true);
  });

  it("hides the row-id column by default across host projections and stays in sync with the visibility panel", () => {
    // 真实宿主 ReadColumns 投影：name=id, fieldId=id, kind=scalar。
    const realHostPage: TablePage = {
      ...samplePage(),
      columns: [
        { name: "id", title: "ID", fieldId: "id", kind: "scalar", dataType: "text", editable: false, nullable: false },
        { name: "name", title: "Name", dataType: "text", editable: false, nullable: false },
      ],
      rows: [],
    };
    const [realIdColumn, realNameColumn] = buildColumns(realHostPage);
    // 首次构建（无本地布局/默认 preset）即隐藏，与显示字段面板的默认一致。
    expect(realIdColumn.visible).toBe(false);
    expect(realNameColumn.visible).toBeUndefined();
    expect(defaultVisibleFields(realHostPage.columns.map(column => column.name)))
      .toEqual(["name"]);

    // sidecar schema-describe 与旧宿主形状同样识别。
    const page: TablePage = {
      ...samplePage(),
      columns: [
        { name: "id", title: "行 ID", kind: "system", dataType: "text", editable: false, nullable: false },
        { name: "name", title: "Name", dataType: "text", editable: false, nullable: false },
      ],
      rows: [],
    };
    const [idColumn, nameColumn] = buildColumns(page);
    expect(idColumn.visible).toBe(false);
    expect(nameColumn.visible).toBeUndefined();
    expect(isRowIdColumn({ name: "id", kind: "system" })).toBe(true);
    expect(isRowIdColumn({ name: "id" })).toBe(true);
    expect(isRowIdColumn({ name: "id", kind: "scalar" })).toBe(true);
    expect(isRowIdColumn({ name: "f_title", kind: "system" })).toBe(false);
    expect(isRowIdFieldName("id")).toBe(true);
    expect(isRowIdFieldName("f_title")).toBe(false);
  });

  it("starts editing the selected cell when a printable key is typed", () => {
    // 键入触发不使用 force：只读/忙碌列由 Tabulator editable 回调拒绝（返回 false）。
    expect(shouldStartCellEditOnKey({ key: "a", ctrlKey: false, metaKey: false, altKey: false })).toBe(true);
    expect(shouldStartCellEditOnKey({ key: "A", ctrlKey: false, metaKey: false, altKey: false })).toBe(true);
    expect(shouldStartCellEditOnKey({ key: "1", ctrlKey: false, metaKey: false, altKey: false })).toBe(true);
    // 修饰键组合、空格、功能键与 IME 组合输入保持原有语义。
    expect(shouldStartCellEditOnKey({ key: "c", ctrlKey: true, metaKey: false, altKey: false })).toBe(false);
    expect(shouldStartCellEditOnKey({ key: "c", ctrlKey: false, metaKey: true, altKey: false })).toBe(false);
    expect(shouldStartCellEditOnKey({ key: "c", ctrlKey: false, metaKey: false, altKey: true })).toBe(false);
    expect(shouldStartCellEditOnKey({ key: " ", ctrlKey: false, metaKey: false, altKey: false })).toBe(false);
    expect(shouldStartCellEditOnKey({ key: "Enter", ctrlKey: false, metaKey: false, altKey: false })).toBe(false);
    expect(shouldStartCellEditOnKey({ key: "ArrowDown", ctrlKey: false, metaKey: false, altKey: false })).toBe(false);
    expect(shouldStartCellEditOnKey({
      key: "中", ctrlKey: false, metaKey: false, altKey: false, isComposing: true,
    })).toBe(false);
    // Windows IME 发起组合的首个 keydown（key="Process"）进入编辑，
    // 组合输入随后在聚焦的编辑器内原生继续。
    expect(shouldStartCellEditOnKey({
      key: "Process", ctrlKey: false, metaKey: false, altKey: false, isComposing: false,
    })).toBe(true);
  });

  it("activates the editor via focus redirect without injecting characters", () => {
    // 键入启动编辑后只聚焦/全选编辑器，字符由原始 keydown 的默认动作
    // 原生插入：负号、小数开头与 IME 组合均由浏览器处理，不再手工赋值。
    const numeric = document.createElement("input");
    numeric.type = "number";
    numeric.value = "5";
    document.body.append(numeric);
    const text = document.createElement("input");
    text.type = "text";
    text.value = "old";
    document.body.append(text);

    activateEditorForKeyStroke(numeric);
    expect(document.activeElement).toBe(numeric);
    // number 无法全选：清空旧值（合法空串），首键由原生默认动作插入。
    expect(numeric.value).toBe("");

    activateEditorForKeyStroke(text);
    expect(document.activeElement).toBe(text);
    // 全选让首次键入替换原值（type-over），而非追加。
    expect(text.selectionStart).toBe(0);
    expect(text.selectionEnd).toBe(3);
    numeric.remove();
    text.remove();
  });

  it("does NOT emit a Tabulator column for rowKey (hidden transport metadata)", () => {
    const cols = buildColumns(samplePage());
    const fields = cols.map((c) => (c as { field: string }).field);
    expect(fields).not.toContain("rowKey");
  });

  it("preserves decimal raw values in the data (no mutation/formatting at the data layer)", () => {
    // Re-derive the row data set the grid would hand to Tabulator. The grid
    // must NOT round, stringify, or otherwise alter numeric values: any
    // display formatting is a Tabulator formatter concern and must not touch
    // the underlying cell value.
    const page = samplePage();
    const data = page.rows.map((r) => ({ ...r }));
    expect(data[0]!.amount).toBe(12.1);
    expect(data[1]!.amount).toBe(0.0);
    expect(data[2]!.amount).toBe(123456.789);
  });

  it("keeps date-family display semantics distinct", () => {
    const page: TablePage = {
      ...samplePage(),
      columns: [
        { name: "day", title: "Day", dataType: "date", editable: false, nullable: true },
        {
          name: "occurred_at",
          title: "Occurred At",
          dataType: "datetime",
          editable: false,
          nullable: true,
        },
        {
          name: "starts_at",
          title: "Starts At",
          dataType: "time",
          editable: false,
          nullable: true,
        },
      ],
      rows: [],
    };

    const columns = buildColumns(page);
    expect(typeof columns[0]?.formatter).toBe("function");
    expect(typeof columns[1]?.formatter).toBe("function");
    expect(columns[2]?.formatter).toBe("plaintext");
    const dateValue = "2026-07-25";
    const dateTimeValue = "2026-07-25T08:30:45.123Z";
    const dateFormatter = columns[0]?.formatter as (
      cell: { getValue(): unknown },
    ) => HTMLElement;
    const dateTimeFormatter = columns[1]?.formatter as (
      cell: { getValue(): unknown },
      params?: { readonly timeZone?: string },
    ) => HTMLElement;
    expect(dateFormatter({ getValue: () => dateValue }).textContent).toBe(dateValue);
    const utc = dateTimeFormatter(
      { getValue: () => dateTimeValue },
      { timeZone: "UTC" },
    );
    expect(utc.textContent).toBe("2026-07-25 08:30:45.123");
    expect(utc.title).toBe(dateTimeValue);
    expect(dateTimeFormatter(
      { getValue: () => dateTimeValue },
      { timeZone: "Asia/Shanghai" },
    ).textContent).toBe("2026-07-25 16:30:45.123");
  });

  it("derives decimal display precision from the column's scale", () => {
    const page: TablePage = {
      table: "t",
      columns: [
        {
          name: "amount",
          title: "Amount",
          dataType: "decimal",
          editable: false,
          nullable: true,
          scale: 2,
        },
      ],
      rows: [],
      offset: 0,
      limit: 0,
      totalRows: 0,
      mode: "remote",
    };
    const col = buildColumns(page)[0] as {
      formatter?: string;
      formatterParams?: { precision?: number };
    };
    expect(col.formatter).toBe("money");
    expect(col.formatterParams?.precision).toBe(2);
  });

  it("falls back to 6 decimal places when scale is absent", () => {
    // Legacy behavior: a decimal column without scale shows up to 6 places so
    // high-precision values are not truncated on display.
    const page: TablePage = {
      table: "t",
      columns: [
        { name: "amount", title: "Amount", dataType: "decimal", editable: false, nullable: true },
      ],
      rows: [],
      offset: 0,
      limit: 0,
      totalRows: 0,
      mode: "remote",
    };
    const col = buildColumns(page)[0] as {
      formatterParams?: { precision?: number };
    };
    expect(col.formatterParams?.precision).toBe(6);
  });

  it("renders JSON as a compact safe summary without changing the raw value", () => {
    const value = {
      status: "<img src=x onerror=alert(1)>",
      nested: { html: "<script>alert(1)</script>" },
    };
    const rendered = jsonValueFormatter({ getValue: () => value });
    expect(rendered.textContent).toBe("{…} · 2 个键");
    expect(rendered.title).toBe(JSON.stringify(value));
    expect(rendered.querySelector("script")).toBeNull();
    expect(rendered.innerHTML).not.toContain("<img");
    expect(rendered.innerHTML).not.toContain("<script");
    expect(value).toEqual({
      status: "<img src=x onerror=alert(1)>",
      nested: { html: "<script>alert(1)</script>" },
    });
  });

  it("shows a runtime warning instead of a rounded document summary", () => {
    const cell = jsonValueFormatter({ getValue: () => unavailableJsonCell });
    expect(cell.textContent).toContain("WebView2");
    expect(cell.title).toBe(cell.textContent);
  });

  it.each(["", "null", "9007199254740993", "false", "初稿\n第 2 页"])(
    "distinguishes JSON strings from numbers, other literals and missing cells (%j)", value => {
      const cell = jsonValueFormatter({ getValue: () => value });
      expect(cell.textContent).toBe(JSON.stringify(value));
      expect(cell.title).toBe(cell.textContent);
    },
  );

  it("shows an exact top-level JSON number as a number", () => {
    const source = "9007199254740993";
    const value = parseGridStateJson(source);
    const cell = jsonValueFormatter({ getValue: () => value });
    expect(cell.title).toBe(source);
    expect(cell.textContent).toBe(source);
  });

  it("summarizes JSON arrays and renders null as an em dash", () => {
    expect(jsonValueFormatter({ getValue: () => [1, 2, 3] }).textContent)
      .toBe("[…] · 3 项");
    expect(jsonValueFormatter({ getValue: () => null }).textContent).toBe("—");
  });

  it("filters JSON by nested serialized values without mutating or throwing", () => {
    const matching = { nested: { value: 8 }, items: [4, 5], label: "Alpha" };
    const other = { nested: { value: 7 }, items: [1, 2, 3] };
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    expect(jsonHeaderFilter("8", matching)).toBe(true);
    expect(jsonHeaderFilter("8", other)).toBe(false);
    expect(jsonHeaderFilter("alpha", matching)).toBe(true);
    expect(jsonHeaderFilter("", matching)).toBe(true);
    expect(jsonHeaderFilter("self", cyclic)).toBe(false);
    expect(matching).toEqual({
      nested: { value: 8 },
      items: [4, 5],
      label: "Alpha",
    });
  });

  it("wires the structured JSON filter into the Tabulator column", () => {
    const page: TablePage = {
      table: "t",
      columns: [
        { name: "payload", title: "Payload", dataType: "json", editable: true, nullable: true },
      ],
      rows: [],
      offset: 0,
      limit: 0,
      totalRows: 0,
      mode: "remote",
    };

    expect(buildColumns(page)[0]?.headerFilterFunc).toBe(jsonHeaderFilter);
    expect(buildTabulatorColumns(page)[1]?.headerFilterFunc).toBe(jsonHeaderFilter);

    const interactive = buildColumns(
      page,
      [editCol("payload", { kind: "json" }, true)],
    )[0]!;
    const element = document.createElement("div");
    const cell = {
      getField: () => "payload",
      getValue: () => ({}),
      setValue: vi.fn(),
      getRow: () => ({ getData: () => ({ rowKey: "row-1" }) }),
      getElement: () => element,
    };
    const formatter = interactive.formatter as (
      formattedCell: typeof cell,
      params: Record<string, unknown>,
      onRendered: (callback: () => void) => void,
    ) => HTMLElement;
    formatter(cell, {}, (callback) => callback());
    expect(element.tabIndex).toBe(0);
    expect(element.getAttribute("aria-keyshortcuts")).toContain("Enter");
    expect(interactive).not.toHaveProperty("cellRendered");
  });
});

describe("buildOptions (read-only Tabulator options)", () => {
  it("prepends a narrow frozen row-number gutter for explicit row selection", () => {
    const columns = buildOptions(samplePage()).columns as Array<Record<string, unknown>>;
    expect(columns[0]).toMatchObject({
      field: ROW_NUMBER_FIELD,
      formatter: "rownum",
      width: 42,
      frozen: true,
      headerSort: false,
    });
  });

  it("reserves space for the full table's row numbers on a short first page", () => {
    const first = samplePage();
    const gutter = (totalRows: number) => buildTabulatorColumns({ ...first, totalRows })[0]!;
    expect(gutter(10_000).width).toBeGreaterThan(gutter(first.rows.length).width!);
  });

  it("renders a localized empty-table placeholder", () => {
    expect(buildOptions(samplePage()).placeholder)
      .toBe("暂无记录，使用“+”添加第一行");
  });

  it("does not leak product-only metadata into Tabulator column options", () => {
    const columns = buildOptions(samplePage()).columns as Array<Record<string, unknown>>;
    expect(columns.every((column) => !("dataType" in column))).toBe(true);
    expect(columns.every((column) => !("nullable" in column))).toBe(true);
  });

  it("strips product-only metadata for every incremental setColumns refresh", () => {
    const columns = buildTabulatorColumns(samplePage());
    expect(columns.every((column) => !("dataType" in column))).toBe(true);
    expect(columns.every((column) => !("nullable" in column))).toBe(true);
  });

  it("enables selectableRange:true", () => {
    const opts = buildOptions(samplePage());
    expect(opts.selectableRange).toBe(true);
    expect(opts.selectableRangeAutoFocus).toBe(false);
    expect(opts.selectableRangeRows).toBe(true);
    expect(opts.editTriggerEvent).toBe("dblclick");
    expect(opts.popupContainer).toBe(true);
  });

  it("uses the transport row key as the stable Tabulator index", () => {
    expect(buildOptions(samplePage()).index).toBe(ROW_KEY_FIELD);
  });

  it("keeps remote header interactions enabled and delegates sort/filter to the server", () => {
    const opts = buildOptions({ ...samplePage(), mode: "remote" });
    expect(opts.headerSort).not.toBe(false);
    expect(opts.sortMode).toBe("remote");
    expect(opts.filterMode).toBe("remote");
    const columns = opts.columns as Array<Record<string, unknown>>;
    expect(columns.find((column) => column.field !== ROW_NUMBER_FIELD)?.headerFilter).toBe("input");
  });

  it("disables clipboard paste (Phase A is read-only)", () => {
    const opts = buildOptions(samplePage());
    // Paste must be off. Either clipboard is fully disabled, or explicitly
    // excludes "paste".
    const clip = opts.clipboard;
    if (typeof clip === "string") {
      expect(clip).not.toMatch(/paste/);
    } else {
      expect(clip).toBe(false);
    }
    // Defensive belt-and-braces: also assert no paste action is wired.
    expect(opts.clipboardPasteAction ?? null).toBeNull();
  });

  it("passes through row data verbatim (decimals intact) under the `data` option", () => {
    const page = samplePage();
    const opts = buildOptions(page);
    expect(Array.isArray(opts.data)).toBe(true);
    const data = opts.data as Array<Record<string, unknown>>;
    expect(data[0]!.amount).toBe(12.1);
    expect(data[2]!.amount).toBe(123456.789);
  });
});

/**
 * Editable column wiring (Task M3). When an `editSchema` is provided, columns
 * the host marks `editable:true` get a Tabulator editor attached; multi_select
 * and non-editable columns stay read-only.
 *
 * Build-only (no Tabulator runtime): we assert on the structural props of the
 * returned `GridColumnDefinition`. The cellEditing/cellEdited wiring is not
 * unit-tested here (it needs a live Tabulator in a real DOM).
 */

/** Edit schema entry builder for tests (keeps the verbose object literal terse). */
function editCol(
  name: string,
  editor: ColumnEditSchema["editor"],
  editable = true,
): ColumnEditSchema {
  return {
    name,
    storageName: name,
    dataType: "text",
    editable,
    nullable: true,
    primaryKey: false,
    editor,
    validation: [],
  };
}

describe("buildColumns (with editSchema — Task M3)", () => {
  it("keeps system timestamps read-only even when edit schema advertises an editor", () => {
    const page: TablePage = {
      table: "orders",
      columns: [{
        name: "updated_at",
        title: "最后更新时间",
        dataType: "datetime",
        kind: "system",
        editable: true,
        nullable: false,
      }],
      rows: [],
      offset: 0,
      limit: 100,
      totalRows: 0,
      mode: "remote",
    };

    const column = buildColumns(
      page,
      [editCol("updated_at", { kind: "text" }, true)],
    )[0] as GridColumnDefinition;
    expect(column.editable).toBe(false);
    expect(column.editor).toBeUndefined();
  });

  it("keeps managed attachments on the native panel when edit schema advertises text editing", () => {
    const onAttachmentOpenRequested = vi.fn();
    const page: TablePage = {
      table: "orders",
      columns: [
        {
          name: "invoice",
          title: "附件",
          fieldId: "fld_invoice",
          dataType: "text",
          kind: "attachment",
          editable: true,
          nullable: true,
          attachmentPolicy: {
            maxFiles: 2,
            maxBytesPerFile: 1024,
            allowedMimeTypes: ["application/pdf"],
            thumbnailVariants: [],
          },
        },
      ],
      rows: [],
      offset: 0,
      limit: 100,
      totalRows: 0,
      mode: "remote",
    };

    const column = buildColumns(
      page,
      [editCol("invoice", { kind: "text" }, true)],
      {
        relations: new Map(),
        lookups: new Map(),
        relationEditAvailable: false,
        lookupQueryAvailable: false,
        onAttachmentOpenRequested,
      },
    )[0] as GridColumnDefinition;
    expect(column.editable).toBe(false);
    expect(column.editor).toBeUndefined();
    expect(column.cssClass).toBe("vt-attachment-cell vt-structured-cell");
    expect(column.cellDblClick).toEqual(expect.any(Function));
    const formatter = column.formatter as (
      cell: {
        getField(): string;
        getValue(): unknown;
        setValue(value: unknown): void;
        getRow(): { getData(): Record<string, unknown> };
        getElement(): HTMLElement;
      },
      params?: Record<string, unknown>,
      onRendered?: (callback: () => void) => void,
    ) => HTMLElement;
    const element = document.createElement("div");
    const cell = {
      getField: () => "invoice",
      getValue: () => [
        { storedName: "hash_invoice.pdf", originalName: "发票.pdf" },
      ],
      setValue: vi.fn(),
      getRow: () => ({ getData: () => ({ rowKey: "record-7" }) }),
      getElement: () => element,
    };
    const rendered = formatter(cell, {}, (callback) => callback());
    expect(rendered.textContent).toBe("1 个附件 · 发票.pdf");
    expect(element.tabIndex).toBe(0);
    expect(element.getAttribute("aria-haspopup")).toBe("dialog");
    expect(element.getAttribute("aria-label")).toContain("附件");
    expect(column).not.toHaveProperty("cellRendered");
    column.cellDblClick?.(new MouseEvent("dblclick"), cell);
    expect(onAttachmentOpenRequested).toHaveBeenCalledWith(
      "record-7",
      page.columns[0],
      element,
    );
  });

  it("attaches a Tabulator editor to editable columns", () => {
    const page: TablePage = {
      table: "t",
      columns: [
        { name: "id", title: "Id", dataType: "integer", editable: false, nullable: false },
        { name: "name", title: "Name", dataType: "text", editable: true, nullable: false },
      ],
      rows: [],
      offset: 0,
      limit: 0,
      totalRows: 0,
      mode: "remote",
    };
    const editSchema: ColumnEditSchema[] = [
      editCol("id", { kind: "number", storage: "integer" }, false),
      editCol("name", { kind: "text" }, true),
    ];
    const cols = buildColumns(page, editSchema);
    expect((cols[0] as { editable: boolean }).editable).toBe(false);
    expect((cols[1] as { editable: boolean }).editable).toBe(true);
    expect(cols[0].editor).toBeUndefined();
    expect(cols[1].editor).toBeTypeOf("function");
  });

  it("attaches the real multi_select list editor", () => {
    const page: TablePage = {
      table: "t",
      columns: [
        { name: "tags", title: "Tags", dataType: "text", editable: true, nullable: true },
      ],
      rows: [],
      offset: 0,
      limit: 0,
      totalRows: 0,
      mode: "remote",
    };
    const editSchema: ColumnEditSchema[] = [
      editCol("tags", { kind: "multi_select", options: ["a", "b"], allowCustom: false }, true),
    ];
    const cols = buildColumns(page, editSchema);
    expect((cols[0] as { editable: boolean }).editable).toBe(true);
    expect((cols[0] as { editor?: string }).editor).toBe("list");
    expect((cols[0] as { editorParams?: Record<string, unknown> }).editorParams)
      .toMatchObject({ values: ["a", "b"], multiselect: true });
  });

  it("leaves columns absent from editSchema read-only (editable:false, no editor)", () => {
    const page: TablePage = {
      table: "t",
      columns: [
        { name: "id", title: "Id", dataType: "integer", editable: false, nullable: false },
        { name: "name", title: "Name", dataType: "text", editable: true, nullable: false },
      ],
      rows: [],
      offset: 0,
      limit: 0,
      totalRows: 0,
      mode: "remote",
    };
    // editSchema only describes `id`; `name` has no entry -> stays read-only.
    const editSchema: ColumnEditSchema[] = [
      editCol("id", { kind: "number", storage: "integer" }, false),
    ];
    const cols = buildColumns(page, editSchema);
    expect((cols[0] as { editable: boolean }).editable).toBe(false);
    expect((cols[1] as { editable: boolean }).editable).toBe(false);
    expect((cols[1] as { editor?: string }).editor).toBeUndefined();
  });

  it("treats columns flagged editable:false in editSchema as read-only", () => {
    const page: TablePage = {
      table: "t",
      columns: [
        { name: "name", title: "Name", dataType: "text", editable: true, nullable: false },
      ],
      rows: [],
      offset: 0,
      limit: 0,
      totalRows: 0,
      mode: "remote",
    };
    // Backend says editable:false despite the column existing -> no editor.
    const editSchema: ColumnEditSchema[] = [
      editCol("name", { kind: "text" }, false),
    ];
    const cols = buildColumns(page, editSchema);
    expect((cols[0] as { editable: boolean }).editable).toBe(false);
    expect((cols[0] as { editor?: string }).editor).toBeUndefined();
  });

  it("preserves existing formatter when attaching an editor (no display regression)", () => {
    const page: TablePage = {
      table: "t",
      columns: [
        { name: "amount", title: "Amount", dataType: "decimal", editable: true, nullable: true },
      ],
      rows: [],
      offset: 0,
      limit: 0,
      totalRows: 0,
      mode: "remote",
    };
    const editSchema: ColumnEditSchema[] = [
      {
        name: "amount",
        storageName: "amount",
        dataType: "decimal",
        editable: true,
        nullable: true,
        primaryKey: false,
        editor: { kind: "number", storage: "decimal" },
        validation: [],
      },
    ];
    const cols = buildColumns(page, editSchema);
    // Editor attached AND money formatter preserved.
    expect((cols[0] as { editable: boolean }).editable).toBe(true);
    expect((cols[0] as { editor?: string }).editor).toBe("number");
    expect((cols[0] as { formatter?: string }).formatter).toBe("money");
  });

  it("when editSchema is null/undefined, every column stays read-only (Phase-A behavior)", () => {
    const page: TablePage = {
      table: "t",
      columns: [
        { name: "name", title: "Name", dataType: "text", editable: true, nullable: false },
      ],
      rows: [],
      offset: 0,
      limit: 0,
      totalRows: 0,
      mode: "remote",
    };
    const colsNoSchema = buildColumns(page);
    const colsNull = buildColumns(page, null);
    for (const cols of [colsNoSchema, colsNull]) {
      expect((cols[0] as { editable: boolean }).editable).toBe(false);
      expect((cols[0] as { editor?: string }).editor).toBeUndefined();
    }
  });
});

describe("buildEditEventHandlers (Task M3)", () => {
  /**
   * Tabulator's cellEdited fires AFTER the value is already changed; oldValue
   * must be captured in cellEditing. We cannot drive a real Tabulator in jsdom,
   * but we CAN assert the handlers registered through Tabulator 6's table.on
   * event API.
   */
  it("registers cellEditing + cellEdited callbacks when onCellEdited is supplied", () => {
    const onCellEdited = vi.fn();
    const handlers = buildEditEventHandlers(undefined, onCellEdited);
    expect(typeof handlers?.cellEditing).toBe("function");
    expect(typeof handlers?.cellEdited).toBe("function");
  });

  it("does NOT register cellEditing/cellEdited when no onCellEdited callback is given (read-only)", () => {
    expect(buildEditEventHandlers(undefined)).toBeNull();
  });

  /**
   * oldValue capture: simulate Tabulator's two-phase edit by invoking the
   * callbacks with hand-built cell stubs. cellEditing captures the pre-edit
   * value; cellEdited retrieves it and forwards (rowKey, column, oldValue,
   * newValue) to onCellEdited.
   */
  it("rolls an out-of-range edit back and sends the next valid edit using the original value", () => {
    const onCellEdited = vi.fn();
    const onValidationError = vi.fn();
    const handlers = buildEditEventHandlers([{ name: "quantity", storageName: "quantity", dataType: "integer",
      editable: true, nullable: false, primaryKey: false, editor: { kind: "number", storage: "integer" },
      validation: [{ kind: "range", minValue: 1, maxValue: 9 }],
    }], onCellEdited, onValidationError)!;
    let value: unknown = 4;
    const cell = { getField: () => "quantity", getRow: () => ({ getData: () => ({ rowKey: "order-1" }) }),
      getValue: () => value, setValue: (next: unknown) => { value = next; } };
    handlers.cellEditing(cell);
    value = 0;
    handlers.cellEdited(cell);
    expect(value).toBe(4);
    expect(onValidationError).toHaveBeenCalledWith("order-1", "quantity", expect.stringContaining("1"));
    expect(onCellEdited).not.toHaveBeenCalled();
    handlers.cellEditing(cell);
    value = 5;
    handlers.cellEdited(cell);
    expect(onCellEdited).toHaveBeenCalledWith("order-1", "quantity", 4, 5, null);
  });

  it("drops the original when an edit is cancelled, even when cell keys are reused", () => {
    const onCellEdited = vi.fn();
    const handlers = buildEditEventHandlers(undefined, onCellEdited)!;
    const cell = (value: string) => ({
      getField: () => "note", getRow: () => ({ getData: () => ({ rowKey: "1" }) }),
      getValue: () => value, setValue: vi.fn(),
    });
    const oldCell = cell("old workspace");
    const current = cell("new workspace");
    handlers.cellEditing(oldCell);
    handlers.cellEditing(current);
    handlers.cellEditCancelled(oldCell);
    current.getValue = () => "corrected";
    handlers.cellEdited(current);
    expect(onCellEdited.mock.calls).toEqual([["1", "note", "new workspace", "corrected", null]]);
  });

  it("captures oldValue in cellEditing and forwards (rk, col, old, new) in cellEdited", () => {
    const onCellEdited = vi.fn();
    const handlers = buildEditEventHandlers(undefined, onCellEdited);
    const digest = `sha256:${"a".repeat(64)}`;

    // A minimal cell stub that mimics Tabulator's CellComponent for our wiring.
    let current = "old";
    const cell = {
      getField: () => "name",
      getValue: () => current,
      setValue: (value: unknown) => {
        current = String(value);
      },
      getRow: () => ({
        getData: () => ({
          rowKey: 7,
          name: current,
          __vibetableDigest: digest,
        }),
      }),
    };
    // Phase 1: cellEditing fires BEFORE the value changes. cell.getValue() is
    // still the old value; the wiring caches it.
    handlers!.cellEditing(cell);
    // Phase 2: Tabulator commits the new value, THEN fires cellEdited.
    current = "new";
    handlers!.cellEdited(cell);

    expect(onCellEdited).toHaveBeenCalledTimes(1);
    expect(onCellEdited).toHaveBeenCalledWith(
      7,
      "name",
      "old",
      "new",
      digest,
    );
  });
});
