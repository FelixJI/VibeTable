import { computed, ref, shallowRef } from "vue";
import { defineStore } from "pinia";
import type { RecordDocumentSummary } from "@/contracts";
import { createDocumentDiffState } from "./documentDiffState";
import { registerWorkspaceEpochReset } from "@/stores/workspaceSessionStore";
import type { DocumentEntry } from "@/contracts/documentListPage";

export type { DocumentCapability, DocumentEntry } from "@/contracts/documentListPage";

export type DocumentWorkspacePhase = "idle" | "loading" | "ready" | "failed";
export type { DocumentDiffPhase, DocumentDiffExportOutcome } from "./documentDiffState";
export type InspectorTab = "preview" | "history";

interface DocumentFailure {
  readonly message: string;
  readonly code: string | null;
  readonly retryImport: boolean;
  readonly importFolder?: string;
}

export const useDocumentWorkspaceStore = defineStore("documentWorkspace", () => {
  const listPhase = ref<DocumentWorkspacePhase>("idle");
  // A global first page revokes old handles. Keep them for UUID rebinding
  // only, until the complete replacement page is ready.
  const renewingGrants = ref(false);
  // A partial import can report an operation failure while the list is still being read.
  const listPending = ref(false);
  const entries = shallowRef<readonly DocumentEntry[]>([]);
  const documentLabels = shallowRef<Readonly<Record<string, string>>>({});
  const nextCursor = ref<string | null>(null);
  const topologyRevision = ref<number | null>(null);
  const recordSummary = shallowRef<RecordDocumentSummary | null>(null);
  const selectedHandles = ref<readonly string[]>([]);
  const primaryHandle = ref<string | null>(null);
  const selectionAnchor = ref<string | null>(null);
  const previewFallback = ref<string | null>(null);
  const inspectorTab = ref<InspectorTab>("preview");
  // A partial import has a separate recovery action, even when locating a
  // displaced file also fails. Only that lookup continues the original read.
  const importFailure = shallowRef<DocumentFailure | null>(null);
  const failure = shallowRef<DocumentFailure | null>(null);
  const currentFailure = computed(() => failure.value ?? importFailure.value);
  const lastError = computed(() => currentFailure.value?.message ?? null);
  // Keep operation errors visible without turning an accepted page into a failed lookup.
  const phase = computed<DocumentWorkspacePhase>(() => lastError.value === null ? listPhase.value : "failed");
  const lastErrorCode = computed(() => currentFailure.value?.code ?? null);
  const retryImport = computed(() => currentFailure.value?.retryImport ?? false);
  const query = ref("");
  const comparison = createDocumentDiffState();

  registerWorkspaceEpochReset("document-workspace", clear);

  const primaryEntry = computed(
    () => entries.value.find((entry) => entry.entryHandle === primaryHandle.value) ?? null,
  );

  const singleSelectedEntry = computed(() => selectedHandles.value.length === 1
    && selectedHandles.value[0] === primaryHandle.value ? primaryEntry.value : null);

  // A Ctrl click can deselect the focused row. Keep the inspection target
  // inside the selection, independently of the anchor used for Shift ranges.
  function applySelection(handles: readonly string[], preferred: string | null, anchor: string | null): void {
    selectedHandles.value = handles;
    primaryHandle.value = preferred !== null && handles.includes(preferred) ? preferred : handles.at(-1) ?? null;
    selectionAnchor.value = handles.length ? anchor ?? primaryHandle.value : null;
    if (primaryHandle.value !== preferred || (inspectorTab.value === "history"
      && !primaryEntry.value?.capabilities.includes("history"))) {
      inspectorTab.value = "preview";
    }
  }

  function beginLoad(options: { clearPage?: boolean; continueLookup?: boolean; keepTopology?: boolean } = {}): void {
    comparison.cancelDiff();
    listPhase.value = "loading";
    if (options.clearPage) {
      clearSelection();
      entries.value = [];
      nextCursor.value = null;
      // Browsing a different folder clears the page, not the workspace directory list.
      if (!options.keepTopology) topologyRevision.value = null;
      recordSummary.value = null;
    }
    failure.value = null;
    if (!options.continueLookup) importFailure.value = null;
  }

  function setEntries(next: readonly DocumentEntry[]): void {
    setPage(next, null, 0, false);
  }

  function setPage(
    next: readonly DocumentEntry[],
    cursor: string | null,
    revision: number,
    append: boolean,
    preserveSelection = false,
    summary?: RecordDocumentSummary,
  ): void {
    const labels = { ...documentLabels.value };
    for (const entry of next) {
      labels[entry.documentId] = entry.displayName;
    }
    documentLabels.value = labels;
    let merged = next;
    if (append) {
      const incomingIds = new Set(next.map(entry => entry.documentId));
      merged = [...entries.value.filter(entry => !incomingIds.has(entry.documentId)), ...next];
    }
    let selected = selectedHandles.value;
    let primary = primaryHandle.value;
    let anchor = selectionAnchor.value;
    if (preserveSelection) {
      const previousByHandle = new Map(entries.value.map(entry => [entry.entryHandle, entry]));
      const currentById = new Map(merged.map(entry => [entry.documentId, entry]));
      const rebind = (handle: string | null): string | null => {
        if (handle === null) return null;
        const previous = previousByHandle.get(handle);
        if (!previous) return null;
        const current = currentById.get(previous.documentId);
        return current?.entryHandle ?? null;
      };
      selected = selected.map(rebind).filter((handle): handle is string => handle !== null);
      primary = rebind(primary);
      anchor = rebind(anchor);
    }
    const target = comparison.diffTarget.value;
    if (target) {
      const current = merged.find((entry) => entry.entryHandle === target.entryHandle);
      if (!current || current.effectiveRevisionId !== target.effectiveRevisionId) {
        comparison.cancelDiff();
      }
    }
    entries.value = merged;
    nextCursor.value = cursor;
    topologyRevision.value = revision;
    recordSummary.value = summary ?? null;
    // A typed host failure can arrive while the new page is in flight.
    if (listPhase.value === "failed" || !failure.value?.code) failure.value = null;
    listPhase.value = "ready";
    const handles = new Set(merged.map((entry) => entry.entryHandle));
    applySelection(selected.filter(handle => handles.has(handle)), primary,
      anchor !== null && handles.has(anchor) ? anchor : null);
    renewingGrants.value = false;
  }

  function setFailed(message: string, code: string | null = null, retry = false): void {
    listPhase.value = "failed";
    failure.value = { message, code, retryImport: retry };
  }

  function setOperationFailed(message: string, code: string | null = null, retry = false, importFolder?: string): void {
    const error = { message, code, retryImport: retry, ...(importFolder !== undefined ? { importFolder } : {}) };
    if (retry || code === "DOCUMENT_FOLDER_IMPORT_FAILED" || code === "DOCUMENT_SOURCE_TOO_LARGE"
      || code === "DOCUMENT_IMPORT_FAILED" || code === "DOCUMENT_DROP_OBJECTS_MISSING") {
      importFailure.value = error;
    } else {
      failure.value = error;
    }
  }

  function removeActiveDocument(documentId: string): void {
    const removed = entries.value.find((entry) => entry.documentId === documentId);
    if (!removed) return;
    entries.value = entries.value.filter((entry) => entry.documentId !== documentId);
    applySelection(selectedHandles.value.filter(handle => handle !== removed.entryHandle),
      primaryHandle.value, selectionAnchor.value === removed.entryHandle ? null : selectionAnchor.value);
    if (comparison.diffTarget.value?.entryHandle === removed.entryHandle) comparison.cancelDiff();
  }

  function setQuery(next: string): void {
    if (query.value.trim() !== next.trim()) nextCursor.value = null;
    query.value = next;
  }

  function selectAt(index: number, options: { toggle?: boolean; range?: boolean } = {}): void {
    const list = entries.value;
    const entry = list[index];
    if (!entry) return;

    const handle = entry.entryHandle;
    const anchorIndex = options.range ? list.findIndex(item => item.entryHandle === selectionAnchor.value) : -1;
    if (anchorIndex >= 0) {
      const from = Math.min(anchorIndex, index);
      const to = Math.max(anchorIndex, index);
      const range = list.slice(from, to + 1).map(item => item.entryHandle);
      applySelection(options.toggle ? [...new Set([...selectedHandles.value, ...range])] : range,
        handle, selectionAnchor.value);
    } else if (options.toggle && selectedHandles.value.includes(handle)) {
      applySelection(selectedHandles.value.filter(item => item !== handle), primaryHandle.value, handle);
    } else {
      applySelection(options.toggle ? [...selectedHandles.value, handle] : [handle], handle, handle);
    }
    inspectorTab.value = "preview";
  }

  function selectAllVisible(): void {
    const handles = entries.value.map(entry => entry.entryHandle);
    applySelection(handles, handles.at(-1) ?? null, handles[0] ?? null);
    inspectorTab.value = "preview";
  }

  function keepFirstSelected(limit: number): void {
    if (selectedHandles.value.length <= limit || limit < 1 || renewingGrants.value) return;
    const selected = new Set(selectedHandles.value);
    const kept: string[] = [];
    for (const { entryHandle } of entries.value) {
      if (selected.has(entryHandle)) kept.push(entryHandle);
      if (kept.length === limit) break;
    }
    applySelection(kept, kept.at(-1) ?? null, kept[0] ?? null);
    inspectorTab.value = "preview";
  }

  function clearSelection(): void {
    applySelection([], null, null);
    inspectorTab.value = "preview";
  }

  function showInspector(tab: InspectorTab): void {
    inspectorTab.value = tab === "history"
      && !primaryEntry.value?.capabilities.includes("history")
      ? "preview"
      : tab;
  }

  // The file browser can leave a table result while the owning workspace
  // keeps its document labels and search text.
  function retirePage(): void {
    previewFallback.value = null;
    listPhase.value = "idle";
    listPending.value = false;
    renewingGrants.value = false;
    entries.value = [];
    nextCursor.value = null;
    topologyRevision.value = null;
    recordSummary.value = null;
    clearSelection();
    comparison.cancelDiff();
  }

  function clear(): void {
    retirePage();
    documentLabels.value = {};
    query.value = "";
    failure.value = null;
    importFailure.value = null;
  }

  return {
    phase,
    listPhase,
    listPending,
    renewingGrants,
    entries,
    documentLabels,
    nextCursor,
    topologyRevision,
    recordSummary,
    selectedHandles,
    primaryHandle,
    primaryEntry,
    singleSelectedEntry,
    inspectorTab,
    previewFallback,
    failure,
    importFailure,
    lastError,
    lastErrorCode,
    retryImport,
    query,
    ...comparison,
    beginLoad,
    setEntries,
    setPage,
    setOperationFailed,
    setFailed,
    removeActiveDocument,
    setQuery,
    selectAt,
    selectAllVisible,
    keepFirstSelected,
    clearSelection,
    showInspector,
    retirePage,
    clear,
  };
});
