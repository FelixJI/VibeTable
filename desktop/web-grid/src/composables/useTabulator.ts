import { computed, markRaw, onBeforeUnmount, ref, shallowRef, watch, type Ref } from "vue";
import type { TabulatorFull } from "tabulator-tables";

import { useTableStore } from "@/stores/tableStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import {
  buildTabulatorColumns, createGrid, ROW_NUMBER_FIELD, rowNumberWidth, shouldStartCellEditOnKey,
} from "@/grid/createGrid";
import type { CellEditedHandler, CellValidationErrorHandler, RelationLookupGridContext } from "@/grid/createGrid";
import type { ColumnEditSchema, ColumnSchema, LookupValueProvenance, NormalizedRelationDescriptor } from "@/contracts";
import type { FilterExpression, GroupCondition, SortCondition } from "@/contracts";
import { buildQuery } from "@/grid/queryAdapter";
import { useRelationLookupStore } from "@/stores/relationLookupStore";
import { currentLocale, t } from "@/i18n";

// Lazy CSS import — Tabulator's own stylesheet, bundled by Vite. Importing at
// module load guarantees the styles are present before the grid mounts.
// Verified path: tabulator-tables@6.5.2 ships dist/css/tabulator.min.css.
import "tabulator-tables/dist/css/tabulator.min.css";

/**
 * A data-only refresh can still outgrow the row-number gutter. Rebuild
 * columns only when the schema or the required width changes.
 */
function colSignature(columns: readonly ColumnSchema[], totalRows: number): string {
  return [rowNumberWidth(totalRows), ...columns.map(c => `${c.name}:${c.dataType}`)].join("|");
}

/**
 * Stable signature for an edit schema, used to detect when the editable column
 * set actually changed (different editors / editable flags) vs. a no-op
 * re-emit of the same schema. Drives a `setColumns` refresh so newly-arrived
 * editors attach without a full grid rebuild.
 */
function editSchemaSignature(
  columns: readonly ColumnEditSchema[] | null | undefined,
): string {
  if (!columns) return "";
  return columns
    .map(
      (c) =>
        `${c.name}:${c.editable ? 1 : 0}:${c.editor.kind}:${
          c.editor.kind === "multi_select" ? 1 : 0
        }`,
    )
    .join("|");
}

/**
 * Shallow-compare two row arrays by element identity. Used to skip a
 * redundant `setData` when the data watcher fires in the same flush as init
 * (the rows were just embedded into the grid via `createGrid`).
 *
 * O(n) by reference; values are never deep-compared (the store flattens pages
 * into a fresh array, so any real data change produces new row references OR a
 * different length).
 */
function sameRows(
  a: ReadonlyArray<Record<string, unknown>>,
  b: ReadonlyArray<Record<string, unknown>>,
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface CellRangeSelection {
  readonly rowKeys: readonly (string | number)[];
  readonly fields: readonly string[];
}

interface RangeRuntime {
  getRanges?: () => Array<{
    getRows?: () => Array<{ getData: () => Record<string, unknown> }>;
    getColumns?: () => Array<{ getField: () => string }>;
    setBounds?: (start: unknown, end: unknown) => void;
    remove?: () => void;
  }>;
  getRows?: (range?: string) => Array<{
    getData: () => Record<string, unknown>;
    getCell?: (field: string) => unknown;
    getElement?: () => HTMLElement;
  }>;
  getColumns?: () => Array<{ getField: () => string; isVisible?: () => boolean }>;
  addRange?: () => unknown;
}

/** Options accepted by `useTabulator` (Task M3: editable grid wiring). */
export interface UseTabulatorOptions {
  readonly onPresentationRestore?: () => Promise<void>;
  readonly onPresentationChanged?: () => void;
  readonly onRowsRendered?: (grid: TabulatorFull) => void;
  /**
   * Invoked when the user commits an inline cell edit, with the row's
   * `rowKey`, the column name, the pre-edit value (captured in `cellEditing`),
   * and the new value. The caller (WorkspaceView) routes this to
   * `mutationService.updateCell`.
   */
  readonly onCellEdited?: CellEditedHandler;
  /** A navigation target can own record actions without a user-created cell range. */
  readonly hasLocatedRow?: () => boolean;
  /** Keep the grid and its layout, but withdraw a retired page including its default range. */
  readonly suspendRows?: () => boolean;
  /** Reports the latest Tabulator range so multi-cell history can be disabled. */
  readonly onRangeSelectionChanged?: (selection: {
    readonly rowKeys: readonly (string | number)[];
    readonly fields: readonly string[];
  }) => void;
  /**
   * Invoked when an inline edit fails local validation (e.g. a value with too
   * many fractional digits). The grid has already rolled the cell back; the
   * caller (WorkspaceView) surfaces the error as a toast/banner.
   */
  readonly onValidationError?: CellValidationErrorHandler;
  readonly onRelationEditRequested?: (
    rowKey: string | number,
    column: string,
    descriptor: NormalizedRelationDescriptor,
    value: unknown,
  ) => void;
	readonly onLookupSourceRequested?: (source: LookupValueProvenance) => void;
	readonly onLookupSourcePageRequested?: (intent: import("@/contracts").LookupSourcePageIntent) => void;
  readonly onAttachmentOpenRequested?: (
    rowKey: string | number,
    column: ColumnSchema,
    trigger: HTMLElement | null,
  ) => void;
  /** User sort/filter/group intent; always executed against the full dataset. */
  readonly onViewQueryChanged?: (query: {
    readonly headerFilters: readonly FilterExpression[];
    readonly sorts: readonly SortCondition[];
    readonly groups: readonly GroupCondition[];
  }) => void;
  /** Requests the next revision-bound cursor window near the scroll boundary. */
  readonly onWindowBoundary?: () => void;
  /**
   * Optional EXTERNAL ref to populate with the Tabulator instance. When
   * provided (Task M5: WorkspaceView creates the ref, provides it via
   * inject, and GridHost forwards it here), useTabulator populates THIS ref
   * instead of a fresh internal one — so the caller can read the active range
   * for copy/paste/delete shortcuts. When omitted, useTabulator creates its
   * own ref (the historical behavior).
   */
  readonly tabulator?: Ref<TabulatorFull | null>;
}

/**
 * useTabulator — owns the Tabulator lifecycle for a single grid host.
 *
 * Architecture-debt fix #5: we instantiate Tabulator ONCE and update its data
 * in place via `replaceData`, instead of resetting scroll on every change.
 *
 * Init rule (adapts to `createGrid`'s real signature):
 *   `createGrid(element, page, opts?)` REQUIRES a full `TablePage` to
 *   initialize — it cannot build an empty grid first. So we wait until BOTH:
 *     (a) the host element is mounted (template ref populated), AND
 *     (b) the first `TablePage` has arrived in `store.pages`.
 *   Only then do we call `createGrid(el, pages[0], { editSchema, onCellEdited })`.
 *
 * After init:
 *   - Row-data changes -> `replaceData` within a table, `setData` across contexts.
 *     The first post-init data flush is skipped (createGrid already seeded
 *     those exact rows); detection is by row-reference identity, which is
 *     robust to flush-ordering quirks.
 *   - Column-schema changes -> `tabulator.setColumns(buildColumns(...))`
 *     (rare; Tabulator's `setColumns` exists per the env.d.ts type shim).
 *   - editSchema arrival/change -> `tabulator.setColumns(buildColumns(...,
 *     editSchema))` so editors attach without a grid rebuild (Task M3).
 *   - Unmount -> `tabulator.destroy()`.
 *
 * `onCellEdited` is captured in a ref-like holder so the latest caller-provided
 * callback always runs even if the composable is re-invoked with a new function
 * identity (closures built once at init must not go stale).
 */
export function useTabulator(
  gridEl: Ref<HTMLElement | null>,
  options?: UseTabulatorOptions,
) {
  const store = useTableStore();
  const workspace = useWorkspaceStore();
  const workspaceSession = useWorkspaceSessionStore();
  const relationLookupStore = useRelationLookupStore();
  // Use the caller-provided ref if present (Task M5: WorkspaceView shares the
  // ref with the keyboard shortcuts via provide/inject). Otherwise create a
  // fresh internal ref (historical behavior).
  const tabulator = options?.tabulator ?? ref<TabulatorFull | null>(null);
  const dataApplying = ref(false);
  const gridRows = computed(() => options?.suspendRows?.() ? [] : store.allRows);
  const appliedRows = shallowRef<ReadonlyArray<Record<string, unknown>> | null>(null);
  const renderedGrid = computed(() => appliedRows.value && sameRows(appliedRows.value, store.allRows)
    ? tabulator.value : null);
  let lastColSignature: string | null = null;
  let lastSchemaGeneration = -1;
  let lastEditSignature = editSchemaSignature(store.editSchema);
  let lastRelationSignature = "";

  const relationContext = (): RelationLookupGridContext => ({
    relations: relationLookupStore.relationsById,
    lookups: relationLookupStore.lookupsById,
    relationEditAvailable: !!relationLookupStore.capabilities?.relationEditV1,
    lookupQueryAvailable: !!relationLookupStore.capabilities?.lookupQueryV1,
    lookupUnavailableReason: relationLookupStore.lookupUnavailableReason,
    onRelationEditRequested: options?.onRelationEditRequested,
    onLookupSourceRequested: options?.onLookupSourceRequested,
	onLookupSourcePageRequested: options?.onLookupSourcePageRequested,
    onAttachmentOpenRequested: options?.onAttachmentOpenRequested,
  });

  /**
   * Holder for the latest `onCellEdited` callback. We read this inside the
   * `createGrid` init closure so the callback passed at init time forwards to
   * whatever the caller currently provides (avoids stale-capture when the
   * parent re-renders with a new function identity).
   */
  let currentOnCellEdited: CellEditedHandler | undefined = options?.onCellEdited;
  let currentOnRangeSelectionChanged = options?.onRangeSelectionChanged;
  let rangeChangedHandler: ((range: unknown) => void) | null = null;
  let dataLoadingHandler: ((data: unknown) => void) | null = null;
  let tableBuiltHandler: (() => void) | null = null;
  let viewQueryHandler: (() => void) | null = null;
  let presentationChangedHandler: (() => void) | null = null;
  let restoringPresentation = false;
  let groupChangedHandler: ((groups: unknown) => void) | null = null;
  let cellEditingHandler: (() => void) | null = null;
  let cellEditFinishedHandler: (() => void) | null = null;
  let scrollVerticalHandler: (() => void) | null = null;
  let editing = false;
  let queuedColumnRefresh = false;
  let applyingColumns: Promise<void> | null = null;
  let queuedRows: ReadonlyArray<Record<string, unknown>> | null = null;
  let applyingRows: Promise<void> | null = null;
  let activeGroups: GroupCondition[] = [];
  let lastViewQuerySignature = "";
  let gridReady = false;
  let gridOperationsReady = false;
  let finishingTableBuild = false;
  let selectionContext = 0;
  let renderedSelectionContext = 0;
  let pendingCellRanges: readonly CellRangeSelection[] | null = null;
  // Tabulator installs a first cell for keyboard navigation. Its deferred rangeChanged
  // must not select a business record, or be restored as a user's range on refresh.
  // A new choice (even A → B → A) also retires clipboard reads from the old one.
  const userRange = shallowRef<{
    token: symbol;
    source?: unknown;
    cells?: CellRangeSelection;
  } | null>(null);

  function onColumnMoved(): void {
    // A programmatic move (e.g. inserting a new field on the left) keeps
    // Tabulator's range at the old column index without firing rangeRemoved.
    if (userRange.value) {
      clearUserRange();
      currentOnRangeSelectionChanged?.({ rowKeys: [], fields: [] });
    }
    presentationChangedHandler?.();
  }

  function retireRemovedRange(source: unknown): void {
    // Moving a header destroys the chosen range and installs a navigation
    // anchor at the first row. Never give it the previous command target.
    if (!userRange.value || source !== userRange.value.source) return;
    userRange.value = null;
    currentOnRangeSelectionChanged?.({ rowKeys: [], fields: [] });
  }

  // A load generation changes during same-table refreshes; the workspace/table
  // context is the boundary that must never inherit the old cells.
  watch(
    [() => workspace.currentTable, () => workspaceSession.activeWorkspaceId,
      () => workspaceSession.sessionEpoch],
    () => {
      selectionContext += 1;
      userRange.value = null;
      appliedRows.value = null;
      pendingCellRanges = null;
    },
    { flush: "sync" },
  );
  // Tabulator handles navigation on the grid root. Its legacy key mapping
  // also treats punctuation with character codes 33–40 as PageUp through
  // ArrowDown. Keep these events on the header without cancelling native
  // button activation, focus traversal, or workspace shortcuts.
  const keepHeaderNavigation = (event: KeyboardEvent) => {
    const key = event.key;
    const code = key.length === 1 ? key.charCodeAt(0) : 0;
    if ((code >= 33 && code <= 40) || key.startsWith("Arrow")
      || ["PageUp", "PageDown", "Home", "End", "Tab"].includes(key)) {
      event.stopPropagation();
    }
  };

  let awaitingKeyMove = false;

  function currentRangeToken(target?: { rowKey: string | number; field: string | null }): symbol | null {
    const selected = userRange.value;
    if (!selected || !renderedGrid.value || awaitingKeyMove || options?.hasLocatedRow?.()) return null;
    if (target && (!target.field || !selected.cells?.rowKeys.includes(target.rowKey)
      || !selected.cells.fields.includes(target.field))) return null;
    return selected.token;
  }

  function prepareKeyboardRange(): boolean {
    const grid = tabulator.value as unknown as RangeRuntime | null;
    const range = grid?.getRanges?.().at(-1);
    if (!grid || !range?.setBounds) return true;
    // Removing the last range leaves Tabulator with an uninitialized start row.
    // Anchor only on keyboard intent, before range events can select a record.
    const row = grid.getRows?.("visible")[0];
    const column = grid.getColumns?.().find(col => col.getField() !== ROW_NUMBER_FIELD && col.isVisible?.() !== false);
    const cell = column && row?.getCell?.(column.getField());
    if (!cell) return false;
    range.setBounds(cell, cell);
    // At an edge (e.g. Left in the first column), Tabulator paints the
    // anchor but emits no rangeChanged. Publish only the final cell.
    awaitingKeyMove = true;
    queueMicrotask(() => {
      if (awaitingKeyMove) rangeChangedHandler?.(range);
      awaitingKeyMove = false;
    });
    return true;
  }

  // Native Tab can reach a cell from a checkbox without moving Tabulator's
  // range. An edit or arrow key begins there. Tab itself stays native.
  function allowFocusedCellKey(event: KeyboardEvent, target: Element): boolean {
    if (event.key === "Tab" || event.defaultPrevented || event.isComposing) return false;
    const arrow = event.key.startsWith("Arrow");
    const edit = event.key === "Enter" || event.key === "F2" || shouldStartCellEditOnKey(event);
    const clipboard = (event.ctrlKey || event.metaKey) && ["c", "v"].includes(event.key.toLowerCase());
    if (!arrow && !edit && !clipboard && event.key !== "Delete" && event.key !== "Backspace") return true;

    const grid = renderedGrid.value as unknown as RangeRuntime | null;
    const field = target.getAttribute("tabulator-field");
    const row = grid?.getRows?.("active").find(item => item.getElement?.() === target.parentElement);
    if (!row || !field || options?.hasLocatedRow?.()) return false;
    if (!arrow && !edit) {
      // Passing through a different cell never authorizes a delete or paste.
      const rowKey = row.getData().rowKey;
      return (typeof rowKey === "string" || typeof rowKey === "number")
        && currentRangeToken({ rowKey, field }) !== null;
    }
    if (!setSingleCell(row.getCell?.(field))) return false;
    syncUserRange();
    if (arrow) target.closest<HTMLElement>(".tabulator-tableholder")?.focus({ preventScroll: true });
    return true;
  }

  const onRangeKeyDown = (event: KeyboardEvent) => {
    const target = event.target;
    if (!(target instanceof Element)
      || (target !== gridEl.value && !target.closest(".tabulator-tableholder"))) return;
    if (target.closest("input, textarea, select, button, a[href], [contenteditable]")) {
      // Keep native focus traversal and activation out of the holder's range
      // shortcuts. Editors still need their own key handlers.
      if (event.key !== "Escape" && target.closest(".tabulator-cell:not(.tabulator-editing)")) {
        event.stopPropagation();
      }
      return;
    }
    if (target === document.activeElement && target.matches(".tabulator-cell:not(.tabulator-editing)")) {
      if (!allowFocusedCellKey(event, target)) event.stopPropagation();
      return;
    }
    // Tabulator starts editing on the table holder before document shortcuts run.
    if (event.key === "Enter" && !currentRangeToken()) {
      event.stopPropagation();
      return;
    }
    if (event.isComposing || event.defaultPrevented || !(event.key.startsWith("Arrow") || event.key === "Tab")) return;
    if (!userRange.value && !prepareKeyboardRange()) {
      // No navigable cell. Leave the browser's default Tab behaviour intact.
      event.stopPropagation();
      return;
    }
    pendingCellRanges = null;
    if (!userRange.value) userRange.value = { token: Symbol() };
  };

  function onCellFocusOut(event: FocusEvent): void {
    if (event.relatedTarget || !(event.target instanceof Element)
      || !event.target.closest(".tabulator-cell:not(.tabulator-editing)")) return;
    // Redrawing virtual rows can detach a focused tab stop. Once focus falls
    // back to the document, Delete would otherwise act on a different row.
    const selected = userRange.value;
    const pending = pendingCellRanges;
    if (!selected && !pending) return;
    queueMicrotask(() => {
      if (!tabulator.value || document.activeElement !== document.body
        || userRange.value !== selected || pendingCellRanges !== pending) return;
      clearUserRange();
      currentOnRangeSelectionChanged?.({ rowKeys: [], fields: [] });
    });
  }

  function beforeCellMouseDown(event: MouseEvent): void {
    // A first context or modified click has no user range to keep or extend.
    if (!userRange.value && (event.button === 2 || event.ctrlKey || event.shiftKey)
      && event.target instanceof Element && event.target.closest(".tabulator-cell")) removeGridRanges();
  }

  function onCellMouseDown(event: MouseEvent): void {
    // Run after Tabulator. A right-click inside the current range or a Shift
    // click on the same endpoint keeps it without emitting rangeChanged.
    if (event.target instanceof Element && event.target.closest(".tabulator-cell")) syncUserRange();
  }

  watch(gridEl, (host, previous) => {
    previous?.removeEventListener("keydown", onRangeKeyDown, true);
    previous?.removeEventListener("focusout", onCellFocusOut, true);
    previous?.removeEventListener("mousedown", beforeCellMouseDown, true);
    previous?.removeEventListener("mousedown", onCellMouseDown);
    host?.addEventListener("mousedown", beforeCellMouseDown, true);
    host?.addEventListener("keydown", onRangeKeyDown, true);
    host?.addEventListener("focusout", onCellFocusOut, true);
  }, { immediate: true, flush: "sync" });

  /**
   * Holder for the latest `onValidationError` callback. Same rationale as
   * `currentOnCellEdited`: keeps the caller's latest closure alive across
   * re-renders without re-initializing the grid.
   */
  let currentOnValidationError: CellValidationErrorHandler | undefined =
    options?.onValidationError;

  /**
   * Snapshot of the row array last handed to Tabulator (either via createGrid
   * at init or via setData). Used to skip no-op setData calls and, crucially,
   * to avoid re-pushing the seeded rows on the init flush.
   */
  let lastSeededRows: ReadonlyArray<Record<string, unknown>> = [];
  // A pending page may arrive while an editor still owns the previous rows.
  let renderedOffset = 0;
  const earlierRows = () => renderedOffset;

  // Keep currentOnCellEdited fresh if the caller passes a new callback after
  // mount (defensive — typically the same function identity is stable across
  // re-renders, but we should not assume that).
  watch(
    () => options?.onCellEdited,
    (cb) => {
      currentOnCellEdited = cb;
    },
  );

  // Column titles come from the schema, but filter placeholders, structured
  // cell labels and empty-state copy are localized at construction time.
  // Rebuild in place so an already-open table switches language immediately.
  watch(currentLocale, () => {
    queueColumnRefresh();
  });
  watch(
    () => options?.onRangeSelectionChanged,
    (callback) => {
      currentOnRangeSelectionChanged = callback;
    },
  );

  // Init: wait for the host element AND the first page. Fires immediately so
  // an already-mounted element with an existing page (e.g. a table reselect
  // while the component re-uses its element) initializes without an extra
  // tick. Pass the current editSchema + onCellEdited so editors attach on
  // first paint if the schema arrived before the page.
  watch(
    [() => gridEl.value, () => store.pages.length],
    ([el, pageCount]) => {
      if (!el || tabulator.value || pageCount === 0) return;
      const page = store.pages[0];
      if (!page) return;
      const firstPage = options?.suspendRows?.() ? { ...page, rows: [] } : page;
      renderedOffset = store.earlierRows;
      // Tabulator matches range columns to cells by object reference. Vue proxies
      // can break that match after setColumns restores a saved layout.
      tabulator.value = markRaw(createGrid(el, firstPage, {
        canTypeToEdit: () => currentRangeToken() !== null,
        earlierRows,
        editSchema: store.editSchema,
        onCellEdited: (rk, col, old, nw, digest) =>
          currentOnCellEdited?.(rk, col, old, nw, digest),
        onValidationError: (rk, col, err) => currentOnValidationError?.(rk, col, err),
        relationLookup: relationContext(),
      }));
      renderedSelectionContext = selectionContext;
      gridOperationsReady =
        (tabulator.value as unknown as { initialized?: boolean }).initialized !== false;
      const eventGrid = tabulator.value as unknown as {
        on?: (event: string, handler: (...args: unknown[]) => void) => void;
        getSorters?: () => Array<{ field: string; dir: "asc" | "desc" }>;
        getHeaderFilters?: () => Array<{ field: string; value: unknown }>;
      };
      rangeChangedHandler = (rawRange: unknown) => {
        // Tabulator defers range initialization. Both retired ranges and
        // earlier Ctrl selections can report after the active (last) range.
        const active = (tabulator.value as unknown as RangeRuntime | null)?.getRanges?.().at(-1);
        if (!userRange.value || !active || active !== rawRange) return;
        awaitingKeyMove = false;
        const rowKeys = (active.getRows?.() ?? []).flatMap((row) => {
          const key = row.getData().rowKey;
          return typeof key === "string" || typeof key === "number" ? [key] : [];
        });
        const fields = (active.getColumns?.() ?? []).map((column) => column.getField());
        // A drag can change bounds without a second press. Conversely Tabulator
        // may announce the same bounds again when deferred setup completes.
        const { token, source, cells } = userRange.value;
        const moved = cells && (source !== rawRange
          || cells.rowKeys.length !== rowKeys.length || cells.fields.length !== fields.length
          || cells.rowKeys.some((key, i) => key !== rowKeys[i])
          || cells.fields.some((field, i) => field !== fields[i]));
        const selection = { rowKeys, fields };
        userRange.value = { token: moved ? Symbol() : token, source: rawRange, cells: selection };
        // A cross-cell drag has no cell click to restore holder focus. Select
        // All can also leave a native tab stop inside the new rectangle.
        // Return navigation to the range only when its bounds actually change.
        if ((!cells || moved) && (rowKeys.length > 1 || fields.length > 1)) {
          const focused = document.activeElement;
          if (focused?.matches(".tabulator-cell:not(.tabulator-editing)") && el.contains(focused)) {
            focused.closest<HTMLElement>(".tabulator-tableholder")?.focus({ preventScroll: true });
          }
        }
        currentOnRangeSelectionChanged?.(selection);
      };
      eventGrid.on?.("rangeChanged", rangeChangedHandler);
      eventGrid.on?.("rangeRemoved", retireRemovedRange);
      eventGrid.on?.("columnMoved", onColumnMoved);
      // A remote header sort/filter clears the rows before the store query runs.
      // Capture keys while the old range still exists, and retire its actions now.
      dataLoadingHandler = (data) => {
        // Replaying the saved sort and header filters also emits null, then
        // restores the very same rows. No user query has taken ownership.
        if (restoringPresentation) return;
        const grid = tabulator.value;
        if (data !== null || !grid || (!userRange.value && !options?.hasLocatedRow?.())) return;
        if (userRange.value) {
          captureCellRanges(grid);
          appliedRows.value = null;
        }
        currentOnRangeSelectionChanged?.({ rowKeys: [], fields: [] });
      };
      eventGrid.on?.("dataLoading", dataLoadingHandler);
      tableBuiltHandler = () => {
        el.addEventListener("mousedown", onCellMouseDown);
        gridEl.value?.querySelector<HTMLElement>(".tabulator-header")?.addEventListener("keydown", keepHeaderNavigation);
        gridReady = true;
        gridOperationsReady = true;
        finishingTableBuild = true;
        void (async () => {
          try {
            await drainQueuedColumns();
            await restorePresentation();
            await drainQueuedRows();
          } finally {
            finishingTableBuild = false;
            publishRenderedRows();
          }
        })();
      };
      eventGrid.on?.("tableBuilt", tableBuiltHandler);
      if (gridOperationsReady) el.addEventListener("mousedown", onCellMouseDown);
      viewQueryHandler = () => emitViewQuery(eventGrid);
      groupChangedHandler = (rawGroups: unknown) => {
        activeGroups = collectGroupFields(rawGroups);
        emitViewQuery(eventGrid);
      };
      eventGrid.on?.("dataSorted", viewQueryHandler);
      eventGrid.on?.("dataFiltered", viewQueryHandler);
      eventGrid.on?.("dataGrouped", groupChangedHandler);
      presentationChangedHandler = () => {
        if (gridReady && !restoringPresentation && !applyingColumns) options?.onPresentationChanged?.();
      };
      for (const event of ["columnResized", "columnVisibilityChanged"]) {
        eventGrid.on?.(event, presentationChangedHandler);
      }
      scrollVerticalHandler = () => {
        const cursorGrid = tabulator.value as unknown as {
          getRows?: (range?: string) => Array<{ getData: () => Record<string, unknown> }>;
        } | null;
        const activeRows = cursorGrid?.getRows?.("active") ?? [];
        const visibleRows = cursorGrid?.getRows?.("visible") ?? [];
        const lastVisible = visibleRows.at(-1);
        if (!lastVisible || activeRows.length === 0) return;
        const lastVisibleKey = lastVisible.getData().rowKey;
        const lastVisibleIndex = activeRows.findIndex(
          (row) => row.getData().rowKey === lastVisibleKey,
        );
        if (lastVisibleIndex >= Math.max(0, activeRows.length - 20)) {
          options?.onWindowBoundary?.();
        }
      };
      eventGrid.on?.("scrollVertical", scrollVerticalHandler);
      cellEditingHandler = () => {
        editing = true;
      };
      cellEditFinishedHandler = () => {
        editing = false;
        void drainQueuedColumns();
        void drainQueuedRows();
      };
      eventGrid.on?.("cellEditing", cellEditingHandler);
      eventGrid.on?.("cellEdited", cellEditFinishedHandler);
      eventGrid.on?.("cellEditCancelled", cellEditFinishedHandler);
      lastColSignature = colSignature(firstPage.columns, firstPage.totalRows);
      lastEditSignature = editSchemaSignature(store.editSchema);
      lastSchemaGeneration = store.loadGeneration;
      lastRelationSignature = relationSignature();
      queuedColumnRefresh = false;
      // Record the rows we just seeded so the data watcher can recognize and
      // skip them (createGrid embedded these in its `data` option).
      lastSeededRows = firstPage.rows;
      publishRenderedRows();
    },
    { immediate: true },
  );

  // In-place row updates are a no-op until the grid exists, and are
  // skipped when the rows are unchanged from what was last seeded/set
  // (covers the init flush, which embeds the first page's rows via createGrid).
  watch(
    gridRows,
    (rows) => {
      if (!tabulator.value) return;
      if (!applyingRows && !pendingCellRanges && renderedSelectionContext === selectionContext
        && sameRows(rows, lastSeededRows)) {
        queuedRows = null;
        publishRenderedRows();
        return;
      }
      appliedRows.value = null;
      queuedRows = rows;
      void drainQueuedRows();
    },
    { deep: false },
  );

  // Schema changes (column add/remove/rename) -> swap column definitions in
  // place. Rare, so a sync setColumns is acceptable; if Tabulator's real
  // runtime rejects it (version quirk), fall back to a data refresh.
  watch(
    [() => store.schema, () => store.loadGeneration, () => rowNumberWidth(store.rowCount)],
    ([schema, generation]) => {
      if (!tabulator.value || !schema) return;
      const sig = colSignature(schema, store.rowCount);
      if (sig === lastColSignature && generation === lastSchemaGeneration) return;
      queueColumnRefresh();
    },
  );

  // editSchema arrival/change (Task M3): rebuild columns IN PLACE via
  // setColumns so the per-column editors attach without a grid rebuild. The
  // editSchema typically arrives AFTER the first page (table.editSchemaLoaded
  // is a separate host event), so this is the primary path by which editable
  // columns get their editors.
  watch(
    () => store.editSchema,
    (editSchema) => {
      if (!tabulator.value) return;
      const sig = editSchemaSignature(editSchema);
      if (sig === lastEditSignature) return;
      const schema = store.schema ?? store.pages[0]?.columns;
      if (!schema) return;
      queueColumnRefresh();
    },
  );

  watch(
    relationSignature,
    () => {
      if (!tabulator.value) return;
      const signature = relationSignature();
      if (signature === lastRelationSignature) return;
      const schema = store.schema ?? store.pages[0]?.columns;
      if (!schema) return;
      queueColumnRefresh();
    },
  );

  onBeforeUnmount(() => {
    gridEl.value?.querySelector<HTMLElement>(".tabulator-header")?.removeEventListener("keydown", keepHeaderNavigation);
    pendingCellRanges = null;
    gridEl.value?.removeEventListener("keydown", onRangeKeyDown, true);
    gridEl.value?.removeEventListener("focusout", onCellFocusOut, true);
    gridEl.value?.removeEventListener("mousedown", beforeCellMouseDown, true);
    gridEl.value?.removeEventListener("mousedown", onCellMouseDown);
    gridReady = false;
    gridOperationsReady = false;
    appliedRows.value = null;
    queuedRows = null;
    queuedColumnRefresh = false;
    const retiringGrid = tabulator.value;
    tabulator.value = null;
    if (rangeChangedHandler) {
      (retiringGrid as unknown as { off?: (event: string, handler: (range: unknown) => void) => void } | null)
        ?.off?.("rangeChanged", rangeChangedHandler);
    }
    const eventGrid = retiringGrid as unknown as {
      off?: (event: string, handler: (...args: unknown[]) => void) => void;
    } | null;
    eventGrid?.off?.("rangeRemoved", retireRemovedRange);
    eventGrid?.off?.("columnMoved", onColumnMoved);
    if (dataLoadingHandler) eventGrid?.off?.("dataLoading", dataLoadingHandler);
    if (tableBuiltHandler) eventGrid?.off?.("tableBuilt", tableBuiltHandler);
    if (viewQueryHandler) {
      eventGrid?.off?.("dataSorted", viewQueryHandler);
      eventGrid?.off?.("dataFiltered", viewQueryHandler);
    }
    if (groupChangedHandler) eventGrid?.off?.("dataGrouped", groupChangedHandler);
    if (presentationChangedHandler) {
      for (const event of ["columnResized", "columnVisibilityChanged"]) {
        eventGrid?.off?.(event, presentationChangedHandler);
      }
    }
    if (scrollVerticalHandler) eventGrid?.off?.("scrollVertical", scrollVerticalHandler);
    if (cellEditingHandler) eventGrid?.off?.("cellEditing", cellEditingHandler);
    if (cellEditFinishedHandler) {
      eventGrid?.off?.("cellEdited", cellEditFinishedHandler);
      eventGrid?.off?.("cellEditCancelled", cellEditFinishedHandler);
    }
    const pendingApplications = [applyingRows, applyingColumns].filter(
      (pending): pending is Promise<void> => pending !== null,
    );
    if (pendingApplications.length === 0) {
      retiringGrid?.destroy?.();
    } else {
      void Promise.allSettled(pendingApplications).then(() => {
        retiringGrid?.destroy?.();
      });
    }
  });

  function clearHeaderFilterForMenu(field: string): void {
    const grid = tabulator.value as (TabulatorFull & Parameters<typeof captureRuntimeQuery>[0] & {
      setHeaderFilterValue(field: string, value: string): void;
    }) | null;
    if (!grid) return;
    const wasRestoring = restoringPresentation;
    restoringPresentation = true;
    try {
      grid.setHeaderFilterValue(field, "");
    } finally {
      restoringPresentation = wasRestoring;
    }
    lastViewQuerySignature = JSON.stringify(captureRuntimeQuery(grid));
  }

  return {
    tabulator, dataApplying, renderedGrid, clearHeaderFilterForMenu, preserveSelection, syncUserRange, clearUserRange,
    currentRangeToken,
  };

  // View changes also rebuild columns and data outside the schema/row queues.
  async function preserveSelection(update: () => Promise<void>): Promise<void> {
    const grid = tabulator.value;
    if (!grid || restoringPresentation) return update();
    const selection = captureCellRanges(grid);
    await update();
    restoreCellRanges(grid, selection);
  }

  function setSingleCell(cell: unknown): boolean {
    clearUserRange();
    const grid = renderedGrid.value as unknown as RangeRuntime | null;
    const range = grid?.getRanges?.().at(-1);
    if (!cell || !range?.setBounds) return false;
    range.setBounds(cell, cell);
    return true;
  }

  function syncUserRange(target?: { rowKey: string | number; field: string; cell: unknown }): void {
    if (target) {
      // A menu or structured editor can be invoked on a native tab stop
      // without a mousedown. Keep an already matching single selection intact.
      const selected = userRange.value?.cells;
      if (selected?.rowKeys.length === 1 && selected.rowKeys[0] === target.rowKey
        && selected.fields.length === 1 && selected.fields[0] === target.field) return;
      if (!setSingleCell(target.cell)) return;
    }
    const range = tabulator.value?.getRanges().at(-1);
    if (!range) return;
    pendingCellRanges = null;
    userRange.value = { token: Symbol(), source: range };
    rangeChangedHandler?.(range);
  }

  function publishRenderedRows(): void {
    // A store page is not yet a Tabulator page while rows are queued behind
    // tableBuilt, editing or a serialized column/presentation rebuild.
    if (tabulator.value && gridOperationsReady && !finishingTableBuild && !applyingColumns && !applyingRows
      && !queuedColumnRefresh && !queuedRows && renderedSelectionContext === selectionContext) {
      appliedRows.value = lastSeededRows;
      options?.onRowsRendered?.(tabulator.value);
    }
  }

  async function drainQueuedRows(): Promise<void> {
    if (
      editing
      || applyingRows
      || applyingColumns
      || !gridOperationsReady
      || !tabulator.value
      || !queuedRows
    ) return;
    const grid = tabulator.value;
    applyingRows = (async () => {
      dataApplying.value = true;
      try {
        while (!editing && queuedRows && tabulator.value === grid) {
          const rows = queuedRows;
          queuedRows = null;
          const context = selectionContext;
          const anchorAndSelection = renderedSelectionContext === context ? captureViewportState(grid) : null;
          const cellRanges = captureCellRanges(grid);
          // setData resets scroll before our restoration; same-table edits must render in place.
          renderedOffset = store.earlierRows;
          await (renderedSelectionContext === context
            ? grid.replaceData([...rows])
            : grid.setData([...rows]));
          lastSeededRows = rows;
          renderedSelectionContext = context;
          if (tabulator.value === grid && selectionContext === context) {
            if (anchorAndSelection) await restoreViewportState(grid, anchorAndSelection);
            restoreCellRanges(grid, cellRanges);
          }
        }
      } finally {
        dataApplying.value = false;
        applyingRows = null;
      }
      if (!editing && queuedColumnRefresh) await drainQueuedColumns();
      if (!editing && queuedRows) await drainQueuedRows();
      publishRenderedRows();
    })();
    await applyingRows;
  }

  function captureViewportState(grid: TabulatorFull): {
    readonly anchor: string | number | null;
    readonly selected: readonly (string | number)[];
  } {
    const viewportGrid = grid as unknown as {
      getRows?: (range?: string) => Array<{ getData: () => Record<string, unknown> }>;
      getSelectedRows?: () => Array<{ getData: () => Record<string, unknown> }>;
    };
    const anchorValue = viewportGrid.getRows?.("visible")?.[0]?.getData().rowKey;
    const anchor = typeof anchorValue === "string" || typeof anchorValue === "number"
      ? anchorValue
      : null;
    const selected = (viewportGrid.getSelectedRows?.() ?? []).flatMap((row) => {
      const rowKey = row.getData().rowKey;
      return typeof rowKey === "string" || typeof rowKey === "number" ? [rowKey] : [];
    });
    return { anchor, selected };
  }

  async function restoreViewportState(
    grid: TabulatorFull,
    state: {
      readonly anchor: string | number | null;
      readonly selected: readonly (string | number)[];
    },
  ): Promise<void> {
    const viewportGrid = grid as unknown as {
      getRows?: () => Array<{
        getData: () => Record<string, unknown>;
        scrollTo?: (position?: string, ifVisible?: boolean) => Promise<void> | void;
      }>;
      selectRow?: (rowKeys: readonly (string | number)[]) => void;
    };
    const currentRows = (viewportGrid.getRows?.() ?? []).flatMap((row) => {
      const rowKey = row.getData().rowKey;
      return typeof rowKey === "string" || typeof rowKey === "number"
        ? [{ rowKey, row }]
        : [];
    });
    const currentRowKeys = new Set(currentRows.map(item => item.rowKey));
    const anchorRow = state.anchor === null
      ? null
      : currentRows.find(item => item.rowKey === state.anchor)?.row ?? null;
    if (anchorRow) await Promise.resolve(anchorRow.scrollTo?.("top", false));
    const retainedSelection = state.selected.filter((rowKey) => currentRowKeys.has(rowKey));
    if (retainedSelection.length > 0) viewportGrid.selectRow?.(retainedSelection);
  }

  function queueColumnRefresh(): void {
    appliedRows.value = null;
    queuedColumnRefresh = true;
    void drainQueuedColumns();
  }

  async function drainQueuedColumns(): Promise<void> {
    if (
      editing
      || applyingColumns
      || applyingRows
      || !gridOperationsReady
      || !tabulator.value
      || !queuedColumnRefresh
    ) return;
    const grid = tabulator.value;
    applyingColumns = (async () => {
      while (
        !editing
        && queuedColumnRefresh
        && tabulator.value === grid
      ) {
        const schema = store.schema ?? store.pages[0]?.columns;
        if (!schema) {
          queuedColumnRefresh = false;
          break;
        }
        queuedColumnRefresh = false;
        const totalRows = store.rowCount;
        const context = selectionContext;
        const cellRanges = captureCellRanges(grid);
        retireDomSelectionBeforeColumnRefresh();
        try {
          // Tabulator may complete setColumns asynchronously. Serializing the
          // calls prevents a datasetReady rebuild from racing the immediately
          // following editSchemaLoaded rebuild and leaving the grid read-only.
          await Promise.resolve(grid.setColumns(
            buildTabulatorColumns(
              { columns: schema, totalRows },
              store.editSchema,
              relationContext(),
              earlierRows,
            ) as unknown[],
          ));
          lastColSignature = colSignature(schema, totalRows);
          lastSchemaGeneration = store.loadGeneration;
          lastEditSignature = editSchemaSignature(store.editSchema);
          lastRelationSignature = relationSignature();
          await restorePresentation();
          refreshLocalizedPlaceholder(grid, gridEl.value);
          if (tabulator.value === grid && selectionContext === context) {
            restoreCellRanges(grid, cellRanges);
          }
        } catch {
          queuedRows = gridRows.value;
        }
      }
    })();
    try {
      await applyingColumns;
    } finally {
      applyingColumns = null;
    }
    if (!editing && queuedColumnRefresh) await drainQueuedColumns();
    if (!editing && queuedRows) await drainQueuedRows();
    publishRenderedRows();
  }

  function clearUserRange(): void {
    // Retire both the visible range and any snapshot waiting for the next
    // rows or layout. Neither belongs to the incoming view.
    userRange.value = null;
    pendingCellRanges = null;
    removeGridRanges();
  }

  function removeGridRanges(): void {
    const ranges = (tabulator.value as unknown as {
      getRanges?: () => Array<{ remove?: () => void }>;
    } | null)?.getRanges?.() ?? [];
    for (const range of [...ranges]) range.remove?.();
  }

  function retireDomSelectionBeforeColumnRefresh(): void {
    removeGridRanges();
    const host = gridEl.value;
    if (!host) return;
    const active = document.activeElement;
    // Columns replace headers and cells, but the table holder survives.
    // Keep keyboard navigation there while restoring an explicit range.
    if (active instanceof HTMLElement && host.contains(active)
      && !(pendingCellRanges && active.classList.contains("tabulator-tableholder"))) active.blur();
    const selection = window.getSelection();
    if (selection?.rangeCount) selection.removeAllRanges();
  }

  function captureCellRanges(grid: TabulatorFull): readonly CellRangeSelection[] | null {
    const selected = userRange.value;
    userRange.value = null;
    if (renderedSelectionContext !== selectionContext) return null;
    if (pendingCellRanges) return pendingCellRanges;
    if (!selected) return null;
    const ranges = (grid as unknown as RangeRuntime).getRanges?.() ?? [];
    const selections = ranges.map(range => ({
      rowKeys: (range.getRows?.() ?? []).flatMap(row => {
        const key = row.getData().rowKey;
        return typeof key === "string" || typeof key === "number" ? [key] : [];
      }),
      fields: (range.getColumns?.() ?? []).map(column => column.getField()),
    })).filter(range => range.rowKeys.length > 0 && range.fields.length > 0);
    pendingCellRanges = selections.length > 0 ? selections : null;
    return pendingCellRanges;
  }

  function restoreCellRanges(
    grid: TabulatorFull,
    selections: readonly CellRangeSelection[] | null,
  ): void {
    if (!selections || selections !== pendingCellRanges || tabulator.value !== grid) return;
    // beginLoad temporarily clears the rows. Keep the logical selection until
    // the replacement window has actually reached Tabulator.
    if (queuedRows || (store.loading && store.pages.length === 0)) return;
    const runtime = grid as unknown as RangeRuntime;
    const rows = runtime.getRows?.("active") ?? [];
    const columns = (runtime.getColumns?.() ?? []).filter(column => column.isVisible?.() !== false);
    const rowPositions = new Map(rows.map((row, index) => [row.getData().rowKey, index]));
    const fields = columns.map(column => column.getField());
    const columnPositions = new Map(fields.map((field, index) => [field, index]));
    const bounds = selections.flatMap(selection => {
      const rowIndices = selection.rowKeys.map(key => rowPositions.get(key) ?? -1).sort((a, b) => a - b);
      const columnIndices = selection.fields.map(field => columnPositions.get(field) ?? -1).sort((a, b) => a - b);
      // Missing or interleaved keys cannot describe the same rectangular range.
      const contiguous = (indices: number[]) => indices[0]! >= 0
        && indices.every((index, offset) => index === indices[0]! + offset);
      if (!contiguous(rowIndices) || !contiguous(columnIndices)) return [];
      const start = rows[rowIndices[0]!]!.getCell?.(fields[columnIndices[0]!]!);
      const end = rows[rowIndices.at(-1)!]!.getCell?.(fields[columnIndices.at(-1)!]!);
      return start && end ? [{ start, end, selection }] : [];
    });
    pendingCellRanges = null;
    if (bounds.length === 0) {
      currentOnRangeSelectionChanged?.({ rowKeys: [], fields: [] });
      return;
    }
    const existing = runtime.getRanges?.() ?? [];
    // addRange(start, end) defers its bounds in Tabulator. Create it without
    // bounds, then use the public component synchronously so no delayed bounds
    // can overwrite a newer user selection. Neither path moves DOM focus.
    for (const range of existing.slice(bounds.length)) range.remove?.();
    bounds.forEach((bound, index) => {
      if (!existing[index]) runtime.addRange?.();
      const range = existing[index] ?? runtime.getRanges?.().at(-1);
      range?.setBounds?.(bound.start, bound.end);
    });
    // setBounds can emit intermediate ranges while the grid is being restored.
    const cells = bounds.at(-1)!.selection;
    userRange.value = { token: Symbol(), source: runtime.getRanges?.().at(-1), cells };
    currentOnRangeSelectionChanged?.(cells);
  }

  function relationSignature(): string {
    const current = relationLookupStore.schema;
    return [
      current?.collection ?? "",
      current?.schemaRevision ?? "",
      current?.permissionRevision ?? "",
      current?.lookupRevision ?? "",
      JSON.stringify((current?.normalizedRelations ?? [])
        .map(relation => ({
          relationId: relation.relationId,
          displayFieldInfo: relation.displayFieldInfo,
          fallbackDisplayFieldInfo: relation.fallbackDisplayFieldInfo,
        }))
        .sort((left, right) => left.relationId.localeCompare(right.relationId))),
      relationLookupStore.lookups
        .map((lookup) => lookup.lookupId)
        .sort()
        .join(","),
      relationLookupStore.capabilities?.relationEditV1 ? "e1" : "e0",
      relationLookupStore.capabilities?.lookupQueryV1 ? "l1" : "l0",
    ].join(":");
  }

  function captureRuntimeQuery(grid: {
    getSorters?: () => Array<{ field: string; dir: "asc" | "desc" }>;
    getHeaderFilters?: () => Array<{ field: string; value: unknown }>;
  }) {
    const query = buildQuery({
      sorters: grid.getSorters?.() ?? [],
      headerFilters: grid.getHeaderFilters?.() ?? [],
      columns: store.schema ?? [],
      offset: 0,
      limit: 10_000,
    });
    return {
      headerFilters: [...(query.filters ?? [])],
      sorts: [...(query.sorts ?? [])],
      groups: activeGroups,
    };
  }

  function emitViewQuery(grid: Parameters<typeof captureRuntimeQuery>[0]): void {
    if (!gridReady || restoringPresentation || applyingColumns) return;
    const view = captureRuntimeQuery(grid);
    const signature = JSON.stringify(view);
    if (signature === lastViewQuerySignature) return;
    lastViewQuerySignature = signature;
    options?.onViewQueryChanged?.(view);
  }

  async function restorePresentation(): Promise<void> {
    restoringPresentation = true;
    try { await options?.onPresentationRestore?.(); }
    finally {
      restoringPresentation = false;
      const grid = tabulator.value as unknown as Parameters<typeof captureRuntimeQuery>[0] | null;
      if (options?.onPresentationRestore && grid) {
        lastViewQuerySignature = JSON.stringify(captureRuntimeQuery(grid));
      }
    }
  }
}

function refreshLocalizedPlaceholder(
  grid: TabulatorFull,
  host: HTMLElement | null,
): void {
  const copy = t("grid.empty");
  const runtime = grid as unknown as {
    options?: Record<string, unknown>;
  };
  if (runtime.options) runtime.options.placeholder = copy;
  const contents = host?.querySelector<HTMLElement>(".tabulator-placeholder-contents");
  if (contents) contents.textContent = copy;
}

function collectGroupFields(raw: unknown): GroupCondition[] {
  if (!Array.isArray(raw)) return [];
  const fields = new Set<string>();
  const visit = (groups: unknown[]): void => {
    for (const group of groups) {
      if (!group || typeof group !== "object") continue;
      const component = group as { getField?: () => string; getSubGroups?: () => unknown[] };
      const field = component.getField?.();
      if (field) fields.add(field);
      visit(component.getSubGroups?.() ?? []);
    }
  };
  visit(raw);
  return [...fields].map((field) => ({ field, direction: "asc", bucket: "value" }));
}
