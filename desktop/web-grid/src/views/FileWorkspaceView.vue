<script setup lang="ts">
import { computed, nextTick, onBeforeMount, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { RecordFileSource } from "@/content/recordFileSource";
import type { FilterLookup } from "@/content/recordFilterLabel";
import RecordFilterLabel from "@/components/files/RecordFilterLabel.vue";
import type { FileListSettings, FileReferenceOrigin, RecordResultsOrigin, ReferencePageAnchor } from "@/content/documentReferenceNavigation";
import { NAlert, NButton, NIcon, NInput, NModal, NSelect } from "naive-ui";
import { ArrowUp, FileQuestion, FilePlus2, Files, History, ListFilter, Pin, RefreshCw, Search } from "@lucide/vue";
import RecordPinsDialog from "@/components/files/RecordPinsDialog.vue";
import UnlinkedRecordDialog from "@/components/files/UnlinkedRecordDialog.vue";
import FolderChildren from "@/components/files/FolderChildren.vue";
import { folderLevel } from "@/components/files/folderLevel";
import DocumentMatchDialog from "@/components/files/DocumentMatchDialog.vue";
import DocumentList from "@/components/files/DocumentList.vue";
import InlineDocumentPreview from "@/components/files/InlineDocumentPreview.vue";
import PendingFileChangeCard from "@/components/files/PendingFileChangeCard.vue";
import FilePathHistoryDialog from "@/components/files/FilePathHistoryDialog.vue";
import DocumentRenameDialog from "@/components/files/DocumentRenameDialog.vue";
import CreateFoldersDialog from "@/components/files/CreateFoldersDialog.vue";
import DocumentLedgerDialog from "@/components/files/DocumentLedgerDialog.vue";
import { useDocumentLedger, type CreateFromDocuments } from "@/composables/useDocumentLedger";
import DocumentMoveDialog from "@/components/files/DocumentMoveDialog.vue";
import DocumentContextMenu, { type DocumentMenuAction } from "@/components/files/DocumentContextMenu.vue";
import DocumentInspector from "@/components/files/DocumentInspector.vue";
import { createDocumentWorkspaceService, defaultDocumentQuery, type DocumentWorkspaceIntent, type DocumentWorkspaceScope } from "@/services/documentWorkspaceService";
import { useDocumentWorkspaceStore, type DocumentEntry } from "@/stores/documentWorkspaceStore";
import type { FileRevisionV2 } from "@/contracts/workspaceV2";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import { t } from "@/i18n";
import FileListFilters from "@/components/files/FileListFilters.vue";
import { MAX_TRANSFER_FILES, useFileTransfers, type Transfer } from "@/composables/useFileTransfers";
import { formatBytes } from "@/i18n/formatBytes";
import { formatRevisionTime, revisionLabel } from "@/i18n/formatRevision";
import { useRevisionTimeFormat } from "@/composables/useSystemTimeZone";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { useHostBridge } from "@/services/bridgeContext";
import { createClipboardService } from "@/services/clipboardService";
import type { DocumentDiffReportFormat, DocumentListQuery } from "@/contracts";
import type {
  FileDocumentFilter,
  FilePathChange,
  FileDocumentQuery,
  WorkspaceV2UiAction,
} from "@/contracts/workspaceV2Bridge";
import { HOST_FILE_UPGRADE_GRANT } from "@/services/workspaceV2HostAdapter";

const props = withDefaults(defineProps<{
  scope?: DocumentWorkspaceScope;
  locatingFile?: boolean;
  historyReadFailed?: boolean;
  resume?: FileReferenceOrigin | RecordResultsOrigin | null;
  resumeList?: FileListSettings;
  recordSource?: RecordFileSource | null;
  filterLookup?: FilterLookup;
  returnPending?: boolean;
  returnError?: string | null;
  resolveRecordLabels?: (source: RecordFileSource) => readonly string[];
  resolveMatchFields?: (source: RecordFileSource) => readonly string[] | null;
  confirmedDocumentId?: string | null;
  sourceRevisionId?: string | null;
  requestedRevisionId?: string | null;
  workspaceScope?: string | null;
  createFromDocuments?: CreateFromDocuments;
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
  openLedger: [tableId: string];
  locateRecord: [tableId: string, recordId: string, origin?: FileReferenceOrigin];
  chooseRecord: [origin: FileReferenceOrigin];
  resumeConsumed: [];
  returnToResults: [source: RecordFileSource];
  locateUnlinked: [recordId: string, origin: RecordResultsOrigin];
  locateSourceFile: [origin: FileReferenceOrigin];
  locateMaterial: [documentId: string, revisionId: string];
  locatePath: [item: FilePathChange];
  exitLocation: [];
  retryLocation: [];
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
const pendingReplaced = ref(false);

function applyPendingChange(action: WorkspaceV2UiAction<"fileHistory.applyPendingChange">): void {
  if (!pendingChangesOpen.value || protection.pendingRefresh) return;
  pendingReplaced.value = false;
  emit("workspaceV2Action", action);
}

watch([pendingChangesOpen, () => protection.pendingRefresh], ([open, phase]) => {
  if (!open) pendingReplaced.value = false;
  else if (phase) pendingReplaced.value = true;
}, { flush: "sync" });
const dropDepth = ref(0);
const dropActive = ref(false);
const dropFeedback = ref(false);
const resume = props.resume && "page" in props.resume && props.resume.page.workspaceScope === props.workspaceScope
  ? props.resume : null;
const listSettings = props.resume && !("page" in props.resume) && props.resume.recordSource.workspaceScope === props.workspaceScope
  ? props.resume : resume ?? props.resumeList;
const source = listSettings ? listSettings.recordSource : props.recordSource;
const activeSource = shallowRef(source?.workspaceScope === props.workspaceScope ? source : null);
const recordSource = computed(() => {
  const batch = activeSource.value;
  if (!batch) return null;
  // Restoring the predicate does not restore permission to use the old labels.
  const labelFields = props.resolveRecordLabels?.(batch) ?? (listSettings ? [] : batch.labelFields);
  return { ...batch, labelFields };
});
watch([recordSource, () => store.entries, () => store.renewingGrants], ([batch, entries, renewing], [previous]) => {
  menu.value = null;
  if (!previous) return;
  // These dialogs live outside the inert list. An old confirmation must
  // not act on a file after its batch has been invalidated or replaced.
  if (!batch || renewing) detailTarget.value = null;
  const target = unlinkTarget.value;
  if (target && (!batch || renewing || !entries.some(item => item.entryHandle === target.entryHandle))) {
    unlinkTarget.value = null;
  }
}, { flush: "sync" });
const recordTotals = computed(() => {
  const summary = store.recordSummary;
  if (!summary || store.listPhase !== "ready" || store.renewingGrants) return "";
  return t("files.results.counts", {
    matched: summary.matchedRecords, linked: summary.linkedRecords,
    missing: summary.matchedRecords - summary.linkedRecords, documents: summary.documentCount,
  });
});
const emptyResultTitle = computed(() => {
  const counts = store.recordSummary;
  if (counts?.matchedRecords === 0) return t("files.results.noRows");
  if (counts?.linkedRecords === 0) return t("files.results.noLinks");
  return t("files.results.noVisible");
});
function exitRecordScope(): void {
  activeSource.value = null;
  store.beginLoad({ clearPage: true });
  requestList();
}
const returnPage = shallowRef(resume?.page ?? null);
let browserReturn: "list" | "references" | null = resume && !resume.location ? "list" : null;
if (listSettings) store.setQuery(listSettings.query);
else if (recordSource.value) store.setQuery("");
const filtersOpen = ref(listSettings?.filtersOpen ?? false);
const filterLogic = ref<"and" | "or">(listSettings?.logic ?? "and");
const metadataFilters = ref<readonly FileDocumentFilter[]>(listSettings?.filters ?? []);
type ReferenceScope = NonNullable<FileDocumentQuery["referenceState"]> | "all";
const referenceScope = ref<ReferenceScope>(listSettings?.referenceState ?? "all");
const referenceOptions = computed(() => [
  { label: t("files.references.all"), value: "all" },
  { label: t("files.references.linked"), value: "linked" },
  { label: t("files.references.unlinked"), value: "unlinked" },
]);
const hasQuery = computed(() => !!store.query.trim() || metadataFilters.value.length > 0 || referenceScope.value !== "all");
let dropFeedbackTimer: ReturnType<typeof setTimeout> | null = null;
const queryTimer = shallowRef<ReturnType<typeof setTimeout> | null>(null);
const compactView = ref(listSettings?.compact ?? false);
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
// Exact UUID lookup temporarily replaces the browser query. Keep the original
// controls intact, but never apply their hidden destination to a located file.
const materialTarget = ref<{ documentId: string; revisionId: string } | null>(null);
const locatingMaterial = computed(() => materialTarget.value !== null);
// Returning to a confirmed query is tied to the original browser batch.
// A preset save can refresh visible label fields while that return is pending.
const visibleRecordSource = computed(() => props.locatingFile || locatingMaterial.value ? null : activeSource.value);
// A pending exact lookup owns the retry, but only its successful selection
// can restore the reference page, including after a browser-page miss.
const confirmedReturnPage = computed(() => {
  const page = returnPage.value;
  if ((props.locatingFile || locatingMaterial.value) && props.confirmedDocumentId !== page?.documentId) return null;
  return page;
});
const confirmedMaterialId = computed(() => {
  const target = materialTarget.value;
  const entry = store.primaryEntry;
  if (!target || props.confirmedDocumentId !== target.documentId || props.sourceRevisionId !== target.revisionId ||
      entry?.documentId !== target.documentId || entry.status !== "active" ||
      !entry.capabilities.includes("history")) return null;
  return target.documentId;
});
const locatedEntry = computed(() => {
  if (locatingMaterial.value && (!confirmedMaterialId.value || store.renewingGrants || store.listPhase !== "ready")) return null;
  return store.primaryEntry;
});
const refreshButton = ref<InstanceType<typeof NButton> | null>(null);
const replacingGrants = computed(() => store.renewingGrants && store.listPending);
watch(replacingGrants, (pending, _, onCleanup) => {
  // WebView2 blurs a focused native button when disabled. Keep the keyboard
  // position only while the user stays here and hasn't moved focus elsewhere.
  const button = refreshButton.value?.$el;
  if (!pending || !(button instanceof HTMLButtonElement) || document.activeElement !== button) return;
  const epoch = session.sessionEpoch;
  const workspaceId = session.activeWorkspaceId;
  let left = false;
  const leave = () => { left = true; };
  const onFocus = (event: FocusEvent) => { if (event.target !== document.body) leave(); };
  document.addEventListener("focusin", onFocus, true);
  document.addEventListener("pointerdown", leave, true);
  onCleanup(() => {
    document.removeEventListener("focusin", onFocus, true);
    document.removeEventListener("pointerdown", leave, true);
    if (left) return;
    void nextTick(() => {
      if (button === refreshButton.value?.$el && !button.disabled && document.activeElement === document.body
        && epoch === session.sessionEpoch && workspaceId === session.activeWorkspaceId) {
        button.focus({ preventScroll: true });
      }
    });
  });
});
const locatingPending = computed(() => store.listPhase !== "failed" && (store.renewingGrants || store.listPhase === "loading"));
function retireReturn(): void {
  browserReturn = null;
  returnPage.value = null;
}
// A read that finishes during a refresh is still behind an inert file pane.
// Finish after rendering a usable page. A displaced selection gets a new anchor first.
const settledPage = shallowRef<ReferencePageAnchor | null>(null);
watch([settledPage, () => store.renewingGrants], ([page, renewing]) => {
  if (!renewing && page && page === returnPage.value) browserReturn = null;
}, { flush: "post" });
type PageRequestReason = "retry" | "folder";
function exitLocation(reason?: PageRequestReason): void {
  retireReturn();
  emit("exitLocation");
  materialTarget.value = null;
  store.renewingGrants = true;
  loadBrowserPage(reason);
}
function renewGrants(documentId?: string, revisionId?: string): void {
  menu.value = null;
  store.renewingGrants = true;
  if (documentId && revisionId) {
    cancelPendingQuery();
    const retry = materialTarget.value?.documentId === documentId && materialTarget.value.revisionId === revisionId;
    if (!retry) retireReturn();
    materialTarget.value = { documentId, revisionId };
    store.beginLoad({ clearPage: !retry });
    emit("locateMaterial", documentId, revisionId);
  } else emit("refreshDocuments");
}

// Older hosts omit the destination. Only offer their folder choice when it is visible.
const retryFolder = computed(() => store.importFailure?.importFolder ?? (locatingMaterial.value ? null : folder.value));

function retryImport(): void {
  const error = store.importFailure;
  const destination = retryFolder.value;
  if (!error || store.listPending || destination === null) return;
  service.importFiles(props.scope, error.code === "DOCUMENT_FOLDER_IMPORT_FAILED" ? "folder" : undefined, destination);
}

function retryLocation(): void {
  if (store.importFailure) store.beginLoad({ continueLookup: true });
  emit("retryLocation");
}

function retryFailed(): void {
  // Retrying an interrupted renewal keeps the confirmed exact query and selection.
  // An initial lookup failure still requires a new, explicit location request.
  if (store.listPhase === "failed" && store.renewingGrants && props.confirmedDocumentId &&
      props.confirmedDocumentId === store.primaryEntry?.documentId && (props.locatingFile || confirmedMaterialId.value)) {
    return renewGrants();
  }
  if (materialTarget.value) return renewGrants(materialTarget.value.documentId, materialTarget.value.revisionId);
  // Inspecting a partially imported directory must not dismiss its separate retry.
  requestList("retry");
}
const selectedCount = computed(() => store.selectedHandles.length);
const selectionStatus = ref<HTMLElement | null>(null);
const overTransferLimit = computed(() => selectedCount.value > MAX_TRANSFER_FILES);
const hasNestedSelection = computed(() => {
  if (!selectedCount.value) return false;
  const selected = new Set(store.selectedHandles);
  return store.entries.some(item => selected.has(item.entryHandle) && /[/\\]/.test(item.relativePath));
});
const currentRevisionTree = computed(() =>
  store.primaryEntry ? protection.fileTrees[store.primaryEntry.documentId] ?? null : null);
// Entering history always re-reads the tree while a cached projection may
// already exist; mounting the stale cache first renders a deep tree twice
// (cached mount, then reply replace). Defer only NEW mounts behind the loading
// state so a mounted tree survives refresh reads with expansion and focus.
const mountedHistoryDocumentId = ref<string | null>(null);
const historyTreeLoading = computed(() => {
  if (!locatingMaterial.value && store.inspectorTab !== "history") return false;
  if (protection.busyOperation !== "fileHistory.readTree") return false;
  const documentId = store.primaryEntry?.documentId;
  return documentId !== undefined && documentId !== mountedHistoryDocumentId.value;
});
const revisionTimeFormat = useRevisionTimeFormat();
const pinnedRevision = computed(() => {
  const target = materialTarget.value;
  if (!target || !locatedEntry.value || historyTreeLoading.value) return null;
  const tree = currentRevisionTree.value;
  if (tree?.documentId !== target.documentId) return null;
  return tree.revisions.find(revision => revision.revisionId === target.revisionId) ?? null;
});
watch(() => {
  if (store.inspectorTab !== "history" || historyTreeLoading.value) return null;
  return store.primaryEntry?.documentId ?? null;
}, (documentId) => {
  mountedHistoryDocumentId.value = documentId;
}, { immediate: true });

function cancelPendingQuery(): void {
  if (queryTimer.value !== null) clearTimeout(queryTimer.value);
  queryTimer.value = null;
}

function currentQuery(cursor: string | null = null): DocumentListQuery {
  return defaultDocumentQuery(store.query, cursor, {
    folder: browsingFolder.value === "/" ? null : browsingFolder.value,
    ...(recordSource.value ? { recordScope: recordSource.value.scope }
      : { referenceState: referenceScope.value === "all" ? null : referenceScope.value }),
    logic: filterLogic.value,
    filters: metadataFilters.value,
  });
}

function requestList(reason?: PageRequestReason): void {
  if (locatingMaterial.value) return;
  gaps.value = null;
  pins.value = null;
  retireReturn();
  if (props.locatingFile) return exitLocation(reason);
  loadBrowserPage(reason);
}

function loadBrowserPage(reason?: PageRequestReason): void {
  cancelPendingQuery();
  store.clearSelection();
  store.nextCursor = null;
  // Opening record documents can revoke the previous page of file grants.
  store.beginLoad({
    clearPage: reason === "folder" || !!recordSource.value || browserReturn === "list" || referenceScope.value !== "all",
    keepTopology: reason === "folder",
    continueLookup: reason === "retry",
  });
  service.list(props.scope, currentQuery());
}

function submitName(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (queryTimer.value !== null || store.phase !== "loading") requestList();
}

function requestNextPage(): void {
  if (!store.nextCursor || store.phase === "loading" || queryTimer.value !== null || locatingMaterial.value) return;
  store.beginLoad();
  service.list(props.scope, currentQuery(store.nextCursor));
}

function changeReferenceScope(value: ReferenceScope): void {
  if (value === referenceScope.value) return;
  referenceScope.value = value;
  requestList();
}

function changeFilters(next: readonly FileDocumentFilter[]): void {
  metadataFilters.value = next;
  requestList();
}

function resetQuery(): void {
  store.setQuery("");
  referenceScope.value = "all";
  filterLogic.value = "and";
  changeFilters([]);
}

function select(index: number, options: { toggle: boolean; range: boolean }): void {
  browserReturn = null;
  store.selectAt(index, options);
  store.showInspector("preview");
}

function selectAllVisible(): void {
  browserReturn = null;
  store.selectAllVisible();
}

function selectFirstBatch(): void {
  browserReturn = null;
  store.keepFirstSelected(MAX_TRANSFER_FILES);
  // The reduction button disappears. Keep shortcuts and the next Tab in the toolbar.
  if (!overTransferLimit.value) selectionStatus.value?.focus({ preventScroll: true });
}

function history(entry: DocumentEntry): void {
  const index = store.entries.findIndex(
    (candidate) => candidate.entryHandle === entry.entryHandle,
  );
  const currentEntry = store.entries[index];
  if (!currentEntry?.capabilities.includes("history")) return;
  if (store.primaryHandle !== currentEntry.entryHandle) store.selectAt(index);
  store.showInspector("history");
  emit("workspaceV2Action", {
    method: "fileHistory.readTree",
    params: { documentId: currentEntry.documentId },
  });
}

const session = useWorkspaceSessionStore();
const fileReadOnly = computed(() => session.enabled && (session.isTransitioning || !(session.writable || session.provisional)));
const pathsEnabled = computed(() => !!props.workspaceScope && session.fileHistoryEnabled
  && session.capabilities.includes("fileHistory.pathChanges.v2"));
const pathLookup = shallowRef<{ target: DocumentEntry | null; query: string } | null>(null);
watch([pathsEnabled, () => props.workspaceScope, () => session.activeWorkspaceId, () => session.sessionEpoch],
  () => { pathLookup.value = null; }, { flush: "sync" });
watch(locatedEntry, entry => {
  const target = pathLookup.value?.target;
  if (target && (entry?.documentId !== target.documentId || entry.relativePath !== target.relativePath
    || entry.effectiveRevisionId !== target.effectiveRevisionId || entry.status !== "active")) pathLookup.value = null;
}, { flush: "sync" });

function locatePath(item: FilePathChange): void {
  if (!pathsEnabled.value || pathLookup.value?.target !== null) return;
  pathLookup.value = null;
  cancelPendingQuery();
  retireReturn();
  store.beginLoad({ clearPage: true });
  store.showInspector("preview");
  emit("locatePath", item);
}

const {
  browsingFolder, folder, folderReload, folderParent, folderFailure,
  folders, folderOptions, folderLoadFailed, createFolders,
  renameTarget, renameError, canRename, startRename, renameFile, batchSelection, startBatchRename,
  cutEntries, transferBusy, exportBlocked, transferMessage, transfer, openWith,
  movePlan, moveError, recheck, reviewMove, confirmMove, invalidateMove, clearCut,
} = useFileTransfers(() => locatingMaterial.value || store.renewingGrants);
if (listSettings) browsingFolder.value = listSettings.folder;
const filePane = ref<HTMLElement | null>(null);
const level = computed(() => folderLevel(folderLoadFailed.value ? [] : folders.value, browsingFolder.value));
const showFolders = computed(() => session.fileHistoryEnabled && !props.locatingFile &&
  !locatingMaterial.value && level.value.children.length > 0);

function enterFolder(path: string | null): void {
  if (path === null || transferBusy.value || store.renewingGrants) return;
  selectionStatus.value?.focus({ preventScroll: true });
  browsingFolder.value = path;
}

const {
  preview: ledgerPreview, names: ledgerNames, ready: ledgerReady, feedback: ledgerFeedback,
  busy: ledgerBusy, error: ledgerError, open: openLedgerPreview, confirm: confirmLedger, close: closeLedger,
} = useDocumentLedger(
  () => props.createFromDocuments,
  () => !!props.locatingFile || locatingMaterial.value || !!queryTimer.value || transferBusy.value,
  id => emit("openLedger", id),
);

// Busy disables the toolbar's buttons and removes the folder picker's
// tabindex. Keep focus inside the file view before WebView2 blurs either.
watch(transferBusy, busy => {
  const status = selectionStatus.value;
  if (busy && status?.parentElement?.contains(document.activeElement)) {
    status.focus({ preventScroll: true });
  }
}, { flush: "sync" });

function browserSettings(): FileListSettings {
  return {
    folder: browsingFolder.value, query: store.query,
    filters: metadataFilters.value.map(filter => ({ ...filter })), logic: filterLogic.value,
    filtersOpen: filtersOpen.value, compact: compactView.value,
    ...(recordSource.value ? { recordSource: recordSource.value } : {}),
    ...(referenceScope.value === "all" ? {} : { referenceState: referenceScope.value }),
  };
}
defineExpose({ browserSettings, visibleRecordSource });

const canChooseRecord = computed(() => store.singleSelectedEntry === locatedEntry.value && store.phase === "ready"
  && !store.renewingGrants && locatedEntry.value?.status === "active");

const matching = ref(false);
const matchFieldIds = computed(() => {
  const batch = visibleRecordSource.value;
  return batch && props.resolveMatchFields ? props.resolveMatchFields(batch) : [];
});
function refreshAfterMatch(): void {
  if (!store.listPending && visibleRecordSource.value && !session.isTransitioning) requestList();
}

const gaps = ref<"open" | "changed" | null>(null);
const pins = ref<"open" | "changed" | null>(null);
// A shallow ref as a direct watch source forces the callback even when
// recomputing the visible columns yields the same two label IDs.
watch([
  () => activeSource.value, () => recordSource.value?.labelFields?.[0], () => recordSource.value?.labelFields?.[1],
  () => store.recordSummary, () => store.listPhase, () => store.renewingGrants, () => store.topologyRevision,
  () => session.sessionEpoch, () => session.activeWorkspaceId, () => session.isTransitioning,
], () => {
  // Retire the old rows immediately, but keep an explanation and a way
  // back when the file list or the record labels change during a click.
  if (gaps.value) gaps.value = activeSource.value ? "changed" : null;
  if (pins.value) pins.value = activeSource.value ? "changed" : null;
}, { flush: "sync" });

watch(() => store.primaryHandle, () => {
  if (pins.value) pins.value = "changed";
}, { flush: "sync" });

function closePins(refresh: boolean): void {
  pins.value = null;
  if (refresh && !store.listPending && !session.isTransitioning) requestList();
}

function refreshGaps(): void {
  gaps.value = null;
  if (!store.listPending) requestList();
}

function openUnlinked(recordId: string): void {
  const recordVersion = store.recordSummary?.version;
  if (gaps.value !== "open" || !recordSource.value || !recordTotals.value || !recordVersion?.trim() ||
    recordSource.value.workspaceScope !== props.workspaceScope) return;
  gaps.value = null;
  emit("locateUnlinked", recordId, { ...browserSettings(), recordSource: recordSource.value, recordVersion });
}

function fileOrigin(page: ReferencePageAnchor): FileReferenceOrigin | null {
  if (page.workspaceScope !== props.workspaceScope || page.documentId !== locatedEntry.value?.documentId) return null;
  const location = props.confirmedDocumentId === page.documentId
    ? { revisionId: props.sourceRevisionId ?? null, material: locatingMaterial.value }
    : null;
  return { ...browserSettings(), page, location, tab: store.inspectorTab };
}

function openReference(tableId: string, recordId: string, page: ReferencePageAnchor): void {
  const origin = fileOrigin(page);
  if (origin) emit("locateRecord", tableId, recordId, origin);
}

function chooseRecord(page: ReferencePageAnchor): void {
  const origin = fileOrigin(page);
  if (origin && canChooseRecord.value) emit("chooseRecord", origin);
}

function locateOutsidePage(origin: FileReferenceOrigin): void {
  browserReturn = null;
  // A displaced file may have started reading its references on the first
  // grant. A new anchor lets the confirmed exact result restart that read.
  returnPage.value = { ...origin.page };
  store.beginLoad({ clearPage: true, continueLookup: true });
  emit("locateSourceFile", origin);
}

// Restore from the fresh first page. A miss may mean the file moved or is on another page.
watch(() => store.listPhase, phase => {
  const page = returnPage.value;
  if (browserReturn !== "list" || !page || !resume) return;
  if (phase === "failed") return retireReturn();
  if (phase !== "ready") return;
  const index = store.entries.findIndex(entry => entry.documentId === page.documentId);
  const entry = store.entries[index];
  if (!entry) return locateOutsidePage(resume);
  browserReturn = "references";
  store.selectAt(index);
  if (resume.tab === "history") history(entry);
  else store.showInspector("preview");
});
watch(() => props.workspaceScope, () => {
  retireReturn();
  if (recordSource.value) {
    cancelPendingQuery();
    activeSource.value = null;
    store.retirePage();
  }
}, { flush: "sync" });
watch([() => props.workspaceScope, () => session.isTransitioning], () => {
  pendingChangesOpen.value = false;
}, { flush: "sync" });

watch([browsingFolder, () => session.activeWorkspaceId, () => session.sessionEpoch],
  ([next, id, epoch], [previous, oldId, oldEpoch]) => {
    if (next !== previous && id === oldId && epoch === oldEpoch) {
      if (filePane.value) filePane.value.scrollTop = 0;
      requestList("folder");
    }
  });
watch([() => session.activeWorkspaceId, () => session.sessionEpoch], () => {
  cancelPendingQuery();
  pins.value = null;
  matching.value = false;
  materialTarget.value = null;
  filtersOpen.value = false;
  metadataFilters.value = [];
  referenceScope.value = "all";
  filterLogic.value = "and";
  menu.value = null;
  unlinkTarget.value = null;
  detailTarget.value = null;
  pendingChangesOpen.value = false;
  dropActive.value = false;
  dropDepth.value = 0;
  dropFeedback.value = false;
}, { flush: "sync" });

function fileShortcut(event: KeyboardEvent): void {
  if (ledgerPreview.value || locatingMaterial.value || store.renewingGrants || (!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey ||
    (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable=true], [role=textbox]"))) return;
  const actions: Readonly<Record<string, Transfer>> = { c: "copy", x: "cut", v: "paste" };
  const action = actions[event.key.toLowerCase()];
  if (!action) return;
  event.preventDefault();
  transfer(action);
}

function onAction(action: DocumentMenuAction, entry: DocumentEntry): void {
  menu.value = null;
  if (store.renewingGrants) return;
  if (action === "rename") {
    if (props.locatingFile || locatingMaterial.value) return;
    if (!session.writable) transferMessage.value = t("files.rename.readOnly");
    else if (canRename(entry)) startRename(entry);
  } else if (action === "copy" || action === "cut" || action === "paste" || action === "export") {
    if (document.activeElement === document.body) selectionStatus.value?.focus({ preventScroll: true });
    transfer(action, entry);
  } else if (action === "preview" && !entry.capabilities.includes("preview") && entry.capabilities.includes("inlinePreview")) {
    detailTarget.value = { entryHandle: entry.entryHandle, mode: "inline" };
  } else if (action === "inlinePreview" || action === "properties") {
    detailTarget.value = { entryHandle: entry.entryHandle, mode: action === "inlinePreview" ? "text" : "properties" };
  } else if (action === "openWith") {
    openWith(entry.entryHandle);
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
onBeforeMount(() => {
  if (listSettings) emit("resumeConsumed");
  if (resume) {
    if (resume.location?.material && resume.location.revisionId) {
      materialTarget.value = { documentId: resume.page.documentId, revisionId: resume.location.revisionId };
    }
  }
  if (props.locatingFile || locatingMaterial.value) store.beginLoad({ clearPage: true });
  else if (resume?.referenceState === "unlinked" && !resume.location && resume.page.linkId && resume.page.locateCreated) {
    // The new link excludes this file from the browser query. Verify it by ID first.
    locateOutsidePage(resume);
  } else loadBrowserPage();
  // Only a freshly selected grant may consume this trip. Ignore the outgoing stale selection.
  if (resume) watch([() => store.primaryEntry?.documentId, () => store.renewingGrants, () => store.inspectorTab],
    ([current, renewing], [previous, wasRenewing, tab]) => {
      if (!previous || previous === current) return;
      // A background import can push the selection beyond the browser page
      // before the requested reference has arrived. Never reselect after user navigation.
      if (browserReturn === "references" && wasRenewing && !renewing && !current &&
          store.listPhase === "ready" && previous === resume.page.documentId) {
        // Losing the grant resets inspectorTab. Keep the last tab the user saw.
        return locateOutsidePage({ ...resume, tab });
      }
      retireReturn();
    });
});
onBeforeUnmount(() => {
  cancelFileDiff();
  if (recordSource.value) store.retirePage();
  if (dropFeedbackTimer) clearTimeout(dropFeedbackTimer);
  cancelPendingQuery();
});
watch(() => store.query.trim(), (name) => {
  retireReturn();
  cancelPendingQuery();
  if (!locatingMaterial.value && (name || store.phase !== "idle")) {
    queryTimer.value = setTimeout(requestList, 220);
  }
}, { flush: "sync" });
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
    <section v-if="visibleRecordSource" class="file-record-source" data-testid="file-record-source">
      <div class="record-source-details">
        <div class="record-source-title">
          <strong :title="visibleRecordSource.title">{{ t("files.results.title", { table: visibleRecordSource.title }) }}</strong>
          <RecordFilterLabel :source="visibleRecordSource" :lookup="filterLookup" :refreshing="store.renewingGrants" />
        </div>
        <div v-if="recordTotals" role="status">{{ recordTotals }}</div>
        <small>{{ t("files.results.versions") }}</small>
        <div v-if="returnError" role="alert">{{ t("files.results.unsavedView", { error: returnError }) }}</div>
      </div>
      <div class="record-source-actions">
        <NButton v-if="recordTotals && store.recordSummary?.linkedRecords"
          size="small" data-testid="file-record-pins" :disabled="queryTimer !== null || session.isTransitioning" @click="pins = 'open'">
          {{ t("files.results.showPins") }}
        </NButton>
        <RecordPinsDialog v-if="pins && recordSource" :source="recordSource" :summary="pins === 'open' ? store.recordSummary : null"
          :topology-revision="store.topologyRevision" :entries="store.entries" @close="closePins" />
        <NButton v-if="recordTotals && store.recordSummary && store.recordSummary.matchedRecords > store.recordSummary.linkedRecords"
          size="small" data-testid="file-record-gaps" :disabled="queryTimer !== null || matchFieldIds === null"
          @click="gaps = 'open'">
          {{ t("files.results.showUnlinked") }}
        </NButton>
        <NButton v-if="recordTotals && store.recordSummary && store.recordSummary.matchedRecords > store.recordSummary.linkedRecords"
          size="small" type="primary" data-testid="file-record-match" :loading="matchFieldIds === null"
          :disabled="queryTimer !== null || matchFieldIds === null" @click="matching = true">
          {{ t("fileMatch.title") }}
        </NButton>
        <DocumentMatchDialog v-if="matching" :source="visibleRecordSource" :field-ids="matchFieldIds ?? []" :lookup="filterLookup"
          :summary="recordTotals ? store.recordSummary : null" :read-only="fileReadOnly" @close="matching = false"
          @refresh="matching = false; refreshAfterMatch()" @settled="refreshAfterMatch" />
        <UnlinkedRecordDialog v-if="gaps && recordSource" :source="recordSource" :summary="gaps === 'open' ? store.recordSummary : null"
          @close="gaps = null" @refresh="refreshGaps" @locate="openUnlinked" />
        <NButton size="small" type="primary" secondary data-testid="file-record-return"
          :disabled="returnPending" @click="emit('returnToResults', visibleRecordSource)">
          {{ t(returnPending ? "files.results.viewPending" : returnError ? "files.results.retryReturn" : "files.results.back") }}
        </NButton>
        <NButton size="small" quaternary data-testid="file-record-exit" @click="exitRecordScope">
          {{ t("files.results.exit") }}
        </NButton>
      </div>
    </section>
    <header v-if="locatingMaterial || locatingFile" class="file-toolbar"
      :data-testid="locatingMaterial ? 'material-location' : 'file-location'">
      <NButton size="small" :data-testid="locatingMaterial ? 'material-return' : 'file-location-return'" @click="exitLocation()">
        {{ t(locatingMaterial ? "materials.return" : "files.location.return") }}
      </NButton>
      <strong>{{ t(locatingMaterial ? "materials.location" : "files.location") }}</strong>
      <span v-if="locatedEntry" class="material-path" :title="locatedEntry.relativePath">
        {{ locatedEntry.relativePath }}
      </span>
      <span v-if="!locatingMaterial && referenceScope === 'unlinked' && confirmedReturnPage?.linkId
        && confirmedReturnPage.locateCreated && confirmedReturnPage.documentId === locatedEntry?.documentId" role="status">
        {{ t("files.references.created") }}
      </span>
    </header>
    <header v-else class="file-toolbar">
      <div class="file-query-builder" data-testid="file-query-builder">
        <NInput :value="store.query" clearable size="small" class="file-search"
          :disabled="metadataFilters.length >= 20" :input-props="{ 'aria-label': t('files.search') }"
          :placeholder="t('files.search')" @update:value="store.setQuery" @keydown.enter="submitName">
          <template #prefix><NIcon :size="15"><Search /></NIcon></template>
        </NInput>
        <NButton v-if="pathsEnabled" size="small" secondary data-testid="path-find" aria-haspopup="dialog"
          @click="pathLookup = { target: null, query: store.query }">
          <template #icon><NIcon :size="15"><History /></NIcon></template>
          {{ t("files.paths.find") }}
        </NButton>
        <NSelect v-if="!recordSource" size="small" class="reference-filter" data-testid="file-reference-filter"
          :aria-label="t('files.references.label')" :value="referenceScope" :options="referenceOptions"
          :node-props="option => ({ 'data-reference-state': option.value })"
          @update:value="changeReferenceScope" />
        <NButton size="small" data-testid="file-filter-toggle" :aria-expanded="filtersOpen"
          :type="filtersOpen || metadataFilters.length ? 'primary' : 'default'" secondary @click="filtersOpen = !filtersOpen">
          <template #icon><NIcon :size="15"><ListFilter /></NIcon></template>
          {{ t("files.filter.toggle") }}{{ metadataFilters.length ? ' · ' + metadataFilters.length : '' }}
        </NButton>
      </div>
      <div class="file-toolbar-actions">
        <NButton size="small" quaternary :aria-pressed="compactView" @click="compactView = !compactView">{{ t(compactView ? "files.view.details" : "files.view.compact") }}</NButton>
        <NButton ref="refreshButton" quaternary size="small" :aria-label="t('files.refresh')" data-testid="document-refresh"
          :loading="replacingGrants" :disabled="replacingGrants" @click="requestList(); folderReload++">
          <template #icon><NIcon :size="16"><RefreshCw /></NIcon></template>
        </NButton>
        <NButton size="small" @click="service.importFiles(scope, 'folder', folder)">{{ t("files.importFolder") }}</NButton>
        <NButton type="primary" size="small" data-testid="document-import" @click="service.importFiles(scope, undefined, folder)"><template #icon><NIcon :size="16"><FilePlus2 /></NIcon></template>{{ t("files.import") }}</NButton>
      </div>
      <FileListFilters
        :key="session.sessionEpoch"
        :open="filtersOpen"
        :logic="filterLogic"
        :filters="metadataFilters"
        :has-name="!!store.query.trim()"
        @close="filtersOpen = false"
        @logic="filterLogic = $event; requestList()"
        @change="changeFilters"
      />
    </header>

    <div v-if="locatingMaterial && !locatedEntry" class="file-empty">
      <span v-if="locatingPending" role="status">{{ t("history.loading") }}</span>
      <template v-else>
        <span role="alert">{{ store.failure?.message || t("recordLinks.documentUnavailable") }}</span>
        <NButton size="small" data-testid="material-retry" @click="retryFailed">{{ t("files.retry") }}</NButton>
      </template>
    </div>
    <div v-else-if="store.failure && store.entries.length" class="file-error" role="alert">
      <span>{{ store.failure.message }}</span><NButton text size="tiny" @click="retryFailed">{{ t("files.retry") }}</NButton>
    </div>
    <div v-if="store.importFailure" class="file-error" role="alert">
      <span>{{ store.importFailure.message }}
        <span v-if="retryFolder !== null" class="import-target">{{ t("files.importTarget") }} <bdi>{{ retryFolder || t("files.folder.root") }}</bdi></span>
        <span v-else>{{ t("files.importTargetUnknown") }}</span>
      </span>
      <NButton v-if="retryFolder !== null" text size="tiny" :disabled="store.listPending" @click="retryImport">{{ t("files.retryImport") }}</NButton>
    </div>
    <div v-if="!locatingMaterial" class="file-selection-actions" :inert="store.renewingGrants || undefined">
      <template v-if="session.fileHistoryEnabled">
        <label>{{ t("files.folder.destination") }}</label>
        <NSelect v-model:value="browsingFolder" size="small" class="destination-folder" filterable
          :disabled="transferBusy" :aria-label="t('files.folder.destination')"
          :input-props="{ 'aria-label': t('files.folder.find') }" :options="folderOptions" />
        <NButton v-if="!locatingFile && level.parent !== null" size="tiny" :disabled="transferBusy"
          data-testid="file-folder-up" :aria-label="t('files.folder.up')" :title="t('files.folder.up')"
          @click="enterFolder(level.parent)">
          <template #icon><NIcon :size="15"><ArrowUp /></NIcon></template>
        </NButton>
        <NButton size="tiny" :disabled="!session.writable || transferBusy" data-testid="file-folder-create" @click="folderParent = folder">{{ t("files.folder.create") }}</NButton>
      </template>
      <div ref="selectionStatus" class="file-counts" role="status" tabindex="-1">
        <span v-if="!locatingFile && !queryTimer && store.phase === 'ready' && !store.renewingGrants">
          <span v-if="showFolders">{{ t("files.folder.fileLabel") }} · </span>
          <span data-testid="file-result-summary">{{ t(store.nextCursor ? "files.loadedWithMore" : "files.loaded", { count: store.entries.length }) }}</span>
        </span>
        <span v-if="selectedCount" class="selection-count">{{ t("files.selected", { count: selectedCount }) }}</span>
      </div>
      <NButton v-if="createFromDocuments && !locatingFile && session.fileHistoryEnabled && selectedCount"
        size="tiny" secondary type="primary" data-testid="file-create-ledger" :disabled="!ledgerReady"
        @click="openLedgerPreview">{{ t("documentLedger.open") }}</NButton>
      <span v-if="ledgerFeedback" class="ledger-feedback" role="alert">{{ ledgerFeedback }}</span>
      <NButton v-if="!locatingFile && batchSelection" size="tiny" data-testid="file-batch-rename"
        :disabled="transferBusy || !!queryTimer || typeof batchSelection === 'string'" @click="startBatchRename">
        {{ t("files.batch.action") }}
      </NButton>
      <NButton v-if="session.fileHistoryEnabled" size="tiny" :disabled="!session.writable || transferBusy || !selectedCount || overTransferLimit" @click="transfer('cut')">{{ t("files.transfer.cut") }}</NButton>
      <NButton size="tiny" :disabled="transferBusy || !selectedCount || overTransferLimit" @click="transfer('copy')">{{ t("files.transfer.copy") }}</NButton>
      <NButton size="tiny" :disabled="transferBusy" @click="transfer('paste')">{{ t("files.transfer.paste") }}</NButton>
      <NButton size="tiny" :disabled="exportBlocked || !selectedCount || overTransferLimit" @click="transfer('export')">{{ t("files.transfer.export") }}</NButton>
      <NButton v-if="hasNestedSelection" size="tiny" :disabled="exportBlocked || overTransferLimit"
        :title="t('files.transfer.exportFoldersHint')" @click="transfer('exportFolders')">
        {{ t("files.transfer.exportFolders") }}
      </NButton>
      <div v-if="overTransferLimit" class="transfer-limit">
        <span role="status">{{ t("files.transfer.limit", { limit: MAX_TRANSFER_FILES, excess: selectedCount - MAX_TRANSFER_FILES }) }}</span>
        <NButton data-testid="file-first-batch" size="tiny" secondary type="primary"
          :disabled="transferBusy || store.renewingGrants" @click="selectFirstBatch">
          {{ t("files.transfer.keepFirst", { limit: MAX_TRANSFER_FILES }) }}
        </NButton>
      </div>
      <span v-if="!locatingFile && typeof batchSelection === 'string'" role="status">{{ t(batchSelection) }}</span>
      <span v-if="folderLoadFailed" role="alert">{{ t("files.folder.loadFailed") }}</span>
      <span role="status">{{ transferMessage }}</span>
      <NButton v-if="cutEntries.length" size="tiny" secondary type="primary" :disabled="transferBusy || !session.writable"
        data-testid="file-move-review" @click="reviewMove">{{ t("files.move.review", { count: cutEntries.length }) }}</NButton>
      <NButton v-if="cutEntries.length" size="tiny" text :disabled="transferBusy" @click="clearCut(); transferMessage = ''">{{ t("common.cancel") }}</NButton>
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
        <NButton size="tiny" :disabled="session.isTransitioning" @click="pendingChangesOpen = true">
          {{ t("files.pending.review") }}
        </NButton>
      </div>
    </NAlert>

    <div v-show="!locatingMaterial || locatedEntry" ref="fileBody" class="file-body"
      :inert="(store.renewingGrants && store.entries.length > 0) || undefined" :style="{ '--inspector-width': inspectorWidth + 'px' }">
      <div v-if="dropActive" class="external-drop-zone" data-testid="external-drop-zone">
        <span><NIcon :size="24"><FilePlus2 /></NIcon></span>
        <strong>{{ t("files.drop.title") }}</strong>
        <p>{{ t("files.drop.hint") }}</p>
      </div>
      <main ref="filePane" class="file-list-pane">
        <FolderChildren v-if="showFolders" :key="browsingFolder" :items="level.children"
          :top-level="!folder" :disabled="transferBusy || store.renewingGrants" @enter="enterFolder" />
        <div v-if="store.listPhase === 'loading' && store.entries.length === 0" class="file-skeleton" aria-busy="true">
          <i v-for="index in 8" :key="index"></i>
        </div>
        <div v-else-if="locatingFile && !store.entries.length" class="file-empty">
          <span><NIcon :size="22"><FileQuestion /></NIcon></span>
          <strong role="alert">{{ store.failure?.message || t("files.location.missing") }}</strong>
          <NButton size="small" data-testid="file-location-retry" @click="retryLocation">{{ t("files.retryLocation") }}</NButton>
        </div>
        <div v-else-if="store.failure && store.entries.length === 0" class="file-empty">
          <span><NIcon :size="22"><Files /></NIcon></span><strong>{{ t("files.failed") }}</strong><p>{{ store.failure.message }}</p><NButton size="small" @click="retryFailed">{{ t("files.retry") }}</NButton>
        </div>
        <div v-else-if="store.entries.length === 0" class="file-empty">
          <span><NIcon :size="22"><Files /></NIcon></span>
          <template v-if="showFolders && !recordSource && !hasQuery">
            <strong>{{ t(browsingFolder === "/" ? "files.folder.noFilesAll" : "files.folder.noFiles") }}</strong>
            <p>{{ t("files.folder.pickChild") }}</p>
          </template>
          <template v-else>
            <strong>{{ recordSource ? emptyResultTitle : hasQuery ? t("files.search.empty") : t("files.empty") }}</strong>
            <p>{{ recordSource ? t("files.results.changeQuery") : hasQuery ? t("files.search.emptyHint") : t("files.emptyHint") }}</p>
          </template>
          <NButton v-if="hasQuery && !locatingMaterial" size="small" @click="resetQuery">{{ t("files.search.reset") }}</NButton>
          <NButton v-else-if="!locatingMaterial && !recordSource" size="small" type="primary" @click="service.importFiles(scope, undefined, folder)">{{ t("files.import") }}</NButton>
        </div>
        <div v-else-if="locatingMaterial" class="file-empty material-pin">
          <span aria-hidden="true"><NIcon :size="22"><Pin /></NIcon></span>
          <template v-if="pinnedRevision">
            <strong data-testid="material-summary">
              {{ t("materials.fixedTarget", { version: revisionLabel(pinnedRevision) }) }}
              <small>
                <time :datetime="pinnedRevision.createdAt">{{ formatRevisionTime(pinnedRevision.createdAt, revisionTimeFormat) ?? "—" }}</time>
                · {{ formatBytes(pinnedRevision.size) }}
              </small>
            </strong>
            <p>{{ t("materials.fixedHint") }}</p>
          </template>
          <strong v-else-if="historyTreeLoading">{{ t("history.loading") }}</strong>
          <template v-else>
            <p>{{ t("recordLinks.revisionUnavailable") }}</p>
            <NButton size="small" @click="retryFailed">{{ t("files.retry") }}</NButton>
          </template>
        </div>
        <DocumentList
          v-else
          :class="{ compact: compactView }"
          :entries="store.entries"
          :selected-handles="store.selectedHandles"
          :primary-handle="store.primaryHandle"
          @select="select"
          @select-all="selectAllVisible"
          @open="onAction('open', $event)"
          @preview="onAction('preview', $event)"
          @rename="onAction('rename', $event)"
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
        :paths-enabled="pathsEnabled"
        @show-paths="entry => pathLookup = { target: entry, query: '' }"
        :active-tab="store.inspectorTab"
        :history-only="locatingMaterial"
        :renewing-material-id="store.renewingGrants ? confirmedMaterialId : null"
        :busy="protection.busyOperation !== null"
        :workspace-scope="props.workspaceScope"
        :reference-page="confirmedReturnPage"
        :reference-pending="!!queryTimer || store.renewingGrants || store.listPhase !== 'ready' || session.isTransitioning"
        :can-choose-record="canChooseRecord"
        :read-only="fileReadOnly"
        :revision-tree="locatedEntry ? currentRevisionTree : null"
        :history-loading="historyTreeLoading"
        :history-read-failed="historyReadFailed"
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
        @reference-settled="settledPage = $event"
        @locate-record="openReference"
        @choose-record="chooseRecord"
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

    <FilePathHistoryDialog v-if="pathLookup && pathsEnabled" :target="pathLookup.target" :initial-query="pathLookup.query"
      @close="pathLookup = null" @locate="locatePath" />
    <DocumentContextMenu v-if="menu" :entry="menu.entry" :x="menu.x" :y="menu.y"
      :can-rename="!locatingFile && canRename(menu.entry)" :export-blocked="exportBlocked"
      :over-transfer-limit="overTransferLimit && store.selectedHandles.includes(menu.entry.entryHandle)"
      @action="(action, entry) => menu && onAction(action, entry)" @close="menu = null" />
    <DocumentMoveDialog v-if="movePlan" :plan="movePlan" :busy="transferBusy"
      :blocked="store.renewingGrants || (movePlan.kind === 'rename' && (!!queryTimer || !!locatingFile || store.listPending))"
      :error="moveError" :recheck="recheck" @edit="moveError = ''" @cancel="movePlan = null"
      @source-changed="invalidateMove" @confirm="confirmMove" />
    <DocumentLedgerDialog v-if="ledgerPreview" :initial-name="ledgerPreview.name"
      :entries="ledgerPreview.entries" :existing-names="ledgerNames" :busy="ledgerBusy"
      :error="ledgerError" :blocked="!!ledgerError" @close="closeLedger" @confirm="confirmLedger" />
    <DocumentRenameDialog v-if="renameTarget" :relative-path="renameTarget.expectedPath"
      :busy="transferBusy" :error="renameError" @cancel="renameTarget = null" @rename="renameFile" />
    <CreateFoldersDialog v-if="folderParent !== null" :parent="folderParent" :busy="transferBusy"
      :blocked="!session.writable || !session.activeWorkspaceId || session.isTransitioning || store.renewingGrants"
      :error="folderFailure" @edit="folderFailure = ''" @cancel="folderParent = null" @confirm="createFolders" />
    <NModal :show="!!detailEntry" preset="card" class="file-detail-modal" :title="detailEntry?.displayName"
      @update:show="value => { if (!value) detailTarget = null; }">
      <template v-if="detailEntry">
        <InlineDocumentPreview v-if="detailTarget && detailTarget.mode !== 'properties'" :handle="detailEntry.entryHandle" :mode="detailTarget.mode" />
        <dl v-else class="document-properties">
          <dt>{{ t("files.filter.relativePath") }}</dt><dd>{{ detailEntry.relativePath }}</dd>
          <dt>{{ t("files.filter.mimeType") }}</dt><dd>{{ detailEntry.mimeType }}</dd>
          <dt>{{ t("files.column.size") }}</dt><dd>{{ formatBytes(detailEntry.sizeBytes) }}</dd>
          <dt>{{ t("files.column.revisionTime") }}</dt>
          <dd :title="detailEntry.effectiveRevisionCreatedAt">{{ formatRevisionTime(detailEntry.effectiveRevisionCreatedAt, revisionTimeFormat) ?? "—" }}</dd>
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
      <NAlert v-if="protection.pendingRefresh === 'failed'" type="error" :show-icon="true">
        {{ t("files.pending.refreshFailed") }}
      </NAlert>
      <NAlert v-else-if="protection.pendingRefresh" type="info" :show-icon="true">
        {{ t("files.pending.refreshing") }}
      </NAlert>
      <NAlert v-else :type="pendingReplaced ? 'warning' : 'info'" :show-icon="true">
        {{ pendingReplaced ? t("files.pending.replaced") : t("files.pending.hint") }}
      </NAlert>
      <div v-if="pendingChangesOpen && !protection.pendingRefresh" class="pending-change-list">
        <PendingFileChangeCard
          v-for="change in protection.pendingFileChanges"
          :key="change.changeId"
          :change="change"
          :time-format="revisionTimeFormat"
          @apply="applyPendingChange"
        />
      </div>
      <template #footer>
        <div class="modal-actions">
          <NButton
            v-if="protection.pendingRefresh === 'failed'"
            size="small" data-testid="pending-refresh-retry"
            :disabled="!!protection.busyOperation || session.isTransitioning"
            :loading="protection.busyOperation === 'fileHistory.listPendingChanges'"
            @click="emit('workspaceV2Action', { method: 'fileHistory.listPendingChanges', params: {} })"
          >{{ t("files.pending.refreshRetry") }}</NButton>
          <NButton @click="pendingChangesOpen = false">{{ t("common.close") }}</NButton>
        </div>
      </template>
    </NModal>
  </section>
</template>

<style scoped>
.material-path { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-record-source { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 16px; padding: 9px 16px; background: var(--vt-color-primary-50); border-bottom: 1px solid var(--vt-border); }
.record-source-details { min-width: 0; flex: 1 1 350px; font-size: var(--vt-font-caption); line-height: 1.55; color: var(--vt-fg); }
.record-source-title { display: flex; align-items: baseline; gap: 10px; }
.record-source-title:has([aria-expanded="true"]) { flex-wrap: wrap; row-gap: 3px; }
.record-source-title strong {
  font-size: 14px; max-width: 50%; flex-shrink: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.record-source-details small { color: var(--vt-fg-muted); font-size: inherit; }
.record-source-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-left: auto; }
.file-workspace { display: flex; flex-direction: column; height: 100%; min-width: 0; background: var(--vt-bg); }
.file-toolbar { display: flex; flex-wrap: wrap; flex: 0 0 auto; align-items: center; gap: 10px 16px; padding: 12px 16px; border-bottom: 1px solid var(--vt-border); background: var(--vt-bg); }
.file-search { flex: 1 1 130px; min-width: 100px; }
.reference-filter { flex: 0 0 130px; }
.file-toolbar-actions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 6px; margin-left: auto; }
.file-query-builder { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 1 1 465px; max-width: 710px; min-width: 0; }
.file-counts:focus-visible { outline: 2px solid var(--vt-focus-ring); outline-offset: 2px; }
.file-counts { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-left: auto; font-size: var(--vt-font-caption); font-variant-numeric: tabular-nums; }
.destination-folder { max-width: min(240px, 100%); }
.ledger-feedback { overflow-wrap: anywhere; }
.file-selection-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 7px 16px; background: var(--vt-bg-subtle); border-bottom: 1px solid var(--vt-border); }
.file-selection-actions span { color: var(--vt-fg-secondary); }
.transfer-limit { display: flex; flex: 1 0 100%; align-items: center; flex-wrap: wrap; gap: 6px 12px; font-size: var(--vt-font-caption); }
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
.import-target { display: block; overflow-wrap: anywhere; }
.import-target bdi { white-space: break-spaces; }
.file-error { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 34px; padding: 5px 12px; color: var(--vt-color-danger-600); border-bottom: 1px solid color-mix(in srgb, var(--vt-color-danger-500) 28%, var(--vt-border)); background: color-mix(in srgb, var(--vt-color-danger-500) 7%, var(--vt-bg)); font-size: var(--vt-font-caption); }
.file-list-pane { flex: 1; min-width: 0; overflow: auto; }
.folder-children { padding: 10px 12px; border-bottom: 1px solid var(--vt-border); }
.folder-children + .file-empty { height: auto; min-height: 0; padding: 20px; }
.file-pagination { display: flex; justify-content: center; padding: 10px 12px 16px; }
.file-empty { display: flex; height: 100%; min-height: 280px; flex-direction: column; align-items: center; justify-content: center; padding: 32px; color: var(--vt-fg-muted); text-align: center; }
.file-empty > span { display: grid; place-items: center; width: 44px; height: 44px; margin-bottom: 12px; color: var(--vt-color-primary-500); border-radius: var(--vt-radius-lg); background: var(--vt-color-primary-50); }
:root.dark .file-empty > span { background: rgba(91, 139, 255, 0.14); }
.file-empty strong { color: var(--vt-fg-secondary); font-weight: 550; }
.file-empty p { max-width: 380px; margin: 4px 0 14px; font-size: var(--vt-font-caption); }
.material-pin strong { color: var(--vt-fg); overflow-wrap: anywhere; }
.material-pin small { display: block; margin: 6px 0 12px; font-size: var(--vt-font-caption); line-height: 1.5; font-weight: 400; color: var(--vt-fg-secondary); }
.material-pin p { max-width: 32em; line-height: 1.65; text-wrap: balance; }
.file-skeleton { padding: 33px 12px 0; }
.file-skeleton i { display: block; height: 40px; border-bottom: 1px solid var(--vt-border); background: linear-gradient(90deg, transparent 0%, var(--vt-bg-subtle) 30%, var(--vt-bg-sunken) 50%, var(--vt-bg-subtle) 70%, transparent 100%); background-size: 240% 100%; animation: shimmer 1.4s infinite; }
.modal-actions { display: flex; justify-content: flex-end; gap: 8px; }
:global(.file-detail-modal) { width: min(1120px, 92vw); max-height: 88vh; overflow: auto; }
.document-properties { display: grid; grid-template-columns: auto 1fr; gap: 8px 12px; }
.document-properties dd { margin: 0; overflow-wrap: anywhere; }
:global(.unlink-modal) { width: min(500px, calc(100vw - 28px)); }
:global(.pending-changes-modal) { width: min(760px, calc(100vw - 28px)); }
.pending-change-list { display: grid; gap: 9px; max-height: min(58vh, 560px); margin-top: 12px; overflow: auto; }
@keyframes shimmer { to { background-position: -140% 0; } }

@media (max-width: 680px) {
  .file-toolbar { min-height: 46px; height: auto; flex-wrap: wrap; padding-block: 7px; }
  .file-toolbar-actions { margin-left: 0; justify-content: flex-start; }
  .file-counts { margin-left: 0; }
  .file-divider { display: none; }
  .file-body { flex-direction: column; overflow: auto; }
  .file-list-pane { min-height: 260px; }
}
</style>
