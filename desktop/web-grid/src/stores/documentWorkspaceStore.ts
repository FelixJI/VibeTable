import { computed, ref, shallowRef } from "vue";
import { defineStore } from "pinia";
import type { DocumentDiffCompletedPayload, DocumentDiffChange, DocumentDiffChangePageResult, DocumentDiffExportResult, RecordDocumentSummary } from "@/contracts";
import { registerWorkspaceEpochReset } from "@/stores/workspaceSessionStore";
import type { DocumentEntry } from "@/contracts/documentListPage";

export type { DocumentCapability, DocumentEntry } from "@/contracts/documentListPage";

export type DocumentWorkspacePhase = "idle" | "loading" | "ready" | "failed";
export type DocumentDiffPhase = "idle" | "busy" | "ready" | "failed";
export type InspectorTab = "preview" | "history";

interface DocumentFailure {
  readonly message: string;
  readonly code: string | null;
  readonly retryImport: boolean;
  readonly importFolder?: string;
}

/** Last settled host-side report export for the current comparison session. */
export type DocumentDiffExportOutcome = Exclude<DocumentDiffExportResult, { outcome: "failed" }>;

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
  const diffPhase = ref<DocumentDiffPhase>("idle");
  const diffResult = ref<DocumentDiffCompletedPayload | null>(null);
  const diffChanges = ref<readonly DocumentDiffChange[]>([]);
  const diffNextCursor = ref<string | null>(null);
  const diffPageBusy = ref(false);
  const diffTarget = ref<{
    readonly entryHandle: string;
    readonly operationId: string;
    readonly historicalRevisionId: string;
    readonly effectiveRevisionId: string;
  } | null>(null);
  const diffError = ref<string | null>(null);
  const diffExportBusy = ref(false);
  const diffExportOutcome = ref<DocumentDiffExportOutcome | null>(null);
  const diffExportError = ref<string | null>(null);
  let diffGeneration = 0;

  function resetDiff(): void {
    diffGeneration += 1;
    diffPhase.value = "idle";
    diffResult.value = null;
    diffChanges.value = [];
    diffNextCursor.value = null;
    diffPageBusy.value = false;
    diffTarget.value = null;
    diffError.value = null;
    diffExportBusy.value = false;
    diffExportOutcome.value = null;
    diffExportError.value = null;
  }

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
    resetDiff();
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
    const target = diffTarget.value;
    if (target) {
      const current = merged.find((entry) => entry.entryHandle === target.entryHandle);
      if (!current || current.effectiveRevisionId !== target.effectiveRevisionId) {
        resetDiff();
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
    if (diffTarget.value?.entryHandle === removed.entryHandle) resetDiff();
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

  function beginDiff(
    entryHandle: string,
    historicalRevisionId: string,
    effectiveRevisionId: string,
    operationId: string = crypto.randomUUID(),
  ): number {
    diffGeneration += 1;
    diffPhase.value = "busy";
    diffResult.value = null;
    diffChanges.value = [];
    diffNextCursor.value = null;
    diffPageBusy.value = false;
    diffError.value = null;
    diffExportBusy.value = false;
    diffExportOutcome.value = null;
    diffExportError.value = null;
    diffTarget.value = {
      entryHandle,
      operationId,
      historicalRevisionId,
      effectiveRevisionId,
    };
    return diffGeneration;
  }

  function completeDiff(
    generation: number,
    result: DocumentDiffCompletedPayload,
  ): boolean {
    const target = diffTarget.value;
    if (generation !== diffGeneration || !target || (result.outcome === "ready" && (
      target.entryHandle !== result.session.entryHandle ||
      target.historicalRevisionId !== result.session.historicalRevisionId ||
      target.effectiveRevisionId !== result.session.effectiveRevisionId))) {
      return false;
    }
    diffResult.value = result;
    diffPhase.value = result.outcome === "failure" ? "failed" : "ready";
    diffError.value = result.failure;
    return true;
  }

  function failDiff(generation: number, message: string): boolean {
    if (generation !== diffGeneration) return false;
    diffResult.value = null;
    diffChanges.value = [];
    diffNextCursor.value = null;
    diffPhase.value = "failed";
    diffError.value = message;
    // A retired comparison has nothing left to export; drop its export state too.
    diffExportBusy.value = false;
    diffExportOutcome.value = null;
    return true;
  }

  function cancelDiff(): void {
    resetDiff();
  }

  function completeDiffPage(generation: number, result: DocumentDiffChangePageResult): boolean {
    if (generation !== diffGeneration || diffResult.value?.outcome !== "ready") return false;
    diffPageBusy.value = false;
    if (result.outcome === "failure") {
      diffResult.value = null;
      diffChanges.value = [];
      diffNextCursor.value = null;
      diffPhase.value = "failed";
      diffError.value = result.failure;
      return true;
    }
    if (result.page.sessionId !== diffResult.value.session.sessionId) return false;
    const ids = new Set(diffChanges.value.map(change => change.changeId));
    if (result.page.changes.some(change => ids.has(change.changeId))) throw new Error("Duplicate diff change");
    const merged = [...diffChanges.value, ...result.page.changes];
    const expected = diffResult.value.session.summary.totalChangeGroups;
    if (merged.length > expected || (result.page.nextCursor === null && merged.length !== expected)) {
      throw new Error("Diff page count does not match summary");
    }
    diffChanges.value = merged;
    diffNextCursor.value = result.page.nextCursor;
    return true;
  }

  function currentDiffGeneration(): number { return diffGeneration; }

  /**
   * Starts a host-side report export for the ready session. Returns the diff
   * generation that owns the export, or null when the session is not the
   * current ready one or an export is already in flight.
   */
  function beginDiffExport(sessionId: string): number | null {
    const session = diffResult.value?.session;
    if (diffPhase.value !== "ready" || !session?.canExportComparisonArtifact || session.sessionId !== sessionId || diffExportBusy.value) {
      return null;
    }
    diffExportOutcome.value = null;
    diffExportError.value = null;
    diffExportBusy.value = true;
    return diffGeneration;
  }

  function completeDiffExport(generation: number, result: DocumentDiffExportResult): boolean {
    if (generation !== diffGeneration || !diffExportBusy.value) return false;
    if (result.sessionId !== diffResult.value?.session?.sessionId) return false;
    diffExportBusy.value = false;
    if (result.outcome === "failed") {
      diffExportError.value = result.failure;
    } else {
      diffExportOutcome.value = result;
    }
    return true;
  }

  function failDiffExport(generation: number, code: string): boolean {
    if (generation !== diffGeneration) return false;
    diffExportBusy.value = false;
    // Stable host error code (DOCUMENT_EXPORT_CONFLICT, timeout, …) so the UI can localize it.
    diffExportError.value = code;
    return true;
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
    resetDiff();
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
    diffPhase,
    diffResult,
    diffChanges,
    diffNextCursor,
    diffPageBusy,
    diffTarget,
    diffError,
    diffExportBusy,
    diffExportOutcome,
    diffExportError,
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
    beginDiff,
    completeDiff,
    completeDiffPage,
    currentDiffGeneration,
    failDiff,
    cancelDiff,
    beginDiffExport,
    completeDiffExport,
    failDiffExport,
    retirePage,
    clear,
  };
});
