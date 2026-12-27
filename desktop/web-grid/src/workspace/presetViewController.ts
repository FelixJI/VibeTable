import { computed, nextTick, onScopeDispose, ref, watch, type ComputedRef, type Ref } from "vue";

import type {
  FilterExpression,
  GridState,
  GroupCondition,
  PresetEntry,
  PresetView,
  SortCondition,
  SummaryCondition,
  TableQuery,
} from "@/contracts";
import {
  applyDataSourceView,
  captureDataSourceView,
  type DataSourceViewGridSource,
} from "@/grid/dataSourceViewState";
import { isRowIdFieldName, reconcileState } from "@/grid/gridState";
import { createGridPresentationPersistence, type GridPresentationService } from "@/services/gridPresentationService";
import type { usePresetVersionService } from "@/services/presetVersionService";
import type { usePresetVersionStore } from "@/stores/presetVersionStore";
import type { useTableStore } from "@/stores/tableStore";
import type { useUiStore } from "@/stores/uiStore";
import { cloneFilterExpressions, defaultVisibleFields, type useViewQueryStore } from "@/stores/viewQueryStore";
import type { useWorkspaceStore } from "@/stores/workspaceStore";

type PresetStore = ReturnType<typeof usePresetVersionStore>;
type ViewQueryStore = ReturnType<typeof useViewQueryStore>;
type TableStore = ReturnType<typeof useTableStore>;
type UiStore = ReturnType<typeof useUiStore>;
type WorkspaceStore = ReturnType<typeof useWorkspaceStore>;
type PresetService = ReturnType<typeof usePresetVersionService>;

interface PersistOutcome {
  readonly saved: PresetEntry | null;
  readonly failure?: unknown;
}

type PresetStorePort = Pick<PresetStore,
  | "presets" | "activePresetId" | "loading" | "dirty" | "editGeneration" | "error"
  | "begin" | "receivePresets" | "activatePreset" | "upsertPreset"
  | "fail" | "markSaved" | "markDirty" | "clearPresets" | "removePreset">;
type ViewQueryPort = Pick<ViewQueryStore,
  | "filters" | "sorts" | "groups" | "summaries" | "collapsedGroupKeys"
  | "search" | "visibleFields" | "toQuery" | "replace" | "reset"
  | "updateRuntime" | "updateDefinition" | "toggleGroup">;
type TablePort = Pick<TableStore, "allRows" | "schema" | "viewGroups" | "loading" | "error" | "pages" | "revision">;
type UiPort = Pick<UiStore, "density" | "setDensity">;
type WorkspacePort = Pick<WorkspaceStore, "currentTable">;
export type PresetServicePort = Pick<PresetService,
  "listPresets" | "savePreset" | "deletePreset">;

export interface PresetViewDefinition {
  readonly sorts?: readonly SortCondition[];
  readonly filters: readonly FilterExpression[];
  readonly groups: readonly GroupCondition[];
  readonly summaries: readonly SummaryCondition[];
  readonly visibleFields: readonly string[];
}

export interface CreatePresetViewRequest {
  readonly name: string;
  readonly kind: "table" | "calendar" | "timeline" | "kanban" | "gallery";
  readonly dateField: string | null;
  readonly endDateField: string | null;
  readonly titleField: string | null;
  readonly groupField: string | null;
  readonly coverField: string | null;
}

export type PresetViewIntent =
  | { readonly type: "presentation.changed" }
  | { readonly type: "presentation.reload" }
  | { readonly type: "keyword.changed"; readonly keyword: string }
  | { readonly type: "density.changed"; readonly density: "compact" | "comfortable" }
  | { readonly type: "column.frozen"; readonly field: string; readonly frozen: boolean }
  | {
    readonly type: "runtime.changed";
    readonly query: {
      readonly headerFilters: readonly FilterExpression[];
      readonly sorts: readonly SortCondition[];
      readonly groups: readonly GroupCondition[];
    };
  }
  | { readonly type: "definition.changed"; readonly definition: PresetViewDefinition }
  | { readonly type: "groups.loadMore" }
  | { readonly type: "group.toggle"; readonly key: string }
  | { readonly type: "view.create"; readonly request: CreatePresetViewRequest }
  | { readonly type: "view.switch"; readonly view: PresetEntry }
  | { readonly type: "view.reset" }
  | { readonly type: "view.save"; readonly view: PresetEntry }
  | { readonly type: "view.duplicate"; readonly view: PresetEntry; readonly name: string }
  | { readonly type: "view.rename"; readonly view: PresetEntry; readonly name: string }
  | { readonly type: "view.delete"; readonly view: PresetEntry }
  | { readonly type: "view.setDefault"; readonly view: PresetEntry }
  | { readonly type: "view.reload" };

interface FieldOption {
  readonly label: string;
  readonly value: string;
}

export interface PresetViewController {
  readonly presentationError: Readonly<Ref<string>>;
  readonly presentationLoading: ComputedRef<boolean>;
  readonly resultReturnPending: ComputedRef<boolean>;
  readonly presentationQueryReady: Readonly<Ref<boolean>>;
  readonly canLocateRecord: ComputedRef<boolean>;
  readonly frozenFields: ComputedRef<readonly string[]>;
  restoreGrid(): Promise<void>;
  restoreQuery(
    collection: string, query: TableQuery, beforeReplace?: () => void, presetId?: string | null,
    enterTable?: () => boolean,
  ): Promise<void>;
  flush(): Promise<void>;
  readonly activeView: ComputedRef<PresetView | null>;
  readonly activeKind: ComputedRef<NonNullable<PresetView["kind"]>>;
  readonly projectedRows: ComputedRef<readonly Readonly<Record<string, unknown>>[]>;
  readonly dateFields: ComputedRef<readonly FieldOption[]>;
  readonly titleFields: ComputedRef<readonly FieldOption[]>;
  readonly groupFields: ComputedRef<readonly FieldOption[]>;
  readonly coverFields: ComputedRef<readonly FieldOption[]>;
  dispatch(intent: PresetViewIntent): Promise<PresetEntry | null | void>;
}

export interface PresetViewDependencies {
  readonly presentation?: {
    readonly service: GridPresentationService;
    readonly identity: Readonly<Ref<string | null>>;
  };
  readonly workspace: WorkspacePort;
  readonly table: TablePort;
  readonly ui: UiPort;
  readonly presets: PresetStorePort;
  readonly query: ViewQueryPort;
  readonly service: PresetServicePort;
  readonly grid: DataSourceViewGridSource;
  readonly executeQuery: (table: string, query: TableQuery) => void;
  readonly refreshLookups: () => void;
  readonly reportError: (error: unknown) => void;
  /** Localized "default change incomplete" notice; `cause` keeps the original failure for diagnostics. */
  readonly defaultChangeIncompleteError: (cause: unknown) => Error;
}

export function createPresetViewController(
  dependencies: PresetViewDependencies,
): PresetViewController {
  type ViewOptions = { requested?: boolean; saveResult?: boolean };
  const pendingView = ref<{ view: PresetView; saveResult: boolean } | null>(null);
  const presentedView = ref<PresetView | null>(null);
  const presentationError = ref("");
  const presentationQueryReady = ref(false);
  let pendingRestore: ({ view: PresetView; local: GridState | null } & ViewOptions) | null = null;
  let initializing = true;
  let openingQuery: { query: TableQuery; presetId?: string | null } | null = null;
  let forcedRemote = false;
  let legacyCozy = false;
  // 已知当前表字段集：schema 增量时区分新字段（默认可见，行 ID 除外）与
  // 既有字段（保持用户显式隐藏）。在 restoreLoaded/applyView/schema watcher
  // 同步；切表时随 currentTable watcher 清空。
  let trackedSchemaFields = new Set<string>();
  const memoryDefaults = new Map<string, PresetView>();
  let loadGeneration = 0;
  let applying = false;
  const persistence = dependencies.presentation ? createGridPresentationPersistence(
    dependencies.presentation.service,
    () => dependencies.presentation!.identity.value,
    error => { presentationError.value = error.message; },
  ) : null;
  const frozenFields = computed(() => (presentedView.value?.columns ?? [])
    .filter(column => column.frozen).map(column => column.name));
  const pendingSwitches = ref(0);
  const resultReturnPending = computed(() => !!dependencies.workspace.currentTable
    && (dependencies.presets.loading || pendingSwitches.value > 0));
  const presentationLoading = computed(() => !!dependencies.workspace.currentTable
    && (dependencies.presets.loading || !presentedView.value || !!pendingView.value || !presentationQueryReady.value));
  // A failed local layout still falls back to a preset query. Only a failed
  // preset load itself leaves us without an initial query to wait for.
  const canLocateRecord = computed(() => !dependencies.presets.loading && (
    dependencies.presets.error !== null || (presentationQueryReady.value && (!pendingView.value || !!presentationError.value))
  ));
  onScopeDispose(() => { loadGeneration++; persistence?.retire(); });

  const activeView = computed(() => dependencies.presets.presets
    .find(item => item.id === dependencies.presets.activePresetId)?.view ?? null);
  const activeKind = computed(() => activeView.value?.kind ?? "table");
  const projectedRows = computed(() => dependencies.table.allRows);
  const dateFields = computed(() => (dependencies.table.schema ?? [])
    .filter(column => column.dataType === "date" || column.dataType === "datetime")
    .map(column => ({ label: column.title, value: column.name })));
  const titleFields = computed(() => (dependencies.table.schema ?? [])
    .filter(column => column.dataType === "text")
    .map(column => ({ label: column.title, value: column.name })));
  const groupFields = computed(() => (dependencies.table.schema ?? [])
    .filter(column => (
      column.kind !== "attachment"
      && column.kind !== "relation"
      && column.kind !== "lookup"
      && (column.dataType === "text" || column.dataType === "integer" || column.dataType === "boolean")
    ))
    .map(column => ({ label: column.title, value: column.name })));
  const coverFields = computed(() => (dependencies.table.schema ?? [])
    .filter(column => column.kind === "attachment" || column.dataType === "text")
    .map(column => ({ label: column.title, value: column.name })));

  function captureTable(isDefault = false): PresetView {
    const captured = captureDataSourceView(
      dependencies.grid.current.value,
      { isDefault, density: legacyCozy && dependencies.ui.density === "comfortable" ? "cozy" : dependencies.ui.density },
    );
    return {
      ...captured,
      columns: captured.columns?.map(column => ({
        ...column,
        visible: dependencies.query.visibleFields.includes(column.name),
      })),
      filters: cloneFilterExpressions(dependencies.query.filters),
      sorts: [...dependencies.query.sorts],
      groups: [...dependencies.query.groups],
      summaries: [...dependencies.query.summaries],
      collapsedGroupKeys: [...dependencies.query.collapsedGroupKeys],
      search: dependencies.query.search,
      visibleFields: [...dependencies.query.visibleFields],
    };
  }

  function captureCurrent(isDefault = false): PresetView {
    const base = activeView.value && activeKind.value !== "table"
      ? activeView.value
      : captureTable(isDefault);
    let columns = base.columns;
    const schemaFields = (dependencies.table.schema ?? []).map(column => column.name);
    if (columns?.length) {
      // 与 captureTable 同一做法按当前选择同步列可见性，并补齐当前 schema
      // 缺失的列：新字段被显式隐藏后不得因缺席而永远被当作新增默认显示。
      const known = new Set(columns.map(column => column.name));
      const nextOrder = columns.length;
      const missing = schemaFields
        .filter(name => !known.has(name))
        .map((name, index) => ({
          name, order: nextOrder + index,
          visible: dependencies.query.visibleFields.includes(name),
          frozen: false, width: null,
        }));
      columns = [...columns, ...missing].map(column => ({
        ...column,
        visible: dependencies.query.visibleFields.includes(column.name),
      }));
    } else if (schemaFields.length) {
      // 原布局为空的合法视图在 schema 已知时物化完整列（按当前选择写
      // visible），避免本地持久空 columns 后重载把全部字段当作新增全显。
      columns = schemaFields.map((name, order) => ({
        name, order,
        visible: dependencies.query.visibleFields.includes(name),
        frozen: false, width: null,
      }));
    }
    return {
      ...base,
      columns,
      filters: cloneFilterExpressions(dependencies.query.filters),
      sorts: [...dependencies.query.sorts],
      groups: [...dependencies.query.groups],
      summaries: [...dependencies.query.summaries],
      collapsedGroupKeys: [...dependencies.query.collapsedGroupKeys],
      search: dependencies.query.search,
      visibleFields: [...dependencies.query.visibleFields],
      isDefault,
    };
  }

  function savePresentation(): void {
    // pendingRestore 暂存期间不得把旧 grid/query 捕获成待应用视图的布局。
    if (initializing || applying || pendingView.value || pendingRestore
      || !dependencies.workspace.currentTable
      || !dependencies.grid.current.value
      || dependencies.grid.current.value.initialized === false) return;
    const view = captureCurrent();
    presentedView.value = view;
    const active = dependencies.presets.presets.find(item => item.id === dependencies.presets.activePresetId);
    persistence?.save({
      columns: view.columns ?? [], sorts: view.sorts,
      filters: cloneFilterExpressions(view.filters), keyword: view.search || null,
      density: legacyCozy && dependencies.ui.density === "comfortable" ? "cozy" : dependencies.ui.density,
      forcedRemote,
      presetId: active?.id ?? null, presetRevision: active?.revision ?? null,
    });
  }

  async function restoreGrid(): Promise<void> {
    const grid = dependencies.grid.current.value;
    const pending = pendingView.value;
    const view = pending?.view ?? presentedView.value;
    if (!grid || grid.initialized === false || !view || initializing) return;
    const generation = loadGeneration;
    applying = true;
    try {
      await applyDataSourceView(grid, view, dependencies.table.schema ?? []);
      await nextTick();
      if (generation !== loadGeneration || pending !== pendingView.value || grid !== dependencies.grid.current.value) return;
      pendingView.value = null;
    } catch (error) {
      if (generation === loadGeneration) presentationError.value = error instanceof Error ? error.message : String(error);
    } finally { if (generation === loadGeneration) applying = false; }
    // A temporary search was already persisted. Replace it only after this
    // grid owns the restored layout, even if columns or the grid arrived late.
    if (generation === loadGeneration && pending?.saveResult) savePresentation();
  }

  // Return to the authored conditions and ordering, without replaying pagination.
  function queryFields(query: TableQuery) {
    return {
      search: query.keyword ?? "", filters: query.filters ?? [], sorts: query.sorts ?? [],
      groups: query.groups ?? [], summaries: query.summaries ?? [],
    };
  }

  function needsFreshWindow(query: TableQuery): boolean {
    const { pages, revision, schema } = dependencies.table;
    // Local receipts replace cells and advance revision without recomputing
    // membership, ordering or totals for the original query window.
    const accepted = pages[0]?.querySnapshot ?? pages[0]?.revision;
    if (accepted && revision && (accepted.dataRevision !== revision.dataRevision
      || accepted.schemaRevision !== revision.schemaRevision)) return true;

    // Target edits do not advance the source revision. Only a path through
    // the relation needs a target read, not a predicate on its stored ID.
    function dependsOnTarget(filter: FilterExpression): boolean {
      if ("filters" in filter) return filter.filters.some(dependsOnTarget);
      const dot = filter.field.indexOf(".");
      if (dot < 1) return false;
      const root = filter.field.slice(0, dot);
      return schema?.find(column => column.name === root)?.kind === "relation";
    }
    return query.filters?.some(dependsOnTarget) ?? false;
  }

  function completeView(): PresetView {
    const fields = (dependencies.table.schema ?? []).map(column => column.name);
    const visible = defaultVisibleFields(fields);
    return {
      kind: "table", layout: "table", filters: [], sorts: [], search: "",
      groups: [], summaries: [], visibleFields: visible,
      columns: fields.map((name, order) => ({ name, order, visible: visible.includes(name), frozen: false, width: null })),
    };
  }

  function returnView(presetId: string | null): PresetView {
    // A deleted source cannot lend its conditions to a different default.
    const target = dependencies.presets.presets.find(item => item.id === presetId);
    dependencies.presets.activatePreset(target?.id ?? null);
    return target?.view ?? completeView();
  }

  async function restoreQuery(
    collection: string, query: TableQuery, beforeReplace?: () => void, presetId?: string | null,
    enterTable?: () => boolean,
  ): Promise<void> {
    const switchingTable = collection !== dependencies.workspace.currentTable;
    if ((switchingTable && !enterTable) || (!initializing && resultReturnPending.value)) return;
    const fields = queryFields(query);
    const switchingPreset = presetId !== undefined && presetId !== dependencies.presets.activePresetId;
    const sameQuery = JSON.stringify(fields) === JSON.stringify(queryFields(dependencies.query.toQuery()));
    // A table switch retires the current preset. Save its own draft before
    // switching tables, changing views or replacing the temporary search.
    if (dependencies.presets.dirty && (switchingTable || switchingPreset || !sameQuery)) {
      const generation = loadGeneration;
      if (!(await saveBeforeLeaving()) || generation !== loadGeneration || dependencies.presets.dirty) return;
    }
    if (enterTable && !enterTable()) return;
    if (collection !== dependencies.workspace.currentTable) return;
    if (initializing) {
      beforeReplace?.();
      openingQuery = { query, presetId };
      return;
    }
    if (switchingPreset) {
      beforeReplace?.();
      await applyView({ ...returnView(presetId), ...fields }, { saveResult: true });
      return;
    }
    if (sameQuery) {
      // Keep the ordinary window and its scroll position when it is current.
      if (needsFreshWindow(query)) {
        beforeReplace?.();
        requestAuthoritative();
      }
      return;
    }
    beforeReplace?.();
    await applyView({ ...captureCurrent(), ...fields }, { saveResult: true });
  }

  async function restoreLoaded(): Promise<void> {
    const schema = dependencies.table.schema;
    if (!schema || !pendingRestore) return;
    trackedSchemaFields = new Set(schema.map(column => column.name));
    const { view: baseline, local, ...options } = pendingRestore;
    pendingRestore = null;
    const state = local ? reconcileState(local, schema) : null;
    const view: PresetView = state ? {
      ...baseline, columns: state.columns,
      filters: cloneFilterExpressions(state.filters), sorts: [...state.sorts],
      search: state.keyword ?? "", density: state.density,
      visibleFields: [...state.columns.filter(column => column.visible !== false).map(column => column.name), ...defaultVisibleFields(state.newlyAdded)],
    } : baseline;
    const returning = openingQuery;
    if (returning) {
      const base = returning.presetId !== undefined && returning.presetId !== dependencies.presets.activePresetId
        ? returnView(returning.presetId) : view;
      await applyView({ ...base, ...queryFields(returning.query) }, { saveResult: true });
    } else await applyView(view, options);
  }

  function requestAuthoritative(groupOffset = 0): void {
    const table = dependencies.workspace.currentTable;
    if (!table) return;
    dependencies.executeQuery(table, dependencies.query.toQuery(groupOffset));
    dependencies.refreshLookups();
    presentationQueryReady.value = true;
  }

  async function applyView(view: PresetView, { requested = false, saveResult = false }: ViewOptions = {}): Promise<void> {
    const collection = dependencies.workspace.currentTable;
    if (!collection) return;
    // Applying a view consumes the opening intent. An explicit reset after a
    // failed read must also supersede it before a later retry can run.
    openingQuery = null;
    initializing = false;
    // 带列布局的视图可能与当前 schema 脱节：用同一 reconcileState 语义
    // 对照，已知列保持原可见性、新增列默认可见、已删列剪退；对当前
    // schema 捕获的视图幂等。无列布局保持既有 visibleFields 语义。
    const schema = dependencies.table.schema;
    // beginLoad 期间完整视图也没有列布局；此时应用并保存会把保留网格
    // 按空 visibleFields 捕获为全隐藏。所有视图等待 schema 后再应用。
    if (!schema) {
      const restart = !!presentedView.value && (dependencies.table.loading || !!dependencies.table.error);
      pendingRestore = { view, local: null, requested: restart, saveResult };
      if (restart) {
        // 旧刷新可能已失败。先按新视图读取，等该页带回真实列后再对齐布局。
        dependencies.query.replace(collection, view, []);
        requestAuthoritative();
        presentationQueryReady.value = false;
      }
      return;
    }
    if (view.columns?.length) {
      const state = reconcileState({
        columns: view.columns, sorts: [], filters: [], keyword: null,
        density: view.density ?? "comfortable", forcedRemote: false,
      }, schema);
      // 已知字段以顶层 visibleFields 为权威（兼容历史保存的 columns 与顶层
      // 不一致状态）；columns 集合用于识别新增字段补默认可见，并把
      // columns.visible 同步为最终选择，供 applyDataSourceView 与后续保存一致。
      const covered = new Set(state.columns.map(column => column.name));
      const selected = new Set(view.visibleFields);
      const visibleFields = schema
        .map(column => column.name)
        .filter(name => selected.has(name) || (!covered.has(name) && !isRowIdFieldName(name)));
      view = {
        ...view,
        columns: state.columns.map(column => ({ ...column, visible: visibleFields.includes(column.name) })),
        visibleFields,
      };
    }
    // 应用新视图即接管最新意图：清掉可能遗留的未知 schema 暂存。
    pendingRestore = null;
    presentedView.value = view;
    const generation = loadGeneration;
    legacyCozy = view.density === "cozy";
    if (view.density) dependencies.ui.setDensity(view.density === "cozy" ? "comfortable" : view.density);
    // 应用视图即确认当前 schema 为已知基线（覆盖 view.reload 等非恢复路径）。
    const schemaFields = (dependencies.table.schema ?? []).map(column => column.name);
    trackedSchemaFields = new Set(schemaFields);
    dependencies.query.replace(collection, view, schemaFields, schema);
    if (view.kind && view.kind !== "table") {
      pendingView.value = null;
      if (saveResult) savePresentation();
    } else {
      pendingView.value = { view, saveResult };
      await restoreGrid();
      if (generation !== loadGeneration || collection !== dependencies.workspace.currentTable) return;
    }
    if (requested) presentationQueryReady.value = true;
    else requestAuthoritative();
  }

  async function loadCollection(collection: string, preserveActive = false, restoreLocal = false): Promise<void> {
    const generation = ++loadGeneration;
    pendingSwitches.value = 0;
    presentationQueryReady.value = false;
    const requestedActiveId = preserveActive ? dependencies.presets.activePresetId : null;
    dependencies.presets.begin();
    try {
      const [result, local] = await Promise.all([
        dependencies.service.listPresets(collection),
        restoreLocal ? persistence?.open(collection) ?? Promise.resolve(null) : Promise.resolve(null),
      ]);
      if (generation !== loadGeneration || dependencies.workspace.currentTable !== collection) return;
      dependencies.presets.receivePresets(result);
      const selected = result.presets.find(view => view.id === (requestedActiveId ?? local?.presetId))
        ?? (restoreLocal && local?.presetId === null ? undefined : result.presets.find(view => view.view.isDefault));
      dependencies.presets.activatePreset(selected?.id ?? null);
      const baseline = selected?.view ?? memoryDefaults.get(collection) ?? {
        kind: "table", layout: "table", columns: [], filters: [], sorts: [], search: "",
        visibleFields: defaultVisibleFields((dependencies.table.schema ?? []).map(column => column.name)),
      };
      if (restoreLocal) forcedRemote = local?.forcedRemote ?? false;
      const matches = (local?.presetId ?? null) === (selected?.id ?? null)
        && (local?.presetRevision ?? null) === (selected?.revision ?? null);
      if (restoreLocal) {
        pendingRestore = { view: baseline, local: matches ? local : null };
        await restoreLoaded();
      } else {
        await applyView(baseline);
        if (generation !== loadGeneration || dependencies.workspace.currentTable !== collection) return;
        savePresentation();
      }
    } catch (error) {
      if (generation === loadGeneration) {
        dependencies.presets.fail(error);
        dependencies.reportError(error);
      }
    }
  }

  async function persistTracked(
    collection: string,
    name: string,
    view: PresetView,
    target: Pick<PresetEntry, "id" | "revision"> | null = null,
  ): Promise<PersistOutcome> {
    if (dependencies.workspace.currentTable !== collection) return { saved: null };
    const generation = loadGeneration;
    dependencies.presets.begin();
    try {
      const saved = await dependencies.service.savePreset(collection, name, view, target);
      if (generation !== loadGeneration || dependencies.workspace.currentTable !== collection) return { saved: null };
      dependencies.presets.upsertPreset(saved);
      return { saved };
    } catch (error) {
      if (generation === loadGeneration && dependencies.workspace.currentTable === collection) {
        dependencies.presets.fail(error);
      }
      return { saved: null, failure: error };
    }
  }

  async function persist(
    collection: string,
    name: string,
    view: PresetView,
    target: Pick<PresetEntry, "id" | "revision"> | null = null,
  ): Promise<PresetEntry | null> {
    return (await persistTracked(collection, name, view, target)).saved;
  }

  function saveTarget(view: PresetEntry): Pick<PresetEntry, "id" | "revision"> {
    return { id: view.id, revision: view.revision };
  }

  async function save(
    view: PresetEntry,
    metadata?: { readonly name?: string; readonly isDefault?: true },
  ): Promise<PresetEntry | null> {
    const collection = dependencies.workspace.currentTable;
    if (!collection || view.collection !== collection) return null;
    const active = view.id === dependencies.presets.activePresetId;
    // 恢复中可以改预设元数据，但不能把旧网格捕获给新目标。首次加载仍保留脏预设的 CAS。
    if (!metadata && pendingRestore && (presentedView.value || !active)) return null;
    const generation = loadGeneration;
    const edits = dependencies.presets.editGeneration;
    const isDefault = metadata?.isDefault ?? view.view.isDefault;
    // 只有显式“保存当前配置”可将当前查询另存到非活动预设。
    const capture = !pendingRestore && (active || !metadata);
    const source = capture ? captureCurrent(isDefault) : view.view;
    const saved = await persist(collection, metadata?.name ?? view.name, {
      ...source, isDefault,
    }, saveTarget(view));
    if (generation !== loadGeneration || collection !== dependencies.workspace.currentTable) return null;
    if (saved && active && saved.id === dependencies.presets.activePresetId
      && edits === dependencies.presets.editGeneration && (capture || !metadata)) {
      dependencies.presets.markSaved();
      if (!metadata) savePresentation();
    }
    return saved;
  }

  async function saveBeforeLeaving(): Promise<boolean> {
    const current = dependencies.presets.presets.find(item => item.id === dependencies.presets.activePresetId);
    if (!current || !(await save(current))) return false;
    // 保存期间仍可输入，不能用先前的回执确认并丢弃新修改。
    return dependencies.presets.activePresetId === current.id && !dependencies.presets.dirty;
  }

  async function setDefault(view: PresetEntry): Promise<void> {
    const generation = loadGeneration;
    const stillCurrent = () => generation === loadGeneration
      && view.collection === dependencies.workspace.currentTable;
    const previous = dependencies.presets.presets.find(
      item => item.view.isDefault && item.id !== view.id,
    );
    if (!(await save(view, { isDefault: true })) || !stillCurrent()) return;
    if (previous) {
      const demoted = await persistTracked(previous.collection, previous.name, {
        ...previous.view,
        isDefault: false,
      }, saveTarget(previous));
      if (!stillCurrent()) return;
      if (!demoted.saved) {
        // No automatic compensation: a failed demotion (even a definite CAS
        // rejection — another process may already have demoted the old
        // default) never proves the authoritative default state, and a third
        // write could leave both views non-default. The committed promotion
        // stays; surface the localized notice until an explicit reload.
        if (demoted.failure !== undefined) {
          dependencies.presets.fail(dependencies.defaultChangeIncompleteError(demoted.failure));
        }
        return;
      }
    }
  }

  watch(
    () => dependencies.table.schema,
    (columns) => {
      if (pendingRestore) {
        void restoreLoaded();
        return;
      }
      const collection = dependencies.workspace.currentTable;
      if (!collection || !columns) return;
      const fields = columns.map(column => column.name);
      const visible = new Set(dependencies.query.visibleFields);
      if (trackedSchemaFields.size === 0) {
        // 首次见到该表 schema：维持既有初始化语义。
        if (presentedView.value) dependencies.query.replace(collection, presentedView.value, fields, columns);
        else dependencies.query.reset(collection, fields);
      } else {
        // 增量：新字段默认可见（行 ID 除外），既有字段保持原状（含显式
        // 隐藏与隐藏全部），已删字段清退。
        dependencies.query.visibleFields = fields.filter(name =>
          visible.has(name) || (!trackedSchemaFields.has(name) && !isRowIdFieldName(name)));
      }
      trackedSchemaFields = new Set(fields);
    },
  );

  watch(dependencies.grid.current, (grid) => {
    const collection = dependencies.workspace.currentTable;
    if (!grid || !collection) return;
    if (pendingView.value) void restoreGrid();
    else if (dependencies.presets.presets.length === 0 && !memoryDefaults.has(collection)) {
      memoryDefaults.set(collection, captureCurrent());
    }
  });

  watch(
    [() => dependencies.workspace.currentTable, () => dependencies.presentation?.identity.value],
    ([collection, identity], previous) => {
      const generation = ++loadGeneration;
      pendingSwitches.value = 0;
      if (previous?.[1] !== identity) memoryDefaults.clear();
      persistence?.retire();
      initializing = true;
      presentationQueryReady.value = false;
      applying = false;
      presentationError.value = "";
      presentedView.value = null;
      pendingRestore = null;
      openingQuery = null;
      pendingView.value = null;
      trackedSchemaFields = new Set();
      dependencies.presets.clearPresets(collection ?? "");
      dependencies.query.reset(collection ?? "");
      void nextTick().then(() => {
        if (generation !== loadGeneration || !collection) return;
        if (dependencies.presentation && !dependencies.presentation.identity.value) return;
        void loadCollection(collection, false, true);
      });
    },
    { immediate: true, flush: "sync" },
  );
  watch(() => dependencies.ui.density, () => savePresentation());

  async function dispatch(intent: PresetViewIntent): Promise<PresetEntry | null | void> {
    const generation = loadGeneration;
    const collection = dependencies.workspace.currentTable;
    const stillCurrent = () => generation === loadGeneration
      && collection === dependencies.workspace.currentTable;
    switch (intent.type) {
      case "presentation.changed":
        if (!applying && !initializing && dependencies.grid.current.value) {
          dependencies.query.visibleFields = (captureDataSourceView(dependencies.grid.current.value).columns ?? [])
            .filter(column => column.visible !== false).map(column => column.name);
        }
        savePresentation();
        return;
      case "presentation.reload": {
        const collection = dependencies.workspace.currentTable;
        if (collection) {
          presentationError.value = "";
          initializing = true;
          await loadCollection(collection, true, true);
        }
        return;
      }
      case "keyword.changed":
        if (initializing || applying) return;
        dependencies.query.search = intent.keyword;
        dependencies.presets.markDirty();
        requestAuthoritative();
        savePresentation();
        return;
      case "density.changed":
        if (initializing || applying) return;
        legacyCozy = false;
        dependencies.ui.setDensity(intent.density);
        savePresentation();
        return;
      case "column.frozen": {
        if (initializing || applying) return;
        const view = captureCurrent();
        await applyView({ ...view, columns: view.columns?.map(column => column.name === intent.field
          ? { ...column, frozen: intent.frozen } : column) });
        if (!stillCurrent()) return;
        savePresentation();
        return;
      }
      case "runtime.changed": {
        const table = dependencies.workspace.currentTable;
        if (!table || applying || initializing) return;
        dependencies.query.updateRuntime(intent.query);
        dependencies.presets.markDirty();
        requestAuthoritative();
        savePresentation();
        return;
      }
      case "definition.changed": {
        if (initializing || applying) return;
        dependencies.query.updateDefinition({
          ...intent.definition,
          columns: dependencies.table.schema ?? [],
        });
        dependencies.presets.markDirty();
        const grid = dependencies.grid.current.value;
        if (grid && activeKind.value === "table") {
          applying = true;
          try {
            await applyDataSourceView(grid, captureTable(), dependencies.table.schema ?? []);
            if (!stillCurrent()) return;
            await nextTick();
          } finally {
            if (stillCurrent()) applying = false;
          }
        }
        if (!stillCurrent()) return;
        requestAuthoritative();
        savePresentation();
        return;
      }
      case "groups.loadMore":
        if (!presentationQueryReady.value || applying) return;
        requestAuthoritative(dependencies.table.viewGroups.length);
        return;
      case "group.toggle":
        dependencies.query.toggleGroup(intent.key);
        dependencies.presets.markDirty();
        return;
      case "view.save":
        return await save(intent.view);
      case "view.reset": {
        if (!collection || dependencies.presets.loading) return;
        if (dependencies.presets.dirty && !(await saveBeforeLeaving())) return;
        if (!stillCurrent()) return;
        dependencies.presets.activatePreset(null);
        await applyView(completeView());
        if (stillCurrent()) savePresentation();
        return;
      }
      case "view.switch": {
        if (
          intent.view.collection !== dependencies.workspace.currentTable
          || dependencies.presets.loading
          || intent.view.id === dependencies.presets.activePresetId
        ) return;
        // The device layout can still be draining before preset.save starts.
        // Don't let a file return overtake this switch in either phase.
        pendingSwitches.value++;
        try {
          await persistence?.flush();
          if (!stillCurrent() || dependencies.presets.loading) return;
          if (dependencies.presets.dirty && !(await saveBeforeLeaving())) return;
          if (!stillCurrent()) return;
          const target = dependencies.presets.presets.find(item => item.id === intent.view.id);
          if (!target) return;
          dependencies.presets.activatePreset(target.id);
          await applyView(target.view);
          if (stillCurrent()) savePresentation();
        } finally {
          if (stillCurrent()) pendingSwitches.value--;
        }
        return;
      }
      case "view.create": {
        const collection = dependencies.workspace.currentTable;
        if (!collection || pendingRestore) return;
        const view: PresetView = {
          ...captureTable(false),
          kind: intent.request.kind,
          layout: intent.request.kind,
          dateField: intent.request.dateField,
          endDateField: intent.request.endDateField,
          titleField: intent.request.titleField,
          groupField: intent.request.groupField,
          coverField: intent.request.coverField,
        };
        const saved = await persist(collection, intent.request.name, view);
        if (!stillCurrent()) return;
        if (saved) {
          dependencies.presets.activatePreset(saved.id);
          await applyView(saved.view);
          if (!stillCurrent()) return;
          savePresentation();
        }
        return;
      }
      case "view.duplicate": {
        const collection = dependencies.workspace.currentTable;
        if (!collection) return;
        const saved = await persist(collection, intent.name, {
          ...intent.view.view,
          isDefault: false,
        });
        if (!saved || !stillCurrent()) return;
        dependencies.presets.activatePreset(saved.id);
        await applyView(saved.view);
        if (!stillCurrent()) return;
        savePresentation();
        return;
      }
      case "view.rename":
        await save(intent.view, { name: intent.name });
        return;
      case "view.delete": {
        const view = intent.view;
        if (view.collection !== dependencies.workspace.currentTable || dependencies.presets.loading) return;
        const generation = loadGeneration;
        dependencies.presets.begin();
        try {
          await dependencies.service.deletePreset(view.id, view.revision);
        } catch (error) {
          if (generation === loadGeneration && dependencies.workspace.currentTable === view.collection) {
            dependencies.presets.fail(error);
          }
          return;
        }
        if (generation !== loadGeneration || dependencies.workspace.currentTable !== view.collection) return;
        dependencies.presets.removePreset(view.id);
        const next = dependencies.presets.presets.find(item => item.view.isDefault)
          ?? dependencies.presets.presets[0];
        dependencies.presets.activatePreset(next?.id ?? null);
        if (next) await applyView(next.view);
        else {
          const fallback = memoryDefaults.get(view.collection);
          if (fallback) await applyView(fallback);
        }
        return;
      }
      case "view.setDefault":
        await setDefault(intent.view);
        return;
      case "view.reload": {
        const collection = dependencies.workspace.currentTable;
        // A retry during a file return still owns the pending query and
        // device layout. Consume them once through the normal open path.
        if (collection) await loadCollection(collection, true, openingQuery !== null);
        return;
      }
    }
  }

  return {
    presentationError,
    presentationLoading,
    resultReturnPending,
    presentationQueryReady,
    canLocateRecord,
    frozenFields,
    restoreGrid,
    restoreQuery,
    flush: () => persistence?.flush() ?? Promise.resolve(),
    activeView,
    activeKind,
    projectedRows,
    dateFields,
    titleFields,
    groupFields,
    coverFields,
    dispatch,
  };
}
