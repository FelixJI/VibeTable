<script setup lang="ts">
/**
 * GridHost — thin presentational wrapper around `useTabulator`.
 *
 * Inline-edit callback: the actual routing to `mutationService.updateCell`
 * lives in WorkspaceView (the integration layer). Optional so GridHost stays
 * usable in read-only contexts.
 *
 * Tabulator instance sharing: WorkspaceView owns the Tabulator ref (created in
 * its setup) and provides it via {@link TABULATOR_INJECTION_KEY}. GridHost
 * injects it and forwards it to `useTabulator` so the composable populates
 * THAT ref (not a fresh internal one). This lets WorkspaceView read the active
 * range for the copy/paste/delete keyboard shortcuts (Task M5) without lifting
 * the entire useTabulator call out of GridHost.
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { Ref } from "vue";
import { NButton, NIcon } from "naive-ui";
import { Plus } from "@lucide/vue";
import type { TabulatorFull } from "tabulator-tables";
import { useTabulator } from "@/composables/useTabulator";
import type { CellEditedHandler, CellValidationErrorHandler } from "@/grid/createGrid";
import type { ColumnSchema, LookupSourcePageIntent, LookupValueProvenance, NormalizedRelationDescriptor } from "@/contracts";
import type { FilterExpression, GroupCondition, SortCondition } from "@/contracts";
import { HEADER_MENU_EVENT, ROW_NUMBER_FIELD, isGridKeyTarget } from "@/grid/createGrid";
import {
  canEditHeaderValueFilter,
  headerMenuOptionsFromPage,
  headerMenuSelection,
  headerMenuSelectionValues,
  headerMenuSource,
  headerValueFilterError,
  headerValueLabel,
  resolveMenuSelectionValues,
  type HeaderMenuOption,
} from "@/grid/headerFilterMenu";
import { headerValueKey } from "@/services/headerFilterValues";
import { useHeaderFilterValuesService } from "@/services/headerFilterValues";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { cloneFilterExpressions, useViewQueryStore } from "@/stores/viewQueryStore";
import { useTableStore } from "@/stores/tableStore";
import { useUiStore } from "@/stores/uiStore";
import { useRelationLookupStore } from "@/stores/relationLookupStore";
import { TABULATOR_INJECTION_KEY, GRID_PRESENTATION_KEY } from "./tabulatorInjection";
import LoadingOverlay from "@/components/feedback/LoadingOverlay.vue";
import ErrorOverlay from "@/components/feedback/ErrorOverlay.vue";
import LookupGroupPanel from "@/components/grid/LookupGroupPanel.vue";
import HeaderFilterMenu from "./HeaderFilterMenu.vue";
import { t } from "@/i18n";

const props = defineProps<{
  onCellEdited?: CellEditedHandler;
  onValidationError?: CellValidationErrorHandler;
  insertRowDisabled?: boolean;
  suspendRows?: boolean;
  overlayOpen?: boolean;
}>();
const emit = defineEmits<{
  selectionChange: [payload:
    | { scope: "row" | "cell"; rowKey: string | number; field?: string }
    | { scope: "multiple"; rowKey?: string | number }
    | { scope: "table" }];
  rowContext: [payload: { rowKey: string | number; field?: string; x: number; y: number }];
  relationEdit: [payload: {
    rowKey: string | number;
    field: string;
    descriptor: NormalizedRelationDescriptor;
    value: unknown;
  }];
  lookupSource: [source: LookupValueProvenance];
	lookupSourcePage: [intent: LookupSourcePageIntent];
  attachmentOpen: [payload: {
    rowKey: string | number;
    column: ColumnSchema;
    trigger: HTMLElement | null;
  }];
  jsonEdit: [payload: {
    rowKey: string | number;
    column: ColumnSchema;
    value: unknown;
    expectedDigest: string | null;
    trigger: HTMLElement | null;
  }];
  viewQueryChange: [query: {
    readonly headerFilters: readonly FilterExpression[];
    readonly sorts: readonly SortCondition[];
    readonly groups: readonly GroupCondition[];
  }];
  insertFirstRow: [];
  createField: [];
  columnContext: [payload: { field: string; x: number; y: number }];
  windowBoundary: [];
}>();

const gridEl = ref<HTMLElement | null>(null);
const store = useTableStore();
const ui = useUiStore();
const workspaceStore = useWorkspaceStore();
const workspaceSession = useWorkspaceSessionStore();
const viewQuery = useViewQueryStore();
const relationLookup = useRelationLookupStore();
const headerFilterValues = useHeaderFilterValuesService();
const tabulator = inject<Ref<TabulatorFull | null>>(TABULATOR_INJECTION_KEY);
const presentation = inject(GRID_PRESENTATION_KEY, null);
const wrapperEl = ref<HTMLElement | null>(null);
const emptyStateTop = ref(0);
let emptyHeader: HTMLElement | null = null;
let emptyHeaderObserver: ResizeObserver | null = null;

function syncEmptyStateTop(): void {
  const header = gridEl.value?.querySelector<HTMLElement>(".tabulator-header") ?? null;
  const host = gridEl.value?.parentElement;
  if (!header || !host) return;
  emptyStateTop.value = Math.max(0, header.getBoundingClientRect().bottom - host.getBoundingClientRect().top);
  if (header !== emptyHeader) {
    emptyHeaderObserver?.disconnect();
    emptyHeader = header;
    emptyHeaderObserver = new ResizeObserver(syncEmptyStateTop);
    emptyHeaderObserver.observe(header);
  }
}

interface HeaderMenuState {
  readonly field: string;
  readonly title: string;
  readonly status: "ready" | "loading" | "error" | "unavailable";
  readonly options: readonly HeaderMenuOption[];
  readonly selection: readonly string[] | null;
  readonly hasMore: boolean;
  readonly loadingMore: boolean;
  readonly limitation: string | null;
  /** 选项来自权威完整枚举（封闭枚举 schema 或已无更多分页）。 */
  readonly sourceComplete: boolean;
  readonly x: number;
  readonly y: number;
}
const headerMenu = ref<HeaderMenuState | null>(null);
const headerMenuOpen = computed(() => headerMenu.value !== null);

const gridInputBlocked = computed(() => props.overlayOpen || headerMenuOpen.value);

// Tabulator receives keys before document shortcuts. Park focus outside the
// table until the last overlay closes, including a menu leading to history.
watch(() => props.overlayOpen, (open, _, onCleanup) => {
  const trigger = document.activeElement;
  if (!open || !(trigger instanceof HTMLElement) || !gridEl.value?.contains(trigger)) return;
  const token = currentRangeToken();
  wrapperEl.value?.focus({ preventScroll: true });
  onCleanup(() => {
    void nextTick(() => {
      // A pointer click on a menu item can leave focus on the document
      // when the drawer unmounts. Never override a new control or selection.
      const active = document.activeElement;
      const unclaimed = active === document.body && token && token === currentRangeToken();
      if (!props.overlayOpen && (active === wrapperEl.value || unclaimed)
        && gridEl.value?.contains(trigger)) trigger.focus({ preventScroll: true });
    });
  });
});
const textFilter = ref("");
function applyTextFilter(): void {
  if (!headerMenu.value) return;
  activeGrid.value?.setHeaderFilterValue(headerMenu.value.field, textFilter.value);
  closeHeaderMenu();
}
/** 菜单会话代：过期响应（换表/重开/关闭）绝不回写面板。 */
let headerMenuSession = 0;
let headerMenuTrigger: HTMLButtonElement | null = null;

function menuPosition(target: EventTarget | null): { x: number; y: number } {
  const rect = target instanceof HTMLElement ? target.getBoundingClientRect() : null;
  return { x: rect?.left ?? 0, y: rect?.bottom ?? 0 };
}

/** 表头字段名旁按钮冒泡的打开事件。 */
function onHeaderMenuEvent(event: Event): void {
  const detail = (event as CustomEvent<{ readonly field?: unknown }>).detail;
  const field = typeof detail?.field === "string" ? detail.field : "";
  if (!field || field === ROW_NUMBER_FIELD || props.overlayOpen) return;
  const tableId = workspaceStore.currentTable;
  const column = store.schema?.find(item => item.name === field);
  if (!column || !tableId) return;
  const session = ++headerMenuSession;
  const target = event.target;
  headerMenuTrigger = target instanceof HTMLButtonElement && target.dataset.field === field
    && target.classList.contains("vt-header-menu-trigger") && gridEl.value?.contains(target)
    ? target : null;
  textFilter.value = String(activeGrid.value?.getHeaderFilterValue?.(field) ?? "");
  const position = menuPosition(event.target);
  const selection = headerMenuSelection(viewQuery.filters, field, column);
  if (!canEditHeaderValueFilter(viewQuery.filters, field)) {
    headerMenu.value = {
      field, title: column.title, status: "unavailable", options: [], selection: null,
      hasMore: false, loadingMore: false, sourceComplete: false,
      limitation: "该列参与高级组合条件，请先在高级筛选中清除或调整条件", ...position,
    };
    return;
  }
  const source = headerMenuSource(column);
  if (!source) {
    headerMenu.value = {
      field, title: column.title, status: "unavailable", options: [], selection,
      hasMore: false, loadingMore: false, limitation: null, sourceComplete: true, ...position,
    };
    return;
  }
  if (source.kind === "enum") {
    headerMenu.value = {
      field, title: column.title, status: "ready", options: source.options, selection,
      hasMore: false, loadingMore: false, limitation: null, sourceComplete: true, ...position,
    };
    return;
  }
  // 动态取值：非 groupable 字段明确说明限制。
  if (column.groupable === false) {
    headerMenu.value = {
      field, title: column.title, status: "unavailable", options: [], selection,
      hasMore: false, loadingMore: false, sourceComplete: false,
      limitation: "该字段类型暂不支持按值筛选", ...position,
    };
    return;
  }
  headerMenu.value = {
    field, title: column.title, status: "loading", options: [], selection,
    hasMore: false, loadingMore: false, limitation: null, sourceComplete: false, ...position,
  };
  void loadMenuValues(session, tableId, field, 0, []);
}

async function loadMenuValues(
  session: number,
  tableId: string,
  field: string,
  offset: number,
  previous: readonly HeaderMenuOption[],
): Promise<void> {
  try {
    const page = await headerFilterValues.loadFieldValues(tableId, field, offset);
    // 过期响应（重开/关闭/换表/换字段）不回写面板。
    if (session !== headerMenuSession
      || headerMenu.value?.field !== field
      || workspaceStore.currentTable !== tableId) return;
    const options = [...previous, ...headerMenuOptionsFromPage(page.options)];
    headerMenu.value = {
      ...headerMenu.value,
      status: "ready",
      options,
      // 初始未筛选时草稿随首页全选；加载更多后未筛选态继续全选新页。
      hasMore: page.hasMore,
      sourceComplete: !page.hasMore,
      loadingMore: false,
    };
  } catch {
    if (session !== headerMenuSession
      || headerMenu.value?.field !== field
      || workspaceStore.currentTable !== tableId) return;
    headerMenu.value = { ...headerMenu.value, status: "error", loadingMore: false };
  }
}

function closeHeaderMenu(): void {
  headerMenuSession += 1;
  headerMenu.value = null;
  headerMenuTrigger = null;
}

function dismissHeaderMenu(): void {
  const trigger = headerMenuTrigger;
  const field = headerMenu.value?.field;
  closeHeaderMenu();
  if (!trigger || !field) return;
  const session = headerMenuSession;
  void nextTick(() => {
    if (session !== headerMenuSession || props.overlayOpen
      || document.activeElement !== document.body
      || !gridEl.value?.contains(trigger) || !trigger.isConnected || trigger.disabled
      || trigger.dataset.field !== field || trigger.closest("[hidden], [inert]")
      || !store.schema?.some(column => column.name === field)) return;
    trigger.focus({ preventScroll: true });
  });
}

function loadMoreHeaderMenu(): void {
  const menu = headerMenu.value;
  const tableId = workspaceStore.currentTable;
  if (!menu || menu.status !== "ready" || !menu.hasMore || menu.loadingMore || !tableId) return;
  const session = headerMenuSession;
  headerMenu.value = { ...menu, loadingMore: true };
  void loadMenuValues(session, tableId, menu.field, menu.options.length, menu.options);
}

/**
 * 提交/校验用选项：既有条件中未加载分页的勾选值补成可解析选项，
 * 否则应用会静默丢弃这些无法展示、也无法取消勾选的值。
 */
function headerMenuValueOptions(menu: HeaderMenuState): readonly HeaderMenuOption[] {
  const column = store.schema?.find(item => item.name === menu.field);
  const committed = headerMenuSelectionValues(viewQuery.filters, menu.field, column) ?? [];
  if (committed.length === 0) return menu.options;
  const loaded = new Set(menu.options.map(option => option.key));
  const preserved = committed
    .filter(value => !loaded.has(headerValueKey(value)))
    .map(value => ({ key: headerValueKey(value), label: headerValueLabel(value), rawValue: value }));
  return preserved.length > 0 ? [...menu.options, ...preserved] : menu.options;
}

/** 提交原始值集合到字段级筛选，并复用既有 runtime 管道触发权威重查。 */
function commitHeaderValueFilter(field: string, keys: readonly string[] | null): void {
  const menu = headerMenu.value;
  if (!menu) return;
  if (keys && headerMenuSelectionProblem(keys)) return;
  // 只有权威完整枚举（封闭枚举字段，或动态取值已无更多页）勾满才等同
  // 未筛选；分页未取完时勾满是明确的部分选择，必须原样应用。
  const complete = menu.sourceComplete || !menu.hasMore;
  const values = keys === null ? [] : resolveMenuSelectionValues(headerMenuValueOptions(menu), keys, complete);
  viewQuery.applyHeaderValueFilter(field, values, store.schema?.find(column => column.name === field));
  clearHeaderFilterForMenu(field);
  closeHeaderMenu();
  emit("viewQueryChange", {
    headerFilters: cloneFilterExpressions(viewQuery.headerFilters),
    sorts: viewQuery.sorts.map(sort => ({ ...sort })),
    groups: viewQuery.groups.map(group => ({ ...group })),
  });
}

function headerMenuSelectionProblem(keys: readonly string[]): string | null {
  const menu = headerMenu.value;
  if (!menu) return null;
  const values = resolveMenuSelectionValues(
    headerMenuValueOptions(menu), keys, menu.sourceComplete || !menu.hasMore);
  return headerValueFilterError(viewQuery.filters, menu.field, values, store.schema?.find(column => column.name === menu.field));
}

function applyHeaderMenu(keys: readonly string[]): void {
  const menu = headerMenu.value;
  if (!menu) return;
  commitHeaderValueFilter(menu.field, keys);
}

function clearHeaderMenu(): void {
  const menu = headerMenu.value;
  if (!menu) return;
  commitHeaderValueFilter(menu.field, null);
}

watch(
  [() => workspaceStore.currentTable, () => workspaceSession.sessionEpoch],
  closeHeaderMenu,
  { flush: "sync" },
);
watch(() => store.schema, columns => {
  const field = headerMenu.value?.field;
  if (field && !columns?.some(column => column.name === field)) {
    closeHeaderMenu();
  }
}, { flush: "sync" });

onMounted(() => {
  wrapperEl.value?.addEventListener(HEADER_MENU_EVENT, onHeaderMenuEvent);
});
onBeforeUnmount(() => {
  emptyHeaderObserver?.disconnect();
  wrapperEl.value?.removeEventListener(HEADER_MENU_EVENT, onHeaderMenuEvent);
  closeHeaderMenu();
});
let locatedRowKey: string | number | null = null;
const {
  tabulator: activeGrid, dataApplying, renderedGrid, clearHeaderFilterForMenu, preserveSelection, syncUserRange, clearUserRange,
  currentRangeToken,
} = useTabulator(gridEl, {
  suspendRows: () => !!props.suspendRows,
  onRowsRendered: grid => {
    paintLocatedRow(grid);
    presentation?.rowsRendered?.(grid);
  },
  onPresentationRestore: async () => {
    await presentation?.restoreGrid();
    syncEmptyStateTop();
  },
  onPresentationChanged: () => {
    syncEmptyStateTop();
    presentation?.changed();
  },
  onCellEdited: props.onCellEdited,
  hasLocatedRow: () => locatedRowKey !== null,
  onRangeSelectionChanged: ({ rowKeys, fields }) => {
    if (!rowKeys.length && !fields.length) {
      clearLocatedRow();
      clearSelectionIndicators();
      emit("selectionChange", { scope: "table" });
      return;
    }
    // A deferred initial range must not replace navigation selection. Pointer
    // and keyboard navigation clear the located row before applying user input.
    if (locatedRowKey !== null) return;
    const dataFields = fields.filter((field) => field !== ROW_NUMBER_FIELD);
    if (fields.length) markRangeAriaByKeys(rowKeys, dataFields);
    else clearSelectionIndicators();
    if (rowKeys.length !== 1 || fields.length === 0 || selectionRanges().length > 1) {
      emit("selectionChange", { scope: "multiple" });
    } else if (dataFields.length > 1) {
      emit("selectionChange", { scope: "multiple", rowKey: rowKeys[0]! });
    } else if (dataFields.length === 1) {
      emit("selectionChange", { scope: "cell", rowKey: rowKeys[0]!, field: dataFields[0] });
    } else {
      emit("selectionChange", { scope: "row", rowKey: rowKeys[0]! });
    }
  },
  onValidationError: props.onValidationError,
  onRelationEditRequested: (rowKey, field, descriptor, value) => {
    emit("relationEdit", { rowKey, field, descriptor, value });
  },
  onLookupSourceRequested: (source) => emit("lookupSource", source),
	onLookupSourcePageRequested: (intent) => emit("lookupSourcePage", intent),
  onAttachmentOpenRequested: openAttachment,
  onViewQueryChanged: (query) => emit("viewQueryChange", query),
  onWindowBoundary: () => emit("windowBoundary"),
  tabulator: tabulator ?? undefined,
});

function paintLocatedRow(grid: TabulatorFull): void {
  if (locatedRowKey === null) return;
  const element = grid.getRows?.().find(row => row.getData().rowKey === locatedRowKey)?.getElement?.();
  markSelectedRow(element);
}

function markSelectedRow(element?: HTMLElement | null): void {
  element?.classList.add("vt-row-selected");
  element?.setAttribute("aria-selected", "true");
}

function clearLocatedRow(): void {
  if (locatedRowKey === null) return;
  locatedRowKey = null;
  gridEl.value?.querySelectorAll(".vt-row-selected").forEach(element => {
    element.classList.remove("vt-row-selected");
    element.removeAttribute("aria-selected");
  });
}

function markLocatedRow(rowKey: string | number): void {
  const grid = renderedGrid.value;
  if (!grid) return;
  // selectableRange disables Tabulator SelectRow. Use the grid's own row
  // selection indicator, tied to the stable row key rather than a reused DOM node.
  clearSelectionIndicators();
  locatedRowKey = rowKey;
  paintLocatedRow(grid);
}

watch([() => workspaceStore.currentTable, () => workspaceSession.sessionEpoch], clearLocatedRow, { flush: "sync" });
function onSelectAll(): void {
  clearLocatedRow();
  syncUserRange();
}

function clearCellSelection(): void {
  clearUserRange();
  clearSelectionIndicators();
}

defineExpose({
  isGridKeyTarget: (target: EventTarget | null) => isGridKeyTarget(gridEl.value, target),
  renderedGrid, markLocatedRow, clearLocatedRow, clearCellSelection, preserveSelection, onSelectAll,
  userCellRangeToken: currentRangeToken, headerMenuOpen,
});

interface LocatedCell {
  rowKey: string | number;
  field: string | null;
  rowData: Record<string, unknown>;
  rowElement: HTMLElement | null;
  cellElement: HTMLElement | null;
  cell: unknown;
}

function validDigest(value: unknown): string | null {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value)
    ? value
    : null;
}

function locateCell(target: Node): LocatedCell | null {
  if (!tabulator?.value) return null;
  const rows = tabulator.value.getRows("active") as unknown as Array<{
    getData: () => Record<string, unknown>;
    getElement?: () => HTMLElement;
    getCells?: () => Array<{ getField: () => string; getElement?: () => HTMLElement }>;
  }>;
  const row = rows.find((candidate) => candidate.getElement?.().contains(target));
  const rowKey = row?.getData()?.rowKey;
  if (!row || (typeof rowKey !== "string" && typeof rowKey !== "number")) return null;
  const cell = row.getCells?.().find((candidate) => candidate.getElement?.().contains(target));
  return {
    rowKey,
    field: cell?.getField() ?? null,
    rowData: row.getData(),
    rowElement: row.getElement?.() ?? null,
    cellElement: cell?.getElement?.() ?? null,
    cell,
  };
}

function onGridDoubleClick(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Node)) return;
  const located = locateCell(target);
  if (!located?.field || located.field === ROW_NUMBER_FIELD) return;
  const column = store.schema?.find((item) => item.name === located.field);
  const edit = store.editSchema?.find((item) => item.name === located.field);
  if (!column || column.dataType !== "json" || !edit?.editable) return;
  event.preventDefault();
  openJsonEditor(located, column);
}

// The dialog controller captures the original trigger and releases focus
// synchronously. Leave the cell for the wrapper first so this deliberate
// transfer cannot look like a virtual row disappearing during a redraw.
function openAttachment(rowKey: string | number, column: ColumnSchema, trigger: HTMLElement | null): void {
  wrapperEl.value?.focus({ preventScroll: true });
  emit("attachmentOpen", { rowKey, column, trigger });
}

function openJsonEditor(located: LocatedCell, column: ColumnSchema): void {
  wrapperEl.value?.focus({ preventScroll: true });
  emit("jsonEdit", {
    rowKey: located.rowKey,
    column,
    value: located.rowData[column.name],
    expectedDigest: validDigest(located.rowData.__vibetableDigest),
    trigger: located.cellElement,
  });
}

function resolveKeyboardCell(target: EventTarget | null): LocatedCell | null {
  if (target instanceof Node) {
    const direct = locateCell(target);
    if (direct) return direct;
  }
  if (!currentRangeToken()) return null;
  // Tabulator's active range outline is a separate overlay, not a cell.
  // After arrow navigation the holder owns focus. Only one explicit cell
  // can supply a dialog or keyboard context menu target in that case.
  const ranges = selectionRanges();
  if (ranges.length !== 1) return null;
  const rows = ranges[0]?.getRows?.();
  const columns = ranges[0]?.getColumns?.();
  if (rows?.length !== 1 || columns?.length !== 1) return null;
  const field = columns[0]?.getField?.();
  const cell = rows[0]?.getCells?.().find(candidate => candidate.getField?.() === field)?.getElement?.();
  return cell && gridEl.value?.contains(cell) ? locateCell(cell) : null;
}

function markSelection(located: LocatedCell): void {
  // A context menu or editor has its own target. It may leave the selected range intact.
  if (hasMultiCellRange()) return;
  clearLocatedRow();
  clearSelectionIndicators();
  if (located.field === ROW_NUMBER_FIELD) {
    markSelectedRow(located.rowElement);
    emit("selectionChange", { scope: "row", rowKey: located.rowKey });
    return;
  }
  if (located.field) {
    syncUserRange({ rowKey: located.rowKey, field: located.field, cell: located.cell });
    located.cellElement?.classList.add("vt-cell-selected");
    located.cellElement?.setAttribute("aria-selected", "true");
    emit("selectionChange", { scope: "cell", rowKey: located.rowKey, field: located.field });
  }
}

function clearSelectionIndicators(): void {
  gridEl.value?.querySelectorAll(
    '.vt-row-selected, .vt-cell-selected, [aria-selected="true"]',
  ).forEach((element) => {
    element.classList.remove("vt-row-selected", "vt-cell-selected");
    element.removeAttribute("aria-selected");
  });
}

function onGridClick(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Node)) return;
  const located = locateCell(target);
  // Space and assistive activation can bypass Tabulator's mousedown. F2 also
  // clicks the checkbox, but acts on the range the user already chose.
  if (event.detail === 0 && target instanceof HTMLInputElement && target.matches(".vt-cell-checkbox")) {
    if (located && currentRangeToken(located)) return;
    clearLocatedRow();
    clearCellSelection();
    emit("selectionChange", { scope: "table" });
    return;
  }
  if (located) markSelection(located);
}

function selectionRanges() {
  return (tabulator?.value as unknown as {
    getRanges?: () => Array<{
      getRows?: () => Array<{
        getCells?: () => Array<{
          getField?: () => string;
          getElement?: () => HTMLElement;
        }>;
      }>;
      getColumns?: () => Array<{ getField?: () => string }>;
    }>;
  } | null)?.getRanges?.() ?? [];
}

function hasMultiCellRange(): boolean {
  const ranges = selectionRanges();
  if (ranges.length > 1) return true;
  const active = ranges.at(-1);
  const multiple =
    (active?.getRows?.().length ?? 0) * (active?.getColumns?.().length ?? 0) > 1;
  if (multiple && active) {
    markRangeAria(active.getRows?.() ?? [], active.getColumns?.() ?? []);
  }
  return multiple;
}

function markRangeAriaByKeys(
  rowKeys: readonly (string | number)[],
  fields: readonly string[],
): void {
  const selectedRows = new Set(rowKeys);
  const rows = (tabulator?.value as unknown as {
    getRows?: () => Array<{
      getData?: () => Record<string, unknown>;
      getElement?: () => HTMLElement;
      getCells?: () => Array<{
        getField?: () => string;
        getElement?: () => HTMLElement;
      }>;
    }>;
  } | null)?.getRows?.()
    .filter((row) => {
      const rowKey = row.getData?.().rowKey;
      return (typeof rowKey === "string" || typeof rowKey === "number")
        && selectedRows.has(rowKey);
    }) ?? [];
  if (fields.length === 0) {
    clearSelectionIndicators();
    for (const row of rows) markSelectedRow(row.getElement?.());
    return;
  }
  markRangeAria(rows, fields.map((field) => ({ getField: () => field })));
}

function markRangeAria(
  rows: Array<{
    getCells?: () => Array<{
      getField?: () => string;
      getElement?: () => HTMLElement;
    }>;
  }>,
  columns: Array<{ getField?: () => string }>,
): void {
  const fields = new Set(
    columns
      .map((column) => column.getField?.())
      .filter((field): field is string => !!field && field !== ROW_NUMBER_FIELD),
  );
  clearSelectionIndicators();
  for (const row of rows) {
    for (const cell of row.getCells?.() ?? []) {
      if (fields.has(cell.getField?.() ?? "")) {
        cell.getElement?.().setAttribute("aria-selected", "true");
      }
    }
  }
}

function onContextMenu(event: MouseEvent): void {
  const target = event.target;
  if (!(target instanceof Node)) return;
  const element = target instanceof Element ? target : target.parentElement;
  const header = element?.closest<HTMLElement>(".tabulator-col[tabulator-field]");
  const headerField = header?.getAttribute("tabulator-field");
  if (headerField && headerField !== ROW_NUMBER_FIELD) {
    event.preventDefault();
    emit("columnContext", { field: headerField, x: event.clientX, y: event.clientY });
    return;
  }
  const located = locateCell(target);
  if (!located) return;
  event.preventDefault();
  markSelection(located);
  emit("rowContext", {
    rowKey: located.rowKey,
    field: located.field && located.field !== ROW_NUMBER_FIELD ? located.field : undefined,
    x: event.clientX,
    y: event.clientY,
  });
}

function onGridPointerDown(event: PointerEvent): void {
  if (event.target instanceof Element && !event.target.closest(".tabulator-header")) clearLocatedRow();
}

function onGridKeyDown(event: KeyboardEvent): void {
  if (gridInputBlocked.value) return;
  if (event.isComposing || event.defaultPrevented || (event.target instanceof Element
    && event.target.closest(".tabulator-header, input, textarea, select, button, a[href], [contenteditable]"))) return;
  // Tabbing through the surrounding region does not change the located record.
  if ((event.key.startsWith("Arrow") || event.key === "Tab") && event.target instanceof Element
    && (event.target === gridEl.value || event.target.closest(".tabulator-tableholder"))) clearLocatedRow();
  const contextMenu = event.shiftKey && event.key === "F10";
  if (!contextMenu && event.key !== "Enter" && event.key !== " ") return;
  const located = resolveKeyboardCell(event.target);
  if (!located) return;

  if (contextMenu) {
    event.preventDefault();
    event.stopPropagation();
    markSelection(located);
    const bounds = located.cellElement?.getBoundingClientRect()
      ?? located.rowElement?.getBoundingClientRect();
    emit("rowContext", {
      rowKey: located.rowKey,
      field: located.field && located.field !== ROW_NUMBER_FIELD
        ? located.field
        : undefined,
      x: bounds?.left ?? 0,
      y: bounds?.bottom ?? 0,
    });
    return;
  }

  if (!located.field || located.field === ROW_NUMBER_FIELD) return;
  const column = store.schema?.find((item) => item.name === located.field);
  if (!column) return;

  if (column.kind === "attachment" && column.attachmentPolicy) {
    event.preventDefault();
    event.stopPropagation();
    markSelection(located);
    openAttachment(located.rowKey, column, located.cellElement);
    return;
  }
  if (column.dataType === "json") {
    const edit = store.editSchema?.find((item) => item.name === located.field);
    if (!edit?.editable) return;
    event.preventDefault();
    event.stopPropagation();
    markSelection(located);
    openJsonEditor(located, column);
    return;
  }
  if (column.kind === "relation" && column.relationId) {
    const descriptor = relationLookup.relation(column.relationId);
    if (!descriptor || descriptor.state !== "valid") return;
    event.preventDefault();
    event.stopPropagation();
    markSelection(located);
    emit("relationEdit", {
      rowKey: located.rowKey,
      field: located.field,
      descriptor,
      value: located.rowData[located.field],
    });
  }
}
</script>

<template>
  <div
    ref="wrapperEl"
    class="grid-wrapper"
    :class="[
      `density-${ui.density}`,
      { 'grid-wrapper--updating': dataApplying },
    ]"
    role="region"
    :aria-label="t('grid.ariaLabel')"
    :aria-busy="store.loading || dataApplying"
    tabindex="0"
    @pointerdown="onGridPointerDown"
    @click="onGridClick"
    @dblclick="onGridDoubleClick"
    @contextmenu="onContextMenu"
    @keydown.capture="onGridKeyDown"
  >
    <LookupGroupPanel />
    <div
      class="grid-host"
      :class="{ 'grid-host--unselected': !currentRangeToken() }"
      :inert="gridInputBlocked || undefined"
    >
      <div ref="gridEl" class="tabulator-mount"></div>
      <button v-if="store.datasetReady" class="grid-add-field" title="新增字段" aria-label="新增字段" data-testid="grid-add-field" @click="emit('createField')">
        <Plus :size="16" />
      </button>
      <div
        v-if="store.datasetReady && store.allRows.length === 0"
        class="grid-empty-state"
        :style="{ top: `${emptyStateTop}px` }"
        data-testid="grid-empty-state"
      >
        <span class="grid-empty-icon"><NIcon :size="20"><Plus /></NIcon></span>
        <strong>{{ t("grid.empty.title") }}</strong>
        <p>{{ t("grid.empty.description") }}</p>
        <NButton
          type="primary"
          size="small"
          :disabled="props.insertRowDisabled"
          data-testid="grid-add-first-row"
          @click.stop="emit('insertFirstRow')"
        >
          <template #icon><NIcon><Plus /></NIcon></template>
          {{ t("grid.empty.addFirstRow") }}
        </NButton>
      </div>
    </div>
    <LoadingOverlay :show="store.loading" />
    <ErrorOverlay :show="!!store.error" :message="store.error ?? ''" />
    <template v-if="headerMenu">
      <div
        class="vt-header-menu-backdrop"
        data-testid="vt-header-menu-backdrop"
        @click="dismissHeaderMenu"
      />
      <div
        class="vt-header-menu-anchor"
        :style="{ left: `${headerMenu.x}px`, top: `${headerMenu.y}px` }"
      >
        <HeaderFilterMenu
          :key="headerMenuSession"
          :field-title="headerMenu.title"
          :options="headerMenu.options"
          :selection="headerMenu.selection"
          :status="headerMenu.status"
          :has-more="headerMenu.hasMore"
          :loading-more="headerMenu.loadingMore"
          :limitation="headerMenu.limitation"
          :validate-selection="headerMenuSelectionProblem"
          @apply="applyHeaderMenu"
          @clear="clearHeaderMenu"
          @load-more="loadMoreHeaderMenu"
          @close="dismissHeaderMenu"
        >
          <form v-if="store.schema?.find(col => col.name === headerMenu?.field)?.dataType === 'json'"
            class="header-text-filter" @submit.prevent="applyTextFilter">
            <input v-model="textFilter" data-testid="json-text-filter"
              :aria-label="t('grid.filter.ariaLabel', { column: headerMenu.title })"
              :placeholder="t('grid.filter.placeholder')" />
            <button type="submit">{{ t("common.confirm") }}</button>
          </form>
        </HeaderFilterMenu>
      </div>
    </template>
  </div>
</template>

<style scoped>
.grid-wrapper {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  background: var(--vt-bg-subtle);
}
.grid-host {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}
.grid-wrapper--updating .grid-host {
  pointer-events: none;
}
.grid-empty-state {
  position: absolute;
  inset: 0;
  z-index: 2;
  overflow: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 32px;
  color: var(--vt-fg-muted);
  text-align: center;
  background: var(--vt-bg);
}
.grid-empty-state strong {
  margin-top: 10px;
  color: var(--vt-fg);
  font-size: var(--vt-font-title);
  font-weight: 600;
}
.grid-empty-state p {
  max-width: 320px;
  margin: 4px 0 16px;
}
.grid-empty-icon {
  display: grid;
  width: 42px;
  height: 42px;
  place-items: center;
  color: var(--vt-color-primary-600);
  border: 1px solid color-mix(in srgb, var(--vt-color-primary-500) 22%, var(--vt-border));
  border-radius: var(--vt-radius-lg);
  background: var(--vt-color-primary-50);
}
.grid-add-field { position: absolute; top: 1px; right: 0; height: 34px; width: 30px; display: grid; place-items: center; border: 1px solid var(--vt-border); background: var(--vt-bg); color: var(--vt-fg); cursor: pointer; }
.grid-host:has(.grid-add-field) { padding-right: 30px; }
.grid-host :deep(.vt-row-number .tabulator-col-title) { text-overflow: clip; }
.tabulator-mount {
  width: 100%;
  height: 100%;
  min-height: 0;
}
.grid-host :deep(.tabulator) {
  height: 100%;
  overflow: hidden;
  color: var(--vt-fg);
  border: 0;
  border-top: 1px solid var(--vt-border-subtle);
  font-size: var(--vt-font-body);
  background: var(--vt-bg);
}
.grid-host :deep(.tabulator .tabulator-header) {
  position: relative;
  z-index: 3;
  color: var(--vt-fg-secondary);
  border: 0;
  border-bottom: 1px solid var(--vt-border);
  background: var(--vt-bg-subtle);
  font-size: var(--vt-font-caption);
  font-weight: 600;
}
.grid-host :deep(.tabulator .tabulator-header .tabulator-col) {
  min-height: 36px;
  border-right: 1px solid var(--vt-border-subtle);
  background: transparent;
  transition:
    color var(--vt-duration-fast) var(--vt-ease),
    background var(--vt-duration-fast) var(--vt-ease);
}
.grid-host :deep(.tabulator .tabulator-header .tabulator-col:hover) {
  color: var(--vt-fg);
  background: var(--vt-bg-sunken);
}
.grid-host :deep(.tabulator .tabulator-header .tabulator-col-content) {
  padding: 8px 10px 7px;
}
.grid-host :deep(.tabulator .tabulator-header .tabulator-col-title) {
  overflow: hidden;
  line-height: 20px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.grid-host :deep(.tabulator .tabulator-header .tabulator-col-sorter) {
  right: 8px;
  width: 12px;
}
.grid-host :deep(.tabulator .tabulator-header .tabulator-col-sorter .tabulator-arrow) {
  border-right-width: 4px;
  border-bottom-width: 4px;
  border-left-width: 4px;
  opacity: .42;
}
.grid-host :deep(.tabulator .tabulator-header .tabulator-col[aria-sort="ascending"] .tabulator-arrow),
.grid-host :deep(.tabulator .tabulator-header .tabulator-col[aria-sort="descending"] .tabulator-arrow) {
  border-bottom-color: var(--vt-color-primary-600);
  opacity: 1;
}
.grid-host :deep(.tabulator .tabulator-header .tabulator-header-filter) {
  /* Keep saved header conditions available to the grid adapter. */
  display: none;
}
.grid-host :deep(.tabulator .tabulator-tableholder) {
  overflow-x: auto;
  color: var(--vt-fg);
  background: var(--vt-bg-subtle);
}
.grid-host :deep(.tabulator .tabulator-tableholder:focus-visible) {
  outline: 2px solid var(--vt-color-primary-500);
  outline-offset: -2px;
}
.grid-host :deep(.tabulator .tabulator-table) {
  color: inherit;
  background: var(--vt-bg);
}
.grid-host :deep(.tabulator-row),
.grid-host :deep(.tabulator-row.tabulator-row-even),
.grid-host :deep(.tabulator-row.tabulator-row-odd) {
  min-height: 36px;
  color: var(--vt-fg);
  border: 0;
  border-bottom: 1px solid var(--vt-border-subtle);
  background: var(--vt-bg);
}
.grid-host :deep(.tabulator-row:hover),
.grid-host :deep(.tabulator-row.tabulator-selectable:hover) {
  background: color-mix(in srgb, var(--vt-color-primary-500) 4%, var(--vt-bg));
}
.grid-host :deep(.tabulator-row.tabulator-selected),
.grid-host :deep(.tabulator-row.tabulator-selected:hover) {
  color: var(--vt-fg);
  background: color-mix(in srgb, var(--vt-color-primary-500) 9%, var(--vt-bg));
}
.grid-host :deep(.tabulator-row .tabulator-cell) {
  min-height: 36px;
  padding: 7px 10px;
  color: inherit;
  border-right: 1px solid var(--vt-border-subtle);
  line-height: 21px;
  background: transparent;
}
.grid-wrapper.density-compact .grid-host :deep(.tabulator .tabulator-header .tabulator-col) {
  min-height: 31px;
}
.grid-wrapper.density-compact .grid-host :deep(.tabulator .tabulator-header .tabulator-col-content) {
  padding: 5px 8px 4px;
}
.grid-wrapper.density-compact .grid-host :deep(.tabulator-row),
.grid-wrapper.density-compact .grid-host :deep(.tabulator-row.tabulator-row-even),
.grid-wrapper.density-compact .grid-host :deep(.tabulator-row.tabulator-row-odd),
.grid-wrapper.density-compact .grid-host :deep(.tabulator-row .tabulator-cell) {
  min-height: 30px;
}
.grid-wrapper.density-compact .grid-host :deep(.tabulator-row .tabulator-cell) {
  padding: 4px 8px;
  line-height: 21px;
}
.grid-wrapper.density-compact .grid-host :deep(.tabulator-row .tabulator-cell.tabulator-editing) {
  padding: 2px 5px;
}
.grid-host :deep(.tabulator-row .tabulator-cell:last-child) {
  border-right-color: transparent;
}
.grid-host :deep(.tabulator-row .tabulator-cell.tabulator-editable:hover) {
  background: color-mix(in srgb, var(--vt-color-primary-500) 6%, transparent);
}
.grid-host :deep(.tabulator-row .tabulator-cell.tabulator-editing) {
  padding: 4px 7px;
  border: 1px solid var(--vt-color-primary-500);
  border-radius: 2px;
  outline: 0;
  box-shadow: inset 0 0 0 1px var(--vt-color-primary-500);
  background: var(--vt-bg);
}
.grid-host :deep(.tabulator-row .tabulator-cell.tabulator-editing input),
.grid-host :deep(.tabulator-row .tabulator-cell.tabulator-editing textarea) {
  color: var(--vt-fg);
  outline: 0;
  background: transparent;
}
.grid-host :deep(.tabulator-frozen) {
  border-right: 1px solid var(--vt-border) !important;
  box-shadow: 5px 0 10px -10px rgba(20, 28, 38, .46);
}
.grid-host :deep(.tabulator-placeholder) {
  min-height: 180px;
  color: var(--vt-fg-muted);
  background: var(--vt-bg);
}
.grid-host :deep(.tabulator-placeholder .tabulator-placeholder-contents) {
  padding: 40px 24px;
  font-size: var(--vt-font-body);
  font-weight: 500;
}
.grid-host--unselected :deep(.tabulator-range-overlay) {
  /* Keep the keyboard anchor in place without painting it as a selection. */
  opacity: 0;
}
.grid-host :deep(.tabulator-range-overlay),
.grid-host :deep(.tabulator-range) {
  border-color: var(--vt-color-primary-500);
  background: transparent;
}
.grid-host :deep(.tabulator-row .tabulator-cell[aria-selected="true"]) {
  background: color-mix(in srgb, var(--vt-color-primary-500) 5%, var(--vt-bg));
}
.grid-host :deep(.tabulator-range-cell-active) {
  border-color: var(--vt-color-primary-600);
  box-shadow:
    inset 0 0 0 1px var(--vt-color-primary-600),
    0 0 0 1px color-mix(in srgb, var(--vt-color-primary-500) 16%, transparent);
}
.grid-host :deep(.tabulator-popup-container),
.grid-host :deep(.tabulator-menu) {
  color: var(--vt-fg);
  border: 1px solid var(--vt-border);
  border-radius: var(--vt-radius-md);
  background: var(--vt-bg-elevated);
  box-shadow: var(--vt-shadow-2);
}
.grid-wrapper .grid-host :deep(.tabulator-row .tabulator-cell.vt-row-number) {
  padding-inline: 4px;
  color: var(--vt-fg-muted);
  font-variant-numeric: tabular-nums;
  border-right-color: var(--vt-border);
  background: var(--vt-bg-subtle);
  cursor: pointer;
  user-select: none;
}
.grid-host :deep(.tabulator-row.vt-row-selected .tabulator-cell) {
  background: color-mix(in srgb, var(--vt-color-primary-500) 9%, var(--vt-bg));
}
.grid-host :deep(.tabulator-cell.vt-cell-selected) {
  background: color-mix(in srgb, var(--vt-color-primary-500) 5%, var(--vt-bg));
  box-shadow: inset 0 0 0 1px var(--vt-color-primary-600);
}
.grid-host :deep(.tabulator-cell[tabindex]:focus-visible:not(.tabulator-editing)) {
  position: relative;
  z-index: 1;
  outline: 2px solid var(--vt-focus-ring);
  outline-offset: -2px;
  box-shadow: inset 0 0 0 1px var(--vt-bg);
}
.grid-host :deep(.vt-json-value) {
  display: block;
  overflow: hidden;
  color: var(--vt-fg-secondary);
  font-family: Consolas, "SFMono-Regular", monospace;
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.grid-host :deep(.vt-json-cell) {
  cursor: default;
}
.grid-host :deep(.vt-attachment-cell),
.grid-host :deep(.vt-relation-cell--editable),
.grid-host :deep(.vt-json-cell) {
  cursor: pointer;
}
.grid-host :deep(.vt-attachment-summary) {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  gap: 6px;
  padding: 1px 7px 1px 5px;
  color: var(--vt-fg-accent);
  border: 1px solid color-mix(in srgb, var(--vt-color-primary-500) 22%, var(--vt-border));
  border-radius: 999px;
  background: color-mix(in srgb, var(--vt-color-primary-50) 58%, var(--vt-bg));
}
.grid-host :deep(.vt-attachment-summary__icon) {
  display: inline-grid;
  place-items: center;
  width: 22px;
  height: 22px;
  flex: 0 0 22px;
  border-radius: 50%;
  color: var(--vt-fg-accent-strong);
  background: color-mix(in srgb, var(--vt-color-primary-500) 12%, transparent);
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
}
.grid-host :deep(.vt-attachment-summary__icon--add::before) {
  content: "+";
}
.grid-host :deep(.vt-attachment-summary__icon--existing::before) {
  content: "↗";
  transform: rotate(-45deg);
}
.grid-host :deep(.vt-attachment-summary__label) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.grid-host :deep(.vt-relation-value),
.grid-host :deep(.vt-lookup-value) {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  height: 100%;
  overflow: hidden;
}
.grid-host :deep(.vt-relation-token) {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 160px;
  padding: 1px 7px;
  border: 1px solid color-mix(in srgb, var(--vt-color-primary-500) 24%, var(--vt-border));
  border-radius: 999px;
  color: var(--vt-fg);
  background: color-mix(in srgb, var(--vt-color-primary-500) 7%, var(--vt-bg));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.grid-host :deep(.vt-relation-collection) {
  padding-right: 4px;
  border-right: 1px solid var(--vt-border);
  color: var(--vt-fg-accent-strong);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: .02em;
}
.grid-host :deep(.vt-cell-checkbox) {
  width: 16px;
  height: 16px;
  margin: 0;
  vertical-align: middle;
  accent-color: var(--vt-color-primary-600);
  cursor: pointer;
}

.grid-host :deep(.vt-cell-plain) {
  white-space: pre;
  tab-size: 4;
}
.grid-host :deep(.vt-cell-whitespace) {
  background-color: color-mix(in srgb, var(--vt-color-primary-500) 9%, transparent);
  background-image: radial-gradient(circle, var(--vt-fg-accent) 0.85px, transparent 1.15px);
}
.grid-host :deep(.vt-relation-more),
.grid-host :deep(.vt-cell-empty),
.grid-host :deep(.vt-lookup-mark) { color: var(--vt-fg-muted); }
.grid-host :deep(.vt-lookup-state) {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: var(--vt-radius-sm);
  color: var(--vt-fg-secondary);
  background: var(--vt-bg-sunken);
  font-size: var(--vt-font-caption);
  white-space: nowrap;
}
.grid-host :deep(.vt-lookup-state--restricted) { color: var(--vt-color-warning); }
.grid-host :deep(.vt-lookup-state--invalid),
.grid-host :deep(.vt-lookup-state--too_expensive) { color: var(--vt-color-danger); }
.grid-host :deep(.vt-lookup-source) {
  flex: 0 0 auto;
  padding: 1px 5px;
  border: 1px solid var(--vt-border);
  border-radius: var(--vt-radius-sm);
  color: var(--vt-fg-accent-strong);
  background: var(--vt-bg);
  font: inherit;
  cursor: pointer;
}
.grid-host :deep(.vt-relation-cell--editable):hover {
  background: color-mix(in srgb, var(--vt-color-primary-500) 7%, var(--vt-bg));
}
.grid-host :deep(.vt-header-title) {
  display: flex;
  align-items: center;
  gap: 3px;
  min-width: 0;
}
.grid-host :deep(.vt-header-title__text) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.grid-host :deep(.vt-header-menu-trigger) {
  display: inline-grid;
  place-items: center;
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  padding: 0;
  border: 0;
  border-radius: 3px;
  color: var(--vt-fg-muted);
  background: transparent;
  font-size: 10px;
  line-height: 1;
  cursor: pointer;
}
.grid-host :deep(.vt-header-menu-trigger::before) { content: ""; display: block; width: 15px; height: 15px; background: currentColor; mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M3 4h18l-7 9v6l-4 2v-8Z' fill='none' stroke='black' stroke-width='2' stroke-linejoin='round'/%3E%3C/svg%3E") center/contain no-repeat; }
.grid-host :deep(.vt-header-menu-trigger:hover) {
  color: var(--vt-color-primary-600);
  background: var(--vt-bg-sunken);
}
.header-text-filter { display: flex; gap: 6px; }
.header-text-filter input { flex: 1; min-width: 0; padding: 5px; color: var(--vt-fg); background: var(--vt-bg); border: 1px solid var(--vt-border); }
.header-text-filter button { color: var(--vt-fg); border: 1px solid var(--vt-border); background: var(--vt-bg-subtle); }
.vt-header-menu-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
}
.vt-header-menu-anchor {
  position: fixed;
  z-index: 41;
}
</style>
