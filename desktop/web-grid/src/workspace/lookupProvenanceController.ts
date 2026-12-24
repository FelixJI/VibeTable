import { nextTick, reactive, readonly, watch } from "vue";

import type {
  ColumnSchema,
  LookupSourcePageIntent,
  LookupValueProvenance,
  RelationTargetRef,
} from "@/contracts";

interface NavigationGridRow {
  getIndex(): string | number;
  scrollTo(position: "center", ifVisible: boolean): Promise<void>;
}

interface NavigationGrid {
  getRows(): NavigationGridRow[];
}

export interface LookupProvenanceState {
  readonly show: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly items: readonly LookupValueProvenance[];
  readonly total: number;
  readonly totalKnown: boolean;
  readonly hasMore: boolean;
}

interface LookupNavigationTarget {
  readonly source: LookupValueProvenance;
  readonly open: "locate" | "content" | "attachment" | "documentReference";
  readonly fieldId: string | null;
}

export type LookupProvenanceIntent =
  | { readonly type: "scope.retire" }
  | { readonly type: "reference.retire" }
  | { readonly type: "sources.open"; readonly page: LookupSourcePageIntent }
  | { readonly type: "sources.close" }
  | { readonly type: "sources.loadMore" }
  | { readonly type: "source.navigate"; readonly source: LookupValueProvenance }
  | { readonly type: "source.openTarget"; readonly target: RelationTargetRef }
  | { readonly type: "source.locate"; readonly target: LookupNavigationTarget };

export interface LookupProvenanceController {
  readonly state: LookupProvenanceState;
  isLocatingRecord(): boolean;
  dispatch(intent: LookupProvenanceIntent): Promise<void>;
}

export interface LookupProvenanceDependencies {
  readonly readPage: (request: {
    readonly fieldRef: string;
    readonly sourceRecordId: string;
    readonly offset: number;
    readonly limit: number;
  }) => Promise<{
    readonly provenance: readonly LookupValueProvenance[];
    readonly provenanceTotal: number;
    readonly provenanceTotalKnown: boolean;
    readonly provenanceHasMore: boolean;
  }>;
  readonly selectTable: (collection: string) => void;
  readonly navigateTables: () => void;
  readonly queryRecord: (collection: string, primaryKey: string, itemId: string) => void;
  readonly exactQuery?: {
    readonly begin: (itemId: string) => void;
    readonly active: (collection: string) => boolean;
    readonly ready: () => boolean;
    readonly run: (primaryKey: string, itemId: string, isCurrent: () => boolean,
      mode: "reference" | "record") => Promise<"applied" | "failed" | "retired">;
    readonly reportFailure: (reason: "failed" | "missing") => void;
  };
  readonly getCurrentTable: () => string | null;
  readonly getSchemaContext: () => {
    readonly collection: string | null;
    readonly primaryKey: string | null;
    readonly failedCollection?: string | null;
  };
  readonly getRows: () => readonly Readonly<Record<string, unknown>>[];
  readonly getGrid: () => unknown;
  readonly getColumns: () => readonly ColumnSchema[];
  readonly markLocated?: (rowKey: string | number) => void;
  readonly openContent: (rowKey: string | number) => void;
  readonly openAttachment: (rowKey: string | number, column: ColumnSchema) => void;
  readonly reportLocated: (source: LookupValueProvenance) => void;
  readonly reportFiltered: (source: LookupValueProvenance) => void;
  readonly errorMessage: (error: unknown) => string | null;
}

export function createLookupProvenanceController(
  dependencies: LookupProvenanceDependencies,
): LookupProvenanceController {
  const state = reactive({
    show: false,
    loading: false,
    error: null as string | null,
    fieldRef: "",
    sourceRecordId: "",
    items: [] as LookupValueProvenance[],
    total: 0,
    totalKnown: true,
    hasMore: false,
  });
  let sourceEpoch = 0;
  let navigation: (LookupNavigationTarget & {
    rowsAtQuery: readonly Readonly<Record<string, unknown>>[] | null;
    readonly exact: boolean;
    readonly waitForView: boolean;
    awaitingQuery: boolean;
    locating: boolean;
  }) | null = null;

  function closeSources(): void {
    sourceEpoch += 1;
    state.show = false;
    state.loading = false;
  }

  function retireScope(): void {
    sourceEpoch += 1;
    navigation = null;
    Object.assign(state, {
      show: false,
      loading: false,
      error: null,
      fieldRef: "",
      sourceRecordId: "",
      items: [],
      total: 0,
      totalKnown: true,
      hasMore: false,
    });
  }

  async function loadMoreSources(): Promise<void> {
    if (state.loading || !state.hasMore) return;
    const epoch = sourceEpoch;
    state.loading = true;
    state.error = null;
    try {
      const page = await dependencies.readPage({
        fieldRef: state.fieldRef,
        sourceRecordId: state.sourceRecordId,
        offset: state.items.length,
        limit: 100,
      });
      if (epoch !== sourceEpoch || !state.show) return;
      state.items.push(...page.provenance);
      state.total = page.provenanceTotal;
      state.totalKnown = page.provenanceTotalKnown;
      state.hasMore = page.provenanceHasMore;
    } catch (error) {
      if (epoch === sourceEpoch && state.show) state.error = dependencies.errorMessage(error);
    } finally {
      if (epoch === sourceEpoch) state.loading = false;
    }
  }

  function locate(target: LookupNavigationTarget): void {
    // A self-relation from a located row replaces the temporary query too.
    const open = target.open === "locate" && dependencies.exactQuery?.active(target.source.collection)
      ? "documentReference" : target.open;
    const sameTable = dependencies.getCurrentTable() === target.source.collection;
    // Explicit destinations need a visible grid even if the target defaults to a gallery.
    // Same-table navigation must also retire the previous page's selection.
    const exact = !!dependencies.exactQuery && (open !== "locate" || sameTable);
    const waitForView = !sameTable || open === "documentReference";
    navigation = { ...target, open, exact, waitForView, rowsAtQuery: null, awaitingQuery: false, locating: false };
    if (exact) dependencies.exactQuery?.begin(target.source.itemId);
    if (!sameTable) {
      dependencies.selectTable(target.source.collection);
    }
    dependencies.navigateTables();
    // Returning from Files to the current table may not change either watcher source.
    requestNavigationQuery();
    void locateRenderedRow();
  }

  function requestNavigationQuery(): void {
    const target = navigation;
    const collection = dependencies.getCurrentTable();
    const schema = dependencies.getSchemaContext();
    if (!target || collection !== target.source.collection) return;
    if (target.rowsAtQuery) return;
    const exactQuery = target.exact ? dependencies.exactQuery : undefined;
    const mode = target.open === "documentReference" ? "reference" : "record";
    if (exactQuery && (schema.failedCollection === collection
      || (schema.collection === collection && !schema.primaryKey))) {
      navigation = null;
      if (mode === "reference") exactQuery.reportFailure("failed");
      else dependencies.reportFiltered(target.source);
      return;
    }
    if (schema.collection !== collection || !schema.primaryKey) return;
    if (!exactQuery) {
      target.rowsAtQuery = dependencies.getRows();
      dependencies.queryRecord(target.source.collection, schema.primaryKey, target.source.itemId);
      return;
    }
    if (target.waitForView && !exactQuery.ready()) return;
    target.rowsAtQuery = dependencies.getRows();
    target.awaitingQuery = true;
    const isCurrent = () => navigation === target && dependencies.getCurrentTable() === collection;
    void exactQuery.run(schema.primaryKey, target.source.itemId, isCurrent, mode).then(result => {
      if (!isCurrent()) return;
      target.awaitingQuery = false;
      if (result === "applied" && dependencies.getRows().some(row => String(row.rowKey) === target.source.itemId)) {
        void locateRenderedRow();
      } else {
        navigation = null;
        if (result === "retired") return;
        if (mode === "reference") exactQuery.reportFailure(result === "applied" ? "missing" : "failed");
        else dependencies.reportFiltered(target.source);
      }
    });
  }

  watch(dependencies.getCurrentTable, (_collection, previous) => {
    // Leaving the destination also retires a lookup still waiting for its schema.
    // Selecting the destination as part of locate() must keep the new lookup alive.
    if (navigation?.source.collection === previous) navigation = null;
  }, { flush: "sync" });

  watch([dependencies.getCurrentTable, dependencies.getSchemaContext, dependencies.exactQuery?.ready ?? (() => true)], () => {
    requestNavigationQuery();
    void locateRenderedRow();
  });

  async function locateRenderedRow(): Promise<void> {
    const target = navigation;
    if (!target?.rowsAtQuery || target.awaitingQuery || target.locating) return;
    const isCurrent = () => navigation === target && dependencies.getCurrentTable() === target.source.collection;
    if (!isCurrent()) return;
    const rows = dependencies.getRows();
    if (rows === target.rowsAtQuery) return;
    // Wait for the view to acknowledge this projection, not just for the store to publish it.
    await nextTick();
    if (!isCurrent() || target.locating) return;
    const projection = dependencies.getRows();
    const rowKey = projection.find(row => String(row.rowKey) === target.source.itemId)?.rowKey;
    if (typeof rowKey !== "string" && typeof rowKey !== "number") {
      // The correlated result already contained the record. A replacement
      // projection can remove it during scrolling; never keep blocking input.
      if (target.exact) {
        navigation = null;
        if (target.open === "documentReference") dependencies.exactQuery?.reportFailure("missing");
        else dependencies.reportFiltered(target.source);
      }
      return;
    }
    const grid = dependencies.getGrid() as NavigationGrid | null;
    if (!grid) return;
    const projectionIsCurrent = () => dependencies.getRows() === projection && dependencies.getGrid() === grid;
    let waitForReplacement = false;
    target.locating = true;
    try {
      const row = grid.getRows().find(candidate => String(candidate.getIndex()) === String(rowKey));
      if (!row) throw new Error("lookup source row is no longer rendered");
      await row.scrollTo("center", true);
      if (!isCurrent()) return;
      if (!projectionIsCurrent()) {
        waitForReplacement = true;
        return;
      }
      dependencies.markLocated?.(rowKey);
      if (target.open === "content") {
        dependencies.openContent(rowKey);
      } else if (target.open === "attachment") {
        const column = dependencies.getColumns().find(item => item.fieldId === target.fieldId);
        if (column) dependencies.openAttachment(rowKey, column);
      }
      dependencies.reportLocated(target.source);
    } catch {
      if (isCurrent()) {
        waitForReplacement = !projectionIsCurrent();
        if (!waitForReplacement) dependencies.reportFiltered(target.source);
      }
    } finally {
      if (navigation === target) {
        if (waitForReplacement) {
          target.locating = false;
          void locateRenderedRow();
        } else navigation = null;
      }
    }
  }

  watch([dependencies.getRows, dependencies.getGrid], () => { void locateRenderedRow(); });

  async function dispatch(intent: LookupProvenanceIntent): Promise<void> {
    switch (intent.type) {
      case "scope.retire":
        retireScope();
        return;
      case "reference.retire":
        if (navigation?.exact) navigation = null;
        return;
      case "sources.open":
        sourceEpoch += 1;
        Object.assign(state, {
          show: true,
          loading: false,
          error: null,
          fieldRef: intent.page.fieldRef,
          sourceRecordId: intent.page.sourceRecordId,
          items: [...intent.page.cell.provenance],
          total: intent.page.cell.provenanceTotal,
          totalKnown: intent.page.cell.provenanceTotalKnown,
          hasMore: intent.page.cell.provenanceHasMore,
        });
        return;
      case "sources.close":
        closeSources();
        return;
      case "sources.loadMore":
        await loadMoreSources();
        return;
      case "source.navigate":
        locate({ source: intent.source, open: "locate", fieldId: null });
        return;
      case "source.openTarget":
        locate({
          source: {
            collection: intent.target.collection,
            collectionLabel: intent.target.collection,
            itemId: intent.target.itemId,
            recordLabel: intent.target.label,
            fieldId: "",
            fieldLabel: "",
            value: null,
          },
          open: "locate",
          fieldId: null,
        });
        return;
      case "source.locate":
        locate(intent.target);
    }
  }

  return {
    state: readonly(state),
    isLocatingRecord: () => navigation?.exact ?? false,
    dispatch,
  };
}
