import { defineStore } from "pinia";
import { computed, ref, shallowRef } from "vue";
import { jsonCellFields } from "@/contracts/gridStateJson";
import type {
  ColumnEditSchema,
  ColumnSchema,
  DatasetReadyPayload,
  DeleteRowsResult,
  InsertRowResult,
  MutationRevision,
  LookupQueryResult,
  TablePage,
  UpdateCellResult,
  ViewGroupRow,
} from "@/contracts";

const LOOKUP_STABLE_KEY_ERROR =
  "Lookup query returned a row without a stable key.";
const MAX_CURSOR_WINDOWS = 5;

/**
 * tableStore — renderer-side bookkeeping for the loaded table.
 *
 * Tracks the loaded table's bounded row windows, schema, rowCount, and
 * loading/error state. Every host result is a revision-bound server window;
 * `tableService` wires the inbound events to this store.
 *
 * The initial `table.datasetReady` payload is one revision-bound cursor window.
 * Subsequent `table.windowLoaded` events append at most five windows, evicting
 * the oldest so large datasets never become an unbounded renderer allocation.
 */
export const useTableStore = defineStore("table", () => {
  /** True while the host is fetching pages for the current table. */
  const loading = ref(false);
  /** True after the authoritative initial window arrived. */
  const datasetReady = ref(false);
  /** Revision-bound row windows, capped by MAX_CURSOR_WINDOWS. */
  const pages = ref<TablePage[]>([]);
  /** Schema columns learned from the host; null before the first page. */
  const schema = ref<readonly ColumnSchema[] | null>(null);
  // Queued mutations may resume during a same-schema refresh, before the
  // replacement page arrives. Never mutate a set captured by a pending edit.
  const mutationJsonFields = shallowRef<ReadonlySet<string>>(new Set());
  // Lookup rows may use field ids or column names. Decode numeric tokens
  // with the same projection that will later replace the visible values.
  const lookupFieldNames = computed(() => new Map((schema.value ?? []).flatMap((column) => [
    [column.fieldId ?? column.name, column.name] as const,
    [column.name, column.name] as const,
  ])));
  const lookupJsonFields = computed<ReadonlySet<string>>(() => {
    const fields = new Set<string>();
    for (const [key, name] of lookupFieldNames.value) {
      if (mutationJsonFields.value.has(name)) fields.add(key);
    }
    return fields;
  });
  function setColumns(columns: readonly ColumnSchema[]): void {
    mutationJsonFields.value = jsonCellFields(columns);
    schema.value = columns;
  }
  /** Total rows in the table (from `TablePage.totalRows`). */
  const rowCount = ref(0);
  // A replacement page resolves a query failure, but cannot acknowledge an
  // unrelated write or lookup failure, even if their display text is identical.
  const error = ref<string | null>(null);
  const queryError = ref<string | null>(null);
  /** Editable column schema learned from `table.editSchemaLoaded`; null until then. */
  const editSchema = ref<readonly ColumnEditSchema[] | null>(null);
  /** Schema revision to which the retained edit definitions belong. */
  const editSchemaRevision = ref<string | null>(null);
  /** Current mutation revision (databaseSessionId/schemaRevision/dataRevision). */
  const revision = ref<MutationRevision | null>(null);
  /** Stable schema identity retained while a same-schema data window refreshes. */
  const schemaRevision = computed(() =>
    revision.value?.schemaRevision ?? editSchemaRevision.value);
  /**
   * Monotonic accepted revision retained across same-schema background loads.
   * `revision` is cleared while loading to block writes; this separate floor
   * still prevents late pages from rolling committed rows back.
   */
  const revisionFloor = ref<MutationRevision | null>(null);
  /**
   * Monotonic table-load identity. A refresh may return an identical schema
   * signature, but the existing Tabulator columns can still have crossed a
   * reset boundary and must be rebound to the newly loaded edit schema.
   */
  const loadGeneration = ref(0);
  /** Authoritative group nodes returned by the server-side Lookup executor. */
  // Advances only for raw page replacements, never for projections or cursor appends.
  const pageGeneration = ref(0);
  const lookupGroups = ref<LookupQueryResult["groups"]>([]);
  /** Independently paged group combinations from the authoritative ViewQuery. */
  const viewGroups = ref<ViewGroupRow[]>([]);
  const hasMoreViewGroups = ref(false);
  const nextCursor = ref<string | null>(null);
  const hasMoreWindows = ref(false);
  const windowLoading = ref(false);
  // Cursor pages all use offset zero. Their sizes can also differ, so
  // count the rows actually retired from this result, not page limits.
  const earlierRows = ref(0);

  function replaceWindows(page?: TablePage): void {
    pages.value = page ? [page] : [];
    earlierRows.value = 0;
    nextCursor.value = page?.nextCursor ?? null;
    hasMoreWindows.value = page?.hasMore ?? false;
    windowLoading.value = false;
  }

  /** All accumulated rows across pages, flattened in order. */
  const allRows = computed<ReadonlyArray<Record<string, unknown>>>(() =>
    pages.value.flatMap((p) => p.rows),
  );

  /** Begin a load: clear stale state and mark loading. */
  function beginLoad(): void {
    loadGeneration.value += 1;
    loading.value = true;
    datasetReady.value = false;
    replaceWindows();
    schema.value = null;
    rowCount.value = 0;
    error.value = null;
    queryError.value = null;
    lookupGroups.value = [];
    viewGroups.value = [];
    hasMoreViewGroups.value = false;
  }

  /**
   * Accept one completed `table.pageLoaded` query window. A new result replaces
   * the previous window rather than accumulating rows from different queries.
   */
  function appendPage(page: TablePage): boolean {
    discardEditSchemaForDifferentRevision(page.revision);
    const incoming = page.revision;
    if (isBelowRevisionFloor(incoming)) return false;
    queryError.value = null;
    replaceWindows(page);
    pageGeneration.value += 1;
    if (page.columns.length > 0) {
      setColumns(page.columns);
    }
    rowCount.value = page.totalRows;
    if (page.revision) {
      adoptRevision(page.revision);
    }
    loading.value = false;
    return true;
  }

  // A group offset is relative to the previous result, not to the latest
  // mutation receipt. A local edit can advance revision while the old groups
  // are still visible. Reject that tail so the service reopens from zero.
  function continuesViewGroups(page: DatasetReadyPayload): boolean {
    const previous = pages.value[0];
    if (!previous || !hasMoreViewGroups.value || page.groupOffset !== viewGroups.value.length) return false;
    const source = previous.querySnapshot;
    const next = page.querySnapshot;
    return previous.table === page.table
      && previous.revision?.databaseSessionId === page.revision?.databaseSessionId
      && previous.revision?.schemaRevision === page.revision?.schemaRevision
      && previous.revision?.dataRevision === page.revision?.dataRevision
      && source?.databaseId === next?.databaseId
      && source?.table === next?.table
      && source?.schemaRevision === next?.schemaRevision
      && source?.dataRevision === next?.dataRevision
      && (source?.clockPeriod ?? null) === (next?.clockPeriod ?? null);
  }

  /**
   * Handle `table.datasetReady`. The payload extends `TablePage` and carries
   * the authoritative full dataset; accumulated incremental pages are replaced
   * by this single page to avoid double-counting rows. Stores the schema, final
   * row count, ends loading, and marks the dataset ready.
   */
  function setDatasetReady(payload: DatasetReadyPayload): boolean {
    discardEditSchemaForDifferentRevision(payload.revision);
    const incoming = payload.revision;
    // A refresh can finish after a newer edit/undo has already committed.
    // Never let that older snapshot roll the rendered rows and revision back.
    if (isBelowRevisionFloor(incoming) || ((payload.groupOffset ?? 0) > 0 && !continuesViewGroups(payload))) {
      loading.value = false;
      return false;
    }
    queryError.value = null;
    replaceWindows(payload);
    pageGeneration.value += 1;
    const groups = payload.groupRows;
    viewGroups.value = groups && (payload.groupOffset ?? 0) > 0
      ? [...viewGroups.value, ...groups]
      : [...(groups ?? [])];
    hasMoreViewGroups.value = payload.hasMoreGroups ?? false;
    setColumns(payload.columns);
    rowCount.value = payload.totalRows;
    datasetReady.value = true;
    loading.value = false;
    // DatasetReadyPayload extends TablePage which carries the authoritative
    // MutationRevision. If the host supplied one, adopt it (overriding the
    // placeholder databaseSessionId/dataRevision set by setEditSchema).
    if (payload.revision) {
      adoptRevision(payload.revision);
    }
    return true;
  }

  function beginNextWindow(): string | null {
    if (windowLoading.value || !hasMoreWindows.value || !nextCursor.value) return null;
    windowLoading.value = true;
    return nextCursor.value;
  }

  function appendWindow(page: TablePage): boolean {
    const current = pages.value[0]?.querySnapshot;
    const incoming = page.querySnapshot;
    if (
      !current
      || !incoming
      || current.databaseId !== incoming.databaseId
      || current.table !== incoming.table
      || current.schemaRevision !== incoming.schemaRevision
      || current.dataRevision !== incoming.dataRevision
    ) {
      windowLoading.value = false;
      return false;
    }
    const known = new Set(pages.value.flatMap(window => window.rows)
      .map(row => String(row.rowKey)));
    const rows = page.rows.filter(row => !known.has(String(row.rowKey)));
    if (pages.value.length === MAX_CURSOR_WINDOWS) earlierRows.value += pages.value[0]!.rows.length;
    pages.value = [...pages.value, { ...page, rows }].slice(-MAX_CURSOR_WINDOWS);
    nextCursor.value = page.nextCursor ?? null;
    hasMoreWindows.value = page.hasMore ?? false;
    windowLoading.value = false;
    if (page.revision) adoptRevision(page.revision);
    return true;
  }

  function cancelNextWindow(): void {
    windowLoading.value = false;
  }

  function beginCursorReopen(): void {
    loading.value = true;
    windowLoading.value = false;
    error.value = null;
    queryError.value = null;
  }

  /** Record an error and end loading. */
  function setError(message: string, operation?: string): void {
    if (operation === "query" || operation === "query.cursor") queryError.value = message;
    else error.value = message;
    loading.value = false;
  }

  /** Reset all state to idle (used when switching tables/databases). */
  function reset(options: { readonly preserveEditSchema?: boolean } = {}): void {
    loading.value = false;
    datasetReady.value = false;
    replaceWindows();
    schema.value = null;
    rowCount.value = 0;
    error.value = null;
    queryError.value = null;
    if (!options.preserveEditSchema) {
      editSchema.value = null;
      editSchemaRevision.value = null;
      mutationJsonFields.value = new Set();
    }
    revision.value = null;
    if (!options.preserveEditSchema) {
      revisionFloor.value = null;
    }
    lookupGroups.value = [];
    viewGroups.value = [];
    hasMoreViewGroups.value = false;
  }

  /**
   * Store the editable column schema + initial revision, learned from
   * `table.editSchemaLoaded`. The full MutationRevision (with real
   * databaseSessionId/dataRevision) typically arrives later via
   * `table.datasetReady`, which overrides the revision here.
   */
  function setEditSchema(
    cols: readonly ColumnEditSchema[],
    rev: MutationRevision,
  ): void {
    if (
      revisionFloor.value
      && revisionFloor.value.schemaRevision !== rev.schemaRevision
    ) {
      revisionFloor.value = null;
    }
    if (!schema.value && editSchemaRevision.value && editSchemaRevision.value !== rev.schemaRevision) {
      mutationJsonFields.value = new Set();
    }
    editSchema.value = cols;
    editSchemaRevision.value = rev.schemaRevision;
    // The desktop host currently emits datasetReady before editSchemaLoaded.
    // Do not let the edit-schema placeholder erase the authoritative database
    // session / data revision that datasetReady already supplied.
    if (revision.value?.schemaRevision !== rev.schemaRevision) {
      // During a same-schema data refresh, keep writes blocked until a page
      // reaches the retained floor; do not publish the edit-schema placeholder
      // revision (session="", data=0) as if it were authoritative.
      revision.value = revisionFloor.value?.schemaRevision === rev.schemaRevision
        ? null
        : rev;
    }
  }

  function isBelowRevisionFloor(
    incoming: MutationRevision | null | undefined,
  ): boolean {
    const floor = revisionFloor.value;
    return !!(
      floor
      && incoming
      && floor.databaseSessionId === incoming.databaseSessionId
      && floor.schemaRevision === incoming.schemaRevision
      && incoming.dataRevision < floor.dataRevision
    );
  }

  function adoptRevision(incoming: MutationRevision): boolean {
    if (isBelowRevisionFloor(incoming)) return false;
    revisionFloor.value = incoming;
    revision.value = incoming;
    return true;
  }

  function discardEditSchemaForDifferentRevision(
    incoming: MutationRevision | null | undefined,
  ): void {
    if (
      editSchemaRevision.value
      && incoming
      && incoming.schemaRevision !== editSchemaRevision.value
    ) {
      editSchema.value = null;
      editSchemaRevision.value = null;
      mutationJsonFields.value = new Set();
    }
  }

  /**
   * Apply an inbound `table.editCommitted` result. Replace the affected row so
   * the grid's identity-based data watcher cannot mistake an undo/redo commit
   * for a no-op. The host may return the full updated row in `currentRow`,
   * which we merge in, but the authoritative stored value for the edited
   * column is `storedValue`.
   */
  function applyCellEdit(result: UpdateCellResult): void {
    pages.value = pages.value.map((page) => {
      let changed = false;
      const rows = page.rows.map((row) => {
        if (row.rowKey !== result.rowKey) return row;
        changed = true;
        return {
          ...row,
          ...result.currentRow,
          rowKey: result.rowKey,
          [result.column]: result.storedValue,
        };
      });
      return changed ? { ...page, rows } : page;
    });
    adoptRevision(result.revision);
  }

  /**
   * Restore only the cell/row affected by a rejected optimistic edit. Replacing
   * the page object makes useTabulator push the corrected row back into the
   * grid without putting the whole table into an error state.
   */
  function rollbackCellEdit(
    rowKey: number | string,
    column: string,
    oldValue: unknown,
    currentRow?: Readonly<Record<string, unknown>> | null,
  ): void {
    pages.value = pages.value.map((page) => {
      let changed = false;
      const rows = page.rows.map((row) => {
        if (row.rowKey !== rowKey) return row;
        changed = true;
        const authoritativeValue = currentRow
          && Object.prototype.hasOwnProperty.call(currentRow, column)
          ? currentRow[column]
          : oldValue;
        return {
          ...row,
          ...(currentRow ?? {}),
          rowKey,
          [column]: authoritativeValue,
        };
      });
      return changed ? { ...page, rows } : page;
    });
  }

  /**
   * Apply an inbound `table.rowsInserted` result. Appends the new row to the
   * last page's rows array in-place (mutating the existing page object to keep
   * reactivity); creates no new page.
   */
  function applyInsert(result: InsertRowResult): void {
    for (const page of pages.value) {
      const existing = (page.rows as Record<string, unknown>[]).find(
        (row) => row.rowKey === result.rowKey,
      );
      if (existing) {
        Object.assign(existing, result.row);
        adoptRevision(result.revision);
        return;
      }
    }
    const last = pages.value[pages.value.length - 1];
    if (last) {
      (last.rows as Record<string, unknown>[]).push(result.row);
    }
    adoptRevision(result.revision);
  }

  /**
   * Apply an inbound `table.rowsDeleted` result. Filters the deleted rowKeys
   * out of each page's rows IN-PLACE (clearing + repushing on the same array
   * reference) so Vue reactivity and Tabulator observe the change.
   */
  function applyDelete(result: DeleteRowsResult): void {
    const dead = new Set(result.deletedRowKeys);
    for (const page of pages.value) {
      const rows = page.rows as Record<string, unknown>[];
      const kept = rows.filter((r) => !dead.has(r.rowKey as number | string));
      rows.length = 0;
      rows.push(...kept);
    }
    adoptRevision(result.revision);
  }

  /**
   * Snapshot full row data (shallow-cloned dicts) for the given rowKeys. Used
   * by mutationService to cache undo state before a deleteRows request.
   */
  function snapshotRows(
    rowKeys: readonly (number | string)[],
  ): Record<string, unknown>[] {
    const want = new Set(rowKeys);
    const out: Record<string, unknown>[] = [];
    for (const page of pages.value) {
      for (const row of page.rows as Record<string, unknown>[]) {
        if (want.has(row.rowKey as number | string)) {
          out.push({ ...row });
        }
      }
    }
    return out;
  }

  /** Apply a committed relation value without routing it through scalar editing. */
  function applyRelationValue(
    rowKey: string | number,
    field: string,
    value: unknown,
  ): void {
    for (const page of pages.value) {
      const row = (page.rows as Record<string, unknown>[]).find((item) => item.rowKey === rowKey);
      if (row) row[field] = value;
    }
  }

  /**
   * Merge authoritative Lookup-query rows into the grid in server order.
   * Existing scalar values are retained only when the query projection omits
   * them; Lookup values are never derived from the visible page.
   */
  function applyLookupQueryResult(result: LookupQueryResult, options: { labelsOnly?: boolean } = {}): boolean {
    const currentPage = pages.value[0];
    const currentSchema = schema.value;
    if (!currentPage || !currentSchema) return false;
    const lookupDataRevision = result.snapshot?.dataRevision;
    const currentDataRevision = revision.value?.dataRevision;
    if (
      typeof lookupDataRevision === "number"
      && typeof currentDataRevision === "number"
      && lookupDataRevision < currentDataRevision
    ) {
      // A Lookup read can overlap an inline edit. Its request generation is
      // still current, but its QueryPort snapshot predates the committed
      // mutation. Ignore it so stale scalar columns cannot make the UI appear
      // to have reverted before undo/update confirmation actually arrives.
      return false;
    }
    const previous = new Map(allRows.value.map((row) => [String(row.rowKey), row]));
    if (options.labelsOnly) {
      const labelsByRow = new Map<string, Record<string, unknown>>();
      for (const row of result.rows) {
        const key = row.rowKey ?? row.id;
        if (typeof key !== "string" && typeof key !== "number") {
          error.value = LOOKUP_STABLE_KEY_ERROR;
          return false;
        }
        labelsByRow.set(String(key), row);
      }
      if (error.value === LOOKUP_STABLE_KEY_ERROR) error.value = null;
      // New row/page references notify the Grid's shallow watcher. Keep every
      // page boundary, cursor and business value, including optimistic edits.
      pages.value = pages.value.map(page => ({
        ...page,
        rows: page.rows.map((row) => {
          const wireRow = labelsByRow.get(String(row.rowKey));
          if (!wireRow) return row;
          const updated = { ...row };
          delete updated.__vibetableRelationLabels;
          if (wireRow.__vibetableRelationLabels !== undefined) {
            updated.__vibetableRelationLabels = wireRow.__vibetableRelationLabels;
          }
          return updated;
        }),
      }));
      return true;
    }
    const fieldNames = lookupFieldNames.value;
    const rows: Record<string, unknown>[] = [];
    for (const wireRow of result.rows) {
      // The sidecar Lookup executor returns PocketBase-native query rows whose
      // stable key is `id`; the desktop table gateway uses the renderer alias
      // `rowKey`. Normalize both at this projection boundary. Never replace a
      // healthy editable dataset with keyless rows: JSON serialization would
      // omit an undefined rowKey and the host would correctly reject the next
      // mutation as a malformed payload.
      const rowKey = wireRow.rowKey ?? wireRow.id;
      if (typeof rowKey !== "string" && typeof rowKey !== "number") {
        error.value = LOOKUP_STABLE_KEY_ERROR;
        return false;
      }
      const row: Record<string, unknown> = {
        ...(previous.get(String(rowKey)) ?? {}),
        rowKey,
      };
      // Display labels belong to this authoritative read; never retain labels
      // from an older target value or relation display-field definition.
      delete row.__vibetableRelationLabels;
      if (wireRow.__vibetableRelationLabels !== undefined) {
        row.__vibetableRelationLabels = wireRow.__vibetableRelationLabels;
      }
      for (const [wireField, value] of Object.entries(wireRow)) {
        if (wireField === "rowKey") continue;
        if (wireField === "__vibetableDigest") {
          // QueryPort recomputes this guard after formulas, Lookups, and other
          // authoritative projections. Retaining the pre-query digest makes
          // the next inline edit conflict with the very snapshot being shown.
          if (typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value)) {
            row.__vibetableDigest = value;
          } else {
            delete row.__vibetableDigest;
          }
          continue;
        }
        const field = fieldNames.get(wireField);
        if (field) row[field] = value;
      }
      rows.push(row);
    }
    const projected = {
      ...currentPage,
      rows,
      offset: result.offset,
      limit: result.limit,
      totalRows: result.totalRows,
      filteredRows: result.filteredRows,
    };
    // Lookup never supplies a continuation cursor. A complete view can
    // replace all windows, but a partial projection can only reorder the
    // current window's keys. Even an evicted window can have offset zero.
    if (result.offset === 0 && rows.length === result.filteredRows) {
      replaceWindows({ ...projected, nextCursor: null, hasMore: false });
    } else {
      if (pages.value.length > 1 || hasMoreWindows.value) {
        const keys = new Set(currentPage.rows.map(row => String(row.rowKey)));
        if (result.offset !== currentPage.offset || rows.length !== currentPage.rows.length
          || rows.some(row => !keys.delete(String(row.rowKey)))) return false;
      }
      pages.value = [projected, ...pages.value.slice(1)];
    }
    if (error.value === LOOKUP_STABLE_KEY_ERROR) error.value = null;
    rowCount.value = result.totalRows;
    lookupGroups.value = result.groups;
    return true;
  }

  return {
    loading,
    datasetReady,
    pages,
    schema,
    mutationJsonFields,
    lookupJsonFields,
    rowCount,
    error: computed(() => error.value ?? queryError.value),
    editSchema,
    revision,
    schemaRevision,
    loadGeneration,
    pageGeneration,
    lookupGroups,
    viewGroups,
    hasMoreViewGroups,
    nextCursor,
    hasMoreWindows,
    windowLoading,
    earlierRows,
    allRows,
    beginLoad,
    appendPage,
    setDatasetReady,
    beginNextWindow,
    appendWindow,
    cancelNextWindow,
    beginCursorReopen,
    setError,
    reset,
    setEditSchema,
    applyCellEdit,
    rollbackCellEdit,
    applyInsert,
    applyDelete,
    snapshotRows,
    applyRelationValue,
    applyLookupQueryResult,
  };
});
