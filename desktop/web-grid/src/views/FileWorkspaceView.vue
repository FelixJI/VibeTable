<script setup lang="ts">
import { computed, onBeforeMount, onBeforeUnmount, ref, watch } from "vue";
import { NAlert, NButton, NIcon, NInput, NModal, NSelect } from "naive-ui";
import { FileQuestion, FilePlus2, Files, ListFilter, RefreshCw, Search } from "@lucide/vue";
import DocumentList from "@/components/files/DocumentList.vue";
import InlineDocumentPreview from "@/components/files/InlineDocumentPreview.vue";
import DocumentContextMenu from "@/components/files/DocumentContextMenu.vue";
import DocumentInspector from "@/components/files/DocumentInspector.vue";
import { createDocumentWorkspaceService, defaultDocumentQuery, type DocumentWorkspaceIntent, type DocumentWorkspaceScope } from "@/services/documentWorkspaceService";
import { useDocumentWorkspaceStore, type DocumentCapability, type DocumentEntry } from "@/stores/documentWorkspaceStore";
import type { FileRevisionV2 } from "@/contracts/workspaceV2";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import { t } from "@/i18n";
import { parseFileFolders } from "@/contracts/workspaceV2Bridge";
import { requestWorkspaceV2UiAction } from "@/services/workspaceV2UiPort";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { useHostBridge } from "@/services/bridgeContext";
import { createClipboardService } from "@/services/clipboardService";
import type { DocumentDiffReportFormat } from "@/contracts";
import type {
  FileDocumentFilter,
  FileDocumentFilterField,
  FileDocumentQuery,
  PendingFileChange,
  WorkspaceV2UiAction,
} from "@/contracts/workspaceV2Bridge";
import { HOST_FILE_UPGRADE_GRANT } from "@/services/workspaceV2HostAdapter";

const props = withDefaults(defineProps<{
  scope?: DocumentWorkspaceScope;
  requestedRevisionId?: string | null;
  workspaceScope?: string | null;
}>(), {
  scope: () => ({ kind: "global" as const }),
  requestedRevisionId: null,
});
type WorkspaceFileHistoryAction = WorkspaceV2UiAction<
  | "fileHistory.readTree"
  | "fileHistory.restore"
  | "fileHistory.upgrade"
  | "fileHistory.activateLeaf"
  | "fileHistory.unlink"
  | "fileHistory.listPendingChanges"
  | "fileHistory.applyPendingChange"
>;
const emit = defineEmits<{
  intent: [intent: DocumentWorkspaceIntent];
  locateRecord: [tableId: string, recordId: string];
  locateMaterial: [documentId: string, revisionId: string];
  exitMaterial: [];
  refreshDocuments: [];
  workspaceV2Action: [action: WorkspaceFileHistoryAction];
}>();
const store = useDocumentWorkspaceStore();
const protection = useWorkspaceProtectionStore();
const service = createDocumentWorkspaceService((intent) => emit("intent", intent));
// Created on demand so mounting without a host bridge (unit tests) stays side-effect free.
const copyDiffLocation = (text: string): Promise<void> => createClipboardService(useHostBridge()).writeText(text);
const menu = ref<{ entry: DocumentEntry; x: number; y: number } | null>(null);
const detailTarget = ref<{ entryHandle: string; mode: "inline" | "text" | "properties" } | null>(null);
watch(() => store.previewFallback, handle => {
  if (!handle) return;
  store.previewFallback = null;
  if (store.entries.some(entry => entry.entryHandle === handle && entry.capabilities.includes("inlinePreview"))) {
    detailTarget.value = { entryHandle: handle, mode: "inline" };
  }
});
const detailEntry = computed(() => store.entries.find(entry => entry.entryHandle === detailTarget.value?.entryHandle));
const unlinkTarget = ref<DocumentEntry | null>(null);
const pendingChangesOpen = ref(false);
const pendingCandidates = ref<Record<string, string>>({});
const dropDepth = ref(0);
const dropActive = ref(false);
const dropFeedback = ref(false);
const filtersOpen = ref(false);
const filterLogic = ref<"and" | "or">("and");
const filterField = ref<FileDocumentFilterField>("extension");
const filterOperator = ref<FileDocumentFilter["operator"]>("eq");
const filterValue = ref("");
const metadataFilters = ref<readonly FileDocumentFilter[]>([]);
let dropFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
let queryTimer: ReturnType<typeof setTimeout> | null = null;
const compactView = ref(false);
const inspectorWidth = ref(420);
const fileBody = ref<HTMLElement | null>(null);
function resizeInspector(width: number): void {
  const available = fileBody.value?.clientWidth ?? 900;
  inspectorWidth.value = Math.max(240, Math.min(available - 240, width));
}
function dragDivider(event: PointerEvent): void {
  if (!(event.currentTarget as HTMLElement).hasPointerCapture(event.pointerId)) return;
  const bounds = fileBody.value?.getBoundingClientRect();
  if (bounds) resizeInspector(bounds.right - event.clientX);
}
// The modal's global queries revoke the list's handles. Keep the old selection
// visible but inert until the pane publishes fresh grants (also after a failed read).
const renewingGrants = ref(false);
// Exact UUID lookup temporarily replaces the browser query. Keep the original
// controls intact, but never apply their hidden destination to a located file.
const materialTarget = ref<{ documentId: string; revisionId: string } | null>(null);
const locatingMaterial = computed(() => materialTarget.value !== null);
const locatedEntry = computed(() => {
  const target = materialTarget.value;
  const entry = store.primaryEntry;
  if (!target) return entry;
  if (renewingGrants.value || store.phase !== "ready" || entry?.documentId !== target.documentId ||
      entry.status !== "active" || !entry.capabilities.includes("history")) return null;
  return entry;
});
const locatingPending = computed(() => store.phase !== "failed" && (renewingGrants.value || store.phase === "loading"));
function exitMaterial(): void {
  materialTarget.value = null;
  emit("exitMaterial");
  renewingGrants.value = true;
  requestList();
}
function renewGrants(documentId?: string, revisionId?: string): void {
  menu.value = null;
  renewingGrants.value = true;
  if (documentId && revisionId) {
    if (queryTimer) clearTimeout(queryTimer);
    materialTarget.value = { documentId, revisionId };
    store.beginLoad();
    emit("locateMaterial", documentId, revisionId);
  } else emit("refreshDocuments");
}
watch(() => store.phase, phase => {
  if (phase === "ready") renewingGrants.value = false;
}, { flush: "sync" });

function retryFailed(): void {
  if (materialTarget.value) return renewGrants(materialTarget.value.documentId, materialTarget.value.revisionId);
  if (store.lastErrorCode === "DOCUMENT_FOLDER_IMPORT_FAILED") service.importFiles(props.scope, "folder", folder.value);
  else if (store.retryImport || ["DOCUMENT_SOURCE_TOO_LARGE", "DOCUMENT_IMPORT_FAILED", "DOCUMENT_DROP_OBJECTS_MISSING"].includes(store.lastErrorCode ?? "")) {
    service.importFiles(props.scope, undefined, folder.value);
  } else requestList();
}
const selectedCount = computed(() => store.selectedHandles.length);
const currentRevisionTree = computed(() =>
  store.primaryEntry ? protection.fileTrees[store.primaryEntry.documentId] ?? null : null);
// Entering history always re-reads the tree while a cached projection may
// already exist; mounting the stale cache first renders a deep tree twice
// (cached mount, then reply replace). Defer only NEW mounts behind the loading
// state so a mounted tree survives refresh reads with expansion and focus.
const mountedHistoryDocumentId = ref<string | null>(null);
const historyTreeLoading = computed(() => {
  if (store.inspectorTab !== "history") return false;
  if (protection.busyOperation !== "fileHistory.readTree") return false;
  const documentId = store.primaryEntry?.documentId;
  return documentId !== undefined && documentId !== mountedHistoryDocumentId.value;
});
watch(() => {
  if (store.inspectorTab !== "history" || historyTreeLoading.value) return null;
  return store.primaryEntry?.documentId ?? null;
}, (documentId) => {
  mountedHistoryDocumentId.value = documentId;
}, { immediate: true });

function pendingCandidateEntries(change: PendingFileChange): readonly DocumentEntry[] {
  const ids = new Set(change.candidateDocumentIds);
  return store.entries.filter((entry) =>
    ids.has(entry.documentId) && Boolean(entry.effectiveRevisionId));
}

function selectedPendingCandidate(change: PendingFileChange): DocumentEntry | null {
  const candidates = pendingCandidateEntries(change);
  const selected = pendingCandidates.value[change.changeId];
  return candidates.find((entry) => entry.documentId === selected)
    ?? candidates[0]
    ?? null;
}

function openPendingChanges(): void {
  pendingCandidates.value = Object.fromEntries(
    protection.pendingFileChanges.flatMap((change) => {
      const candidate = pendingCandidateEntries(change)[0];
      return candidate ? [[change.changeId, candidate.documentId]] : [];
    }),
  );
  pendingChangesOpen.value = true;
}

function applyPendingChange(
  change: PendingFileChange,
  action: "new" | "move" | "copy" | "delete" | "dismiss",
): void {
  const needsIdentity = action === "move" || action === "copy" || action === "delete";
  const candidate = needsIdentity ? selectedPendingCandidate(change) : null;
  if (needsIdentity && (!candidate?.effectiveRevisionId)) return;
  emit("workspaceV2Action", {
    method: "fileHistory.applyPendingChange",
    params: {
      changeId: change.changeId,
      action,
      documentId: candidate?.documentId ?? null,
      expectedEffectiveRevisionId: candidate?.effectiveRevisionId ?? null,
    },
  });
}

function formatPendingSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function requestList(): void {
  if (locatingMaterial.value) return;
  store.setAuthorityFilter("workspace");
  store.beginLoad();
  service.list(props.scope, "workspace", currentQuery());
}

const fieldOptions: { value: FileDocumentFilterField; label: string }[] = [
  { value: "displayName", label: t("files.filter.displayName") },
  { value: "relativePath", label: t("files.filter.relativePath") },
  { value: "extension", label: t("files.filter.extension") },
  { value: "mimeType", label: t("files.filter.mimeType") },
  { value: "sizeBytes", label: t("files.filter.sizeBytes") },
  { value: "effectiveRevisionCreatedAt", label: t("files.filter.revisionTime") },
  { value: "status", label: t("files.filter.status") },
];
const operatorOptions = computed<readonly FileDocumentFilter["operator"][]>(() => {
  if (filterField.value === "sizeBytes") return ["eq", "gt", "gte", "lt", "lte"];
  if (filterField.value === "effectiveRevisionCreatedAt") return ["eq", "before", "after"];
  if (filterField.value === "status") return ["eq"];
  return ["eq", "contains"];
});
const operatorSelectOptions = computed(() =>
  operatorOptions.value.map((value) => ({ value, label: t(`files.filter.operator.${value}`) })));
const operatorLabel = (operator: FileDocumentFilter["operator"]): string =>
  t(`files.filter.operator.${operator}`);
const fieldLabel = (field: FileDocumentFilterField): string =>
  fieldOptions.find((option) => option.value === field)?.label ?? field;

function currentQuery(cursor: string | null = null): FileDocumentQuery {
  const search = store.query.trim();
  const filters: FileDocumentFilter[] = [
    ...(search ? [{ field: "displayName" as const, operator: "contains" as const, value: search }] : []),
    ...metadataFilters.value,
  ];
  const directory = browsingFolder.value === "/" ? {} : { folder: browsingFolder.value };
  if (filters.length === 0) return { ...defaultDocumentQuery("", cursor), ...directory };
  return {
    ...directory,
    logic: filterLogic.value,
    filters,
    sort: [{ field: "effectiveRevisionCreatedAt", direction: "desc" }],
    limit: 100,
    cursor,
  };
}

function requestNextPage(): void {
  if (!store.nextCursor || store.phase === "loading") return;
  store.beginLoad();
  service.list(props.scope, "workspace", currentQuery(store.nextCursor));
}

function addMetadataFilter(): void {
  const raw = filterValue.value.trim();
  if (!raw) return;
  const value: unknown = filterField.value === "sizeBytes" ? Number(raw) : raw;
  if (filterField.value === "sizeBytes" && !Number.isFinite(value)) return;
  metadataFilters.value = [...metadataFilters.value, {
    field: filterField.value,
    operator: filterOperator.value,
    value,
  }];
  filterValue.value = "";
  requestList();
}

function removeMetadataFilter(index: number): void {
  metadataFilters.value = metadataFilters.value.filter((_, current) => current !== index);
  requestList();
}

function select(index: number, options: { toggle: boolean; range: boolean }): void {
  store.selectAt(index, options);
  store.showInspector("preview");
}

function history(entry: DocumentEntry): void {
  const index = store.visibleEntries.findIndex(
    (candidate) => candidate.entryHandle === entry.entryHandle,
  );
  const currentEntry = store.visibleEntries[index];
  if (!currentEntry?.capabilities.includes("history")) return;
  if (store.primaryHandle !== currentEntry.entryHandle) store.selectAt(index);
  store.showInspector("history");
  emit("workspaceV2Action", {
    method: "fileHistory.readTree",
    params: { documentId: currentEntry.documentId },
  });
}

const session = useWorkspaceSessionStore();
const browsingFolder = ref("/");
const folder = computed(() => browsingFolder.value === "/" ? "" : browsingFolder.value);
watch(browsingFolder, requestList);
const folders = ref<readonly string[]>([]);
const folderReload = ref(0);
const folderName = ref<string | null>(null);
const cutEntries = ref<{ documentId: string; expectedRevisionId: string; expectedPath: string }[]>([]);
const folderOptions = computed(() => [{ label: t("files.folder.all"), value: "/" }, { label: t("files.folder.root"), value: "" },
  ...folders.value.map(value => ({ label: value, value }))]);
watch(() => [session.activeWorkspaceId, session.sessionEpoch], () => {
  materialTarget.value = null;
  browsingFolder.value = "/";
  folders.value = [];
  folderName.value = null;
  cutEntries.value = [];
}, { flush: "sync" });
watch(() => [session.fileHistoryEnabled, session.activeWorkspaceId, session.sessionEpoch, store.topologyRevision, folderReload.value], async (_, __, onCleanup) => {
  let active = true;
  onCleanup(() => { active = false; });
  if (!session.fileHistoryEnabled || !session.activeWorkspaceId) return;
  try {
    const result = await requestWorkspaceV2UiAction({ method: "fileHistory.folders", params: {} });
    if (active) folders.value = parseFileFolders(result);
  } catch {
    if (active) transferMessage.value = t("files.folder.loadFailed");
  }
}, { immediate: true });
async function createFolder(): Promise<void> {
  const name = folderName.value?.trim();
  if (!name || /[\\/]/.test(name) || transferBusy.value) return;
  const destination = folder.value ? folder.value + "/" + name : name;
  transferBusy.value = true;
  try {
    await requestWorkspaceV2UiAction({ method: "fileHistory.organize", params: { folder: destination, entries: [] } });
    folders.value = [...new Set([...folders.value, destination])].sort();
    browsingFolder.value = destination;
    folderName.value = null;
    transferMessage.value = t("files.folder.created");
  } catch (error) {
    transferMessage.value = error instanceof Error ? error.message : t("files.failed");
  } finally { transferBusy.value = false; }
}
type Transfer = "copy" | "cut" | "export" | "paste";
const transferBusy = ref(false);
const transferMessage = ref("");
async function transfer(action: Transfer, entry?: DocumentEntry): Promise<void> {
  if (transferBusy.value || locatingMaterial.value) return;
  const handles = action === "paste" ? [] : entry && !store.selectedHandles.includes(entry.entryHandle)
    ? [entry.entryHandle] : [...store.selectedHandles];
  if (action !== "paste" && !handles.length) return;
  transferBusy.value = true;
  transferMessage.value = "";
  try {
    if (action === "cut") {
      const selected = new Set(handles);
      const entries = store.entries.filter(item => selected.has(item.entryHandle));
      if (entries.length !== handles.length || !session.writable || entries.some(item => !item.effectiveRevisionId || !item.capabilities.includes("unlink")))
        throw Error(t("files.folder.selectionExpired"));
      const epoch = session.sessionEpoch;
      const workspaceId = session.activeWorkspaceId;
      await useHostBridge().request("document.transferRequested", { action, handles });
      if (session.sessionEpoch !== epoch || session.activeWorkspaceId !== workspaceId) return;
      cutEntries.value = entries.map(item => ({ documentId: item.documentId, expectedRevisionId: item.effectiveRevisionId!, expectedPath: item.relativePath }));
      transferMessage.value = t("files.transfer.cutDone", { count: entries.length });
      return;
    }
    if (action === "paste" && cutEntries.value.length) {
      const pending = cutEntries.value;
      const result = await useHostBridge().request("document.transferRequested", { action: "checkCut", handles: [] });
      if (pending !== cutEntries.value) return;
      if (!(result && typeof result === "object" && "count" in result && result.count === 1)) cutEntries.value = [];
    }
    if (action === "paste" && cutEntries.value.length) {
      await requestWorkspaceV2UiAction({ method: "fileHistory.organize", params: { folder: folder.value, entries: cutEntries.value } });
      transferMessage.value = t("files.transfer.moveDone", { count: cutEntries.value.length });
      cutEntries.value = [];
      return;
    }
    const result = await useHostBridge().request("document.transferRequested", { action, handles, folder: folder.value });
    if (action === "copy") cutEntries.value = [];
    if (result && typeof result === "object" && "count" in result && typeof result.count === "number" && result.count > 0)
      transferMessage.value = t(`files.transfer.${action}Done`, { count: result.count });
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : "";
    transferMessage.value = code === "filehistory.path_conflict" ? t("files.folder.conflict")
      : code === "filehistory.move_recovery_required" ? t("files.folder.recoverMove")
      : code === "filehistory.exclusive_move_unavailable" ? t("files.folder.cannotMove")
      : code === "filehistory.path_stale" ? t("files.folder.sourceChanged")
      : error instanceof Error ? error.message : t("files.failed");
  } finally {
    transferBusy.value = false;
  }
}
function fileShortcut(event: KeyboardEvent): void {
  if (locatingMaterial.value || renewingGrants.value || (!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey ||
    (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable=true], [role=textbox]"))) return;
  const action = { c: "copy", x: "cut", v: "paste" }[event.key.toLowerCase()] as Transfer | undefined;
  if (!action) return;
  event.preventDefault();
  void transfer(action);
}

function onAction(action: DocumentCapability | "openWith" | "properties" | Transfer, entry: DocumentEntry): void {
  menu.value = null;
  if (action === "copy" || action === "cut" || action === "paste" || action === "export") {
    void transfer(action, entry);
  } else if (action === "preview" && !entry.capabilities.includes("preview") && entry.capabilities.includes("inlinePreview")) {
    detailTarget.value = { entryHandle: entry.entryHandle, mode: "inline" };
  } else if (action === "inlinePreview" || action === "properties") {
    detailTarget.value = { entryHandle: entry.entryHandle, mode: action === "inlinePreview" ? "text" : "properties" };
  } else if (action === "openWith") {
    void useHostBridge().request("document.openRequested", { entryHandle: entry.entryHandle, mode: "chooseApplication" })
      .catch(error => { transferMessage.value = error instanceof Error ? error.message : t("files.failed"); });
  } else if (action === "history") history(entry);
  else if (action === "unlink") unlinkTarget.value = entry;
  else if (
    action === "open" ||
    action === "preview" ||
    action === "reveal" ||
    action === "relink" ||
    action === "dragOut"
  ) {
    service[action](entry.entryHandle);
  }
}

function confirmUnlink(): void {
  const entry = unlinkTarget.value;
  if (!entry?.effectiveRevisionId) return;
  emit("workspaceV2Action", {
    method: "fileHistory.unlink",
    params: {
      documentId: entry.documentId,
      expectedEffectiveRevisionId: entry.effectiveRevisionId,
    },
  });
  unlinkTarget.value = null;
}

function restoreFileRevision(revision: FileRevisionV2): void {
  const effectiveRevisionId = currentRevisionTree.value?.effectiveRevisionId;
  if (!effectiveRevisionId) return;
  emit("workspaceV2Action", {
    method: "fileHistory.restore",
    params: {
      documentId: revision.documentId,
      expectedEffectiveRevisionId: effectiveRevisionId,
      historicalRevisionId: revision.revisionId,
    },
  });
}

function upgradeFileRevision(revision: FileRevisionV2): void {
  emit("workspaceV2Action", {
    method: "fileHistory.upgrade",
    params: {
      documentId: revision.documentId,
      revisionId: revision.revisionId,
      pathGrant: HOST_FILE_UPGRADE_GRANT,
    },
  });
}

function activateFileRevision(revision: FileRevisionV2): void {
  const effectiveRevisionId = currentRevisionTree.value?.effectiveRevisionId;
  if (!effectiveRevisionId) return;
  emit("workspaceV2Action", {
    method: "fileHistory.activateLeaf",
    params: {
      documentId: revision.documentId,
      expectedEffectiveRevisionId: effectiveRevisionId,
      targetLeafRevisionId: revision.revisionId,
    },
  });
}

function compareFileRevision(entry: DocumentEntry, revision: FileRevisionV2): void {
  const effectiveRevisionId = currentRevisionTree.value?.effectiveRevisionId;
  if (!entry.capabilities.includes("diff") ||
    !effectiveRevisionId ||
    entry.effectiveRevisionId !== effectiveRevisionId ||
    revision.revisionId === effectiveRevisionId) return;
  service.compare(
    entry.entryHandle,
    revision.revisionId,
    effectiveRevisionId,
  );
}

function cancelFileDiff(): void {
  if (store.diffResult?.outcome === "ready") {
    service.closeDiff(store.diffResult.session.sessionId);
    return;
  }
  const target = store.diffTarget;
  if (target) service.cancelDiff(target.entryHandle, target.operationId);
}

function exportFileDiff(format: DocumentDiffReportFormat): void {
  const result = store.diffResult;
  // Only a ready session that the host declared exportable may start an export;
  // the host re-validates currency and never reports a retired session as saved.
  if (result?.outcome !== "ready" || !result.session.canExportComparisonArtifact) return;
  service.exportDiff(result.session.sessionId, format);
}

function isExternalFileDrag(event: DragEvent): boolean {
  // Reading the type list is enough to distinguish a native file drag. Do not
  // enumerate DataTransfer.files/items or read non-standard File.path values.
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

function onDragEnter(event: DragEvent): void {
  if (!isExternalFileDrag(event)) return;
  event.preventDefault();
  if (locatingMaterial.value) return;
  dropDepth.value += 1;
  dropActive.value = true;
}

function onDragOver(event: DragEvent): void {
  if (!isExternalFileDrag(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = locatingMaterial.value ? "none" : "copy";
}

function onDragLeave(event: DragEvent): void {
  if (!isExternalFileDrag(event)) return;
  dropDepth.value = Math.max(0, dropDepth.value - 1);
  if (dropDepth.value === 0) dropActive.value = false;
}

function onExternalDrop(event: DragEvent): void {
  if (!isExternalFileDrag(event)) return;
  event.preventDefault();
  dropDepth.value = 0;
  dropActive.value = false;
  if (locatingMaterial.value) return;
  // Enumerate only to obtain the DOM File objects required by WebView2's
  // additionalObjects channel. Never read File.path, name, bytes, or base64.
  const files = Array.from(event.dataTransfer?.files ?? []);
  service.externalDrop(props.scope, files, folder.value);
  dropFeedback.value = true;
  if (dropFeedbackTimer) clearTimeout(dropFeedbackTimer);
  dropFeedbackTimer = setTimeout(() => { dropFeedback.value = false; }, 3_200);
}

// Clear the previous list selection before a child can preview its retired host grant.
onBeforeMount(requestList);
onBeforeUnmount(() => {
  cancelFileDiff();
  if (dropFeedbackTimer) clearTimeout(dropFeedbackTimer);
  if (queryTimer) clearTimeout(queryTimer);
});
watch(() => store.query, () => {
  if (queryTimer) clearTimeout(queryTimer);
  queryTimer = setTimeout(requestList, 220);
});
watch(filterField, () => {
  filterOperator.value = operatorOptions.value[0] ?? "eq";
});
watch(filterLogic, requestList);
watch(() => [store.primaryHandle, store.inspectorTab, currentRevisionTree.value?.effectiveRevisionId],
  () => {
    const target = store.diffTarget;
    if (target && (store.primaryHandle !== target.entryHandle || store.inspectorTab !== "history"
      || (currentRevisionTree.value?.effectiveRevisionId
        && currentRevisionTree.value.effectiveRevisionId !== target.effectiveRevisionId))) cancelFileDiff();
  });
watch(
  () => protection.pendingFileChanges.length,
  (count) => {
    if (count === 0) pendingChangesOpen.value = false;
  },
);
</script>

<template>
  <section
    class="file-workspace"
    data-testid="file-workspace"
    @keydown="fileShortcut"
    @dragenter="onDragEnter"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onExternalDrop"
  >
    <header v-if="locatingMaterial" class="file-toolbar" data-testid="material-location">
      <NButton size="small" data-testid="material-return" @click="exitMaterial">{{ t("materials.return") }}</NButton>
      <strong>{{ t("materials.location") }}</strong>
      <span v-if="locatedEntry" class="material-path" :title="locatedEntry.relativePath">
        {{ locatedEntry.relativePath }}
      </span>
    </header>
    <header v-else class="file-toolbar">
      <div class="file-query-builder" data-testid="file-query-builder">
        <NInput :value="store.query" clearable size="small" class="file-search" :input-props="{ 'aria-label': t('files.search') }" :placeholder="t('files.search')" @update:value="store.setQuery">
          <template #prefix><NIcon :size="15"><Search /></NIcon></template>
        </NInput>
        <NButton size="small" data-testid="file-filter-toggle" :aria-expanded="filtersOpen"
          :type="filtersOpen || metadataFilters.length ? 'primary' : 'default'" secondary @click="filtersOpen = !filtersOpen">
          <template #icon><NIcon :size="15"><ListFilter /></NIcon></template>
          {{ t("files.filter.toggle") }}{{ metadataFilters.length ? ' · ' + metadataFilters.length : '' }}
        </NButton>
      </div>
      <div class="file-toolbar-actions">
        <NButton size="small" quaternary :aria-pressed="compactView" @click="compactView = !compactView">{{ t(compactView ? "files.view.details" : "files.view.compact") }}</NButton>
        <NButton quaternary size="small" :aria-label="t('files.refresh')" data-testid="document-refresh" @click="requestList(); folderReload++"><template #icon><NIcon :size="16"><RefreshCw /></NIcon></template></NButton>
        <NButton size="small" @click="service.importFiles(scope, 'folder', folder)">{{ t("files.importFolder") }}</NButton>
        <NButton type="primary" size="small" data-testid="document-import" @click="service.importFiles(scope, undefined, folder)"><template #icon><NIcon :size="16"><FilePlus2 /></NIcon></template>{{ t("files.import") }}</NButton>
      </div>
      <div v-if="filtersOpen" class="filter-editor" @keydown.esc="filtersOpen = false">
        <NSelect v-model:value="filterLogic" size="small" class="logic-select" data-testid="file-filter-logic" :options="[
          { value: 'and', label: t('files.filter.and') }, { value: 'or', label: t('files.filter.or') },
        ]" />
        <NSelect v-model:value="filterField" size="small" data-testid="file-filter-field" :options="fieldOptions" />
        <NSelect v-model:value="filterOperator" size="small" data-testid="file-filter-operator" :options="operatorSelectOptions" />
        <NInput v-model:value="filterValue" size="small" data-testid="file-filter-value" :placeholder="t('files.filter.value')" @keyup.enter="addMetadataFilter" />
        <NButton size="small" data-testid="file-filter-add" @click="addMetadataFilter">{{ t("files.filter.add") }}</NButton>
      </div>
      <div v-if="metadataFilters.length" class="filter-summary">
        <span>{{ t(filterLogic === "and" ? "files.filter.and" : "files.filter.or") }}</span>
        <button v-for="(filter, index) in metadataFilters" :key="`${filter.field}-${index}`" type="button" class="filter-chip" :data-testid="`file-filter-chip-${index}`" @click="removeMetadataFilter(index)">
          {{ fieldLabel(filter.field) }} {{ operatorLabel(filter.operator) }} {{ String(filter.value) }} ×
        </button>
        <NButton text size="tiny" @click="metadataFilters = []; requestList()">{{ t("files.filter.clear") }}</NButton>
      </div>
    </header>

    <div v-if="locatingMaterial && !locatedEntry" class="file-empty">
      <span v-if="locatingPending" role="status">{{ t("history.loading") }}</span>
      <template v-else>
        <span role="alert">{{ store.lastError || t("recordLinks.documentUnavailable") }}</span>
        <NButton size="small" data-testid="material-retry" @click="retryFailed">{{ t("files.retry") }}</NButton>
      </template>
    </div>
    <div v-else-if="store.phase === 'failed' && store.entries.length" class="file-error" role="alert">
      <span>{{ store.lastError }}</span><NButton text size="tiny" @click="retryFailed">{{ t("files.retry") }}</NButton>
    </div>
    <div v-if="!locatingMaterial" class="file-selection-actions" :inert="renewingGrants || undefined">
      <template v-if="session.fileHistoryEnabled">
        <label>{{ t("files.folder.destination") }}</label>
        <NSelect v-model:value="browsingFolder" size="small" class="destination-folder" :aria-label="t('files.folder.destination')" :options="folderOptions" />
        <NButton size="tiny" :disabled="!session.writable || transferBusy" @click="folderName = ''">{{ t("files.folder.create") }}</NButton>
      </template>
      <span v-if="selectedCount" class="selection-count">{{ t("files.selected", { count: selectedCount }) }}</span>
      <NButton v-if="session.fileHistoryEnabled" size="tiny" :disabled="!session.writable || transferBusy || !selectedCount" @click="transfer('cut')">{{ t("files.transfer.cut") }}</NButton>
      <NButton size="tiny" :disabled="transferBusy || !selectedCount" @click="transfer('copy')">{{ t("files.transfer.copy") }}</NButton>
      <NButton size="tiny" :disabled="transferBusy" @click="transfer('paste')">{{ t("files.transfer.paste") }}</NButton>
      <NButton size="tiny" :disabled="transferBusy || !selectedCount" @click="transfer('export')">{{ t("files.transfer.export") }}</NButton>
      <span role="status">{{ transferMessage }}</span>
      <NButton v-if="cutEntries.length" size="tiny" text @click="cutEntries = []; transferMessage = ''">{{ t("common.cancel") }}</NButton>
    </div>
    <div v-if="dropFeedback" class="drop-feedback" role="status" data-testid="drop-feedback">
      {{ t("files.drop.forwarded") }}
    </div>
    <NAlert
      v-if="protection.pendingFileChanges.length"
      type="warning"
      class="pending-change-alert"
      :show-icon="true"
      data-testid="pending-file-change-alert"
    >
      <div class="pending-change-alert-content">
        <span>
          {{ t("files.pending.summary", {
            count: protection.pendingFileChanges.length,
          }) }}
        </span>
        <NButton size="tiny" @click="openPendingChanges">
          {{ t("files.pending.review") }}
        </NButton>
      </div>
    </NAlert>

    <div v-show="!locatingMaterial || locatedEntry" ref="fileBody" class="file-body" :inert="renewingGrants || undefined" :style="{ '--inspector-width': inspectorWidth + 'px' }">
      <div v-if="dropActive" class="external-drop-zone" data-testid="external-drop-zone">
        <span><NIcon :size="24"><FilePlus2 /></NIcon></span>
        <strong>{{ t("files.drop.title") }}</strong>
        <p>{{ t("files.drop.hint") }}</p>
      </div>
      <main class="file-list-pane">
        <div v-if="store.phase === 'loading' && store.entries.length === 0" class="file-skeleton" aria-busy="true">
          <i v-for="index in 8" :key="index"></i>
        </div>
        <div v-else-if="store.phase === 'failed' && store.entries.length === 0" class="file-empty">
          <span><NIcon :size="22"><Files /></NIcon></span><strong>{{ t("files.failed") }}</strong><p>{{ store.lastError }}</p><NButton size="small" @click="retryFailed">{{ t("files.retry") }}</NButton>
        </div>
        <div v-else-if="store.visibleEntries.length === 0" class="file-empty">
          <span><NIcon :size="22"><Files /></NIcon></span>
          <strong>{{ store.query ? t("files.search.empty") : t("files.empty") }}</strong>
          <p>{{ store.query ? t("files.search.emptyHint") : t("files.emptyHint") }}</p>
          <NButton v-if="!locatingMaterial && !store.query" size="small" type="primary" @click="service.importFiles(scope, undefined, folder)">{{ t("files.import") }}</NButton>
        </div>
        <div v-else-if="locatingMaterial" class="file-empty">
          <strong>{{ t("materials.fixedTarget") }}</strong>
          <p>{{ t("materials.fixedHint") }}</p>
        </div>
        <DocumentList
          v-else
          :class="{ compact: compactView }"
          :entries="store.visibleEntries"
          :selected-handles="store.selectedHandles"
          :primary-handle="store.primaryHandle"
          @select="select"
          @select-all="store.selectAllVisible"
          @open="service.open($event.entryHandle)"
          @preview="onAction('preview', $event)"
          @context="(entry, point) => menu = { entry, ...point }"
          @drag-out="service.dragOut($event.entryHandle)"
        />
        <div v-if="store.nextCursor" class="file-pagination">
          <NButton
            size="small"
            :loading="store.phase === 'loading'"
            data-testid="document-load-more"
            @click="requestNextPage"
          >
            {{ t("files.loadMore") }}
          </NButton>
        </div>
      </main>
      <div class="file-divider" role="separator" aria-orientation="vertical" tabindex="0"
        :aria-label="t('files.inspector')" :aria-valuenow="inspectorWidth" :aria-valuemin="240" :aria-valuemax="Math.max(420, (fileBody?.clientWidth ?? 900) - 240)"
        @pointerdown="($event.currentTarget as HTMLElement).setPointerCapture($event.pointerId)" @pointermove="dragDivider"
        @keydown.left.prevent="resizeInspector(inspectorWidth + 20)" @keydown.right.prevent="resizeInspector(inspectorWidth - 20)" />
      <DocumentInspector
        :entry="locatedEntry"
        :active-tab="store.inspectorTab"
        :history-only="locatingMaterial"
        :busy="protection.busyOperation !== null"
        :workspace-scope="props.workspaceScope"
        :read-only="session.enabled && (session.isTransitioning || !(session.writable || session.provisional))"
        :revision-tree="locatedEntry ? currentRevisionTree : null"
        :history-loading="historyTreeLoading"
        :requested-revision-id="materialTarget?.revisionId ?? props.requestedRevisionId"
        :diff-phase="store.diffPhase"
        :diff-result="store.diffResult"
        :diff-changes="store.diffChanges"
        :diff-next-cursor="store.diffNextCursor"
        :diff-page-busy="store.diffPageBusy"
        :diff-error="store.diffError"
        :diff-export-busy="store.diffExportBusy"
        :diff-export-outcome="store.diffExportOutcome"
        :diff-export-error="store.diffExportError"
        :diff-document-path="store.primaryEntry?.relativePath ?? null"
        :copy-text="copyDiffLocation"
        @tab="store.showInspector"
        @locate-record="(tableId, recordId) => emit('locateRecord', tableId, recordId)"
        @refresh-documents="renewGrants()"
        @locate-material="renewGrants"
        @preview="onAction('preview', $event)"
        @history="history"
        @relink="service.relink($event.entryHandle)"
        @restore-file-revision="(_entry, revision) => restoreFileRevision(revision)"
        @upgrade-file-revision="(_entry, revision) => upgradeFileRevision(revision)"
        @activate-file-revision="(_entry, revision) => activateFileRevision(revision)"
        @compare-file-revision="compareFileRevision"
        @cancel-file-diff="cancelFileDiff"
        @close-file-diff="cancelFileDiff"
        @next-diff-page="store.diffResult?.outcome === 'ready' && service.diffPage(store.diffResult.session.sessionId, store.diffNextCursor)"
        @export-file-diff="exportFileDiff"
      />
    </div>

    <DocumentContextMenu v-if="menu" :entry="menu.entry" :x="menu.x" :y="menu.y" @action="onAction" @close="menu = null" />
    <NModal :show="folderName !== null" preset="card" class="unlink-modal" :title="t('files.folder.create')"
      @update:show="value => { if (!value) folderName = null; }">
      <NInput :value="folderName ?? ''" :placeholder="t('files.folder.name')" @update:value="folderName = $event" @keyup.enter="createFolder" />
      <template #footer><div class="modal-actions">
        <NButton @click="folderName = null">{{ t("common.cancel") }}</NButton>
        <NButton type="primary" :disabled="!folderName?.trim() || /[\\/]/.test(folderName)" :loading="transferBusy" @click="createFolder">{{ t("files.folder.create") }}</NButton>
      </div><p v-if="transferMessage" role="status">{{ transferMessage }}</p></template>
    </NModal>
    <NModal :show="!!detailEntry" preset="card" class="file-detail-modal" :title="detailEntry?.displayName"
      @update:show="value => { if (!value) detailTarget = null; }">
      <template v-if="detailEntry">
        <InlineDocumentPreview v-if="detailTarget && detailTarget.mode !== 'properties'" :handle="detailEntry.entryHandle" :mode="detailTarget.mode" />
        <dl v-else class="document-properties">
          <dt>{{ t("files.filter.relativePath") }}</dt><dd>{{ detailEntry.relativePath }}</dd>
          <dt>{{ t("files.filter.mimeType") }}</dt><dd>{{ detailEntry.mimeType }}</dd>
          <dt>{{ t("files.column.size") }}</dt><dd>{{ formatPendingSize(detailEntry.sizeBytes) }}</dd>
          <dt>{{ t("files.column.revisionTime") }}</dt><dd>{{ new Date(detailEntry.effectiveRevisionCreatedAt).toLocaleString() }}</dd>
        </dl>
      </template>
    </NModal>
    <NModal
      :show="unlinkTarget !== null"
      preset="card"
      :title="t('files.unlink.title')"
      class="unlink-modal"
      @update:show="value => { if (!value) unlinkTarget = null; }"
    >
      <NAlert type="warning" :show-icon="true">
        {{ t("files.unlink.hint") }}
      </NAlert>
      <template #footer>
        <div class="modal-actions">
          <NButton @click="unlinkTarget = null">{{ t("common.cancel") }}</NButton>
          <NButton
            type="error"
            data-testid="document-unlink-confirm"
            :disabled="!unlinkTarget?.effectiveRevisionId"
            @click="confirmUnlink"
          >
            {{ t("files.unlink.confirm") }}
          </NButton>
        </div>
      </template>
    </NModal>
    <NModal
      :show="pendingChangesOpen"
      preset="card"
      :title="t('files.pending.title')"
      class="pending-changes-modal"
      :trap-focus="true"
      :auto-focus="true"
      @update:show="value => { pendingChangesOpen = value; }"
    >
      <NAlert type="info" :show-icon="true">
        {{ t("files.pending.hint") }}
      </NAlert>
      <div class="pending-change-list">
        <article
          v-for="change in protection.pendingFileChanges"
          :key="change.changeId"
          class="pending-change-card"
          :data-testid="`pending-change-${change.changeId}`"
        >
          <span class="pending-change-icon" aria-hidden="true">
            <NIcon :size="18"><FileQuestion /></NIcon>
          </span>
          <div class="pending-change-copy">
            <strong>{{ change.relativePath }}</strong>
            <small>
              {{ change.missing
                ? t("files.pending.missing")
                : t("files.pending.observed", { size: formatPendingSize(change.observedSize) }) }}
            </small>
            <NSelect
              v-if="pendingCandidateEntries(change).length"
              :value="selectedPendingCandidate(change)?.documentId ?? null"
              size="small"
              :aria-label="t('files.pending.candidate')"
              :options="pendingCandidateEntries(change).map(entry => ({
                label: entry.displayName,
                value: entry.documentId,
              }))"
              :data-testid="`pending-candidate-${change.changeId}`"
              @update:value="value => {
                if (typeof value === 'string') {
                  pendingCandidates = { ...pendingCandidates, [change.changeId]: value };
                }
              }"
            />
          </div>
          <div class="pending-change-actions">
            <NButton
              v-if="!change.missing"
              size="tiny"
              :disabled="protection.busyOperation !== null"
              :data-testid="`pending-new-${change.changeId}`"
              @click="applyPendingChange(change, 'new')"
            >
              {{ t("files.pending.new") }}
            </NButton>
            <NButton
              v-if="!change.missing && pendingCandidateEntries(change).length"
              size="tiny"
              :disabled="protection.busyOperation !== null"
              :data-testid="`pending-move-${change.changeId}`"
              @click="applyPendingChange(change, 'move')"
            >
              {{ t("files.pending.move") }}
            </NButton>
            <NButton
              v-if="!change.missing && pendingCandidateEntries(change).length"
              size="tiny"
              :disabled="protection.busyOperation !== null"
              :data-testid="`pending-copy-${change.changeId}`"
              @click="applyPendingChange(change, 'copy')"
            >
              {{ t("files.pending.copy") }}
            </NButton>
            <NButton
              v-if="change.missing && pendingCandidateEntries(change).length"
              size="tiny"
              type="error"
              :disabled="protection.busyOperation !== null"
              :data-testid="`pending-delete-${change.changeId}`"
              @click="applyPendingChange(change, 'delete')"
            >
              {{ t("files.pending.delete") }}
            </NButton>
            <NButton
              size="tiny"
              quaternary
              :disabled="protection.busyOperation !== null"
              :data-testid="`pending-dismiss-${change.changeId}`"
              @click="applyPendingChange(change, 'dismiss')"
            >
              {{ t("files.pending.dismiss") }}
            </NButton>
          </div>
        </article>
      </div>
      <template #footer>
        <div class="modal-actions">
          <NButton @click="pendingChangesOpen = false">{{ t("common.close") }}</NButton>
        </div>
      </template>
    </NModal>
  </section>
</template>

<style scoped>
.material-path { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-workspace { display: flex; flex-direction: column; height: 100%; min-width: 0; background: var(--vt-bg); }
.file-toolbar { display: flex; flex-wrap: wrap; flex: 0 0 auto; align-items: center; gap: 10px 16px; padding: 12px 16px; border-bottom: 1px solid var(--vt-border); background: var(--vt-bg); }
.file-search { flex: 1; min-width: 0; }
.file-toolbar-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 6px; margin-left: auto; }
.file-query-builder { display: flex; align-items: center; gap: 8px; flex: 1 1 280px; max-width: 540px; min-width: 0; }
.filter-editor { display: grid; grid-template-columns: 1fr 1.2fr 1fr 2fr auto; flex: 1 0 100%; min-width: 0; gap: 8px; }
.filter-editor > * { min-width: 0; }
.filter-summary { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; flex-basis: 100%; color: var(--vt-fg-muted); font-size: var(--vt-font-caption); }
.logic-select { min-width: 0; }
.filter-chip { grid-column: span 1; overflow: hidden; padding: 3px 8px; color: var(--vt-fg-secondary); font-size: var(--vt-font-caption); text-overflow: ellipsis; white-space: nowrap; border: 1px solid var(--vt-border); border-radius: 999px; background: var(--vt-bg); cursor: pointer; }
.filter-chip:hover { color: var(--vt-color-danger-600); border-color: color-mix(in srgb, var(--vt-color-danger-500) 45%, var(--vt-border)); }
.selection-count { margin-left: auto; color: var(--vt-fg-muted); font-size: var(--vt-font-caption); }
.destination-folder { max-width: 200px; }
.file-selection-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 7px 16px; background: var(--vt-bg-subtle); border-bottom: 1px solid var(--vt-border); }
.file-selection-actions span { color: var(--vt-fg-secondary); }
.file-divider { flex: 0 0 6px; background: var(--vt-bg-subtle); cursor: col-resize; touch-action: none; }
.file-divider:hover, .file-divider:focus-visible { background: var(--vt-focus-ring); }
.file-body { position: relative; display: flex; flex: 1; min-height: 0; }
.drop-feedback { min-height: 32px; padding: 6px 12px; color: var(--vt-fg-accent); font-size: var(--vt-font-caption); border-bottom: 1px solid var(--vt-color-primary-100); background: var(--vt-color-primary-50); }
.pending-change-alert { margin: 8px 10px 0; }
.pending-change-alert-content { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.external-drop-zone { position: absolute; z-index: 80; inset: 12px; display: flex; flex-direction: column; align-items: center; justify-content: center; color: var(--vt-fg-accent); border: 2px dashed var(--vt-color-primary-200); border-radius: 12px; background: color-mix(in srgb, var(--vt-color-primary-50) 92%, var(--vt-bg)); box-shadow: inset 0 0 0 1px rgba(255,255,255,.7); pointer-events: none; }
.external-drop-zone span { display: grid; place-items: center; width: 48px; height: 48px; margin-bottom: 10px; border-radius: 50%; background: var(--vt-bg); box-shadow: var(--vt-shadow-1); }
.external-drop-zone strong { font-size: var(--vt-font-label); font-weight: 600; }
.external-drop-zone p { margin: 4px 0 0; color: var(--vt-fg-muted); font-size: var(--vt-font-caption); }
.file-error { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 34px; padding: 5px 12px; color: var(--vt-color-danger-600); border-bottom: 1px solid color-mix(in srgb, var(--vt-color-danger-500) 28%, var(--vt-border)); background: color-mix(in srgb, var(--vt-color-danger-500) 7%, var(--vt-bg)); font-size: var(--vt-font-caption); }
.file-list-pane { flex: 1; min-width: 0; overflow: auto; }
.file-pagination { display: flex; justify-content: center; padding: 10px 12px 16px; }
.file-empty { display: flex; height: 100%; min-height: 280px; flex-direction: column; align-items: center; justify-content: center; padding: 32px; color: var(--vt-fg-muted); text-align: center; }
.file-empty > span { display: grid; place-items: center; width: 44px; height: 44px; margin-bottom: 12px; color: var(--vt-color-primary-500); border-radius: var(--vt-radius-lg); background: var(--vt-color-primary-50); }
:root.dark .file-empty > span { background: rgba(91, 139, 255, 0.14); }
.file-empty strong { color: var(--vt-fg-secondary); font-weight: 550; }
.file-empty p { max-width: 380px; margin: 4px 0 14px; font-size: var(--vt-font-caption); }
.file-skeleton { padding: 33px 12px 0; }
.file-skeleton i { display: block; height: 40px; border-bottom: 1px solid var(--vt-border); background: linear-gradient(90deg, transparent 0%, var(--vt-bg-subtle) 30%, var(--vt-bg-sunken) 50%, var(--vt-bg-subtle) 70%, transparent 100%); background-size: 240% 100%; animation: shimmer 1.4s infinite; }
.modal-actions { display: flex; justify-content: flex-end; gap: 8px; }
:global(.file-detail-modal) { width: min(1120px, 92vw); max-height: 88vh; overflow: auto; }
.document-properties { display: grid; grid-template-columns: auto 1fr; gap: 8px 12px; }
.document-properties dd { margin: 0; overflow-wrap: anywhere; }
:global(.unlink-modal) { width: min(500px, calc(100vw - 28px)); }
:global(.pending-changes-modal) { width: min(760px, calc(100vw - 28px)); }
.pending-change-list { display: grid; gap: 9px; max-height: min(58vh, 560px); margin-top: 12px; overflow: auto; }
.pending-change-card { display: grid; grid-template-columns: 34px minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 11px; border: 1px solid var(--vt-border); border-radius: var(--vt-radius-lg); background: var(--vt-bg-subtle); }
.pending-change-icon { display: grid; place-items: center; width: 32px; height: 32px; color: var(--vt-color-warning); border-radius: 9px; background: color-mix(in srgb, var(--vt-color-warning) 10%, var(--vt-bg)); }
.pending-change-copy { display: grid; min-width: 0; gap: 4px; }
.pending-change-copy strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pending-change-copy small { color: var(--vt-fg-muted); }
.pending-change-copy :deep(.n-select) { max-width: 280px; margin-top: 3px; }
.pending-change-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 5px; }
@keyframes shimmer { to { background-position: -140% 0; } }

@media (max-width: 680px) {
  .file-toolbar { min-height: 46px; height: auto; flex-wrap: wrap; padding-block: 7px; }
  .file-toolbar-actions { margin-left: 0; justify-content: flex-start; }
  .selection-count { margin-left: 0; }
  .filter-editor { grid-template-columns: 1fr 1fr; }
  .file-divider { display: none; }
  .file-body { flex-direction: column; overflow: auto; }
  .file-list-pane { min-height: 260px; }
  .pending-change-card { grid-template-columns: 32px minmax(0, 1fr); }
  .pending-change-actions { grid-column: 1 / -1; justify-content: flex-start; }
}
</style>
