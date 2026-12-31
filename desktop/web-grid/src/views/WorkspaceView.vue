<script setup lang="ts">
/**
 * WorkspaceView — the integration layer.
 *
 * This is the ONLY component that imports and calls services. Per spec §2.2,
 * the five child components (AppSidebar, AppToolbar, PastePanel,
 * CreateTableModal, DeleteConfirmModal) are PURE PRESENTATION: they read from
 * stores and emit user intent. WorkspaceView is the container that:
 *
 *   1. Initializes event-driven services before announcing `app.ready`.
 *   2. Translates each component emit into the corresponding outbound service
 *      call (select -> tableService.selectTable, newTable -> open create modal
 *      + admin.openCreate, etc.).
 *   3. Registers the global keyboard handler (Task M5). useKeyboard lives here
 *      (not App.vue) because copy/paste/delete need the Tabulator instance
 *      (provided by GridHost via inject) and direct access to the services.
 *
 * The paste apply call needs the current collection + token + a fresh
 * idempotency key; we read those from the paste + workspace stores here so the
 * PastePanel component stays free of service knowledge.
 */
import { computed, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from "vue";
import type { FilePathChange } from "@/contracts/workspaceV2Bridge";
import { recordFileSource, visibleTextFieldIds, type RecordFileSource } from "@/content/recordFileSource";
import type { FileListSettings, FileReferenceOrigin, RecordResultsOrigin, SourceDocument } from "@/content/documentReferenceNavigation";
import { parseRecordSelectionVersion } from "@/contracts/documentListPage";
import type { RecordDocumentLinkSnapshot } from "@/contracts/generated/workbench";
import { useMessage } from "naive-ui";
import { NButton, NDropdown, NIcon, NModal } from "naive-ui";
import { FilePlus2, Files } from "@lucide/vue";
import type { TabulatorFull } from "tabulator-tables";
import AppNavigation from "@/components/layout/AppNavigation.vue";
import AppSidebar from "@/components/layout/AppSidebar.vue";
import AppToolbar from "@/components/layout/AppToolbar.vue";
import ContentRecordPanel from "@/content/ContentRecordPanel.vue";
import WorkspaceSearchView from "@/search/WorkspaceSearchView.vue";
import { useWorkspaceSearchStore } from "@/search/workspaceSearchStore";
import { createWorkspaceSearchNavigation } from "@/search/workspaceSearchNavigation";
import ConnectionPill from "@/components/feedback/ConnectionPill.vue";
import GridHost from "@/components/grid/GridHost.vue";
import DataSourceViewBar from "@/components/grid/DataSourceViewBar.vue";
import FieldManagementView from "@/components/grid/FieldManagementView.vue";
import RecordDetailsDrawer from "@/components/grid/RecordDetailsDrawer.vue";
import InsertRowDialog from "@/components/grid/InsertRowDialog.vue";
import ViewQueryControls from "@/components/grid/ViewQueryControls.vue";
import ViewGroupPanel from "@/components/grid/ViewGroupPanel.vue";
import { createTabulatorDataSourceViewSource, placeCreatedColumn } from "@/grid/dataSourceViewState";
import RecordCalendarView from "@/components/grid/RecordCalendarView.vue";
import RecordGalleryView from "@/components/grid/RecordGalleryView.vue";
import RecordKanbanView from "@/components/grid/RecordKanbanView.vue";
import RecordTimelineView from "@/components/grid/RecordTimelineView.vue";
import RelationEditorPanel from "@/components/grid/RelationEditorPanel.vue";
import FieldSettingsDrawer from "@/field-settings/FieldSettingsDrawer.vue";
import { useFieldSettingsService } from "@/field-settings/service";
import { TABULATOR_INJECTION_KEY, GRID_PRESENTATION_KEY } from "@/components/grid/tabulatorInjection";
import { useGridPresentationService } from "@/services/gridPresentationService";
import PastePanel from "@/components/panels/PastePanel.vue";
import TextTransformDialog from "@/components/panels/TextTransformDialog.vue";
import { useTextTransform } from "@/workspace/useTextTransform";
import ImportPreviewPanel from "@/components/panels/ImportPreviewPanel.vue";
import ImportManagementView from "@/components/import-management/ImportManagementView.vue";
import ExportLookupPanel from "@/components/panels/ExportLookupPanel.vue";
import CreateTableModal from "@/components/panels/CreateTableModal.vue";
import DeleteConfirmModal from "@/components/panels/DeleteConfirmModal.vue";
import ShortcutsView from "@/views/ShortcutsView.vue";
import HomeView from "@/views/HomeView.vue";
import SettingsView from "@/views/SettingsView.vue";
import FileWorkspaceView from "@/views/FileWorkspaceView.vue";
import PluginCenterView from "@/views/PluginCenterView.vue";
import PluginActionPanel from "@/components/plugins/PluginActionPanel.vue";
import PluginSurfaceHost from "@/components/plugins/PluginSurfaceHost.vue";
import PluginHeadlessRunner from "@/components/plugins/PluginHeadlessRunner.vue";
import { installPluginPrintScope } from "@/components/plugins/pluginPrintScope";
import "@/components/plugins/pluginPrintScope.css";
import PluginAppViewport from "@/components/plugins/PluginAppViewport.vue";
import PluginTaskList from "@/components/plugins/PluginTaskList.vue";
import WorkspaceCenter from "@/components/workspace/WorkspaceCenter.vue";
import WorkspaceSwitcher from "@/components/workspace/WorkspaceSwitcher.vue";
import ConflictCenterView from "@/views/ConflictCenterView.vue";
import RevisionHistoryDrawer from "@/components/history/RevisionHistoryDrawer.vue";
import ManagedAttachmentCell from "@/components/attachments/ManagedAttachmentCell.vue";
import JsonValueEditor from "@/components/editors/JsonValueEditor.vue";
import { affectsRecordScope, useDocumentWorkspaceService } from "@/services/documentWorkspaceService";
import { usePresetVersionService } from "@/services/presetVersionService";
import { useHostBridge } from "@/services/bridgeContext";
import { useWorkspaceService } from "@/services/workspaceService";
import { hasViewQuery, mergeDeferredRefreshOptions, useTableService, type ProjectionRefresh, type TableRefreshOptions } from "@/services/tableService";
import { usePasteService } from "@/services/pasteService";
import { DataTaskCancelledError, useDataIoService } from "@/services/dataIoService";
import { useImportManagementService } from "@/services/importManagementService";
import { useMutationService } from "@/services/mutationService";
import {
  createStructuredDialogFocus,
  type StructuredGridLike,
} from "@/services/dialogFocus";
import { reportStructuredDialogFocusE2EOutcome } from "@/services/dialogFocusDiagnostics";
import { createNaiveModalContentUnmountAdapter } from "@/services/naiveModalContentUnmount";
import { useTableAdminService } from "@/services/tableAdminService";
import { useErrorRouter } from "@/services/errorRouter";
import { usePluginService } from "@/services/pluginService";
import { useRevisionHistoryService } from "@/services/revisionHistoryService";
import { useRelationLookupService } from "@/services/relationLookupService";
import {
  mutationRejectionMessage,
  relationLookupErrorMessage,
  workspaceV2ErrorMessage,
} from "@/services/notificationPolicy";
import { useKeyboard } from "@/composables/useKeyboard";
import { useFileExportStore } from "@/composables/useFileTransfers";
import { useDataIoTask } from "@/composables/useDataIoTask";
import { useUiStore, type AppView } from "@/stores/uiStore";
import { useTableAdminStore } from "@/stores/tableAdminStore";
import { usePasteStore } from "@/stores/pasteStore";
import { useTableStore } from "@/stores/tableStore";
import { useHistoryStore } from "@/stores/historyStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { usePluginStore } from "@/stores/pluginStore";
import { useRevisionHistoryStore } from "@/stores/revisionHistoryStore";
import { useRelationLookupStore } from "@/stores/relationLookupStore";
import { useRealtimeStore } from "@/stores/realtimeStore";
import { usePresetVersionStore } from "@/stores/presetVersionStore";
import { useViewQueryStore } from "@/stores/viewQueryStore";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import {
  registerWorkspaceEpochReset,
  useWorkspaceSessionStore,
} from "@/stores/workspaceSessionStore";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import {
  requestWorkspaceV2UiAction,
  type WorkspaceV2UiAction,
} from "@/services/workspaceV2UiPort";
import { decideWorkspaceStartup } from "@/services/workspaceStartupPolicy";
import { createStructuredCellDialogController } from "@/workspace/structuredCellDialogController";
import { createLookupProvenanceController } from "@/workspace/lookupProvenanceController";
import { createPresetViewController } from "@/workspace/presetViewController";
import { createAlternativeViewInteractionController } from "@/workspace/alternativeViewInteractionController";
import { createRelationEditorController } from "@/workspace/relationEditorController";
import { createWorkspacePluginController } from "@/workspace/workspacePluginController";
import { createPluginAppNavigation } from "@/workspace/pluginAppNavigation";
import { createPluginAppPrewarm } from "@/workspace/pluginAppPrewarm";
import {
  createTabulatorInteractionAdapter,
  createWorkspaceTableInteractionController,
  type ClipboardCommandScope,
} from "@/workspace/workspaceTableInteractionController";
import { createWorkspaceSessionUiController } from "@/workspace/workspaceSessionUiController";
import { createClipboardService } from "@/services/clipboardService";
import { isGridTextInteractionActive } from "@/composables/useKeyboard";
import { useFieldSettingsStore } from "@/field-settings/store";
import { createAuthoritativeLookupController } from "@/workspace/authoritativeLookupController";
import type {
  MutationErrorPayload,
  SessionPathGrant,
  TableQuery,
  WebPayloadMap,
} from "@/contracts";
import { t } from "@/i18n";

import { useContentVersionService } from "@/services/contentVersionService";
import { useNamedRevisions } from "@/composables/useNamedRevisions";

const workspaceService = useWorkspaceService();
const message = useMessage();
const hostBridge = useHostBridge();
const documentWorkspaceService = useDocumentWorkspaceService();
const presetVersionService = usePresetVersionService();
const tableService = useTableService(refreshReferencePage);
const pasteService = usePasteService();
const dataIoService = useDataIoService();
const mutationService = useMutationService();
const tableAdminService = useTableAdminService();
const errorRouter = useErrorRouter({
  onRealtimeFailure: () => message.error(t("workspace.notification.realtimeStopped")),
});
const pluginService = usePluginService();
const revisionHistoryService = useRevisionHistoryService();
const relationLookupService = useRelationLookupService();
type FieldPlacement = { tableId: string; anchor: string; side: "left" | "right" };
let draftPlacement: FieldPlacement | null = null;
let committedPlacement: { tableId: string; fieldId: string; placement: FieldPlacement | null } | null = null;
const fieldSettingsService = useFieldSettingsService({ onCommitted(receipt) {
  if (receipt.action === "create" && workspace.currentTable === receipt.tableId) {
    committedPlacement = {
      tableId: receipt.tableId, fieldId: receipt.fieldId,
      placement: draftPlacement?.tableId === receipt.tableId ? draftPlacement : null,
    };
  }
  draftPlacement = null;
  refreshTable();
} });
const fieldSettingsState = useFieldSettingsStore();
watch(() => fieldSettingsState.open, open => { if (!open) draftPlacement = null; }, { flush: "sync" });
const ui = useUiStore();
const admin = useTableAdminStore();
const paste = usePasteStore();
const tableStore = useTableStore();
const history = useHistoryStore();
const workspace = useWorkspaceStore();
watch(() => workspace.currentTable, () => { draftPlacement = null; committedPlacement = null; });
const plugins = usePluginStore();
const revisionHistory = useRevisionHistoryStore();
const namedScope = computed(() => revisionHistory.panelOpen && revisionHistory.scope === "row"
  && revisionHistory.itemId && workspace.currentTable
  ? { collection: workspace.currentTable, itemId: revisionHistory.itemId } : null);
const namedRevisions = useNamedRevisions(namedScope, useContentVersionService(), async () => {
  revisionHistoryService.refresh();
  await refreshTable();
});
const realtime = useRealtimeStore();
const presetViews = usePresetVersionStore();
const viewQuery = useViewQueryStore();
const documentWorkspace = useDocumentWorkspaceStore();
const workspaceSearch = useWorkspaceSearchStore();
const recordPanel = ref<InstanceType<typeof ContentRecordPanel> | null>(null);
const contentPanel = ref<"content" | "documents" | null>(null);
const workspaceSession = useWorkspaceSessionStore();
const recordLinkScope = computed(() => !workspaceSession.enabled ? "legacy"
  : workspaceSession.hasOpenWorkspace && !workspaceSession.isTransitioning
    ? `${workspaceSession.activeWorkspaceId}:${workspaceSession.sessionEpoch}` : null);
const fieldManagementOpen = ref(false);
const insertDialogOpen = ref(false);
const insertDialogBusy = ref(false);
let insertDialogGeneration = 0;
const detailRowKey = ref<string | number | null>(null);
const detailRow = computed(() => tableStore.allRows.find(row => row.rowKey === detailRowKey.value) ?? null);
watch(
  () => [workspace.currentTable, workspaceSession.activeWorkspaceId, workspaceSession.sessionEpoch],
  () => {
    fieldManagementOpen.value = false;
    detailRowKey.value = null;
    closeInsertDialog();
  },
  { flush: "sync" },
);
function openRecordDetails(row: Record<string, unknown>): void {
  if (typeof row.rowKey !== "string" && typeof row.rowKey !== "number") return;
  detailRowKey.value = row.rowKey;
}
const contentRowKey = ref<string | number | null>(null);
watch([() => workspace.currentTable, recordLinkScope], () => {
  contentRowKey.value = null;
  contentPanel.value = null;
}, { flush: "sync" });
// A different row's mutation can advance tableStore.revision without
// rereading this row. Keep the record bound to its own query window.
const contentProjection = computed(() => {
  const key = contentRowKey.value;
  if (key !== null) {
    for (const page of tableStore.pages) {
      if (page.table !== workspace.currentTable) continue;
      const row = page.rows.find(item => item.rowKey === key);
      if (row) return { row, revision: page.revision };
    }
  }
  return null;
});
const contentRow = computed(() => contentProjection.value?.row ?? null);
// A reload can briefly clear the page. Only a completed query can retire a missing selection.
watch([contentRow, () => tableStore.loading, contentRowKey], ([row, loading]) => {
  if (!loading && !row) contentRowKey.value = null;
});
const workspaceProtection = useWorkspaceProtectionStore();
const showWorkspaceCenter = ref(false);
const showWorkspaceCenterScreen = computed(() =>
  workspaceSession.enabled
  && (showWorkspaceCenter.value
    || (!workspaceSession.hasOpenWorkspace && ui.activeView === "home")));
const tableSurfaceVisible = computed(() => ui.activeView === "tables" && !ui.activePluginApp
  && !showWorkspaceCenterScreen.value && !fieldManagementOpen.value);
const fileExport = useFileExportStore();
const workspaceSessionUi = createWorkspaceSessionUiController({
  canLeaveWorkspace: () => {
    if (!fileExport.pendingCount) return true;
    message.warning(t("files.transfer.waitBeforeLeaving", { count: fileExport.pendingCount }));
    return false;
  },
  session: workspaceSession,
  protection: workspaceProtection,
  documents: documentWorkspace,
  showCenter: showWorkspaceCenter,
  request: requestWorkspaceV2UiAction,
  errorMessage: workspaceV2ErrorMessage,
  initializeConsumers: () => initializeBusinessConsumers(),
});
const {
  busy: dataIoBusy,
  previewSession: importPreviewSession,
  previewing: importPreviewing,
  applying: importApplying,
  cancelling: importCancelling,
  applyError: importApplyError,
  canPreviewImport: canImportTableData,
  canExport: canExportTableData,
  relationOptions: importRelationOptions,
  relationOptionsLoading: importRelationOptionsLoading,
  relationOptionsError: importRelationOptionsError,
  relationConfig: importRelationConfig,
  mappingDirty: importMappingDirty,
  schemaDrifted: importSchemaDrifted,
  repreviewing: importRepreviewing,
  previewImport: importTableData,
  previewImportWithGrant: importTableDataWithGrant,
  repreviewImport: repreviewTableImport,
  setRelationConfig: setImportRelationConfig,
  applyImport: confirmTableImport,
  cancelImport: cancelActiveImport,
  cancelActiveTask: cancelDataTask,
  dismissPreview: cancelImportPreview,
  exportPanel: exportLookupPanel,
  exportLookupIds,
  exportData: exportTableData,
  setExportLookupIds: setExportLookupIds,
  cancelExportPanel: cancelExportLookupPanel,
  confirmExportData: confirmExportLookupData,
} = useDataIoTask({
  service: dataIoService,
  resolveExportQuery: () => viewQuery.toQuery(),
  resolveContext: () => ({
    collection: workspace.currentTable,
    schemaRevision: tableStore.schemaRevision,
    available: !workspaceSession.enabled
      || (workspaceSession.hasOpenWorkspace && !workspaceSession.isTransitioning),
    workspaceId: workspaceSession.activeWorkspaceId,
    sessionEpoch: workspaceSession.sessionEpoch,
  }),
  importSucceeded: (count) => message.success(t("dataIo.import.success", { count })),
  exportSucceeded: (result) => message.success(t("dataIo.export.success", {
    count: result.rowsWritten,
    name: result.outputDisplayName,
  })),
  reportError: (error) => message.error(error),
  refresh: refreshTable,
});

// ---------------------------------------------------------------------------
// Import management (#434). The page is a single WorkspaceView-resident
// surface (setup persists across v-show pages), so a service-local instance —
// no extra global store — owns the projected history. Live execution stays in
// dataIoService/useDataIoTask above; this only reads data.importHistory and
// forwards cancellation through the existing task.cancel bridge method.
// ---------------------------------------------------------------------------
const importManagement = useImportManagementService();
importManagement.bindScope(() => ({
  workspaceId: workspaceSession.enabled ? workspaceSession.activeWorkspaceId : null,
  sessionEpoch: workspaceSession.enabled ? workspaceSession.sessionEpoch : null,
}));
const importSourceGrant = ref<SessionPathGrant | null>(null);
const pickingImportSource = ref(false);
const openingSourceImport = ref(false);
const choosingImportTarget = ref(false);
const cancellingImportTaskId = ref<string | null>(null);
const nativeImportAvailable = computed(() => workspaceSession.enabled
  && workspaceSession.hasOpenWorkspace && !workspaceSession.isTransitioning
  && (workspaceSession.writable || workspaceSession.provisional));
const importEntryBusy = computed(() => openingSourceImport.value || pickingImportSource.value
  || choosingImportTarget.value || dataIoBusy.value);
const canPickImport = computed(() => !importEntryBusy.value && !importSourceGrant.value
  && (nativeImportAvailable.value || (!workspaceSession.enabled && workspace.collections.length > 0)));
const importManagementProps = computed(() => ({
  loading: importManagement.loading.value,
  error: importManagement.error.value,
  loaded: importManagement.loaded.value,
  items: importManagement.items.value ?? [],
  sourceEntries: importManagement.sourceEntries.value ?? [],
  activeTaskId: dataIoService.activeTaskId.value,
  taskCancellable: dataIoBusy.value,
  cancellingTaskId: cancellingImportTaskId.value,
  pendingSourceName: importSourceGrant.value?.displayName ?? null,
  canStart: canPickImport.value,
  canStartBaseImport: canPickImport.value && nativeImportAvailable.value,
  canCreateTable: nativeImportAvailable.value && !importEntryBusy.value && !!importSourceGrant.value,
}));

function importScopeSnapshot() {
  return {
    workspaceId: workspaceSession.enabled ? workspaceSession.activeWorkspaceId : null,
    sessionEpoch: workspaceSession.enabled ? workspaceSession.sessionEpoch : null,
  } satisfies { workspaceId: string | null; sessionEpoch: number | string | null };
}

function importScopeRetired(scope: { workspaceId: string | null; sessionEpoch: number | string | null }): boolean {
  const current = importScopeSnapshot();
  return current.workspaceId !== scope.workspaceId || current.sessionEpoch !== scope.sessionEpoch;
}

function startBaseImport(provider: "feishuBase"): Promise<void> {
  return openSourceImport({ provider });
}

async function startSheetImport(): Promise<void> {
  const grant = importSourceGrant.value;
  if (grant) await openSourceImport({ provider: "localSheet", grantId: grant.grantId });
}

async function openSourceImport(source: WebPayloadMap["sourceImport.open"]): Promise<void> {
  if (!nativeImportAvailable.value || importEntryBusy.value) return;
  if (source.provider === "localSheet"
    ? source.grantId !== importSourceGrant.value?.grantId
    : !!importSourceGrant.value) return;
  const scope = importScopeSnapshot();
  if (!scope.workspaceId || scope.sessionEpoch === null) return;
  openingSourceImport.value = true;
  importSourceGrant.value = null;
  try {
    const result = await hostBridge.request("sourceImport.open", source);
    if (!importScopeRetired(scope) && !result.cancelled) {
      await importManagement.refreshAfterSubmission(result.taskId);
    }
  } catch {
    if (!importScopeRetired(scope)) message.error(t("importManagement.sourceOpenFailed"));
  } finally {
    openingSourceImport.value = false;
  }
}

/** Opens the native source picker for the managed flow (no preview yet). */
async function startManagedImport(): Promise<void> {
  if (!canPickImport.value) return;
  // Admission lock across the picker await: rapid clicks must not open a
  // second native picker dialog.
  pickingImportSource.value = true;
  const scope = importScopeSnapshot();
  try {
    const grant = await dataIoService.pickImportSource();
    if (importScopeRetired(scope)) return;
    importSourceGrant.value = grant;
  } catch (error) {
    if (error instanceof DataTaskCancelledError || importScopeRetired(scope)) return;
    // The raw failure may embed transport details (e.g. token URLs); surface a
    // fixed, localized message instead of echoing arbitrary text.
    message.error(t("importManagement.pickFailed"));
  } finally {
    pickingImportSource.value = false;
  }
}

function cancelManagedImportSource(): void {
  importSourceGrant.value = null;
}

/** Waits until the authoritative table schema for `collection` is selected. */
function waitForTableSchema(collection: string): Promise<string | null> {
  return new Promise((resolve) => {
    let stopWatch: (() => void) | null = null;
    let timeout = 0;
    const settle = (value: string | null) => {
      stopWatch?.();
      window.clearTimeout(timeout);
      resolve(value);
    };
    const check = () => {
      if (workspace.currentTable !== collection) {
        settle(null);
        return true;
      }
      const revision = tableStore.schemaRevision;
      if (revision) {
        settle(revision);
        return true;
      }
      return false;
    };
    stopWatch = watch(
      () => [workspace.currentTable, tableStore.schemaRevision] as const,
      () => { check(); },
      { flush: "sync" },
    );
    if (!check()) timeout = window.setTimeout(() => settle(null), 30_000);
  });
}

/** Chooses the import target: jump via tableService, await schema, then preview. */
async function chooseImportTarget(collection: string): Promise<void> {
  const grant = importSourceGrant.value;
  if (!grant || importEntryBusy.value) return;
  if (!workspace.collections.some((item) => item.collection === collection)) return;
  choosingImportTarget.value = true;
  importSourceGrant.value = null;
  // The grant belongs to this workspace/session only; a switch during the
  // schema wait must not carry it into another workspace (same-name
  // collections are not identity).
  const scope = importScopeSnapshot();
  try {
    onSelect(collection);
    // selectTable synchronously resets the store, so any non-null revision
    // observed afterwards belongs to the NEW selection — never the old one.
    const schemaRevision = await waitForTableSchema(collection);
    if (!schemaRevision || workspace.currentTable !== collection) return;
    if (importScopeRetired(scope)) return;
    await importTableDataWithGrant(grant);
  } finally {
    choosingImportTarget.value = false;
  }
}

function openImportTarget(collection: string): void {
  if (!workspace.collections.some((item) => item.collection === collection)) return;
  onSelect(collection);
}

// 导入管理调制到表内：从数据表进入现有 imports 页时绑定来源表，页内提供
// 一键返回；不再存在独立一级入口。
const importsBoundTable = ref<string | null>(null);
const importsBoundTableLabel = computed(() => {
  const bound = importsBoundTable.value;
  if (!bound) return null;
  const item = workspace.collections.find((col) => col.collection === bound);
  return item ? collectionLabelOf(bound) : null;
});
function collectionLabelOf(collection: string): string | null {
  const label = workspace.displayNames[collection];
  return typeof label === "string" && label.trim() ? label : null;
}
function enterImportManagement(): void {
  importsBoundTable.value = workspace.currentTable;
  ui.navigate("imports");
}
function returnToImportsBoundTable(): void {
  const bound = importsBoundTable.value;
  importsBoundTable.value = null;
  if (bound && workspace.collections.some((item) => item.collection === bound)) {
    onSelect(bound);
  } else {
    ui.navigate("tables");
  }
}

/**
 * Source targets carry the Go-committed LOGICAL table id — the tbl_*
 * identity the authoritative schema catalog lists. Mapping.Collection is
 * the physical t_* name (schemacore guarantees the two never match) and
 * stays display metadata; it is never used for navigation. Jump only when
 * the workspace catalog knows that exact identity; never guess by label,
 * never derive tbl_/t_ names, and never fabricate a catalog entry.
 */
function openSourceImportTarget(tableId: string): void {
  if (!workspace.collections.some((item) => item.collection === tableId)) return;
  onSelect(tableId);
}

async function cancelImportTask(taskId: string): Promise<void> {
  if (cancellingImportTaskId.value) return;
  cancellingImportTaskId.value = taskId;
  try {
    if (taskId === dataIoService.activeTaskId.value) {
      // Keep the locally-owned task's drain/retire session fencing intact.
      await cancelDataTask();
    } else {
      await importManagement.cancelTask(taskId);
    }
    await importManagement.refresh();
  } catch {
    // Fixed safe message; never echo raw transport text for cancellations.
    message.error(t("importManagement.cancelFailed"));
  } finally {
    cancellingImportTaskId.value = null;
  }
}

let importHistoryPollHandle: number | null = null;
watch(
  () => [
    ui.activeView === "imports",
    importManagement.activeEntries.value.length > 0,
    importManagement.activeSourceEntries.value.length > 0,
  ] as const,
  ([visible, hasActive, hasSourceActive]) => {
    // Controlled polling: only while the page is visible AND a current-session
    // file import or source-migration job is queued/running. No background
    // resident task is created.
    const active = hasActive || hasSourceActive;
    if (visible && active && importHistoryPollHandle === null) {
      importHistoryPollHandle = window.setInterval(() => {
        if (importManagement.activeEntries.value.length > 0
          || importManagement.activeSourceEntries.value.length > 0) {
          void importManagement.refresh();
        }
      }, 5_000);
    } else if ((!visible || !active) && importHistoryPollHandle !== null) {
      window.clearInterval(importHistoryPollHandle);
      importHistoryPollHandle = null;
    }
  },
  { immediate: true },
);
watch(
  () => ui.activeView === "imports",
  (visible, previous) => {
    if (visible && !previous) void importManagement.refresh();
  },
);
watch(
  () => importApplying.value || dataIoBusy.value,
  (busy, previous) => {
    if (busy || previous === undefined || previous === busy) return;
    // A data task just ended: refresh the projection when it is in use.
    if (ui.activeView === "imports" || importManagement.loaded.value) {
      void importManagement.refresh();
    }
  },
);
const editRejection = ref<MutationErrorPayload | null>(null);
watch(() => history.writeUncertain, uncertain => {
  if (uncertain) editRejection.value = { kind: "unknown", message: "写入结果尚未确认，请核实权威数据；不要直接重试。" };
  else if (editRejection.value?.kind === "unknown") editRejection.value = null;
}, { flush: "sync", immediate: true });
const editRejectionText = computed(() =>
  editRejection.value ? mutationRejectionMessage(editRejection.value) : "");

function onNavigate(view: AppView): void {
  showWorkspaceCenter.value = false;
  ui.navigate(view);
}

function openDatabase(): void {
  void workspaceService.openDatabase();
}

const relationLookup = useRelationLookupStore();
const tabulator = ref<TabulatorFull | null>(null);
const gridHost = ref<InstanceType<typeof GridHost> | null>(null);
const historyDrawer = ref<InstanceType<typeof RevisionHistoryDrawer> | null>(null);
provide(TABULATOR_INJECTION_KEY, tabulator);
const structuredDialogFocus = createStructuredDialogFocus({
  getGrid: () => tabulator.value as unknown as StructuredGridLike | null,
  getScope: () => ({
    workspaceId: workspaceSession.activeWorkspaceId,
    sessionEpoch: workspaceSession.sessionEpoch,
    tableId: workspace.currentTable,
  }),
  subscribeScope: listener => watch(
    () => [
      workspaceSession.activeWorkspaceId,
      workspaceSession.sessionEpoch,
      workspace.currentTable,
    ] as const,
    listener,
    { flush: "sync" },
  ),
  reportOutcome: reportStructuredDialogFocusE2EOutcome,
});
// #465: unified grid-command context (keyboard + menu + controller entry) and
// the async clipboard scope guard. The generation (bumped by the sync watch
// below on every scope/context change) retires in-flight reads across
// table A→B→A, view switches and overlay toggles; unmount retires too.
let clipboardGeneration = 0;
let clipboardCommandsAlive = true;

const hasOtherOverlay = (): boolean =>
  showWorkspaceCenter.value
  || ui.createModalOpen
  || ui.deleteModalOpen
  || ui.shortcutsOpen
  || ui.pastePanelOpen
  || contentPanel.value !== null
  || detailRow.value !== null
  || fieldManagementOpen.value
  || insertDialogOpen.value
  || admin.phase !== "idle"
  || workspaceSessionUi.activationPending.value
  || relationEditor.value.show
  || lookupSources.show
  || attachmentPanel.show
  || jsonEditor.show
  || revisionHistory.panelOpen || historyDrawer.value?.contentMounted
  || fieldSettingsState.open
  || columnContextMenu.value.show
  || pluginContextMenu.value.show
  || importPreviewSession.value !== null
  || exportLookupPanel.value !== null
  // The native import picker and preview fetch run before a preview session
  // exists; gate grid commands through that phase too.
  || importPreviewing.value
  || plugins.actionOpen;

const isWorkspaceOverlayOpen = (): boolean =>
  transformOpening.value || !!textSelection.value || hasOtherOverlay();

const isForegroundOverlayOpen = (): boolean =>
  isWorkspaceOverlayOpen() || !!gridHost.value?.headerMenuOpen;

const gridAvailable = (command: "refresh" | "grid" = "grid"): boolean =>
  ui.activeView === "tables" && activeViewKind.value === "table" && !ui.activePluginApp
  && (!gridRowsSuspended.value || (command === "refresh" && awaitingInitialFilter.value && !referenceGridTable.value))
  // Without workspace-session v2 there is no session state to gate on; the
  // view check above is the legacy context.
  && (!workspaceSession.enabled
    || (workspaceSession.hasOpenWorkspace && !workspaceSession.isTransitioning))
  && !hasOtherOverlay() && !gridHost.value?.headerMenuOpen;

const canExecuteGridCommand = (command: "refresh" | "grid" = "grid"): boolean =>
  !transformOpening.value && !textSelection.value && gridAvailable(command);

const userCellRangeToken = () => gridHost.value?.userCellRangeToken() ?? null;
const hasUserCellRange = computed(() => !!userCellRangeToken());
const canUseGridClipboard = computed(() => hasUserCellRange.value && canExecuteGridCommand());

const captureClipboardScope = (): ClipboardCommandScope => ({
  workspaceId: workspaceSession.activeWorkspaceId,
  sessionEpoch: workspaceSession.sessionEpoch,
  tableId: workspace.currentTable,
  generation: clipboardGeneration,
  rangeToken: userCellRangeToken(),
});

const isClipboardScopeCurrent = (scope: ClipboardCommandScope): boolean =>
  clipboardCommandsAlive
  && clipboardGeneration === scope.generation
  && scope.rangeToken !== null && scope.rangeToken === userCellRangeToken()
  && workspaceSession.activeWorkspaceId === scope.workspaceId
  && workspaceSession.sessionEpoch === scope.sessionEpoch
  && workspace.currentTable === scope.tableId
  && canExecuteGridCommand();

const clipboardService = createClipboardService(hostBridge);
const gridInteractions = createTabulatorInteractionAdapter(tabulator, () => gridHost.value?.onSelectAll());

const tableInteractions = createWorkspaceTableInteractionController({
  workspace,
  table: tableStore,
  ui,
  admin,
  paste,
  pasteService,
  mutationService,
  tableAdminService,
  grid: gridInteractions,
  readClipboard: () => clipboardService.readText(),
  writeClipboard: text => clipboardService.writeText(text),
  createId: () => crypto.randomUUID(),
  clipboardGuard: {
    capture: captureClipboardScope,
    isCurrent: isClipboardScopeCurrent,
  },
  reportClipboardFailure: (reason, action) =>
    message.error(t(`workspace.clipboard.${action}.${reason}`)),
  // Select All establishes a range. Other grid commands consume one.
  canExecuteGridCommand: intent => canExecuteGridCommand()
    && (intent === "keyboard.selectAll" || hasUserCellRange.value),
});
const structuredCellDialogs = createStructuredCellDialogController({
  bridge: hostBridge,
  resolveAttachmentAuthority: (rowKey) => {
    const digest = tableStore.allRows.find(item => item.rowKey === rowKey)?.__vibetableDigest;
    return {
      tableId: workspace.currentTable,
      schemaRevision: tableStore.revision?.schemaRevision ?? null,
      expectedDigest: typeof digest === "string" ? digest : null,
    };
  },
  commitJson: edit => onCellEdited(
    edit.rowKey,
    edit.field,
    edit.originalValue,
    edit.value,
    edit.expectedDigest,
  ),
  dialogFocus: structuredDialogFocus,
  translate: t,
  reportError: reportStructuredDialogError,
});
const attachmentModalLifecycle = createNaiveModalContentUnmountAdapter({
  claimRelease: () => structuredCellDialogs.claimCloseLease("attachment"),
  reportError: reportStructuredDialogError,
});
const jsonModalLifecycle = createNaiveModalContentUnmountAdapter({
  claimRelease: () => structuredCellDialogs.claimCloseLease("json"),
  reportError: reportStructuredDialogError,
});
const vAttachmentModalContentUnmount = attachmentModalLifecycle.contentUnmountDirective;
const vJsonModalContentUnmount = jsonModalLifecycle.contentUnmountDirective;
const attachmentPanel = structuredCellDialogs.state.attachment;
const jsonEditor = structuredCellDialogs.state.json;
watch(
  () => attachmentPanel.show,
  show => attachmentModalLifecycle.showChanged(show),
  { flush: "sync", immediate: true },
);
watch(
  () => jsonEditor.show,
  show => jsonModalLifecycle.showChanged(show),
  { flush: "sync", immediate: true },
);
const lookupSourcesDialog = ref<HTMLElement | null>(null);
const attachmentDialog = ref<HTMLElement | null>(null);
const jsonEditorDialog = ref<HTMLElement | null>(null);

function focusModalDialog(dialog: HTMLElement | null): void {
  dialog?.focus({ preventScroll: true });
}

function reportStructuredDialogError(error: unknown): void {
  message.error(error instanceof Error ? error.message : String(error));
}

const referenceQueryReady = ref(false);
const referenceGridTable = ref<string | null>(null);
type FileReturn = FileReferenceOrigin | RecordResultsOrigin;
const sourceFile = shallowRef<{ recordId: string; origin: FileReturn } | null>(null);
const fileResume = shallowRef<FileReturn | null>(null);
const fileBrowser = ref<InstanceType<typeof FileWorkspaceView> | null>(null);
const pausedBrowser = shallowRef<{ scope: string; settings: FileListSettings }>();
const fileLink = shallowRef<{
  readonly origin: FileReferenceOrigin;
  readonly source: SourceDocument;
  readonly label: string;
} | null>(null);
const canLinkFromFile = computed(() => !workspaceSession.enabled
  || (!workspaceSession.isTransitioning && (workspaceSession.writable || workspaceSession.provisional)));
// The requested record can differ from the temporary page still on screen.
type DisplacedPage = { rowKey: string } | { unconfirmedPage: number };
interface ReferenceRead {
  itemId: string;
  displaced?: DisplacedPage;
  withdrawing: boolean;
  unlinked?: RecordResultsOrigin;
}
const referenceRead = shallowRef<ReferenceRead | null>(null);
const referenceRestore = shallowRef<{
  restoreFrom: DisplacedPage;
  pending: boolean;
} | null>(null);
// An exact query can cancel the preset query before it ever delivers a page.
// The host sends no cancellation receipt for an uncorrelated notification.
const ordinaryRequest = shallowRef<
  | { table: string; initial: true; awaitingScope: string; moreGroups?: never }
  | { table: string; initial: boolean; awaitingScope?: never; load: number; page: number; moreGroups: boolean }
>();
// Only a cursor reopen keeps the previous dataset during a foreground load.
// It starts in the service, outside the preset controller.
const reopeningCursor = computed(() => tableStore.datasetReady && tableStore.loading);
const pendingViewRequest = computed(() => {
  const request = ordinaryRequest.value;
  if (!request || request.table !== workspace.currentTable) return;
  // A refresh can deliver a new dataset while the preset is still loading.
  if (request.awaitingScope !== undefined) return request;
  if (request.load === tableStore.loadGeneration && request.page === tableStore.pageGeneration) return request;
});
// The service can remember a table across an epoch reset. Its first page
// supplies columns before either the preset or the local layout has arrived.
const awaitingPresentation = computed(() => workspaceSession.hasOpenWorkspace && !!workspace.currentTable
  && tableStore.datasetReady && !presetViewController.presentationQueryReady.value && !referenceRead.value);
const pendingOrdinaryPage = computed(() => awaitingPresentation.value || reopeningCursor.value || !!pendingViewRequest.value);
// A continuation belongs to the same grouping. Keep its scroll container
// mounted while the next page arrives, but retire it on a change of scope.
const continuingGroups = computed(() => !awaitingPresentation.value && !reopeningCursor.value
  && pendingViewRequest.value?.moreGroups === true);
// The initial unfiltered dataset supplies the schema but is not a result of a
// saved filter. Keep it off screen even if another query supersedes that filter.
// Keep an already open table selectable during its first layout restore.
// A new selection or refresh starts a new, unconfirmed load in this view.
const mountedLoad = tableStore.loadGeneration;
const awaitingInitialFilter = computed(() => pendingViewRequest.value?.initial === true
  || (awaitingPresentation.value && tableStore.loadGeneration !== mountedLoad));
// An incremental page can be current without datasetReady. Conversely,
// a retained edit schema alone does not confirm the rows being reloaded.
const exportRangeUnconfirmed = computed(() => referenceGridTable.value !== null || pendingOrdinaryPage.value
  || (!tableStore.datasetReady && (tableStore.loading || !tableStore.revision)));
const fileRecordPageBlocked = computed(() => !!fileLink.value
  && (pendingOrdinaryPage.value || tableStore.loading || !!tableStore.error));
function displacedPage(): DisplacedPage | undefined {
  const previous = referenceRestore.value?.restoreFrom ?? referenceRead.value?.displaced;
  if (previous) return previous;
  if (pendingOrdinaryPage.value) return { unconfirmedPage: tableStore.pageGeneration };
}
const retiringPage = computed(() => referenceRestore.value?.restoreFrom
  ?? (referenceRead.value?.withdrawing ? referenceRead.value.displaced : undefined));
const retiringRowKey = computed(() => {
  const page = retiringPage.value;
  return page && "rowKey" in page ? page.rowKey : undefined;
});
const gridRowsSuspended = computed(() => {
  if (awaitingInitialFilter.value) return true;
  const page = retiringPage.value;
  if (!page) return false;
  if ("unconfirmedPage" in page) return page.unconfirmedPage === tableStore.pageGeneration;
  return tableStore.allRows.length === 1 && String(tableStore.allRows[0]?.rowKey) === page.rowKey;
});
const tableRowSummary = computed(() => {
  // A cursor window can contain only a fraction of the query matches.
  const count = tableStore.rowCount;
  const page = tableStore.pages.at(-1);
  const matches = page?.filteredRows;
  if (referenceGridTable.value !== null && referenceGridTable.value === workspace.currentTable) {
    // The visible search box still belongs to the ordinary view. Only label
    // the exact page after its response has replaced the ordinary results.
    const target = referenceRead.value?.displaced;
    if (target && "rowKey" in target && matches === 1 && page?.rows.length === 1
      && String(page.rows[0]?.rowKey) === target.rowKey) {
      return t("toolbar.locatedRowCount", { count });
    }
    return t("toolbar.totalRowCount", { count });
  }
  if (matches == null || pendingOrdinaryPage.value || tableStore.error) {
    return t("toolbar.totalRowCount", { count });
  }
  return matches === count
    ? t("toolbar.rowCount", { count })
    : t("toolbar.matchedRowCount", { matches, count });
});
let locationNotice: ReturnType<typeof message.success> | null = null;
function dismissLocationNotice(): void {
  locationNotice?.destroy();
  locationNotice = null;
}

const lookupProvenance = createLookupProvenanceController({
  readPage: request => relationLookupService.readLookupValuePage(request),
  selectTable: collection => tableService.selectTable(collection),
  navigateTables: () => ui.navigate("tables"),
  exactQuery: {
    begin: itemId => {
      if (sourceFile.value?.recordId !== itemId) sourceFile.value = null;
      // Re-reading the same located record after a save retains its read-only content.
      if (referenceRead.value?.itemId === itemId && String(contentRowKey.value) === itemId) return;
      // The ordinary page can stay mounted even if the first lookup fails.
      gridHost.value?.clearCellSelection();
      clearRecordSelection();
    },
    active: table => referenceGridTable.value === table,
    ready: () => referenceQueryReady.value,
    run: readLocatedRecord,
    reportFailure: reason => {
      clearReferenceGrid();
      message.warning(t(reason === "missing" ? "recordLinks.recordUnavailable" : "recordLinks.locateFailed"));
    },
  },
  getCurrentTable: () => workspace.currentTable,
  getSchemaContext: () => ({
    collection: relationLookup.schema?.collection ?? null,
    primaryKey: relationLookup.schema?.primaryKey ?? null,
    failedCollection: !relationLookup.loading && relationLookup.error !== null
      ? relationLookup.collection : null,
  }),
  getRows: () => tableStore.allRows,
  getGrid: () => tableSurfaceVisible.value ? gridHost.value?.renderedGrid ?? null : null,
  getColumns: () => tableStore.schema ?? [],
  markLocated: rowKey => {
    gridHost.value?.clearCellSelection();
    gridHost.value?.markLocatedRow(rowKey);
    onHistorySelection({ scope: "row", rowKey });
  },
  openContent: () => {
    contentPanel.value = "content";
  },
  openAttachment: (rowKey, column) => {
    void structuredCellDialogs.dispatch({ type: "attachment.open", rowKey, column });
  },
  reportLocated: source => {
    dismissLocationNotice();
    const table = collectionLabelOf(source.collection);
    locationNotice = message.success(table && table !== source.collection
      ? t("workspace.lookup.sourceLocatedIn", { table })
      : t("workspace.lookup.sourceLocated"));
  },
  reportFiltered: () => {
    dismissLocationNotice();
    locationNotice = message.warning(t("workspace.lookup.sourceFiltered"));
  },
  errorMessage: relationLookupErrorMessage,
});
const lookupSources = lookupProvenance.state;
const relationEditorController = createRelationEditorController({
  workspace,
  table: tableStore,
  relations: relationLookup,
  service: relationLookupService,
  getTableDefinition: collection => hostBridge.request("schema.getTable", { tableId: collection }),
  selectTable: collection => tableService.selectTable(collection),
  navigateTables: () => ui.navigate("tables"),
  openTarget: target => { void lookupProvenance.dispatch({ type: "source.openTarget", target }); },
  reportInfo: content => message.info(content),
  reportSuccess: content => message.success(content),
  reportError: content => message.error(content),
  unsupportedError: () => t("workspace.relation.unsupported"),
  changedError: () => t("workspace.relation.changed"),
});
const relationEditor = computed(() => relationEditorController.state);
const pendingRelationCreation = relationEditorController.pendingCreation;
const authoritativeLookups = createAuthoritativeLookupController({
  currentTable: () => workspace.currentTable,
  tablePage: () => tableStore.pages[0] ?? null,
  loadedRows: () => tableStore.allRows,
  columns: () => tableStore.schema,
  datasetReady: () => tableStore.datasetReady,
  pageGeneration: () => tableStore.pageGeneration,
  schemaRevision: () => tableStore.revision?.schemaRevision ?? null,
  dataRevision: () => tableStore.revision?.dataRevision ?? null,
  contextGeneration: () => relationLookup.generation,
  relationSchema: () => relationLookup.schema,
  capabilities: () => relationLookup.capabilities,
  lookups: () => relationLookup.lookups,
  resetContext: () => relationLookup.reset(),
  loadContext: collection => relationLookupService.loadContext(collection),
  queryLookups: request => relationLookupService.queryLookups(request),
  acceptResult: (result, currentDataRevision, labelsOnly) => {
    if (!relationLookup.acceptLookup(result, currentDataRevision)) return false;
    return tableStore.applyLookupQueryResult(result, { labelsOnly: labelsOnly ?? relationLookup.lookups.length === 0 });
  },
  clearEditRejection: () => { if (!history.writeUncertain) editRejection.value = null; },
  reportError: content => message.error(content),
});

function openFieldManager(): void {
  if (!workspace.currentTable) return;
  fieldManagementOpen.value = true;
}

/**
 * Naive UI message API (requires NMessageProvider, which App.vue wraps around
 * WorkspaceView). Used to surface history.lastError so undo/redo failures are
 * not silent (e.g. when the host rejects an undo because of a stale digest).
 */
const realtimeTaskProgress = computed(() => {
  const progress = realtime.activeFormulaBackfill?.progress ?? 0;
  return Math.max(0, Math.min(100, Math.round(progress * 100)));
});
const realtimeTaskLabel = computed(() => {
  const task = realtime.activeFormulaBackfill;
  return task ? t(`realtime.task.${task.taskType}`) : "";
});

/**
 * Surface history failures as toasts. historyStore captures the message in
 * lastError when undo()/redo() throws (e.g. host rejects the inverse op); we
 * watch and toast, then rely on the next successful op or clear() to reset.
 */
watch(
  () => history.lastError,
  (err) => {
    if (err) message.error(err);
  },
);

watch(
  () => realtime.reconcileError,
  (error) => {
    if (error) message.warning(t("realtime.reconcileFailed", { error }));
  },
);

watch(
  () => realtime.latestTask?.eventId,
  () => {
    const task = realtime.latestTask;
    if (!task || task.taskType !== "formulaBackfill") return;
    if (task.state === "succeeded") {
      message.success(t("realtime.backfillSucceeded"));
    } else if (task.state === "failed") {
      message.error(t("realtime.backfillFailed", {
        error: task.error?.message ?? t("realtime.unknownError"),
      }));
    } else if (task.state === "cancelled") {
      message.warning(t("realtime.backfillCancelled"));
    }
  },
);

// Paste outcomes arrive asynchronously from the host. Opening the panel here
// keeps service/store code UI-agnostic while ensuring every non-idle state is
// visible to the user (preview, overflow, result, or error).
watch(
  () => paste.phase,
  (phase) => {
    if (phase !== "idle") ui.openPastePanel();
  },
);

watch(
  () => revisionHistory.appliedSequence,
  (sequence, previous) => {
    if (sequence <= previous) return;
    message.success(t("history.restoreSuccess"));
    // A server restore is a new revision, never a local Ctrl+Z history entry.
    refreshTable();
    revisionHistoryService.refresh();
  },
);

/**
 * Tabulator instance ref owned by WorkspaceView and shared with GridHost via
 * provide/inject. GridHost injects this ref and forwards it to useTabulator,
 * which populates it when the grid initializes. Null until the first page
 * arrives; read on each shortcut invocation so we always see the current
 * instance (useTabulator rebuilds it on table switch).
 */
const presetViewController = createPresetViewController({
  presentation: {
    service: useGridPresentationService(),
    identity: computed(() => workspaceSession.hasOpenWorkspace && !workspaceSession.isTransitioning
      && workspaceSession.activeWorkspaceId
      ? `${workspaceSession.activeWorkspaceId}:${workspaceSession.sessionEpoch}` : null),
  },
  workspace,
  table: tableStore,
  ui,
  presets: presetViews,
  query: viewQuery,
  service: presetVersionService,
  grid: createTabulatorDataSourceViewSource(tabulator,
    update => gridHost.value?.preserveSelection(update) ?? update()),
  executeQuery: (table, query) => {
    // A refresh can clear the dataset while the user can still change the
    // current view. Only the initial preset must precede a waiting navigation.
    const initialView = workspaceSession.hasOpenWorkspace && !presetViewController.canLocateRecord.value;
    // A refresh or reconnect can take over a pending restoration. Keep the
    // ordinary query current even while the exact-row override pauses Lookup.
    authoritativeLookups.recordQuery(query);
    if (referenceRead.value || referenceRestore.value || (!initialView && lookupProvenance.isLocatingRecord())) {
      if (clearReferenceGrid(true, query)) {
        // The correlated restoration now guards the page through failure and retry.
        ordinaryRequest.value = undefined;
        return;
      }
    }
    // The first unfiltered preset already matches the host's initial dataset.
    // Clearing a later filter, however, still needs a new authoritative page.
    const previous = ordinaryRequest.value;
    const initialDataset = initialView && previous?.awaitingScope === undefined
      && previous?.load !== tableStore.loadGeneration && !hasViewQuery(query);
    ordinaryRequest.value = initialDataset ? undefined : {
      table, load: tableStore.loadGeneration, page: tableStore.pageGeneration,
      initial: initialView || awaitingInitialFilter.value,
      moreGroups: (query.groupOffset ?? 0) > 0,
    };
    tableService.requestViewQuery(table, query);
  },
  refreshLookups: () => { void authoritativeLookups.refresh(); },
  reportError: error => message.error(error instanceof Error ? error.message : String(error)),
  defaultChangeIncompleteError: cause => new Error(t("views.defaultChangeIncomplete"), { cause }),
});
provide(GRID_PRESENTATION_KEY, {
  async restoreGrid() {
    await presetViewController.restoreGrid();
  },
  rowsRendered(grid) {
    // Wait until schema, saved layout and range restoration have all finished.
    const pending = committedPlacement;
    if (!pending || pending.tableId !== workspace.currentTable) return;
    const field = tableStore.schema?.find(column => column.fieldId === pending.fieldId);
    const placement = pending.placement;
    if (!field || !placeCreatedColumn(grid, field.name, placement?.anchor, placement?.side)) return;
    committedPlacement = null;
    void presetViewController.dispatch({ type: "presentation.changed" });
  },
  changed: () => { void presetViewController.dispatch({ type: "presentation.changed" }); },
});
const activePresetView = presetViewController.activeView;
const activeViewKind = computed(() => referenceGridTable.value !== null && referenceGridTable.value === workspace.currentTable
  ? "table" : presetViewController.activeKind.value);
const visibleRecordColumns = computed(() => {
  const visible = new Set(viewQuery.visibleFields);
  return tableStore.schema?.filter(column => visible.has(column.name)) ?? [];
});
const tableGridVisible = computed(() => tableSurfaceVisible.value && activeViewKind.value === "table");
// A wide table can outgrow the five-window cache without filling a screen.
const canBrowseRows = computed(() => tableGridVisible.value && canExecuteGridCommand()
  && referenceGridTable.value === null && !pendingOrdinaryPage.value && !tableService.isQueryPending()
  && tableStore.pages[0]?.table === workspace.currentTable);
const resultFiles = computed(() => {
  const table = workspace.currentTable;
  const scope = recordLinkScope.value;
  if (!scope || !table || fileLink.value || !tableSurfaceVisible.value || !referenceQueryReady.value
    || !tableStore.datasetReady || tableStore.loading || referenceGridTable.value !== null
    || referenceRestore.value || referenceRead.value || lookupProvenance.isLocatingRecord()) return null;
  const page = tableStore.pages[0];
  if (page?.table !== table || displacedPage()) return null;
  return recordFileSource(scope, table, collectionLabelOf(table) ?? table, tableStore.schema ?? [],
    viewQuery.toQuery(), page.querySnapshot, viewQuery.visibleFields);
});
// Keep only the source view's field IDs for this trip. A shared document can
// lead to another table, whose columns cannot describe the original results.
const awayLabels = shallowRef<{
  scope: RecordFileSource["scope"];
  schemaRevision: string;
  fields: readonly string[];
}>();
function currentRecordLabels(source: RecordFileSource): readonly string[] {
  const table = source.scope.tableId;
  if (recordLinkScope.value !== source.workspaceScope
    || !workspace.collections.some(item => item.collection === table)) return [];
  if (workspace.currentTable !== table) {
    const saved = awayLabels.value;
    return saved?.scope === source.scope ? saved.fields : [];
  }
  return currentMatchFields(source)?.slice(0, 2) ?? [];
}

// A return from another table can use saved labels for navigation. New
// links require the source table's current visible columns.
function currentMatchFields(source: RecordFileSource): readonly string[] | null {
  const table = source.scope.tableId;
  if (recordLinkScope.value !== source.workspaceScope || workspace.currentTable !== table
    || !workspace.collections.some(item => item.collection === table)) return [];
  // The file summary can settle first during realtime reconciliation. An
  // absent grid schema during that read is not an empty list of columns.
  if ((!tableStore.datasetReady && tableStore.loading) || presetViews.loading) return null;
  if (viewQuery.collection !== table || !tableStore.datasetReady || tableStore.pages[0]?.table !== table
    || presetViewController.presentationLoading.value || presetViews.error) return [];
  return visibleTextFieldIds(tableStore.schema ?? [], viewQuery.visibleFields);
}
// A user choosing a record can hide a column before switching tables.
// Capture that change before the new table replaces the source view.
watch(() => {
  const source = fileLink.value?.origin.recordSource ?? sourceFile.value?.origin.recordSource;
  if (!source || workspace.currentTable !== source.scope.tableId) return;
  const schemaRevision = tableStore.schemaRevision;
  return schemaRevision && source.workspaceScope === recordLinkScope.value
    ? { scope: source.scope, schemaRevision, fields: currentRecordLabels(source) }
    : null;
}, labels => {
  if (labels !== undefined) awayLabels.value = labels ?? undefined;
}, { flush: "sync" });
watch(() => workspace.collections, tables => {
  const source = awayLabels.value?.scope;
  if (source && !tables.some(item => item.collection === source.tableId)) awayLabels.value = undefined;
}, { flush: "sync" });
const fileResults = shallowRef<RecordFileSource | null>(null);
function openResultFiles(): void {
  if (!resultFiles.value) return;
  // An explicit table result supersedes a browser paused by a cancelled switch.
  pausedBrowser.value = undefined;
  fileResults.value = { ...resultFiles.value, presetId: presetViews.activePresetId };
  ui.navigate("files");
}
const resultReturnPending = presetViewController.resultReturnPending;
async function returnToResults(source: RecordFileSource): Promise<void> {
  const browser = fileBrowser.value;
  const table = source.scope.tableId;
  function canReturn(): boolean {
    if (resultReturnPending.value || source.workspaceScope !== recordLinkScope.value || ui.activeView !== "files"
      || platformViewsHidden.value || browser !== fileBrowser.value || browser?.visibleRecordSource !== source) return false;
    if (workspace.collections.some(item => item.collection === table)) return true;
    message.warning(t("files.results.tableUnavailable"));
    return false;
  }
  if (!canReturn()) return;
  // Navigation consumes the file source. Run it only after a successful
  // save, and only if this browser is still showing the original batch.
  function enterTable(): boolean {
    if (!canReturn()) return false;
    if (table !== workspace.currentTable) onSelect(table);
    else ui.navigate("tables");
    if (pendingOrdinaryPage.value) waitForResults();
    return true;
  }
  // The search used to choose a record can still be on screen, even when
  // the controls already show the original conditions. Retain an earlier
  // session guard and leave a confirmed round trip (including scroll) alone.
  function waitForResults(): void {
    if (awaitingInitialFilter.value) return;
    ordinaryRequest.value = {
      table, initial: true, load: tableStore.loadGeneration, page: tableStore.pageGeneration, moreGroups: false,
    };
    gridHost.value?.clearCellSelection();
    clearRecordSelection();
  }
  await presetViewController.restoreQuery(table, {
    ...source.ordering, keyword: source.scope.keyword, filters: source.scope.filters,
  }, waitForResults, source.presetId, enterTable);
  if (presetViews.dirty && !presetViews.error && canReturn()) message.warning(t("views.unsaved"));
}

const recordDocumentsEnabled = computed(() => !!workspace.currentTable && !!recordLinkScope.value
  && tableGridVisible.value && !tableStore.loading && contentRow.value !== null
  && !fileRecordPageBlocked.value);
watch(activeViewKind, kind => {
  if (kind !== "table") clearRecordSelection();
}, { flush: "sync" });
// A cursor reopen or realtime recovery can replace the entire window. Once
// submitted, the drawer owns the confirmed row until its receipt arrives.
// The grid remains free to load new pages and retire its selection.
const submittedRow = shallowRef<typeof contentRow.value>(null);
watch([contentPanel, () => recordPanel.value?.sourceWritePending], ([panel, pending]) => {
  if (panel !== "documents" || !fileLink.value) {
    submittedRow.value = null;
    return;
  }
  if (pending) {
    submittedRow.value = contentRow.value;
    return;
  }
  const row = submittedRow.value;
  submittedRow.value = null;
  if (row && (!recordDocumentsEnabled.value || row.rowKey !== contentRowKey.value)) {
    const failure = recordPanel.value?.sourceWriteError;
    if (failure) message.error(failure);
    contentPanel.value = null;
  }
}, { flush: "sync" });
watch([recordDocumentsEnabled, contentRowKey], ([enabled, key], [, previousKey]) => {
  if (submittedRow.value && tableGridVisible.value) return;
  if (contentPanel.value === "documents" && (!enabled || key !== previousKey)) contentPanel.value = null;
}, { flush: "sync" });
// Wait for the target table's preset to schedule its initial query, so it cannot supersede the exact record query.
watch(() => !workspaceSession.hasOpenWorkspace || (tableStore.datasetReady && presetViewController.canLocateRecord.value),
  ready => { referenceQueryReady.value = ready; }, { immediate: true, flush: "sync" });
const projectedPresetRows = computed(() => gridRowsSuspended.value ? [] : presetViewController.projectedRows.value);
const dateFieldOptions = presetViewController.dateFields;
const titleFieldOptions = presetViewController.titleFields;
const groupFieldOptions = presetViewController.groupFields;
const coverFieldOptions = presetViewController.coverFields;
const alternativeViewInteractionController = createAlternativeViewInteractionController({
  getActiveView: () => activePresetView.value,
  getSchema: () => tableStore.schema ?? [],
  getRows: () => tableStore.allRows,
  updateCell: (rowKey, column, oldValue, newValue, expectedDigest) => {
    mutationService.updateCell(rowKey, column, oldValue, newValue, expectedDigest);
  },
});
const kanbanInteraction = computed(() => alternativeViewInteractionController.kanbanState());
const calendarInteraction = computed(() => alternativeViewInteractionController.calendarState());
const timelineInteraction = computed(() => alternativeViewInteractionController.timelineState());

const pluginController = createWorkspacePluginController({
  workspace,
  table: tableStore,
  ui,
  plugins,
  service: pluginService,
  selectedRows: () => tabulator.value?.getSelectedData() ?? [],
  openHistory: selection => revisionHistoryService.open(selection),
  openFieldCreate: (tableId, anchor, side) => {
    draftPlacement = { tableId, anchor, side };
    void fieldSettingsService.openCreate(tableId);
  },
  openFieldEdit: (tableId, fieldId) => { void fieldSettingsService.openEdit(tableId, fieldId); },
  reportError: content => message.error(content),
  historyCellLabel: () => t("history.context.cell"),
  historyRowLabel: () => t("history.context.row"),
  riskLabel: risk => t(`plugin.risk.${risk}`),
  applicationOpen: { begin: (key, current) => pluginPrewarm.begin(key, current) },
});
const pluginTheme = pluginController.theme;
const pluginApplicationTasks = pluginController.applicationTasks;
const pluginActionTask = pluginController.actionTask;
const pluginActionTasks = pluginController.actionTasks;
const pluginAppNav = createPluginAppNavigation(plugins, ui);
const activePluginAppEntry = pluginAppNav.activeEntry;
function backFromPluginSurface(token: string): boolean {
  const isApplication = () => activePluginAppEntry.value?.surfaceToken === token;
  const isPanel = () => plugins.actionOpen && plugins.describedAction?.surface?.surfaceToken === token;
  if (!isApplication() && !isPanel()) return false;
  if (isApplication()) ui.closePluginApp(); else plugins.closeAction();
  return true;
}
function openPluginFieldProtection(token: string): boolean {
  const application = activePluginAppEntry.value;
  if (application?.surfaceToken !== token || showWorkspaceCenterScreen.value || workspaceSession.isTransitioning)
    return false;
  ui.openSettings("fieldProtection", application.pluginId);
  return true;
}
const dismissedReceiptStates = ref(new Map<string, string>());
watch(() => plugins.projectContextGeneration, () => dismissedReceiptStates.value.clear());
const closedPluginTaskReceipts = computed(() => {
  const visibleTokens = new Set<string>();
  if (!showWorkspaceCenterScreen.value && activePluginAppEntry.value)
    visibleTokens.add(activePluginAppEntry.value.surfaceToken);
  const panel = plugins.describedAction;
  if (plugins.actionOpen && panel?.surface
    && (panel.presentation === "custom" || panel.presentation === "headless"))
    visibleTokens.add(panel.surface.surfaceToken);
  return plugins.nativeTaskReceipts.filter(task => !visibleTokens.has(task.surfaceToken ?? "")
    && dismissedReceiptStates.value.get(task.taskId) !== task.state);
});
const activePluginAppKey = computed(() => activePluginAppEntry.value?.key ?? null);
const platformViewsHidden = computed(() =>
  showWorkspaceCenterScreen.value || activePluginAppEntry.value !== null);
watch(
  () => [ui.activePluginApp, activePluginAppEntry.value] as const,
  ([active, entry]) => {
    // Catalog-driven retirement (disable/uninstall/upgrade/missing package):
    // the entry disappears, so the viewport returns to the platform with a
    // recoverable notice instead of keeping a dead authorization on screen.
    if (active && !entry) {
      const current = pluginAppNav.entryByKey(`${active.pluginId}/${active.actionId}`);
      message.warning(current ? "插件入口已更新，请重新打开应用" : "插件入口已失效或被移除，已返回平台");
      ui.retirePluginApp();
    }
  },
);
/** Sidebar opens through the same controller as the toolbar, row context menu and plugin center. */
let pluginOpenAttempt = 0;
const pluginOpenCompletion = ref(0);
async function onOpenPluginApp(key: string): Promise<void> {
  const attempt = ++pluginOpenAttempt;
  try {
    await pluginController.dispatch({ type: "app.open", key });
  } finally {
    if (attempt === pluginOpenAttempt) pluginOpenCompletion.value = attempt;
  }
}

// #482 native host chrome: the always-reachable WPF row steers the trusted
// shell without any plugin involvement. 停止插件 retires every surface token
// host-side, so the web only has to leave plugin views and refresh entries.
// The unsubscribe is retained so unmount releases this view-instance handler;
// bridge.on appends Set entries, so remounts would otherwise stack consumers.
const stopPluginChrome = hostBridge.on("host.pluginChrome", payload => {
  const action = payload.action;
  if (action !== "stopped" && action !== "returnPlatform" && action !== "manage") return;
  if (action === "stopped" || plugins.describedAction?.presentation !== "headless") plugins.closeAction();
  ui.closePluginApp();
  if (action === "manage") ui.navigate("plugins");
  if (action === "stopped") void pluginService.list().catch(() => undefined);
});
const toolbarPluginActions = pluginController.toolbarActions;
const pluginContextMenu = pluginController.rowMenu;
const columnContextMenu = pluginController.columnMenu;
const columnContextOptions = pluginController.columnMenuOptions;
const gridContextOptions = pluginController.rowMenuOptions;
const historyScopeLabel = computed(() => {
  const selected = revisionHistory.selection;
  if (selected.scope === "multiple") return t("history.scope.multiple");
  if (selected.scope === "row") return t("history.scope.row", { item: selected.itemId ?? "—" });
  if (selected.scope === "cell") {
    return t("history.scope.cell", { item: selected.itemId ?? "—", field: selected.field ?? "—" });
  }
  return t("history.scope.table");
});
const historyFieldOptions = computed(() => (tableStore.schema ?? []).map((column) => ({
  label: column.title || column.name,
  value: column.name,
  fieldId: column.fieldId ?? undefined,
})));

const insertRowDisabled = computed(() => !mutationService.canInsertRow());
const requiredInsertColumns = computed(() => mutationService.requiredInsertColumns());

function closeInsertDialog(): void {
  insertDialogGeneration++;
  insertDialogOpen.value = false;
  insertDialogBusy.value = false;
}

function requestInsertRow(): void {
  if (insertRowDisabled.value) return;
  editRejection.value = null;
  if (requiredInsertColumns.value.length === 0) {
    void mutationService.insertRow({});
    return;
  }
  insertDialogGeneration++;
  insertDialogOpen.value = true;
}

async function submitInsertRow(values: Readonly<Record<string, unknown>>): Promise<void> {
  if (insertRowDisabled.value || insertDialogBusy.value) return;
  const generation = insertDialogGeneration;
  insertDialogBusy.value = true;
  editRejection.value = null;
  const saved = await mutationService.insertRow(values);
  if (generation !== insertDialogGeneration) return;
  insertDialogBusy.value = false;
  if (saved) closeInsertDialog();
}

function clearRecordSelection(): void {
  gridHost.value?.clearLocatedRow();
  contentRowKey.value = null;
  revisionHistory.setSelection({ scope: "table" });
}

function onGridSelection(payload: Parameters<typeof onHistorySelection>[0]): void {
  // Column rebuilds can replay the retired one-record window after a
  // failed restore. A replacement row can already be selected meanwhile.
  if (payload.scope !== "table" && gridRowsSuspended.value) return;
  if (fileRecordPageBlocked.value && payload.rowKey !== undefined) return;
  if (payload.rowKey !== undefined && retiringRowKey.value === String(payload.rowKey)) return;
  // A deferred layout can invalidate a range even while the grid is hidden.
  if (payload.scope !== "table") {
    if (!tableGridVisible.value) return;
    if (lookupProvenance.isLocatingRecord()) {
      // A selection made while waiting cannot choose a record, but a visible
      // multi-cell range must still block a whole-table history request.
      if (payload.scope === "multiple") revisionHistory.setSelection({ scope: "multiple" });
      return;
    }
  }
  onHistorySelection(payload);
}

function onHistorySelection(payload: {
  scope: "row" | "cell" | "multiple" | "table";
  rowKey?: string | number;
  field?: string;
}): void {
  if (payload.scope === "table") {
    clearRecordSelection();
    return;
  }
  if (payload.scope === "multiple") {
    // Several cells may share one row. Never reuse the last cell for a range spanning records.
    contentRowKey.value = payload.rowKey ?? null;
    revisionHistory.setSelection({ scope: "multiple" });
    return;
  }
  if (payload.rowKey === undefined) return;
  contentRowKey.value = payload.rowKey;
  revisionHistory.setSelection(payload.scope === "row"
    ? { scope: "row", itemId: String(payload.rowKey) }
    : { scope: "cell", itemId: String(payload.rowKey), field: payload.field });
}

function openCurrentHistory(): void {
  let selected = revisionHistory.selection;
  if (
    selected.scope === "cell"
    && tableStore.schema
    && !tableStore.schema.some((column) => column.name === selected.field)
  ) {
    // A workspace restore can replace the schema while Tabulator is retiring
    // its previous range. Do not send that stale physical field name to the
    // new history authority; the only honest surviving scope is the table.
    revisionHistory.setSelection({ scope: "table" });
    selected = revisionHistory.selection;
  }
  if (selected.scope === "multiple") return;
  revisionHistoryService.open({ ...selected, scope: selected.scope });
}

let viewMounted = false;
let businessConsumersInitialized = false;
let startupWorkspaceDecisionMade = false;
let recoveryGeneration = 0;
let recoveryTableLookupDirty = false;
let stopRecoveryDataInvalidation: (() => void) | null = null;
let stopTableChanges: (() => void) | null = null;
let stopImportSubmissions: (() => void) | null = null;

function retireRendererRecovery(): void {
  recoveryGeneration += 1;
}

function onRealtimeRecovered(): void {
  awayLabels.value = undefined;
  // A posted recovery may arrive after local draining starts. Keep its task
  // projection in tableService, but do not start reads against a retiring
  // workspace. The next opened projection initializes the new workspace.
  if (workspaceSession.enabled
    && (workspaceSession.isTransitioning || !workspaceSession.hasOpenWorkspace)) return;
  const ticket = ++recoveryGeneration;
  recoveryTableLookupDirty = true;
  // Each consumer starts independently. The host never waits for these local
  // reads before continuing its realtime stream, and no combined "recovered"
  // acknowledgement is reported back across the bridge.
  startTableLookupRecovery(ticket);
}

// Only a recovery that starts a read can replace a manual refresh. A failed
// selection or preset may need that refresh to supply the missing schema.
function startTableLookupRecovery(ticket: number): boolean {
  const collection = workspace.currentTable;
  if (!collection) {
    // There is no rendered table page to reconcile. A later selection follows
    // the normal authoritative table/Relation/Lookup load path.
    if (ticket === recoveryGeneration) recoveryTableLookupDirty = false;
    return false;
  }
  // A real workspace restores its saved query asynchronously. Keep recovery
  // dirty until that notify read is queued, so it cannot cancel our correlated
  // read or make recovery use the pre-restoration filters.
  if (workspaceSession.hasOpenWorkspace && presetViewController.presentationLoading.value) return false;
  void recoverCurrentTableAndLookups(ticket, collection);
  return true;
}

async function recoverCurrentTableAndLookups(ticket: number, collection: string): Promise<void> {
  const reloaded = await tableService.reloadCurrentQuery();
  if (ticket !== recoveryGeneration || !recoveryTableLookupDirty || reloaded !== "applied") return;
  // beginContext intentionally clears a relation edit draft. Recovery must
  // preserve the user's work and leave this local segment dirty instead.
  if (relationLookup.draft) return;
  const contextAccepted = await relationLookupService.loadContext(collection);
  if (
    ticket !== recoveryGeneration
    || !recoveryTableLookupDirty
    || !contextAccepted
    || relationLookup.draft
  ) return;
  const lookupApplied = await authoritativeLookups.refresh();
  if (ticket !== recoveryGeneration || !recoveryTableLookupDirty || !lookupApplied) return;
  recoveryTableLookupDirty = false;
}

function resumeDirtyTableLookupRecovery(): boolean {
  if (!recoveryTableLookupDirty || relationLookup.draft || !workspace.currentTable) return false;
  return startTableLookupRecovery(++recoveryGeneration);
}

function applyWorkspaceStartupPolicy(): void {
  if (!viewMounted || startupWorkspaceDecisionMade) return;
  const decision = decideWorkspaceStartup(
    workspaceSession.enabled,
    workspaceSession.hasOpenWorkspace,
    ui.workspaceStartupPolicy,
    workspaceSession.workspaces,
  );
  if (decision.kind === "wait") return;
  startupWorkspaceDecisionMade = true;
  if (decision.kind === "open") {
    void workspaceSessionUi.open(decision.workspaceId);
    return;
  }
  showWorkspaceCenter.value = decision.kind === "workspaceCenter";
}

function initializeBusinessConsumers(): void {
  if (
    businessConsumersInitialized
    || !viewMounted
    || workspaceSessionUi.activationPending.value
    || (workspaceSession.enabled && !workspaceSession.hasOpenWorkspace)
  ) {
    return;
  }
  businessConsumersInitialized = true;
  // Subscribe each service to its inbound host events. bridge.on APPENDS a
  // Set entry per subscription (multiple legal consumers may coexist), so
  // every business service here is released in onBeforeUnmount and a
  // repeated init on the same instance cannot duplicate its handlers.
  workspaceService.init();
  tableService.init(onRealtimeRecovered);
  stopImportSubmissions = importManagement.observeSubmissions(() => ui.activeView === "imports");
  // This listener retires only a local in-flight recovery receipt. The table
  // service still processes normal data.changed immediately.
  stopRecoveryDataInvalidation = hostBridge.on("data.changed", retireRendererRecovery);
  stopTableChanges = hostBridge.on("data.changed", (payload) => {
    const saved = awayLabels.value;
    if (saved && payload?.tableId === saved.scope.tableId && payload.schemaRevision !== saved.schemaRevision) {
      awayLabels.value = undefined;
    }
    if (typeof payload?.tableId === "string") {
      // 本地最后修改时间仅供展示。定位失效依据是收到的变更及其影响范围。
      ui.touchTable(payload.tableId);
      retireChangedLocation(payload.tableId);
    }
  });
  // Source writes reconcile through tableService/mutationService. Target-only
  // writes refresh Relation display metadata in place; a full table reload
  // would discard cursor windows and interfere with edits awaiting receipts.
  relationLookupService.init((change, labelsOnly) => {
    if (labelsOnly) {
      void authoritativeLookups.refreshLabels();
    } else if (change.tableId !== workspace.currentTable && relationLookup.lookups.length === 0) {
      void authoritativeLookups.refresh();
    }
    // Target-table writes change relation labels, not the current table's
    // schema: refresh the open picker's candidates and staged labels without
    // replacing the user's selection.
    const relatedCollection = relationEditor.value.descriptor?.relatedCollection;
    if (relationEditor.value.show && relatedCollection
      && [relatedCollection, workspace.currentTable].includes(change.tableId)) {
      void relationEditorController.dispatch({ type: "targets.refresh" });
    }
  });
  pasteService.init(mutationService.recordPasteResult);
  mutationService.init(
    (error) => {
      if (error.kind !== "cancelled") editRejection.value = error;
    },
    (result) => { void relationEditorController.dispatch({ type: "pending.complete", result }); },
  );
  tableAdminService.init(async (tableId) => {
    workspace.selectTable(tableId);
    await fieldSettingsService.openCreate(tableId);
  });
  errorRouter.init();
  pluginService.init();
  void pluginService.list().catch(() => undefined);
  // App.vue gates this workspace until the host runtime is ready. Re-announce
  // business readiness means subscriptions are installed, not that any query
  // or recovery has completed. The host can now replay database state and start SSE.
  hostBridge.notify("app.ready", { phase: "business" });
}

watch(
  () => [workspaceSession.enabled, workspaceSession.hasOpenWorkspace] as const,
  initializeBusinessConsumers,
);
// `reloadCurrentQuery` validates its own response, but a post-flush table
// selection can still happen after it resolves and before the root recovery
// coroutine resumes. Retire that coroutine synchronously at the ownership
// boundary so it cannot beginContext for the table it no longer owns.
watch(
  () => workspace.currentTable,
  retireRendererRecovery,
  { flush: "sync" },
);
watch(
  presetViewController.presentationLoading,
  loading => { if (!loading) resumeDirtyTableLookupRecovery(); },
);
watch(
  () => relationLookup.draft,
  (draft, previousDraft) => {
    if (!draft && previousDraft) resumeDirtyTableLookupRecovery();
  },
  { flush: "sync" },
);
watch(
  () => [
    workspaceSession.enabled,
    workspaceSession.hasOpenWorkspace,
    workspaceSession.workspaces,
    ui.workspaceStartupPolicy,
  ] as const,
  applyWorkspaceStartupPolicy,
);

onMounted(() => {
  viewMounted = true;
  applyWorkspaceStartupPolicy();
  initializeBusinessConsumers();
});

onBeforeUnmount(() => {
  viewMounted = false;
  dismissLocationNotice();
  void lookupProvenance.dispatch({ type: "scope.retire" });
  workspaceSearchNavigation.retire();
  workspaceSearch.reset();
  clipboardCommandsAlive = false;
  clipboardGeneration += 1;
  if (importHistoryPollHandle !== null) {
    window.clearInterval(importHistoryPollHandle);
    importHistoryPollHandle = null;
  }
  retireRendererRecovery();
  stopRecoveryDataInvalidation?.();
  stopRecoveryDataInvalidation = null;
  stopTableChanges?.();
  stopTableChanges = null;
  stopImportSubmissions?.();
  stopImportSubmissions = null;
  stopPluginChrome();
  unregisterWorkspaceEpochReset();
  mutationService.dispose();
  pasteService.dispose();
  workspaceService.dispose();
  tableAdminService.dispose();
  errorRouter.dispose();
  tableService.dispose();
  relationLookupService.dispose();
  revisionHistoryService.dispose();
  pluginController.dispose();
  pluginService.dispose();
  fieldSettingsService.dispose();
  attachmentModalLifecycle.dispose();
  jsonModalLifecycle.dispose();
  structuredDialogFocus.dispose();
});

/**
 * Inline cell-edit handler for GridHost. Tabulator fires cellEdited AFTER the
 * cell value is already changed, so oldValue was captured up-front in the
 * cellEditing callback (see createGrid.buildOptions). We forward the full
 * (rowKey, column, oldValue, newValue) tuple to mutationService.updateCell,
 * which notifies the host; the host's `table.editCommitted` inbound event
 * then applies the canonical result to tableStore.
 */
function onCellEdited(
  rowKey: number | string,
  column: string,
  oldValue: unknown,
  newValue: unknown,
  expectedDigest: string | null = null,
) {
  mutationService.updateCell(
    rowKey,
    column,
    oldValue,
    newValue,
    expectedDigest,
  );
}

/**
 * Inline-edit validation-failure handler for GridHost. When local validation
 * rejects an edit (e.g. too many fractional digits for the column's scale), the
 * grid has already rolled the cell back; we surface a toast so the rejection is
 * not silent. The value was never forwarded to the mutation service.
 */
function onValidationError(
  _rowKey: number | string,
  column: string,
  error: string,
) {
  message.error(`${column}: ${error}`);
}

/** Sidebar: select a table from the list. */
function onSelect(name: string) {
  clearReferenceGrid(false);
  // history.clear() now happens inside tableService.selectTable so EVERY table
  // context reset clears the stack (select + refresh + any future caller).
  tableService.selectTable(name);
  revisionHistoryService.invalidate();
  revisionHistory.reset();
  ui.rememberTable(name);
  ui.navigate("tables");
}

// Returning to a browser page and locating a specific revision both read
// history through the same protected operation, which can also decline as busy.
const historyRead = shallowRef<{ documentId: string; failed: boolean } | null>(null);
const historyReadFailed = computed(() => !!historyRead.value?.failed
  && historyRead.value.documentId === documentWorkspace.primaryEntry?.documentId);
watch([recordLinkScope, () => ui.activeView, platformViewsHidden, () => documentWorkspace.inspectorTab], () => {
  historyRead.value = null;
}, { flush: "sync" });
// A list refresh replaces entries and then rebinds their handles. Observe the
// settled document ID, so a transient missing handle cannot clear a real failure.
watch(() => documentWorkspace.primaryEntry?.documentId, id => {
  if (historyRead.value?.documentId !== id) historyRead.value = null;
});

async function executeFileAction(action: WorkspaceV2UiAction): Promise<boolean | null> {
  if (action.method !== "fileHistory.readTree") return workspaceSessionUi.execute(action);
  const read = { documentId: action.params.documentId, failed: historyReadFailed.value };
  historyRead.value = read;
  const loaded = await workspaceSessionUi.execute(action);
  // The panel and the navigation warning belong to the very same read.
  if (historyRead.value !== read || documentWorkspace.primaryEntry?.documentId !== read.documentId) return null;
  historyRead.value = loaded ? null : { documentId: read.documentId, failed: true };
  return loaded;
}

const workspaceSearchNavigation = createWorkspaceSearchNavigation({
  resolveHit: (hit) => workspaceSearch.resolveHit(hit),
  getDocuments: () => documentWorkspace.entries,
  getDocumentPhase: () => documentWorkspace.listPhase,
  dispatchDocument: (intent) => documentWorkspaceService.dispatch(intent),
  selectDocument: (index) => documentWorkspace.selectAt(index),
  showDocumentHistory: () => documentWorkspace.showInspector("history"),
  readDocumentHistory: documentId => executeFileAction({
    method: "fileHistory.readTree",
    params: { documentId },
  }),
  warnHistoryFailed: () => message.warning(t("recordLinks.historyFailed")),
  setLookupNavigation: (target) => {
    if (target.source.collection !== referenceGridTable.value) clearReferenceGrid(false);
    fieldManagementOpen.value = false;
    void lookupProvenance.dispatch({ type: "source.locate", target });
  },
  navigate: (view) => ui.navigate(view),
  warnStale: () => message.warning(t("workspaceSearch.open.stale")),
  reportInvalid: () => message.error(t("workspaceSearch.open.invalid")),
});

function retireChangedLocation(tableId: string): void {
  // The store can have accepted the page while the grid is still replacing
  // data or scrolling. Returning to Files retires that navigation synchronously.
  const origin = referenceRead.value?.unlinked;
  if (!origin || sourceFile.value?.origin !== origin || !lookupProvenance.isLocatingRecord()) return;
  if (!affectsRecordScope(origin.recordSource.scope, tableId, relationLookup.schema)) return;
  message.warning(t("files.results.changed"));
  resumeFile(origin);
}

async function readLocatedRecord(
  primaryKey: string, itemId: string, isCurrent: () => boolean, mode: "reference" | "record",
) {
  const query = { filters: [{ field: primaryKey, operator: "eq" as const, value: itemId }], sorts: [], offset: 0, limit: 1 };
  if (mode !== "reference") sourceFile.value = null;
  // Record search also installs a temporary one-record window. Use its
  // primary-key filter for Lookup projections until the user returns to the view.
  referenceGridTable.value = workspace.currentTable;
  // Keep the original page across replacements until a read actually succeeds.
  const displaced = displacedPage();
  const refreshing = displaced && "rowKey" in displaced && displaced.rowKey === itemId;
  const withdrawing = referenceRestore.value !== null || referenceRead.value?.withdrawing === true || !refreshing;
  const read: ReferenceRead = { itemId, displaced, withdrawing };
  referenceRead.value = read;
  referenceRestore.value = null;
  // Retire older Lookup projections before installing the raw one-record window.
  authoritativeLookups.setQueryOverride(null);
  const stillCurrent = () => referenceRead.value === read && isCurrent();
  const origin = lookupProvenance.isLocatingRecord() ? sourceFile.value?.origin : null;
  const unlinked = origin && !("page" in origin) ? origin : null;
  let changed = false;
  const result = await tableService.reloadCurrentQuery({
    query, isCurrent: stillCurrent,
    // The click receipt can be delayed while a related record or direct use
    // changes. Revalidate the same selection after the key read, before publication.
    beforeApply: unlinked ? async page => {
      const { scope, workspaceScope } = unlinked.recordSource;
      if (workspaceScope !== recordLinkScope.value || page.table !== scope.tableId) return false;
      if (page.rows.length !== 1 || String(page.rows[0]?.rowKey) !== itemId) {
        changed = true;
        return false;
      }
      // From this point a change may overtake even a matching version reply.
      read.unlinked = unlinked;
      const response = await hostBridge.request("document.recordSelectionVersionRequested", scope);
      const version = parseRecordSelectionVersion(response, scope.tableId);
      if (!version) return false;
      changed = version !== unlinked.recordVersion;
      return !changed;
    } : undefined,
  });
  if (!stillCurrent()) return "retired" as const;
  if (unlinked && result === "failed") {
    message.warning(t(changed ? "files.results.changed" : "files.results.readError"));
    resumeFile(unlinked);
    return "retired" as const;
  }
  if (result === "applied") {
    referenceRead.value = { ...read, displaced: { rowKey: itemId }, withdrawing: false };
    authoritativeLookups.setQueryOverride(query);
    void authoritativeLookups.refresh();
  } else if (mode === "record") {
    referenceRead.value = null;
    clearRecordSelection();
    restoreOrdinaryPage(read.displaced);
  } else if (result === "retired") {
    clearReferenceGrid();
  }
  return result;
}

function locateDocumentReference(tableId: string, recordId: string, origin?: FileReferenceOrigin): void {
  if (!recordLinkScope.value || ui.activeView !== "files") return;
  if (origin && (origin.page.workspaceScope !== recordLinkScope.value
    || origin.page.documentId !== documentWorkspace.primaryEntry?.documentId)) return;
  // A late restoration of the previous table must not cancel the new preset's navigation.
  if (tableId !== referenceGridTable.value) clearReferenceGrid(false);
  sourceFile.value = origin ? { recordId, origin } : null;
  requestReferenceRow(tableId, recordId);
}

function locateUnlinked(recordId: string, origin: RecordResultsOrigin): void {
  const source = origin.recordSource;
  if (platformViewsHidden.value || ui.activeView !== "files" || source.workspaceScope !== recordLinkScope.value) return;
  const table = source.scope.tableId;
  if (!workspace.collections.some(item => item.collection === table)) {
    message.warning(t("files.results.tableUnavailable"));
    return;
  }
  if (table !== referenceGridTable.value) clearReferenceGrid(false);
  sourceFile.value = { recordId, origin };
  requestReferenceRow(table, recordId);
}

function chooseRecordForFile(origin: FileReferenceOrigin): void {
  const entry = documentWorkspace.singleSelectedEntry;
  if (!canLinkFromFile.value || !recordLinkScope.value || ui.activeView !== "files" || platformViewsHidden.value
    || origin.page.workspaceScope !== recordLinkScope.value || origin.page.documentId !== entry?.documentId
    || documentWorkspace.phase !== "ready" || documentWorkspace.renewingGrants || entry.status !== "active") return;
  // Only a new selection made in this trip may become the target.
  contentPanel.value = null;
  gridHost.value?.clearCellSelection();
  clearRecordSelection();
  fieldManagementOpen.value = false;
  fileLink.value = {
    origin, label: entry.relativePath,
    source: { documentId: entry.documentId, revisionId: origin.location?.revisionId ?? null },
  };
  ui.navigate("tables");
}

function finishFileLink(saved?: RecordDocumentLinkSnapshot): void {
  const pending = fileLink.value;
  if (!pending || pending.origin.page.workspaceScope !== recordLinkScope.value || ui.activeView !== "tables") return;
  const { origin } = pending;
  const target = submittedRow.value ?? (recordDocumentsEnabled.value ? contentRow.value : null);
  if (saved && (contentPanel.value !== "documents" || !target
    || saved.link.tableId !== workspace.currentTable || saved.link.recordId !== String(target.rowKey)
    || saved.link.documentId !== origin.page.documentId)) return;
  contentPanel.value = null;
  fileLink.value = null;
  // A newly saved use may belong outside the list the reader left.
  const { versionScope, documentId, workspaceScope } = origin.page;
  const mode = saved?.link.revisionId == null ? "follow" : "pinned";
  const page = versionScope && mode !== versionScope
    ? { documentId, workspaceScope, offset: 0, ...(origin.page.detail ? { detail: origin.page.detail } : {}) }
    : origin.page;
  resumeFile(saved
    ? { ...origin, page: {
      ...page, linkId: saved.link.linkId, tableId: saved.link.tableId,
      recordId: saved.link.recordId, locateCreated: true,
    } }
    : origin);
}

function locateSourceFile(origin: FileReferenceOrigin): void {
  workspaceSearchNavigation.openDocument(
    origin.page.documentId, origin.location?.revisionId, origin.location?.material, origin.tab,
  );
}

function returnToSourceFile(): void {
  const origin = sourceFile.value?.origin;
  if (!origin || !referenceGridTable.value || workspace.currentTable !== referenceGridTable.value) return;
  const scope = "page" in origin ? origin.page.workspaceScope : origin.recordSource.workspaceScope;
  if (scope !== recordLinkScope.value) return;
  // Leaving Tables restores the original query and keeps its export guard until it succeeds.
  resumeFile(origin);
}

function resumeFile(origin: FileReturn): void {
  // The batch is a read against its own table. The record just visited
  // may belong to a different table sharing the same original.
  fileResume.value = origin;
  if ("page" in origin && origin.location) {
    locateSourceFile(origin);
  } else ui.navigate("files");
}

// Resetting the grid closes the drawer that owns the write receipt.
// A later data refresh must not weaken an earlier schema invalidation.
let afterLinkWrite: { table: string; scope: string; options: TableRefreshOptions } | null = null;
watch(() => recordPanel.value?.sourceWritePending, pending => {
  if (pending || !afterLinkWrite) return;
  const { table, scope, options } = afterLinkWrite;
  afterLinkWrite = null;
  if (!viewMounted || workspace.currentTable !== table || recordLinkScope.value !== scope) return;
  // A failed write normally reports inline. Keep the reason visible when
  // the deferred refresh removes the selection and closes that drawer.
  const failure = recordPanel.value?.sourceWriteError;
  if (failure && fileLink.value && contentPanel.value === "documents") message.error(failure);
  tableService.refresh(options);
});

function refreshReferencePage(reason: ProjectionRefresh): boolean {
  const dataOnly = reason === "refresh-data";
  if (reason !== "page-applied") {
    const table = workspace.currentTable;
    const scope = recordLinkScope.value;
    if (table && scope && fileLink.value && contentPanel.value === "documents" && recordPanel.value?.sourceWritePending) {
      const previous = afterLinkWrite?.table === table && afterLinkWrite.scope === scope ? afterLinkWrite.options : null;
      afterLinkWrite = { table, scope, options: mergeDeferredRefreshOptions(previous, { preserveHistory: dataOnly }) };
      return true;
    }
    afterLinkWrite = null;
  }
  const table = referenceGridTable.value;
  if (table === null || table !== workspace.currentTable) return false;
  if (!dataOnly) {
    // This ordinary page may be what makes a newer navigation ready. Its
    // watcher runs after the page callback, before any exact read has started.
    if (reason === "page-applied" && lookupProvenance.isWaitingForRecordQuery()) return false;
    clearReferenceGrid(false);
    return false;
  }
  if (ordinaryRequest.value?.awaitingScope) return true;
  if (referenceRestore.value) {
    // The user already left the one-record page. Retry only the current view,
    // even if the previous attempt failed while the old row was still visible.
    if (!lookupProvenance.isLocatingRecord()) restoreOrdinaryPage(referenceRestore.value.restoreFrom);
  } else if (ui.activeView === "tables") {
    // A navigation waiting for its first read already observes the fresh schema.
    if (referenceRead.value) void lookupProvenance.dispatch({
      type: "reference.refresh", source: { collection: table, itemId: referenceRead.value.itemId },
    });
  } else {
    clearReferenceGrid();
  }
  return true;
}

function requestReferenceRow(tableId: string, recordId: string): void {
  // An explicit new navigation may retry a failed context for the already selected table.
  if (workspace.currentTable === tableId && relationLookup.collection === tableId
    && relationLookup.error !== null && !relationLookup.loading) {
    void relationLookupService.loadContext(tableId);
  }
  referenceGridTable.value = tableId;
  fieldManagementOpen.value = false;
  void lookupProvenance.dispatch({ type: "source.locate", target: {
    source: { collection: tableId, collectionLabel: tableId, itemId: recordId, recordLabel: recordId,
      fieldId: "", fieldLabel: "", value: null },
    open: "documentReference", fieldId: null,
  } });
}

function locatePath(item: FilePathChange): void {
  if (!recordLinkScope.value || ui.activeView !== "files") return;
  workspaceSearchNavigation.openDocument(item.documentId, item.effectiveRevisionId, false, "preview", item.currentPath);
}

function locateMaterial(documentId: string, revisionId: string): void {
  if (!recordLinkScope.value || ui.activeView !== "files") return;
  workspaceSearchNavigation.openDocument(documentId, revisionId, true);
}

function locateLinkedDocument(documentId: string, revisionId?: string): void {
  if (!recordLinkScope.value || contentPanel.value === null) return;
  contentPanel.value = null;
  workspaceSearchNavigation.openDocument(documentId, revisionId);
}

// True when a correlated ordinary query now owns the page. A newer filter
// replaces a pending restore without enabling export of the old single row.
function clearReferenceGrid(restore = true, query?: TableQuery): boolean {
  sourceFile.value = null;
  void lookupProvenance.dispatch({ type: "reference.retire" });
  if (restore && referenceRestore.value?.pending && !query) return true;
  if (referenceGridTable.value === null && referenceRestore.value === null) return false;
  const restoreFrom = restore ? referenceRestore.value?.restoreFrom ?? referenceRead.value?.displaced : undefined;
  clearRecordSelection();
  dismissLocationNotice();
  referenceRead.value = null;
  referenceRestore.value = null;
  return restoreOrdinaryPage(restoreFrom, query);
}

function restoreOrdinaryPage(restoreFrom: DisplacedPage | undefined, query = viewQuery.toQuery()): boolean {
  const tableId = referenceGridTable.value;
  const scope = recordLinkScope.value;
  // Retire ranges created during the read, including when the ordinary
  // page was already current and no replacement query is needed.
  if (scope && workspace.currentTable === tableId) gridHost.value?.clearCellSelection();
  if (restoreFrom === undefined || !scope || workspace.currentTable !== tableId) {
    referenceGridTable.value = null;
    authoritativeLookups.setQueryOverride(undefined);
    return false;
  }
  const restoration = { restoreFrom, pending: true };
  referenceRestore.value = restoration;
  authoritativeLookups.setQueryOverride(null);
  const isCurrent = () => referenceRestore.value === restoration && recordLinkScope.value === scope
    && workspace.currentTable === tableId && referenceGridTable.value === tableId;
  void tableService.reloadCurrentQuery({ query, isCurrent }).then(result => {
    if (!isCurrent()) return;
    if (result !== "applied") {
      if (reopeningCursor.value) {
        tableStore.setError(t("recordLinks.restoreViewFailed"), "query");
      }
      // Keep export guarded until the ordinary view has actually arrived.
      referenceRestore.value = { restoreFrom, pending: false };
      return;
    }
    referenceRestore.value = null;
    referenceGridTable.value = null;
    authoritativeLookups.recordQuery(query);
    authoritativeLookups.setQueryOverride(undefined);
    void authoritativeLookups.refresh();
  });
  return true;
}

watch(tableSurfaceVisible, visible => {
  if (visible) return;
  dismissLocationNotice();
  void lookupProvenance.dispatch({ type: "scope.retire" });
  clearReferenceGrid();
}, { flush: "sync" });
watch(() => workspace.currentTable, table => {
  dismissLocationNotice();
  if (table !== ordinaryRequest.value?.table) ordinaryRequest.value = undefined;
  if (table !== referenceGridTable.value) clearReferenceGrid(false);
}, { flush: "sync" });
watch(recordLinkScope, (scope, previous) => {
  awayLabels.value = undefined;
  // Preserve only the query, never entries or grants. A rejected switch can
  // visit the workspace center before the user returns to the same session.
  if (previous && workspaceSession.isTransitioning && fileBrowser.value) {
    pausedBrowser.value = { scope: previous, settings: fileBrowser.value.browserSettings() };
  } else if (scope && pausedBrowser.value?.scope !== scope) pausedBrowser.value = undefined;
  fileResume.value = null;
  fileResults.value = null;
  workspaceSearchNavigation.retire();
  // A cancelled switch reloads the preset, even in the same session. The
  // table owns this wait: reselecting it or reloading its schema can retire
  // a located row before the ordinary view has issued a single query.
  const table = workspace.currentTable;
  if (previous && workspaceSession.isTransitioning && table) {
    ordinaryRequest.value = { table, initial: true, awaitingScope: previous };
    if (referenceGridTable.value === table) {
      sourceFile.value = null;
      clearRecordSelection();
      dismissLocationNotice();
      referenceRead.value = null;
      referenceRestore.value = {
        restoreFrom: { unconfirmedPage: tableStore.pageGeneration }, pending: true,
      };
      authoritativeLookups.setQueryOverride(null);
    } else clearReferenceGrid(false);
  } else if (!scope || ordinaryRequest.value?.awaitingScope !== scope) {
    ordinaryRequest.value = undefined;
    clearReferenceGrid(false);
  } else if (!tableStore.schema) {
    // An interrupted load lost its query when the presentation reset.
    // Retire any waiting location so it cannot consume the column reload.
    clearReferenceGrid(false);
    tableService.refresh({ preserveHistory: true });
  }
  if (scope === null) {
    void lookupProvenance.dispatch({ type: "scope.retire" });
  }
}, { flush: "sync" });

function refreshContentRow(): void {
  if (!refreshReferencePage("refresh-data")) refreshTable();
}

function refreshTable(): void {
  if (referenceGridTable.value !== null) {
    clearReferenceGrid();
    return;
  }
  if (!history.writeUncertain) editRejection.value = null;
  // The retained recovery path already issues one correlated reload and then
  // negotiates Relation/Lookup. Do not race it with the legacy notify refresh.
  if (resumeDirtyTableLookupRecovery()) return;
  tableService.refresh();
  if (workspace.currentTable) void relationLookupService.loadContext(workspace.currentTable);
}

/** Sidebar: open the create-table modal (reset form + flip UI flag). */
function onNewTable() {
  if (workspaceSession.enabled && !workspaceSession.hasOpenWorkspace) {
    message.warning(t("createTable.workspaceRequired"));
    return;
  }
  admin.openCreate();
  ui.openCreate();
}

/** Sidebar: open the host admin window. */
function onOpenAdmin() {
  tableAdminService.openAdmin();
}

function onOpenTableFromHome(name: string) {
  onSelect(name);
}

/** Sidebar: 复制表 —— 单一闭合意图经权威服务复制，前端不做伪复制。 */
async function onDuplicateTable(collection: string, displayName: string, scope?: import("@/contracts").TableCopyScope): Promise<void> {
  try {
    if (await tableAdminService.duplicateTable(collection, displayName, scope)) {
      message.success("已复制数据表。");
    }
  } catch (error) {
    if (admin.creation?.kind === "duplicate") message.warning(t("createTable.check.copyUnknown"));
    else message.error(error instanceof Error ? error.message : "复制数据表失败。");
  }
}

async function onVerifyCreation(): Promise<void> {
  const name = admin.creation?.name;
  if (name && await tableAdminService.verifyCreation()) {
    message.success(t("createTable.check.confirmed", { name }));
  }
}

function onAcknowledgeCreation(): void {
  admin.acknowledgeCreation();
  if (!admin.creation) ui.closeCreate();
}

const pageTitle = computed(() => {
  if (activePluginAppEntry.value) return activePluginAppEntry.value.label;
  if (ui.activeView === "home") return t("nav.home");
  if (ui.activeView === "imports") return t("nav.imports");
  if (ui.activeView === "settings") return t("nav.settings");
  if (ui.activeView === "files") return t("nav.files");
  if (ui.activeView === "search") return t("nav.search");
  if (ui.activeView === "plugins") return t("nav.plugins");
  if (ui.activeView === "conflicts") return t("workspaceV2.nav.conflicts");
  return t("nav.tables");
});

function dismissVisibleReceipts() {
  for (const task of closedPluginTaskReceipts.value) {
    dismissedReceiptStates.value.set(task.taskId, task.state);
  }
}

const receiptTimers = new Map<string, number>();
watch(closedPluginTaskReceipts, receipts => {
  const completed = new Set(receipts.filter(task => task.state === "succeeded" && !task.result?.warnings.length).map(task => task.taskId));
  for (const [id, timer] of receiptTimers) {
    if (!completed.has(id)) {
      window.clearTimeout(timer);
      receiptTimers.delete(id);
    }
  }
  for (const id of completed) {
    if (!receiptTimers.has(id)) receiptTimers.set(id, window.setTimeout(() => {
      dismissedReceiptStates.value.set(id, "succeeded");
      receiptTimers.delete(id);
    }, 8000));
  }
}, { immediate: true });
onBeforeUnmount(() => { for (const timer of receiptTimers.values()) window.clearTimeout(timer); });
// #596 surface lifecycle: declared applications keep a hidden read-only frame in the
// background while the Host grants their token in background; the click reuses it. Every
// other entry (undeclared, at the background cap, promoted) uses the legacy viewport above.
const pluginPrewarm = createPluginAppPrewarm({
  entries: pluginAppNav.entries,
  activeToken: computed(() => showWorkspaceCenterScreen.value ? null : activePluginAppEntry.value?.surfaceToken ?? null),
  navigation: () => ui.navigationRevision,
  refresh: () => void pluginService.list().catch(() => undefined),
});
/** `close` carries the token of the frame that emitted it: the user left the visible application only when that token is
 * the active one; a hidden frame's self-close retires its own token, and a replaced frame's late close retires nothing. */
function onPrewarmSlotClose(key: string, token: string): void {
  if (pluginPrewarm.isActive(key, token)) ui.closePluginApp(); else pluginPrewarm.selfClose(key, token);
}
/** The legacy viewport's close is the user leaving only when it comes from the entry's current token. */
function onLegacyViewportClose(token: string): void {
  if (activePluginAppEntry.value?.surfaceToken === token) ui.closePluginApp();
}
/** The active application's slot: when present it is the visible frame, so the legacy viewport stays out. */
const activePrewarmSlot = computed(() =>
  pluginPrewarm.slots.value.find(slot => slot.entry.surfaceToken === activePluginAppEntry.value?.surfaceToken) ?? null);
/** The plugin center's 运行 button joins the same funnel; its command context carries no row selection. */
const openPluginApplication = (pluginId: string, actionId: string): Promise<boolean> =>
  pluginController.openApplication(`${pluginId}/${actionId}`, []);

const unregisterWorkspaceEpochReset = registerWorkspaceEpochReset(
  "workspace-view-v1-consumers",
  ({ previousWorkspaceId, previousSessionEpoch, nextWorkspaceId, nextSessionEpoch }) => {
    // A rejected switch may reopen the origin at a new epoch. Only its
    // browser settings survive. Closing or entering another workspace clears them.
    const paused = pausedBrowser.value;
    const target = workspaceSession.targetWorkspaceId;
    if (paused && nextWorkspaceId && nextWorkspaceId === previousWorkspaceId
      && target && target !== nextWorkspaceId && paused.scope === `${previousWorkspaceId}:${previousSessionEpoch}`) {
      const scope = `${nextWorkspaceId}:${nextSessionEpoch}`;
      const { settings } = paused;
      const source = settings.recordSource;
      pausedBrowser.value = { scope, settings: source
        ? { ...settings, recordSource: { ...source, workspaceScope: scope } }
        : settings };
    } else pausedBrowser.value = undefined;
    retireRendererRecovery();
    void structuredCellDialogs.dispatch({ type: "attachment.close" });
    void structuredCellDialogs.dispatch({ type: "json.close" });
    void lookupProvenance.dispatch({ type: "scope.retire" });
    void relationEditorController.dispatch({ type: "scope.retire" });
    contentPanel.value = null;
    contentRowKey.value = null;
    workspace.clear();
    tableStore.reset();
    history.clear();
    workspaceSearch.reset();
    workspaceSearchNavigation.retire();
    relationLookup.reset();
    presetViews.clearPresets();
    realtime.reset();
    ui.setWorkspaceNamespace(nextWorkspaceId);
    importManagement.retire();
    importSourceGrant.value = null;
    importsBoundTable.value = null;
  },
);

// ---------------------------------------------------------------------------
// Keyboard shortcuts (Task M5). useKeyboard registers a document-level
// keydown listener; the callbacks below translate each shortcut into a
// service call. Copy/paste/delete read the active Tabulator range — guarded
// so they no-op cleanly when there is no selection or no table loaded.
// ---------------------------------------------------------------------------

const {
  selection: textSelection, opening: transformOpening, checking: transformChecking,
  error: transformError, open: openTransform, cancel: cancelTransform, confirm: confirmTransform,
} = useTextTransform({
  rangeToken: userCellRangeToken,
  readRange: () => tabulator.value?.getRanges().length === 1
    ? gridInteractions.readActiveRange()
    : null,
  available: () => gridAvailable() && paste.phase === "idle",
  report: text => message.warning(text),
  apply: () => { void tableInteractions.dispatch({ type: "paste.confirm" }); },
});

function transformSelection(): void {
  if (canExecuteGridCommand() && !isGridTextInteractionActive()) void openTransform();
}

// #465: retire in-flight clipboard commands whenever the effective command
// context changes (view, overlay, workspace session or table), so a late
// read can never re-enter after a switch-back.
watch(
  () => [
    canExecuteGridCommand(),
    tableStore.loadGeneration,
    tableStore.pageGeneration,
    tableStore.revision,
    workspaceSession.activeWorkspaceId,
    workspaceSession.sessionEpoch,
    workspace.currentTable,
  ] as const,
  () => { clipboardGeneration += 1; },
  { flush: "sync" },
);

function guardClipboardPointer(event: PointerEvent): void {
  // Preserve editor focus and text selection until the click guard runs.
  if (isGridTextInteractionActive()) event.preventDefault();
}

/** Explicit menu actions share the keyboard context; only focus is exempt. */
function dispatchMenuClipboard(intent: "menu.copy" | "menu.paste"): void {
  if (!canExecuteGridCommand() || isGridTextInteractionActive()) return;
  void tableInteractions.dispatch({ type: intent });
}

useKeyboard({
  isTableContext: canExecuteGridCommand,
  isGridKeyTarget: target => gridHost.value?.isGridKeyTarget(target) ?? false,
  onCopy: () => void tableInteractions.dispatch({ type: "keyboard.copy" }),
  onPaste: () => void tableInteractions.dispatch({ type: "keyboard.paste" }),
  onDelete: () => void tableInteractions.dispatch({ type: "keyboard.delete" }),
  onSelectAll: () => void tableInteractions.dispatch({ type: "keyboard.selectAll" }),
  onEditCell: () => void tableInteractions.dispatch({ type: "keyboard.editCell" }),
  onRefresh: refreshTable,
  onNewTable,
  onHelp: () => ui.openShortcuts(),
  // Ctrl+Z / Ctrl+Shift+Z route through mutationService.performUndo /
  // performRedo (NOT history.undo directly): the service sets a suppress
  // guard so the host's confirmation round-trip does not push a duplicate
  // entry that would clear the redo stack.
  onUndo: () => void mutationService.performUndo(),
  onRedo: () => void mutationService.performRedo(),
});
const pluginPrintScope = installPluginPrintScope(() =>
  !showWorkspaceCenterScreen.value && !isForegroundOverlayOpen()
    && !workspaceSession.isTransitioning ? activePluginAppEntry.value : null);
watch(() => [activePluginAppEntry.value?.surfaceToken, showWorkspaceCenterScreen.value,
  isForegroundOverlayOpen(), workspaceSession.sessionEpoch, workspaceSession.isTransitioning],
() => pluginPrintScope.clear(), { flush: "sync" });
onBeforeUnmount(() => pluginPrintScope.dispose());

watch([() => ui.activeView, platformViewsHidden, recordLinkScope, canLinkFromFile], ([view, hidden, scope, writable]) => {
  if (fileLink.value && (view !== "tables" || hidden || !writable || fileLink.value.origin.page.workspaceScope !== scope)) {
    contentPanel.value = null;
    fileLink.value = null;
  }
}, { flush: "sync" });

// Leaving either end of a search navigation also invalidates same-tick, late replies.
watch([() => ui.activeView, platformViewsHidden], ([view, hidden], [previous]) => {
  if (previous === "search" && (hidden || view !== "search")) {
    workspaceSearch.retireResolution();
    workspaceSearchNavigation.retire();
  } else if (previous === "files" && (hidden || view !== "files")) {
    fileResume.value = null;
    fileResults.value = null;
    workspaceSearchNavigation.retire();
  }
}, { flush: "sync" });
</script>

<template>
  <div class="workspace">
    <AppNavigation
      :plugin-apps="pluginAppNav.entries.value.map(entry => ({ key: entry.key, label: entry.label }))"
      :active-plugin-app-key="activePluginAppKey"
      :plugin-open-completion="pluginOpenCompletion"
      @navigate="onNavigate"
      @open-admin="onOpenAdmin"
      @open-help="ui.openShortcuts"
      @open-plugin-app="onOpenPluginApp"
    />
    <section class="app-surface" :class="`density-${ui.density}`">
      <header class="app-header">
        <div class="app-title">
          <WorkspaceSwitcher
            v-if="workspaceSession.enabled"
            @switch="workspaceSessionUi.open"
            @center="ui.closePluginApp(); showWorkspaceCenter = true"
          />
          <span v-else>VibeTable</span>
          <i></i>
          <strong>{{ pageTitle }}</strong>
        </div>
        <div v-if="!activePluginAppEntry && ui.activeView === 'tables' && activeViewKind === 'table'" class="grid-clipboard-actions">
          <NButton
            size="tiny"
            secondary
            data-testid="grid-menu-copy"
            :disabled="!canUseGridClipboard"
            :title="t('workspace.clipboard.menu.copy')"
            @pointerdown="guardClipboardPointer"
            @click="dispatchMenuClipboard('menu.copy')"
          >{{ t("workspace.clipboard.menu.copy") }}</NButton>
          <NButton
            size="tiny"
            secondary
            data-testid="grid-menu-paste"
            :disabled="!canUseGridClipboard"
            :title="t('workspace.clipboard.menu.paste')"
            @pointerdown="guardClipboardPointer"
            @click="dispatchMenuClipboard('menu.paste')"
          >{{ t("workspace.clipboard.menu.paste") }}</NButton>
          <NButton
            size="tiny"
            secondary
            data-testid="grid-menu-transform"
            :disabled="gridRowsSuspended || transformOpening"
            :title="t('transform.choose')"
            @pointerdown="guardClipboardPointer"
            @click="transformSelection"
          >{{ t("transform.open") }}</NButton>
        </div>
        <ConnectionPill v-if="!workspaceSession.enabled" @reconnect="openDatabase" />
      </header>
      <div class="view-stack">
        <WorkspaceCenter
          v-if="showWorkspaceCenterScreen"
          @action="workspaceSessionUi.execute"
          @open="workspaceSessionUi.open($event.workspaceId)"
        />
        <HomeView
          v-show="!platformViewsHidden && ui.activeView === 'home'"
          @open-table="onOpenTableFromHome"
          @new-table="onNewTable"
          @open-admin="onOpenAdmin"
        />
        <div v-show="!platformViewsHidden && ui.activeView === 'tables'" class="tables-view">
          <AppSidebar
            @select="onSelect"
            @new-table="onNewTable"
            @request-delete="tableInteractions.dispatch({ type: 'table.requestDelete', table: $event })"
            @duplicate="onDuplicateTable"
          />
          <main class="main">
            <div v-if="admin.creation" class="table-creation-strip">
              <span :title="admin.creation.name">{{ admin.creation.name }}</span>
              <NButton size="small" data-testid="table-verify-narrow" @click="onNewTable">
                {{ t(`createTable.check.${admin.creation.kind}`) }}
              </NButton>
            </div>
            <div v-if="fileLink" class="reference-actions file-link" data-testid="file-record-choice">
              <strong :title="fileLink.label">{{ fileLink.label }}</strong>
              <span>{{ t("recordLinks.chooseRow") }}</span>
              <NButton size="small" type="primary" data-testid="file-record-confirm"
                :disabled="!recordDocumentsEnabled" @click="recordDocumentsEnabled && (contentPanel = 'documents')">
                {{ t("recordLinks.reviewLink") }}
              </NButton>
              <NButton size="small" data-testid="file-record-cancel" @click="finishFileLink()">
                {{ t("recordLinks.cancelChoice") }}
              </NButton>
            </div>
            <AppToolbar
              :plugin-actions="toolbarPluginActions"
              :history-scope-label="historyScopeLabel"
              :history-disabled="revisionHistory.selection.scope === 'multiple'"
              :insert-row-disabled="insertRowDisabled"
              :record-documents-enabled="recordDocumentsEnabled"
              :data-io-busy="dataIoBusy"
              :data-io-progress="dataIoService.progress.value?.message"
              @select-table="onSelect"
              @refresh="refreshTable"
              @insert-row="requestInsertRow"
              @open-help="ui.openShortcuts"
              @open-history="openCurrentHistory"
              @open-archived-history="revisionHistoryService.open({ scope: 'archived' })"
              @open-field-manager="openFieldManager"
              @open-content="contentPanel = 'content'"
              @open-record-documents="recordDocumentsEnabled && (contentPanel = 'documents')"
              @cancel-data-task="cancelDataTask"
              @plugin-action="pluginController.dispatch({ type: 'action.open', key: $event })"
            />
            <div v-if="workspace.currentTable" class="table-view-tools">
              <DataSourceViewBar
                :collection="workspace.currentTable"
                :views="presetViews.presets"
                :active-id="presetViews.activePresetId"
                :loading="presetViews.loading"
                :capture-disabled="!tableStore.schema"
                :dirty="presetViews.dirty"
                :fields-active="fieldManagementOpen"
                :workspace-key="workspaceSession.activeWorkspaceId ?? ''"
                :error="presetViews.error"
                :import-disabled="dataIoBusy || !canImportTableData"
                :export-disabled="dataIoBusy || !canExportTableData || exportRangeUnconfirmed"
                @export-data="!exportRangeUnconfirmed && exportTableData($event)"
                :date-fields="dateFieldOptions"
                :title-fields="titleFieldOptions"
                :group-fields="groupFieldOptions"
                :cover-fields="coverFieldOptions"
                @fields="openFieldManager"
                @reset="clearReferenceGrid(); fieldManagementOpen = false; presetViewController.dispatch({ type: 'view.reset' })"
                @create="clearReferenceGrid(); fieldManagementOpen = false; presetViewController.dispatch({ type: 'view.create', request: $event })"
                @switch="clearReferenceGrid(); fieldManagementOpen = false; presetViewController.dispatch({ type: 'view.switch', view: $event })"
                @save="presetViewController.dispatch({ type: 'view.save', view: $event })"
                @duplicate="(view, name) => presetViewController.dispatch({ type: 'view.duplicate', view, name })"
                @rename="(view, name) => presetViewController.dispatch({ type: 'view.rename', view, name })"
                @delete="presetViewController.dispatch({ type: 'view.delete', view: $event })"
                @set-default="presetViewController.dispatch({ type: 'view.setDefault', view: $event })"
                @reload="presetViewController.dispatch({ type: 'view.reload' })"
                @import-data="importTableData"
                @open-import-management="enterImportManagement"
              />
              <ViewQueryControls
                v-if="workspace.currentTable && !fieldManagementOpen"
                :columns="tableStore.schema ?? []"
                :sorts="viewQuery.sorts"
                :filters="viewQuery.filters"
                :groups="viewQuery.groups"
                :summaries="viewQuery.summaries"
                :visible-fields="viewQuery.visibleFields"
                :keyword="viewQuery.search"
                :density="ui.density"
                @density-change="density => presetViewController.dispatch({ type: 'density.changed', density })"
                :frozen-fields="presetViewController.frozenFields.value"
                :presentation-error="presetViewController.presentationError.value"
                :disabled="presetViewController.presentationLoading.value"
                @keyword-change="keyword => presetViewController.dispatch({ type: 'keyword.changed', keyword })"
                @freeze="(field, frozen) => presetViewController.dispatch({ type: 'column.frozen', field, frozen })"
                @reload-presentation="presetViewController.dispatch({ type: 'presentation.reload' })"
                :relations="relationLookup.schema?.normalizedRelations ?? []"
                :lookups="relationLookup.lookups"
                :search-relation-targets="relationEditorController.searchFilterTargets"
                @change="presetViewController.dispatch({ type: 'definition.changed', definition: $event })"
              />
            </div>
            <section
              v-if="pendingRelationCreation && workspace.currentTable === pendingRelationCreation.targetCollection"
              class="relation-create-notice"
              role="status"
              aria-live="polite"
              data-testid="relation-create-return-notice"
            >
              <span>
                正在为“{{ pendingRelationCreation.relationLabel }}”完整创建目标记录；
                下一条成功创建的记录将自动关联并返回原表。
              </span>
              <NButton size="tiny" quaternary @click="relationEditorController.dispatch({ type: 'pending.cancel' })">
                取消并返回
              </NButton>
            </section>
            <ViewGroupPanel
              v-if="workspace.currentTable && !fieldManagementOpen && !referenceGridTable && (!pendingOrdinaryPage || continuingGroups)"
              :loading-more="continuingGroups && tableService.isQueryPending()"
              :rows="tableStore.viewGroups"
              :groups="viewQuery.groups"
              :summaries="viewQuery.summaries"
              :columns="tableStore.schema ?? []"
              :has-more="tableStore.hasMoreViewGroups"
              :collapsed-keys="viewQuery.collapsedGroupKeys"
              @more="presetViewController.dispatch({ type: 'groups.loadMore' })"
              @toggle="presetViewController.dispatch({ type: 'group.toggle', key: $event })"
            />
            <section
              v-if="editRejection"
              class="edit-rejection-notice"
              role="status"
              aria-live="polite"
              data-testid="edit-rejection-notice"
            >
              <span>{{ editRejectionText }}</span>
              <NButton
                size="tiny"
                type="warning"
                secondary
                data-testid="edit-rejection-reload"
                @click="refreshTable"
              >
                {{ t("workspace.editRejected.reload") }}
              </NButton>
              <NButton
                size="tiny"
                quaternary
                :aria-label="t('common.close')"
                @click="editRejection = null"
              >
                {{ t("common.close") }}
              </NButton>
            </section>
            <section
              v-if="realtime.activeFormulaBackfill"
              class="realtime-task"
              role="status"
              aria-live="polite"
              data-testid="realtime-task-progress"
            >
              <div class="realtime-task-copy">
                <strong>{{ realtimeTaskLabel }}</strong>
                <span>{{ t("realtime.backfillHint") }}</span>
              </div>
              <div
                class="realtime-progress-track"
                role="progressbar"
                :aria-label="realtimeTaskLabel"
                aria-valuemin="0"
                aria-valuemax="100"
                :aria-valuenow="realtimeTaskProgress"
              >
                <i :style="{ width: `${realtimeTaskProgress}%` }"></i>
              </div>
              <b>{{ realtimeTaskProgress }}%</b>
            </section>
            <div v-if="!workspace.currentTable" class="table-empty" data-testid="table-empty">
              <span><NIcon :size="21"><FilePlus2 /></NIcon></span>
              <h2>{{ t("table.empty.title") }}</h2>
              <p>{{ workspace.lastError ?? t("table.empty.description") }}</p>
              <div class="table-empty__actions">
                <NButton type="primary" size="small" @click="onNewTable">{{ t("sidebar.newTable") }}</NButton>
                <!-- 无表时视图栏入口不可达：飞书 .base 导入只需活动工作区且会
                     自建表，空状态保留导入管理入口；有表时不重复展示。 -->
                <NButton
                  size="small"
                  quaternary
                  data-testid="table-empty-import"
                  @click="enterImportManagement"
                >导入管理</NButton>
              </div>
            </div>
            <template v-else>
              <FieldManagementView
                v-if="fieldManagementOpen"
                :columns="tableStore.schema ?? []"
                @edit="workspace.currentTable && fieldSettingsService.openEdit(workspace.currentTable, $event)"
                @create="workspace.currentTable && fieldSettingsService.openCreate(workspace.currentTable, 'text')"
              />
              <div v-if="referenceGridTable === workspace.currentTable && referenceGridTable !== null" class="reference-actions">
                <NButton v-if="sourceFile" size="small" type="primary" secondary
                  data-testid="document-reference-return" @click="returnToSourceFile">
                  {{ "page" in sourceFile.origin ? t("recordLinks.returnToFile") : t("files.results.returnToBatch") }}
                </NButton>
                <NButton size="small" data-testid="document-reference-exit" :disabled="referenceRestore?.pending"
                  @click="clearReferenceGrid()">
                  {{ referenceRestore && !referenceRestore.pending ? t("recordLinks.retryView") : t("recordLinks.restoreView") }}
                </NButton>
                <small v-if="referenceRestore" role="status">
                  {{ referenceRestore.pending ? t("recordLinks.restoringView") : t("recordLinks.restoreViewFailed") }}
                </small>
                <small v-else>{{ t("recordLinks.exportHint") }}</small>
              </div>
              <GridHost
                ref="gridHost"
                v-show="activeViewKind === 'table' && !fieldManagementOpen && !gridRowsSuspended"
                :inert="gridRowsSuspended || undefined"
                :suspend-rows="gridRowsSuspended"
                :overlay-open="isWorkspaceOverlayOpen()"
                :on-cell-edited="onCellEdited"
                :insert-row-disabled="insertRowDisabled"
                @selection-change="onGridSelection"
                :on-validation-error="onValidationError"
                @row-context="pluginController.dispatch({ type: 'rowMenu.open', ...$event })"
                @column-context="pluginController.dispatch({ type: 'columnMenu.open', ...$event })"
                @relation-edit="relationEditorController.dispatch({ type: 'editor.open', ...$event })"
                @attachment-open="structuredCellDialogs.dispatch({ type: 'attachment.open', ...$event })"
                @json-edit="structuredCellDialogs.dispatch({ type: 'json.open', ...$event })"
                @lookup-source="lookupProvenance.dispatch({ type: 'source.navigate', source: $event })"
				@lookup-source-page="lookupProvenance.dispatch({ type: 'sources.open', page: $event })"
                @view-query-change="presetViewController.dispatch({ type: 'runtime.changed', query: $event })"
                @window-boundary="!pendingOrdinaryPage && tableService.loadNextWindow()"
                @create-field="workspace.currentTable && fieldSettingsService.openCreate(workspace.currentTable, 'text')"
                @insert-first-row="requestInsertRow"
              />
              <div v-if="awaitingInitialFilter && !referenceGridTable && !fieldManagementOpen" class="reference-actions" role="status">
                <template v-if="tableStore.error">
                  <small>{{ tableStore.error }}</small>
                  <NButton size="small" @click="refreshContentRow">{{ t("recordLinks.retryView") }}</NButton>
                </template>
                <small v-else>{{ t("recordLinks.restoringView") }}</small>
              </div>
              <RecordCalendarView
                v-show="!fieldManagementOpen"
                @open-record="openRecordDetails"
                v-else-if="activeViewKind === 'calendar' && activePresetView"
                :rows="projectedPresetRows"
                :schema="tableStore.schema ?? []"
                :view="activePresetView"
                :interaction-enabled="calendarInteraction.enabled"
                :movable-records="calendarInteraction.movableRecords"
                @intent="alternativeViewInteractionController.dispatch($event)"
              />
              <RecordTimelineView
                v-show="!fieldManagementOpen"
                @open-record="openRecordDetails"
                v-else-if="activeViewKind === 'timeline' && activePresetView"
                :rows="projectedPresetRows"
                :schema="tableStore.schema ?? []"
                :view="activePresetView"
                :interaction-enabled="timelineInteraction.enabled"
                :movable-records="timelineInteraction.movableRecords"
                @intent="alternativeViewInteractionController.dispatch($event)"
              />
              <RecordKanbanView
                v-show="!fieldManagementOpen"
                v-else-if="activeViewKind === 'kanban' && activePresetView"
                :rows="projectedPresetRows"
                :schema="tableStore.schema ?? []"
                :view="activePresetView"
                :interaction-enabled="kanbanInteraction.enabled"
                :lane-options="kanbanInteraction.lanes"
                :lookup-definitions="relationLookup.lookups"
                :relations="relationLookup.schema?.normalizedRelations ?? []"
                @card-move="alternativeViewInteractionController.dispatch({ type: 'kanban.card.move', ...$event })"
              />
              <RecordGalleryView
                v-show="!fieldManagementOpen"
                v-else-if="activeViewKind === 'gallery' && activePresetView"
                :rows="projectedPresetRows"
                :schema="tableStore.schema ?? []"
                :view="activePresetView"
                :lookup-definitions="relationLookup.lookups"
                :relations="relationLookup.schema?.normalizedRelations ?? []"
              />
            </template>
            <div v-if="workspace.currentTable && tableStore.datasetReady && !fieldManagementOpen && !gridRowsSuspended"
              class="table-summary">
              <span data-testid="table-summary">{{ tableRowSummary }}</span>
              <NButton v-if="canBrowseRows && tableStore.earlierRows" text type="primary" size="tiny"
                data-testid="table-first-window" :disabled="tableStore.windowLoading"
                @click="tableService.refresh({ preserveHistory: true })">
                {{ t("toolbar.earlierRows", { count: tableStore.earlierRows }) }}
              </NButton>
              <NButton v-if="canBrowseRows && tableStore.hasMoreWindows && tableStore.nextCursor" text type="primary" size="tiny"
                data-testid="table-load-more" :loading="tableStore.windowLoading" @click="tableService.loadNextWindow">
                {{ t("toolbar.loadMoreRows") }}
              </NButton>
              <NButton v-if="referenceGridTable === null && !fileLink && (!workspaceSession.enabled || workspaceSession.fileHistoryEnabled)"
                text type="primary" size="tiny" data-testid="table-result-files" :disabled="!resultFiles"
                :title="t(resultFiles ? 'files.results.hint' : 'files.results.pending')" @click="openResultFiles">
                <template #icon><NIcon :size="14"><Files /></NIcon></template>
                {{ t("files.results.open") }}
              </NButton>
            </div>
          </main>
        </div>
        <div v-if="!platformViewsHidden && ui.activeView === 'imports'" class="imports-page">
          <!-- 从数据表进入时绑定来源表：一键返回，不打断导入上下文。 -->
          <section
            v-if="importsBoundTableLabel"
            class="imports-context-strip"
            data-testid="imports-context-strip"
          >
            <span>导入管理 · 来自数据表「{{ importsBoundTableLabel }}」</span>
            <NButton
              size="tiny"
              secondary
              data-testid="imports-return-table"
              @click="returnToImportsBoundTable"
            >返回数据表</NButton>
          </section>
          <ImportManagementView
            v-bind="importManagementProps"
            @new-import="startManagedImport"
            @new-base-import="startBaseImport"
            @create-table="startSheetImport"
            @cancel-source="cancelManagedImportSource"
            @choose-target="chooseImportTarget"
            @refresh="importManagement.refresh()"
            @cancel-task="cancelImportTask"
            @open-target="openImportTarget"
            @open-source-target="openSourceImportTarget"
          />
        </div>
        <SettingsView
          v-show="!platformViewsHidden && ui.activeView === 'settings'"
          :workspace-center-open="showWorkspaceCenterScreen"
          @reconnect="openDatabase"
          @open-help="ui.openShortcuts"
          @workspace-v2-action="workspaceSessionUi.execute"
        />
        <!-- A workspace transition retires the exact file lookup before its old page.
             Reopen the browser from its query only once the active session is known. -->
        <FileWorkspaceView
          v-if="!platformViewsHidden && ui.activeView === 'files'
            && !workspaceSession.isTransitioning && !workspaceSessionUi.activationPending.value"
          :locating-file="workspaceSearchNavigation.locatingFile.value"
          :requested-revision-id="workspaceSearchNavigation.requestedRevisionId.value"
          :confirmed-document-id="workspaceSearchNavigation.confirmedDocumentId.value"
          :source-revision-id="workspaceSearchNavigation.sourceRevisionId.value"
          ref="fileBrowser"
          :resume="fileResume"
          :record-source="fileResults"
          :filter-lookup="relationLookupService"
          :return-pending="resultReturnPending"
          :return-error="presetViews.dirty ? presetViews.error : null"
          :resolve-record-labels="currentRecordLabels"
          :resolve-match-fields="currentMatchFields"
          @return-to-results="returnToResults"
          :resume-list="pausedBrowser?.scope === recordLinkScope ? pausedBrowser.settings : undefined"
          @resume-consumed="fileResume = null; pausedBrowser = undefined"
          @locate-source-file="locateSourceFile"
          :workspace-scope="recordLinkScope"
          @locate-record="locateDocumentReference"
          :create-from-documents="tableAdminService.createFromDocuments"
          @open-ledger="onSelect"
          @locate-unlinked="locateUnlinked"
          @choose-record="chooseRecordForFile"
          @locate-material="locateMaterial"
        @locate-path="locatePath"
          @exit-location="workspaceSearchNavigation.retire()"
          @retry-location="workspaceSearchNavigation.retryLocation"
          @refresh-documents="documentWorkspaceService.refreshChangedDocuments"
          @intent="documentWorkspaceService.dispatch"
          :history-read-failed="historyReadFailed"
          @workspace-v2-action="executeFileAction"
        />
        <WorkspaceSearchView
          v-if="!platformViewsHidden && ui.activeView === 'search'"
          @open="workspaceSearchNavigation.open"
        />
        <ConflictCenterView
          v-if="!platformViewsHidden && ui.activeView === 'conflicts' && workspaceSession.conflictEnabled"
          @action="workspaceSessionUi.execute"
        />
        <PluginCenterView
          v-if="!platformViewsHidden && ui.activeView === 'plugins'"
          :list-catalog="pluginService.list"
          :open-application="openPluginApplication"
        />
        <PluginAppViewport
          v-if="!showWorkspaceCenterScreen && activePluginAppEntry && !activePrewarmSlot"
          :key="activePluginAppEntry.surfaceToken"
          :src="activePluginAppEntry.src"
          :surface-token="activePluginAppEntry.surfaceToken"
          :title="activePluginAppEntry.label"
          :theme="pluginTheme"
          :navigate-back="backFromPluginSurface"
          :open-field-protection="openPluginFieldProtection"
          :tasks="pluginApplicationTasks"
          @resolve="(decision, taskId) => pluginController.dispatch({ type: 'interaction.resolve', taskId, decision })"
          @cancel="pluginController.dispatch({ type: 'task.cancel', taskId: $event })"
          @close="onLegacyViewportClose"
          @manage="ui.closePluginApp(); ui.navigate('plugins')"
        />
        <!-- #596: every lifecycle-declaring application keeps exactly one frame here; the
             active one is the same element that was pre-warmed, so a click never reloads. -->
        <div v-if="pluginPrewarm.slots.value.length" class="plugin-app-prewarm" aria-label="插件应用">
          <PluginAppViewport
            v-for="slot in pluginPrewarm.slots.value"
            :key="slot.entry.surfaceToken"
            data-testid="plugin-app-prewarm-slot"
            :data-phase="slot.phase"
            :class="slot.phase === 'foreground' ? 'plugin-app-prewarm-slot--foreground' : null"
            :active="slot.phase === 'foreground'"
            :phase="slot.phase"
            :src="slot.entry.src"
            :surface-token="slot.entry.surfaceToken"
            :title="slot.entry.label"
            :theme="pluginTheme"
            :navigate-back="backFromPluginSurface"
            :open-field-protection="openPluginFieldProtection"
            :tasks="pluginApplicationTasks"
            @resolve="(decision, taskId) => pluginController.dispatch({ type: 'interaction.resolve', taskId, decision })"
            @cancel="pluginController.dispatch({ type: 'task.cancel', taskId: $event })"
            @close="token => onPrewarmSlotClose(slot.key, token)"
            @ready="token => pluginPrewarm.markReady(slot.key, token)"
            @manage="ui.closePluginApp(); ui.navigate('plugins')"
          />
        </div>
      </div>
      <section v-if="closedPluginTaskReceipts.length" data-testid="closed-plugin-task-receipts"
        class="closed-plugin-task-receipts" aria-label="已关闭插件页面的任务回执">
        <div class="receipt-heading"><strong>已关闭插件页面的任务回执</strong><span>关闭页面不代表写入已取消，请核对结果，勿重复执行。</span>
          <button type="button" data-testid="dismiss-receipts" @click="dismissVisibleReceipts">
            {{ closedPluginTaskReceipts.length > 1 ? "关闭全部通知" : "关闭通知" }} ×
          </button>
        </div>
        <article v-for="task in closedPluginTaskReceipts" :key="task.taskId">
          <div class="receipt-source">{{ task.pluginId }} / {{ task.actionId }}
            <button v-if="closedPluginTaskReceipts.length > 1" type="button" @click="dismissedReceiptStates.set(task.taskId, task.state)">{{ t("pluginTask.dismissReceipt") }}</button>
          </div>
          <PluginTaskList :tasks="[task]" variant="app"
            @cancel="pluginController.dispatch({ type: 'receipt.cancel', taskId: $event })" />
        </article>
      </section>
    </section>
    <InsertRowDialog
      v-if="insertDialogOpen"
      :show="insertDialogOpen"
      :columns="requiredInsertColumns"
      :display-columns="tableStore.schema ?? []"
      :busy="insertDialogBusy"
      :disabled="insertRowDisabled"
      :error="editRejection?.kind === 'not_writable' ? editRejectionText : editRejection?.message ?? null"
      @submit="submitInsertRow"
      @close="closeInsertDialog"
    />
    <RecordDetailsDrawer
      :row="detailRow"
      :columns="tableStore.schema ?? []"
      :lookups="relationLookup.lookups"
      :relations="relationLookup.schema?.normalizedRelations ?? []"
      @close="detailRowKey = null"
    />
    <ContentRecordPanel
      ref="recordPanel"
      :show="contentPanel !== null"
      :documents-only="contentPanel === 'documents'"
      :source-document="contentPanel === 'documents' ? fileLink?.source : undefined"
      @linked="finishFileLink"
      :primary-display-field-id="relationLookup.schema?.collection === workspace.currentTable ? relationLookup.schema?.primaryDisplayFieldId : undefined"
      :table-id="workspace.currentTable ?? ''"
      :row="tableGridVisible ? submittedRow ?? contentRow : null"
      :row-revision="tableGridVisible && !submittedRow ? contentProjection?.revision : null"
      :columns="visibleRecordColumns"
      :documents="documentWorkspace.entries"
      :document-labels="documentWorkspace.documentLabels"
      :revision-trees="workspaceProtection.fileTrees"
      :workspace-scope="recordLinkScope"
      @close="contentPanel = null"
      @saved="refreshContentRow"
      @open-document="locateLinkedDocument"
    />
    <RelationEditorPanel
      v-if="relationEditor.show"
      :show="relationEditor.show"
      :descriptor="relationEditor.descriptor"
      :field-label="relationEditor.fieldLabel"
      :selected="relationEditorController.selected"
      :candidates="relationEditor.candidates"
      :total="relationEditor.total"
      :query="relationEditor.query"
      :loading="relationEditor.loading"
      :applying="relationEditor.applying"
      :error="relationEditor.error"
      :target-fields="relationEditor.targetFields"
      :target-relations="relationEditor.targetRelations"
      :target-relation-options="relationEditor.targetRelationOptions"
      :target-relation-loading="relationEditor.targetRelationLoading"
      :target-display-field="relationEditor.targetDisplayField"
      :create-schema-loading="relationEditor.createSchemaLoading"
      @close="relationEditorController.dispatch({ type: 'editor.close' })"
      @search="relationEditorController.dispatch({ type: 'targets.search', query: $event })"
      @select="relationEditorController.dispatch({ type: 'target.select', target: $event })"
      @clear="relationEditorController.dispatch({ type: 'target.clear' })"
      @apply="relationEditorController.dispatch({ type: 'draft.apply' })"
      @load-more="relationEditorController.dispatch({ type: 'targets.loadMore' })"
      @create="relationEditorController.dispatch({ type: 'target.create', label: $event })"
      @create-full="relationEditorController.dispatch({ type: 'target.createFull', values: $event })"
      @search-create-relation="(field, query) => relationEditorController.dispatch({ type: 'target.searchNested', field, query })"
      @full-create-fallback="relationEditorController.dispatch({ type: 'target.openFullEditor' })"
      @open="relationEditorController.dispatch({ type: 'target.open', target: $event })"
    />
	<NModal
		:show="lookupSources.show"
		:auto-focus="false"
		:trap-focus="true"
		:close-on-esc="true"
		:mask-closable="true"
		@update:show="show => { if (!show) lookupProvenance.dispatch({ type: 'sources.close' }) }"
		@after-enter="focusModalDialog(lookupSourcesDialog)"
	>
		<div
			ref="lookupSourcesDialog"
			class="lookup-sources-panel"
			role="dialog"
			aria-modal="true"
			aria-labelledby="lookup-sources-title"
			tabindex="-1"
			data-testid="lookup-sources-panel"
		>
			<header>
				<div>
					<strong id="lookup-sources-title">{{ t("workspace.lookup.sourcesTitle") }}</strong>
					<small>{{ lookupSources.items.length }} / {{ lookupSources.total }}{{ lookupSources.totalKnown ? "" : "+" }}</small>
				</div>
				<NButton size="tiny" quaternary @click="lookupProvenance.dispatch({ type: 'sources.close' })">{{ t("common.close") }}</NButton>
			</header>
			<p v-if="lookupSources.error" class="lookup-sources-error" role="alert">{{ lookupSources.error }}</p>
			<ol>
				<li v-for="source in lookupSources.items" :key="`${source.collection}:${source.itemId}:${source.fieldId}`">
					<button
						type="button"
						@click="lookupProvenance.dispatch({ type: 'source.navigate', source }); lookupProvenance.dispatch({ type: 'sources.close' })"
					>
						<span>{{ source.collectionLabel }} · {{ source.recordLabel }}</span>
						<small>{{ source.fieldLabel }} · {{ String(source.value ?? "—") }}</small>
					</button>
				</li>
			</ol>
			<footer v-if="lookupSources.hasMore">
				<NButton size="small" :loading="lookupSources.loading" @click="lookupProvenance.dispatch({ type: 'sources.loadMore' })">
					{{ t("workspace.lookup.loadMoreSources") }}
				</NButton>
			</footer>
		</div>
	</NModal>
    <NModal
      :show="attachmentPanel.show"
      :auto-focus="false"
      :trap-focus="true"
      :close-on-esc="true"
      :mask-closable="true"
      @update:show="show => { if (!show) structuredCellDialogs.dispatch({ type: 'attachment.close' }) }"
      @after-enter="focusModalDialog(attachmentDialog)"
      @before-leave="attachmentModalLifecycle.beforeLeave()"
    >
      <div
        v-attachment-modal-content-unmount
        ref="attachmentDialog"
        class="attachment-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="attachment-panel-title"
        tabindex="-1"
        data-testid="attachment-panel"
      >
        <header>
          <div>
            <strong id="attachment-panel-title">
              {{ attachmentPanel.column?.title ?? t("workspace.attachment.title") }}
            </strong>
            <small>{{ workspace.currentTable }} · {{ attachmentPanel.rowKey }}</small>
          </div>
          <NButton
            size="tiny"
            quaternary
            @click="structuredCellDialogs.dispatch({ type: 'attachment.close' })"
          >
            {{ t("common.close") }}
          </NButton>
        </header>
        <p v-if="attachmentPanel.loading" role="status" aria-live="polite">
          {{ t("workspace.attachment.loading") }}
        </p>
        <ManagedAttachmentCell
          v-else-if="attachmentPanel.policy"
          :files="attachmentPanel.files"
          :policy="attachmentPanel.policy"
          :error="attachmentPanel.error"
          @upload="structuredCellDialogs.dispatch({ type: 'attachment.upload' })"
          @replace="structuredCellDialogs.dispatch({ type: 'attachment.replace', storedName: $event })"
          @remove="structuredCellDialogs.dispatch({ type: 'attachment.remove', storedName: $event })"
          @preview="structuredCellDialogs.dispatch({ type: 'attachment.preview', storedName: $event })"
          @download="structuredCellDialogs.dispatch({ type: 'attachment.download', storedName: $event })"
        />
      </div>
    </NModal>
    <NModal
      :show="jsonEditor.show"
      :auto-focus="false"
      :trap-focus="true"
      :close-on-esc="true"
      :mask-closable="true"
      @update:show="show => { if (!show) structuredCellDialogs.dispatch({ type: 'json.close' }) }"
      @after-enter="focusModalDialog(jsonEditorDialog)"
      @before-leave="jsonModalLifecycle.beforeLeave()"
    >
      <div
        v-json-modal-content-unmount
        ref="jsonEditorDialog"
        class="json-editor-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="json-editor-title"
        tabindex="-1"
        data-testid="json-editor-modal"
      >
        <header>
          <div>
            <strong id="json-editor-title">{{ jsonEditor.column?.title ?? "JSON" }}</strong>
            <small>{{ workspace.currentTable }} · {{ jsonEditor.rowKey }}</small>
          </div>
          <NButton
            size="tiny"
            quaternary
            data-testid="json-editor-close"
            @click="structuredCellDialogs.dispatch({ type: 'json.close' })"
          >{{ t("common.close") }}</NButton>
        </header>
        <JsonValueEditor
          :model-value="jsonEditor.value"
          @update:model-value="structuredCellDialogs.dispatch({ type: 'json.change', value: $event })"
          @validity-changed="structuredCellDialogs.dispatch({ type: 'json.validity', valid: $event })"
        />
        <footer>
          <NButton
            size="small"
            @click="structuredCellDialogs.dispatch({ type: 'json.close' })"
          >{{ t("common.cancel") }}</NButton>
          <NButton
            type="primary"
            size="small"
            :disabled="!jsonEditor.valid"
            data-testid="json-editor-save"
            @click="structuredCellDialogs.dispatch({ type: 'json.save' })"
          >{{ t("workspace.json.save") }}</NButton>
        </footer>
      </div>
    </NModal>
    <TextTransformDialog
      v-if="textSelection"
      :selection="textSelection"
      :checking="transformChecking"
      :error="transformError"
      @cancel="cancelTransform"
      @confirm="confirmTransform"
      @edit="transformError = ''"
    />
    <PastePanel
      @confirm="tableInteractions.dispatch({ type: 'paste.confirm' })"
      @cancel="tableInteractions.dispatch({ type: 'paste.cancel' })"
    />
    <ImportPreviewPanel
      v-if="importPreviewSession"
      :visible="ui.activeView === 'tables'"
      :session="importPreviewSession"
      :applying="importApplying"
      :cancellable="dataIoBusy"
      :cancelling="importCancelling"
      :error="importApplyError"
      :relation-options="importRelationOptions"
      :relation-options-loading="importRelationOptionsLoading"
      :relation-options-error="importRelationOptionsError"
      :relation-config="importRelationConfig"
      :mapping-dirty="importMappingDirty"
      :schema-drifted="importSchemaDrifted"
      :repreviewing="importRepreviewing"
      :task-admitted="Boolean(dataIoService.activeTaskId.value)"
      @confirm="confirmTableImport"
      @cancel="cancelImportPreview"
      @cancel-task="cancelActiveImport"
      @repreview="repreviewTableImport"
      @open-import-management="enterImportManagement"
      @update:relation-config="setImportRelationConfig"
    />
    <ExportLookupPanel
      v-if="exportLookupPanel"
      :panel="exportLookupPanel"
      :selected-ids="exportLookupIds"
      @update:selected-ids="setExportLookupIds"
      @confirm="confirmExportLookupData"
      @cancel="cancelExportLookupPanel"
    />
    <CreateTableModal
      @verify="onVerifyCreation"
      @acknowledge="onAcknowledgeCreation"
      @submit="tableInteractions.dispatch({ type: 'table.create' })"
      @cancel="tableInteractions.dispatch({ type: 'table.cancelCreate' })"
    />
    <DeleteConfirmModal
      @confirm="tableInteractions.dispatch({ type: 'table.delete' })"
      @cancel="tableInteractions.dispatch({ type: 'table.cancelDelete' })"
    />
    <ShortcutsView :locating-record="referenceGridTable !== null" />
    <RevisionHistoryDrawer
      ref="historyDrawer"
      :field-options="historyFieldOptions"
      :named-revisions="namedRevisions.state"
      @named-action="namedRevisions.dispatch"
      @named-select="namedRevisions.select"
      @named-name="namedRevisions.state.name = $event"
      @close="revisionHistoryService.close"
      @reload="revisionHistoryService.refresh"
      @load-more="revisionHistoryService.loadMore"
      @preview="revisionHistoryService.previewRestore"
      @apply="revisionHistoryService.applyRestore"
    />
    <FieldSettingsDrawer
      @close="fieldSettingsService.requestClose"
      @plan="fieldSettingsService.plan()"
      @apply="fieldSettingsService.apply"
      @cancel-migration="fieldSettingsService.cancelMigration"
      @load-recycle-bin="fieldSettingsService.loadRecycleBin"
      @restore="fieldSettingsService.restore"
      @load-relation-catalog="fieldSettingsService.loadRelationCatalog"
      @select-relation-target="fieldSettingsService.selectRelationTarget"
      @load-lookup-catalog="fieldSettingsService.loadLookupCatalog"
      @select-lookup-source="fieldSettingsService.selectLookupSource"
      @preview-lookup-draft="fieldSettingsService.previewLookupDraft"
      @resolve-lookup-path="fieldSettingsService.resolveLookupPath"
      @load-formula-catalog="fieldSettingsService.loadFormulaCatalog"
      @select-formula-source="fieldSettingsService.selectFormulaSource"
      @validate-formula="fieldSettingsService.validateFormulaDraft"
    />
    <NDropdown
      trigger="manual"
      placement="bottom-start"
      :show="columnContextMenu.show"
      :x="columnContextMenu.x"
      :y="columnContextMenu.y"
      :options="columnContextOptions"
      @update:show="pluginController.dispatch({ type: 'columnMenu.visible', show: $event })"
      @select="pluginController.dispatch({ type: 'columnMenu.select', key: $event })"
      @clickoutside="pluginController.dispatch({ type: 'columnMenu.visible', show: false })"
    />
    <NDropdown
      trigger="manual"
      placement="bottom-start"
      :show="pluginContextMenu.show"
      :x="pluginContextMenu.x"
      :y="pluginContextMenu.y"
      :options="gridContextOptions"
      @update:show="pluginController.dispatch({ type: 'rowMenu.visible', show: $event })"
      @select="pluginController.dispatch({ type: 'rowMenu.select', key: $event })"
      @clickoutside="pluginController.dispatch({ type: 'rowMenu.visible', show: false })"
    />
    <div
      v-if="plugins.actionOpen && plugins.describedAction"
      class="plugin-action-overlay"
      :class="plugins.describedAction.presentation === 'headless' ? 'plugin-action-overlay--headless' : null"
    >
      <PluginSurfaceHost
        v-if="plugins.describedAction.presentation === 'custom' && plugins.describedAction.surface"
        :src="plugins.describedAction.surface.src"
        :surface-token="plugins.describedAction.surface.surfaceToken"
        :title="plugins.describedAction.surface.title"
        :theme="pluginTheme"
        :navigate-back="backFromPluginSurface"
        :tasks="pluginActionTasks"
        @action="pluginController.dispatch({ type: 'action.start', payload: $event })"
        @resolve="(decision, taskId) => pluginController.dispatch({ type: 'interaction.resolve', taskId, decision })"
        @cancel="pluginController.dispatch({ type: 'task.cancel', taskId: $event })"
        @close="plugins.closeAction"
      />
      <PluginHeadlessRunner
        :key="plugins.describedAction.surface?.surfaceToken"
        v-else-if="plugins.describedAction.presentation === 'headless'"
        :description="plugins.describedAction"
        :theme="pluginTheme"
        :navigate-back="backFromPluginSurface"
        :tasks="pluginActionTasks"
        @resolve="(decision, taskId) => pluginController.dispatch({ type: 'interaction.resolve', taskId, decision })"
        @cancel="pluginController.dispatch({ type: 'task.cancel', taskId: $event })"
        @close="plugins.closeAction"
      />
      <PluginActionPanel
        v-else
        :description="plugins.describedAction"
        :task="pluginActionTask"
        @start="pluginController.dispatch({ type: 'action.start', payload: $event })"
        @resolve="pluginController.dispatch({ type: 'interaction.resolve', taskId: pluginActionTask?.taskId ?? '', decision: $event })"
        @cancel="pluginController.dispatch({ type: 'task.cancel', taskId: pluginActionTask?.taskId ?? '' })"
        @close="plugins.closeAction"
      />
    </div>
  </div>
</template>

<style scoped>
.workspace {
  display: flex;
  flex-direction: row;
  width: 100%;
  min-width: 0;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--vt-bg);
}
.closed-plugin-task-receipts { flex: 0 1 auto; min-height: 0; max-height: min(320px, 35vh); overflow: auto; border-top: 1px solid var(--vt-border); background: var(--vt-bg); }
.receipt-heading { position: sticky; top: 0; z-index: 1; background: var(--vt-bg); display: flex; align-items: center; flex-wrap: wrap; gap: 6px 14px; padding: 8px 12px; }
.receipt-heading span, .receipt-source { color: var(--vt-fg-muted); font-size: var(--vt-font-caption); }
.receipt-source { display: flex; align-items: center; justify-content: space-between; padding: 4px 12px; }
.receipt-heading button { margin-left: auto; flex-shrink: 0; }
.closed-plugin-task-receipts article { overflow-wrap: anywhere; }
.receipt-heading button, .receipt-source button { cursor: pointer; padding: 4px 9px; color: var(--vt-fg-secondary); background: var(--vt-bg); border: 1px solid var(--vt-border); border-radius: var(--vt-radius-sm); }
.closed-plugin-task-receipts :deep(.task-list) { max-height: none; }
.plugin-action-overlay { position: fixed; z-index: 80; inset: 0; display: grid; place-items: stretch end; background: rgba(10, 15, 22, .38); backdrop-filter: blur(2px); }
.plugin-action-overlay--headless { pointer-events: none; place-items: end; padding: 16px; background: transparent; backdrop-filter: none; }
.plugin-action-overlay.plugin-action-overlay--headless > :deep(.headless-runner) { pointer-events: auto; height: auto; max-height: 65vh; overflow: auto; box-shadow: var(--vt-shadow-3); }
.plugin-action-overlay > :deep(*) { height: 100%; }
.plugin-action-overlay :deep(.surface-shell) { width: min(920px, calc(100% - 60px)); margin: 30px; }
.lookup-sources-panel {
	/* Override NModal's centered intrinsic sizing so top/bottom bound the panel. */
	align-self: stretch;
	position: fixed;
	z-index: 78;
	top: 0;
	right: 0;
	bottom: 0;
	display: flex;
	width: min(480px, calc(100vw - 32px));
	flex-direction: column;
	padding: 18px;
	border-left: 1px solid var(--vt-border);
	background: var(--vt-bg);
	box-shadow: -12px 0 32px rgb(15 23 42 / 12%);
}
.lookup-sources-panel > header,
.lookup-sources-panel > footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.lookup-sources-panel > header { padding-bottom: 12px; border-bottom: 1px solid var(--vt-border); }
.lookup-sources-panel > header div { display: grid; gap: 2px; }
.lookup-sources-panel > header small,
.lookup-sources-panel li small { color: var(--vt-fg-muted); }
.lookup-sources-panel ol { display: grid; flex: 1 1 auto; align-content: start; margin: 0; padding: 8px 0; overflow: auto; list-style: none; }
.lookup-sources-panel li button { display: grid; width: 100%; gap: 3px; padding: 9px 8px; border: 0; border-bottom: 1px solid var(--vt-border); color: inherit; background: transparent; text-align: left; cursor: pointer; }
.lookup-sources-panel li button:hover { background: var(--vt-bg-sunken); }
.lookup-sources-panel > footer { justify-content: center; padding-top: 12px; border-top: 1px solid var(--vt-border); }
.lookup-sources-error { color: var(--vt-color-danger-600); }
.attachment-panel {
  position: fixed;
  z-index: 78;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(440px, calc(100vw - 32px));
  padding: 18px;
  overflow: auto;
  border-left: 1px solid var(--vt-border);
  background: var(--vt-bg);
  box-shadow: -12px 0 32px rgb(15 23 42 / 12%);
}
.attachment-panel > header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 18px;
}
.attachment-panel > header div {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 3px;
}
.attachment-panel > header strong {
  color: var(--vt-fg);
  font-size: var(--vt-font-title);
}
.attachment-panel > header small {
  overflow: hidden;
  color: var(--vt-fg-muted);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.json-editor-dialog {
  position: fixed;
  z-index: 79;
  top: 50%;
  left: 50%;
  display: grid;
  width: min(680px, calc(100vw - 48px));
  max-height: calc(100vh - 48px);
  gap: 14px;
  padding: 16px;
  overflow: auto;
  border: 1px solid var(--vt-border);
  border-radius: var(--vt-radius-lg);
  background: var(--vt-bg);
  box-shadow: 0 22px 60px rgb(15 23 42 / 24%);
  transform: translate(-50%, -50%);
}
.json-editor-dialog > header,
.json-editor-dialog > footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.json-editor-dialog > header div {
  display: grid;
  gap: 2px;
}
.json-editor-dialog > header small { color: var(--vt-fg-muted); }
.json-editor-dialog > footer { justify-content: flex-end; }
.app-surface {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--vt-bg);
}
.app-header {
  display: flex;
  flex: 0 0 44px;
  align-items: center;
  justify-content: space-between;
  padding: 0 14px 0 16px;
  border-bottom: 1px solid var(--vt-border);
  background: var(--vt-bg);
}

.grid-clipboard-actions {
  display: flex;
  gap: 6px;
}
.app-title { display: flex; align-items: center; gap: 9px; min-width: 0; }
.app-title span { font-weight: 650; letter-spacing: -0.01em; }
.app-title i { width: 1px; height: 13px; background: var(--vt-border); }
.app-title strong { color: var(--vt-fg-muted); font-size: var(--vt-font-caption); font-weight: 500; }
.view-stack { position: relative; flex: 1 1 auto; min-width: 0; min-height: 0; overflow: hidden; background: var(--vt-bg); }
.view-stack > * { width: 100%; height: 100%; }
/* #596 pre-warm layer: covers the stack without blocking the platform underneath; only the foreground slot is interactive. */
.plugin-app-prewarm { position: absolute; inset: 0; pointer-events: none; }
.plugin-app-prewarm-slot--foreground { position: absolute; inset: 0; pointer-events: auto; }
.tables-view { display: flex; min-width: 0; }
.main {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
}
.realtime-task {
  display: grid;
  grid-template-columns: minmax(180px, auto) minmax(120px, 1fr) 38px;
  flex: 0 0 40px;
  align-items: center;
  gap: 12px;
  padding: 0 12px;
  border-bottom: 1px solid var(--vt-color-primary-100);
  background: var(--vt-color-primary-50);
}
.edit-rejection-notice {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--vt-color-warning);
  background: var(--vt-color-warning-50);
  color: var(--vt-fg);
  font-size: var(--vt-font-caption);
}
.relation-create-notice {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--vt-color-primary-200);
  background: var(--vt-color-primary-50);
  color: var(--vt-fg);
  font-size: var(--vt-font-caption);
}
.relation-create-notice > span {
  min-width: 0;
  flex: 1 1 auto;
}
.edit-rejection-notice > span {
  min-width: 0;
  flex: 1 1 auto;
}
.realtime-task-copy {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 8px;
}
.realtime-task-copy strong {
  color: var(--vt-fg);
  font-size: var(--vt-font-caption);
  font-weight: 600;
}
.realtime-task-copy span {
  overflow: hidden;
  color: var(--vt-fg-muted);
  font-size: var(--vt-font-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.realtime-progress-track {
  height: 4px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--vt-color-primary-100);
}
.realtime-progress-track i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--vt-color-primary-500);
  transition: width 180ms var(--vt-ease);
}
.realtime-task > b {
  color: var(--vt-fg);
  font-size: var(--vt-font-caption);
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.reference-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  color: var(--vt-fg-muted);
  border-bottom: 1px solid var(--vt-border);
}
.file-link { background: var(--vt-color-primary-50); }
.file-link strong {
  flex: 1 1 130px;
  min-width: 0;
  color: var(--vt-fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.table-view-tools { display: flex; flex-wrap: wrap; align-items: stretch; }
.table-view-tools > :deep(.data-source-view-shell) { flex: 1 1 600px; }
.table-view-tools > :deep(.view-controls) { flex: 1 1 auto; min-width: 0; flex-wrap: wrap; }
.imports-page { display: flex; min-width: 0; flex-direction: column; }
.imports-page > :deep(.import-management) { flex: 1 1 auto; min-height: 0; }
.imports-context-strip, .table-creation-strip {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 38px;
  padding: 5px 14px;
  border-bottom: 1px solid var(--vt-color-primary-100);
  background: var(--vt-color-primary-50);
  color: var(--vt-fg);
  font-size: var(--vt-font-caption);
}
.imports-context-strip > span, .table-creation-strip > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.table-empty {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: var(--vt-fg-muted);
  background: var(--vt-bg);
}
.table-empty > span { display: grid; place-items: center; width: 42px; height: 42px; margin-bottom: 12px; color: var(--vt-color-primary-500); border-radius: var(--vt-radius-lg); background: var(--vt-color-primary-50); }
.table-empty h2 { margin: 0 0 4px; color: var(--vt-fg); font-size: var(--vt-font-title); font-weight: 600; }
.table-empty p { margin: 0 0 16px; }
.table-empty__actions { display: flex; gap: 8px; align-items: center; }
.table-summary {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 4px 14px;
  flex: 0 0 auto;
  min-height: 26px;
  padding: 4px 12px;
  color: var(--vt-fg-muted);
  font-size: var(--vt-font-caption);
  text-align: right;
  border-top: 1px solid var(--vt-border);
  background: var(--vt-bg);
}
.density-compact :deep(.sidebar .table-row) { min-height: 30px; }
.density-compact :deep(.toolbar) { min-height: 36px; }
.table-creation-strip { display: none; }
@media (max-width: 899px) {
  .tables-view :deep(.sidebar) { display: none; }
  .table-creation-strip { display: flex; }
}
</style>
