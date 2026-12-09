import { computed, ref, type ComputedRef, type Ref } from "vue";
import type { DropdownOption } from "naive-ui";

import { projectPluginTheme } from "@/components/plugins/pluginTheme";
import type { PluginRisk, PluginSurfaceThemeSnapshot, PluginTaskViewSnapshot } from "@/contracts";
import { createPluginCommandContext, type usePluginService } from "@/services/pluginService";
import type { PluginApplicationIntent, PluginApplicationOpen } from "./pluginAppPrewarm";
import type { usePluginStore } from "@/stores/pluginStore";
import type { useTableStore } from "@/stores/tableStore";
import type { useUiStore } from "@/stores/uiStore";
import type { useWorkspaceStore } from "@/stores/workspaceStore";

type PluginService = ReturnType<typeof usePluginService>;
type PluginStore = ReturnType<typeof usePluginStore>;
type TableStore = ReturnType<typeof useTableStore>;
type UiStore = ReturnType<typeof useUiStore>;
type WorkspaceStore = ReturnType<typeof useWorkspaceStore>;

type PluginStorePort = Pick<PluginStore,
  | "plugins" | "projectKey" | "projectContextGeneration" | "currentUser" | "hostVersion"
  | "describedAction" | "activeContext" | "taskForAction" | "tasksForAction" | "nativeTaskReceipts">;
type PluginTablePort = Pick<TableStore, "pages" | "schema">;
type PluginUiPort = Pick<UiStore, "effectiveTheme" | "locale" | "density" | "openPluginApp" | "activePluginApp" | "navigationRevision" | "beginNavigation"> & Partial<Pick<UiStore, "palette">>;
type PluginWorkspacePort = Pick<WorkspaceStore, "currentTable">;
export type WorkspacePluginServicePort = Pick<PluginService,
  "describeAction" | "startAction" | "resolveInteraction" | "cancelTask">;

interface ContextMenuState {
  show: boolean;
  x: number;
  y: number;
  rowKey: string | number | null;
  field: string | null;
}

interface ColumnMenuState {
  show: boolean;
  x: number;
  y: number;
  field: string | null;
}

interface ToolbarAction {
  readonly key: string;
  readonly label: string;
  readonly risk: PluginRisk;
  readonly disabled: boolean;
}

export type WorkspacePluginIntent =
  | { readonly type: "action.open"; readonly key: string }
  | { readonly type: "app.open"; readonly key: string }
  | {
    readonly type: "rowMenu.open";
    readonly rowKey: string | number;
    readonly field?: string;
    readonly x: number;
    readonly y: number;
  }
  | { readonly type: "rowMenu.visible"; readonly show: boolean }
  | { readonly type: "rowMenu.select"; readonly key: string }
  | { readonly type: "columnMenu.open"; readonly field: string; readonly x: number; readonly y: number }
  | { readonly type: "columnMenu.visible"; readonly show: boolean }
  | { readonly type: "columnMenu.select"; readonly key: string }
  | { readonly type: "action.start"; readonly payload: Readonly<Record<string, unknown>> }
  | { readonly type: "interaction.resolve"; readonly taskId: string; readonly decision: "approved" | "rejected" }
  | { readonly type: "task.cancel"; readonly taskId: string }
  | { readonly type: "receipt.cancel"; readonly taskId: string };

export interface WorkspacePluginController {
  readonly applicationTasks: ComputedRef<PluginTaskViewSnapshot[]>;
  readonly actionTasks: ComputedRef<PluginTaskViewSnapshot[]>;
  readonly applicationTask: ComputedRef<PluginTaskViewSnapshot | null>;
  readonly actionTask: ComputedRef<PluginTaskViewSnapshot | null>;
  readonly theme: ComputedRef<PluginSurfaceThemeSnapshot>;
  readonly toolbarActions: ComputedRef<ToolbarAction[]>;
  readonly rowMenuOptions: ComputedRef<DropdownOption[]>;
  readonly columnMenuOptions: DropdownOption[];
  readonly rowMenu: Ref<ContextMenuState>;
  readonly columnMenu: Ref<ColumnMenuState>;
  dispatch(intent: WorkspacePluginIntent): Promise<void>;
  /** Opens an application through the same path as `app.open` (sidebar, toolbar, row context menu, plugin
   * center). Resolves true only when the Host confirmed availability and
   * the application became the active foreground surface. `keys` is the command-context selection. */
  openApplication(key: string, keys?: readonly (string | number)[]): Promise<boolean>;
  dispose(): void;
}

export interface WorkspacePluginDependencies {
  readonly workspace: PluginWorkspacePort;
  readonly table: PluginTablePort;
  readonly ui: PluginUiPort;
  readonly plugins: PluginStorePort;
  readonly service: WorkspacePluginServicePort;
  readonly selectedRows: () => readonly Readonly<Record<string, unknown>>[];
  readonly openHistory: (selection: {
    readonly scope: "row" | "cell";
    readonly itemId: string;
    readonly field?: string;
  }) => void;
  readonly openFieldCreate: (tableId: string, anchor: string, side: "left" | "right") => void;
  readonly openFieldEdit: (tableId: string, fieldId: string) => void;
  readonly reportError: (content: string) => void;
  readonly historyCellLabel: () => string;
  readonly historyRowLabel: () => string;
  readonly riskLabel: (risk: string) => string;
  /** #596 pre-warm layer: registers every application open as one intent before its describe. */
  readonly applicationOpen?: PluginApplicationOpen;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createWorkspacePluginController(
  dependencies: WorkspacePluginDependencies,
): WorkspacePluginController {
  let disposed = false;
  const applicationTasks = computed(() => {
    const active = dependencies.ui.activePluginApp;
    if (!active) return [];
    const installation = dependencies.plugins.plugins.find(plugin => plugin.pluginId === active.pluginId
      && (plugin.installationId ?? null) === active.installationId && plugin.revision === active.revision);
    const action = installation?.manifest.actions.find(action => action.actionId === active.actionId);
    if (!action) return [];
    if (action.presentation === "application")
      return active.surfaceToken && action.surfaceToken === active.surfaceToken
        ? dependencies.plugins.tasksForAction(active.pluginId, active.actionId, active.surfaceToken) : [];
    return dependencies.plugins.tasksForAction(active.pluginId, active.actionId);
  });
  const actionTasks = computed(() => {
    const active = dependencies.plugins.describedAction;
    if (!active) return [];
    const nativeCustom = active.presentation === "custom"
      && dependencies.plugins.plugins.find(plugin => plugin.pluginId === active.pluginId)?.manifest.compatibility.pluginApi === "3.x";
    if (active.presentation === "headless" || active.presentation === "application" || nativeCustom)
      return active.surface?.surfaceToken ? dependencies.plugins.tasksForAction(active.pluginId, active.actionId, active.surface.surfaceToken) : [];
    return dependencies.plugins.tasksForAction(active.pluginId, active.actionId);
  });
  // Legacy Worker panels retain their single-task presentation; native surfaces
  // expose every task and controls always carry the selected task's identity.
  const applicationTask = computed(() => applicationTasks.value.at(-1) ?? null);
  const actionTask = computed(() => actionTasks.value.at(-1) ?? null);
  function controlledTask(taskId: string): PluginTaskViewSnapshot | null {
    return [...actionTasks.value, ...applicationTasks.value].find(task => task.taskId === taskId) ?? null;
  }
  const theme = computed(() => projectPluginTheme({
    effectiveTheme: dependencies.ui.effectiveTheme,
    palette: dependencies.ui.palette,
    locale: dependencies.ui.locale,
    density: dependencies.ui.density,
  }));
  const registeredActions = computed(() => dependencies.plugins.plugins.flatMap(plugin =>
    plugin.manifest.actions.map(action => ({
      key: `${plugin.pluginId}/${action.actionId}`,
      plugin,
      action,
      label: action.displayName[dependencies.ui.locale]
        ?? action.displayName["zh-CN"]
        ?? action.displayName["en-US"]
        ?? action.actionId,
    })),
  ));
  const toolbarActions = computed<ToolbarAction[]>(() => registeredActions.value
    .filter(({ action }) => action.placements.includes("table.toolbar"))
    .map(({ key, label, plugin, action }) => ({
      key,
      label,
      risk: action.risk,
      disabled: plugin.status !== "enabled"
        || action.invocation !== "manual"
        || !dependencies.workspace.currentTable,
    })));
  const pluginContextOptions = computed<DropdownOption[]>(() => registeredActions.value
    .filter(({ action }) => action.placements.includes("table.context-menu"))
    .map(({ key, label, plugin, action }) => ({
      key,
      label: `${label} · ${dependencies.riskLabel(action.risk)}`,
      disabled: plugin.status !== "enabled" || action.invocation !== "manual",
    })));
  const rowMenu = ref<ContextMenuState>({
    show: false,
    x: 0,
    y: 0,
    rowKey: null,
    field: null,
  });
  const columnMenu = ref<ColumnMenuState>({ show: false, x: 0, y: 0, field: null });
  const rowMenuOptions = computed<DropdownOption[]>(() => [
    {
      label: dependencies.historyCellLabel(),
      key: "history:cell",
      disabled: !rowMenu.value.field,
    },
    { label: dependencies.historyRowLabel(), key: "history:row", disabled: false },
    ...(pluginContextOptions.value.length
      ? [{ type: "divider" as const, key: "history-divider" },
        ...pluginContextOptions.value]
      : []),
  ]);
  const columnMenuOptions: DropdownOption[] = [
    { label: "字段设置", key: "settings", disabled: false },
    { label: "在左侧新增字段", key: "create-left", disabled: false },
    { label: "在右侧新增字段", key: "create", disabled: false },
  ];

  function selectedRowKeys(): readonly (string | number)[] {
    return dependencies.selectedRows().flatMap(row =>
      typeof row.rowKey === "string" || typeof row.rowKey === "number" ? [row.rowKey] : [],
    );
  }

  function commandContext(keys: readonly (string | number)[]) {
    return createPluginCommandContext({
      projectKey: dependencies.plugins.projectKey,
      collection: dependencies.workspace.currentTable,
      selectedKeys: keys,
      querySnapshot: dependencies.table.pages[0]?.querySnapshot ?? null,
      locale: dependencies.ui.locale,
      theme: theme.value.mode,
      density: dependencies.ui.density,
      user: dependencies.plugins.currentUser,
      hostVersion: dependencies.plugins.hostVersion,
    });
  }

  async function openAction(key: string, keys = selectedRowKeys(), openPanel = true): Promise<void> {
    const registered = registeredActions.value.find(item => item.key === key);
    if (!registered) return;
    if (registered.action.presentation === "application") {
      await openPluginApp(key, keys);
      return;
    }
    try {
      await dependencies.service.describeAction(
        registered.plugin.pluginId,
        registered.action.actionId,
        commandContext(keys),
        openPanel,
      );
    } catch (error) {
      dependencies.reportError(errorMessage(error));
    }
  }

  async function openPluginApp(key: string, keys = selectedRowKeys()): Promise<boolean> {
    if (disposed) return false;
    const navigation = dependencies.ui.beginNavigation();
    const isNavigationCurrent = () => !disposed && dependencies.ui.navigationRevision === navigation;
    const registered = registeredActions.value.find(item => item.key === key);
    const generation = dependencies.plugins.projectContextGeneration;
    const projectKey = dependencies.plugins.projectKey;
    const inert: PluginApplicationIntent = { active: false, token: null, confirm: () => undefined, settle: () => undefined };
    let intent = inert;
    let isCurrent = isNavigationCurrent;
    try {
      // A cold frame releases its token before this read. The intent records the token the describe promotes
      // so it can adopt that frame after success or release it if the click is discarded.
      intent = dependencies.applicationOpen
        ? await dependencies.applicationOpen.begin(key, isNavigationCurrent)
        : { active: true, token: null, confirm: () => undefined, settle: () => undefined };
      if (!intent.active || !isNavigationCurrent()) return false;
      if (!registered) {
        dependencies.reportError("插件应用入口已不存在，请刷新插件目录");
        return false;
      }
      if (registered.action.presentation !== "application") {
        dependencies.reportError("该入口不是插件应用");
        return false;
      }
      const isProjectCurrent = () => dependencies.plugins.projectKey === projectKey
        && dependencies.plugins.projectContextGeneration === generation;
      const currentPlugin = () => dependencies.plugins.plugins.find(plugin => plugin.pluginId === registered.plugin.pluginId);
      const sameVersion = (plugin: typeof registered.plugin) => plugin.installationId === registered.plugin.installationId
        && plugin.revision === registered.plugin.revision;
      const applicationAction = (plugin: typeof registered.plugin) =>
        plugin.manifest.actions.find(action => action.actionId === registered.action.actionId && action.presentation === "application");
      let confirmedToken: string | null | undefined;
      isCurrent = () => {
        const plugin = currentPlugin();
        return isNavigationCurrent() && isProjectCurrent() && plugin?.status === "enabled" && sameVersion(plugin)
          && (confirmedToken === undefined || (applicationAction(plugin)?.surfaceToken ?? null) === confirmedToken);
      };
      const reportUpgrade = () => {
        const replacement = currentPlugin();
        if (isNavigationCurrent() && isProjectCurrent() && replacement?.status === "enabled"
          && replacement.installationId === registered.plugin.installationId && replacement.revision !== registered.plugin.revision
          && applicationAction(replacement)?.invocation === "manual") {
          dependencies.reportError("插件版本已更新，请重新打开应用");
        }
      };
      // The click targets the installation that was present before a cold frame was closed.
      if (!isCurrent()) {
        reportUpgrade();
        return false;
      }
      // describeAction refreshes the catalog for 3.x plugins, revalidates the
      // live surface and binds the command context without opening the
      // action overlay; the viewport then mounts from the fresh projection.
      // The intent confirms the token the fresh catalog projects for this key, and the describe names it so
      // the Host promotes that session and no other. A package upgrade or removal revealed by the read
      // ends the click: the user clicks again on the committed catalog.
      const availability = await dependencies.service.describeAction(
        registered.plugin.pluginId,
        registered.action.actionId,
        commandContext(keys),
        false,
        { isCurrent, confirm: token => { confirmedToken = token; intent.confirm(token); } },
      );
      if (!isCurrent()) {
        reportUpgrade();
        return false;
      }
      if (!availability.available) return false;
      dependencies.ui.openPluginApp({
        pluginId: registered.plugin.pluginId, actionId: registered.action.actionId,
        installationId: registered.plugin.installationId ?? null, revision: registered.plugin.revision,
        surfaceToken: confirmedToken === undefined ? registered.action.surfaceToken ?? null : confirmedToken,
      });
      intent.settle(true);
      return true;
    } catch (error) {
      if (isCurrent()) dependencies.reportError(errorMessage(error));
      return false;
    } finally {
      // Discarded navigation, superseded click or refused describe: the intent reclaims the hidden surface
      // its own describe may have promoted (its confirmed token only). Inert once the click settled.
      intent.settle(false);
    }
  }

  async function dispatch(intent: WorkspacePluginIntent): Promise<void> {
    switch (intent.type) {
      case "action.open": await openAction(intent.key); return;
      case "app.open": await openPluginApp(intent.key); return;
      case "rowMenu.open":
        rowMenu.value = { show: true, ...intent, field: intent.field ?? null };
        return;
      case "rowMenu.visible": rowMenu.value.show = intent.show; return;
      case "columnMenu.open":
        rowMenu.value.show = false;
        columnMenu.value = { show: true, field: intent.field, x: intent.x, y: intent.y };
        return;
      case "columnMenu.visible": columnMenu.value.show = intent.show; return;
      case "columnMenu.select": {
        const tableId = dependencies.workspace.currentTable;
        const column = dependencies.table.schema?.find(item => item.name === columnMenu.value.field);
        columnMenu.value.show = false;
        if (!tableId) return;
        if (intent.key === "create" || intent.key === "create-left") {
          if (column) dependencies.openFieldCreate(tableId, column.name, intent.key === "create-left" ? "left" : "right");
          return;
        }
        if (!column?.fieldId) {
          dependencies.reportError("该列没有产品字段身份，无法打开字段设置");
          return;
        }
        dependencies.openFieldEdit(tableId, column.fieldId);
        return;
      }
      case "rowMenu.select": {
        const { rowKey, field } = rowMenu.value;
        rowMenu.value.show = false;
        if (rowKey !== null && intent.key === "history:cell" && field) {
          dependencies.openHistory({ scope: "cell", itemId: String(rowKey), field });
          return;
        }
        if (rowKey !== null && intent.key === "history:row") {
          dependencies.openHistory({ scope: "row", itemId: String(rowKey) });
          return;
        }
        if (rowKey !== null) await openAction(intent.key, [rowKey]);
        return;
      }
      case "action.start": {
        const description = dependencies.plugins.describedAction;
        const context = dependencies.plugins.activeContext;
        if (!description || !context) return;
        const input: Record<string, unknown> = { ...intent.payload };
        const properties = description.inputSchema.properties;
        if (
          typeof properties === "object"
          && properties !== null
          && !Array.isArray(properties)
          && "collection" in properties
          && input.collection === undefined
          && context.collection
        ) input.collection = context.collection;
        try {
          await dependencies.service.startAction(
            description.pluginId,
            description.actionId,
            input,
            context,
          );
        } catch (error) {
          dependencies.reportError(errorMessage(error));
        }
        return;
      }
      case "interaction.resolve": {
        const task = controlledTask(intent.taskId);
        if (!task) return;
        try {
          await dependencies.service.resolveInteraction(
            task,
            intent.decision,
          );
        } catch (error) {
          dependencies.reportError(errorMessage(error));
        }
        return;
      }
      case "receipt.cancel":
      case "task.cancel": {
        const task = intent.type === "receipt.cancel"
          ? dependencies.plugins.nativeTaskReceipts.find(task => task.taskId === intent.taskId
            && (task.state === "queued" || task.state === "running"))
          : controlledTask(intent.taskId);
        if (!task) return;
        try {
          await dependencies.service.cancelTask(task.taskId);
        } catch (error) {
          dependencies.reportError(errorMessage(error));
        }
      }
    }
  }

  return {
    applicationTasks,
    actionTasks,
    applicationTask,
    actionTask,
    theme,
    toolbarActions,
    rowMenuOptions,
    columnMenuOptions,
    rowMenu,
    columnMenu,
    dispatch,
    openApplication: (key, keys) => openPluginApp(key, keys),
    dispose: () => { disposed = true; },
  };
}
