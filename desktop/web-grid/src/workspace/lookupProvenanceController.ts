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

interface RecordRefresh {
  readonly open: "refresh";
  readonly source: Pick<LookupValueProvenance, "collection" | "itemId">;
}

export type LookupProvenanceIntent =
  | { readonly type: "scope.retire" }
  | { readonly type: "reference.retire" }
  | { readonly type: "reference.refresh"; readonly source: RecordRefresh["source"] }
  | { readonly type: "sources.open"; readonly page: LookupSourcePageIntent }
  | { readonly type: "sources.close" }
  | { readonly type: "sources.loadMore" }
  | { readonly type: "source.navigate"; readonly source: LookupValueProvenance }
  | { readonly type: "source.openTarget"; readonly target: RelationTargetRef }
  | { readonly type: "source.locate"; readonly target: LookupNavigationTarget };

export interface LookupProvenanceController {
  readonly state: LookupProvenanceState;
  isLocatingRecord(): boolean;
  isWaitingForRecordQuery(): boolean;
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
  readonly exactQuery: {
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
  let navigation: ((LookupNavigationTarget | RecordRefresh) & {
    phase: "waiting" | "reading" | "rendering" | "scrolling";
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
    const open = target.open === "locate" && dependencies.exactQuery.active(target.source.collection)
      ? "documentReference" : target.open;
    // Selecting a table synchronously retires the previous table's temporary page.
    // Install the new target afterwards so that cleanup cannot cancel its read.
    navigation = null;
    if (dependencies.getCurrentTable() !== target.source.collection) {
      dependencies.selectTable(target.source.collection);
    }
    dependencies.navigateTables();
    dependencies.exactQuery.begin(target.source.itemId);
    navigation = { ...target, open, phase: "waiting" };
    // Returning from Files to the current table may not change either watcher source.
    requestNavigationQuery();
    void locateRenderedRow();
  }

  function requestNavigationQuery(): void {
    const target = navigation;
    const collection = dependencies.getCurrentTable();
    const schema = dependencies.getSchemaContext();
    if (!target || collection !== target.source.collection) return;
    if (target.phase !== "waiting") return;
    const { exactQuery } = dependencies;
    const mode = target.open === "documentReference" || target.open === "refresh" ? "reference" : "record";
    if (schema.failedCollection === collection || (schema.collection === collection && !schema.primaryKey)) {
      navigation = null;
      exactQuery.reportFailure("failed");
      return;
    }
    if (schema.collection !== collection || !schema.primaryKey || !exactQuery.ready()) return;
    target.phase = "reading";
    const isCurrent = () => navigation === target && dependencies.getCurrentTable() === collection;
    void exactQuery.run(schema.primaryKey, target.source.itemId, isCurrent, mode).then(result => {
      if (!isCurrent()) return;
      if (result === "applied" && dependencies.getRows().some(row => String(row.rowKey) === target.source.itemId)) {
        if (target.open === "refresh") {
          navigation = null;
          return;
        }
        target.phase = "rendering";
        void locateRenderedRow();
      } else {
        navigation = null;
        if (result === "retired") return;
        exactQuery.reportFailure(result === "applied" ? "missing" : "failed");
      }
    });
  }

  watch(dependencies.getCurrentTable, (_collection, previous) => {
    // Leaving the destination also retires a lookup still waiting for its schema.
    // Selecting the destination as part of locate() must keep the new lookup alive.
    if (navigation?.source.collection === previous) navigation = null;
  }, { flush: "sync" });

  watch([dependencies.getCurrentTable, dependencies.getSchemaContext, dependencies.exactQuery.ready], () => {
    requestNavigationQuery();
    void locateRenderedRow();
  });

  async function locateRenderedRow(): Promise<void> {
    const target = navigation;
    if (target?.phase !== "rendering" || target.open === "refresh") return;
    const isCurrent = () => navigation === target && dependencies.getCurrentTable() === target.source.collection;
    if (!isCurrent()) return;
    // Wait for the view to acknowledge this projection, not just for the store to publish it.
    await nextTick();
    if (!isCurrent() || target.phase !== "rendering") return;
    const projection = dependencies.getRows();
    const rowKey = projection.find(row => String(row.rowKey) === target.source.itemId)?.rowKey;
    if (typeof rowKey !== "string" && typeof rowKey !== "number") {
      // The correlated result already contained the record. A replacement
      // projection can remove it during scrolling; never keep blocking input.
      navigation = null;
      dependencies.exactQuery.reportFailure("missing");
      return;
    }
    const grid = dependencies.getGrid() as NavigationGrid | null;
    if (!grid) return;
    const projectionIsCurrent = () => dependencies.getRows() === projection && dependencies.getGrid() === grid;
    let waitForReplacement = false;
    target.phase = "scrolling";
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
          target.phase = "rendering";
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
        navigation = null;
        return;
      case "reference.refresh":
        // Replace an in-flight read or scroll without losing the user's original
        // open action. Once delivered, refresh only the data, never the selection.
        navigation = navigation
          ? { ...navigation, phase: "waiting" }
          : { source: intent.source, open: "refresh", phase: "waiting" };
        requestNavigationQuery();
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
    isLocatingRecord: () => navigation !== null && navigation.open !== "refresh",
    isWaitingForRecordQuery: () => navigation?.phase === "waiting" && navigation.open !== "refresh",
    dispatch,
  };
}
