import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { defineStore } from "pinia";
import type { RecordPinExportReceipt, RecordPinExportRequest, WebPayloadMap } from "@/contracts";
import { pinCopies, verifiedDelivery } from "@/content/recordPinDelivery";
import { parseFileFolders, type FileMoveEntry } from "@/contracts/workspaceV2Bridge";
import { basenameOf, moveNameKey, parentFolderOf, targetPath } from "@/components/files/fileNames";
import { t } from "@/i18n";
import { useHostBridge } from "@/services/bridgeContext";
import { requestWorkspaceV2UiAction } from "@/services/workspaceV2UiPort";
import { useDocumentWorkspaceStore, type DocumentEntry } from "@/stores/documentWorkspaceStore";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { mayEndWorkspaceSession } from "@/workspace/workspaceSessionLifecycle";

// DocumentBrowseRequestController.TransferAsync accepts at most 500 handles per request.
export const MAX_TRANSFER_FILES = 500;
export type Transfer = Exclude<WebPayloadMap["document.transferRequested"]["action"], "checkCut" | "exportRevision" | "exportRevisions">;
export interface ExportOutcome {
  readonly type: "success" | "info" | "error";
  readonly message: string;
  readonly grantExpired?: boolean;
  readonly pinChanged?: boolean;
  readonly receipt?: RecordPinExportReceipt;
  readonly needsCheck?: boolean;
}

export function documentGrantExpired(error: unknown): boolean {
  return error instanceof Error && "code" in error &&
    (error.code === "DOCUMENT_HANDLE_EXPIRED" || error.code === "DOCUMENT_HANDLE_INVALID");
}

type Operation = "transfer" | "export" | "createFolder" | "rename" | "move";

export interface FolderCreation {
  folder: string;
  previewId: string;
  names: readonly string[];
  batch: boolean;
}

export interface MovePlan {
  readonly kind: "cut" | "rename";
  readonly folder: string;
  readonly entries: readonly FileMoveEntry[];
}

export function isMoveSourceInvalid(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return error.code === "filehistory.revision_conflict" || error.code === "filehistory.document_not_found"
    || error.code === "filehistory.path_stale";
}

function transferError(error: unknown, context: Operation | "batchRename"): string {
  const code = error instanceof Error && "code" in error ? error.code : "";
  if (context === "export") {
    switch (code) {
      case "DOCUMENT_EXPORT_BUSY": return t("recordLinks.exportBusy");
      case "DOCUMENT_REVISION_TYPE_UNSUPPORTED":
      case "DOCUMENT_REVISION_UNAVAILABLE": return t("recordLinks.exportUnavailable");
      case "DOCUMENT_EXPORT_DUPLICATE": return t("files.transfer.exportDuplicate");
      case "DOCUMENT_EXPORT_OCCUPIED": return t("files.transfer.exportOccupied");
      case "DOCUMENT_EXPORT_CONFLICT": return t("files.transfer.exportConflict");
      case "DOCUMENT_EXPORT_INTERRUPTED": return t("files.transfer.exportInterrupted");
      case "DOCUMENT_MISSING":
      case "DOCUMENT_HANDLE_INVALID":
      case "DOCUMENT_HANDLE_EXPIRED":
      case "DOCUMENT_CAPABILITY_DENIED":
      case "DOCUMENT_SESSION_STALE": return t("files.transfer.exportSourceUnavailable");
      default: return t("files.transfer.exportUnknown");
    }
  }
  if (context === "createFolder") {
    if (code === "filehistory.path_stale") return t("files.folder.changed");
    if (code === "filehistory.path_conflict") return t("files.folder.nameConflict");
    if (code === "filehistory.path_invalid") return t("files.folder.invalidName");
    return t("files.folder.createFailed");
  }
  if (isMoveSourceInvalid(error)) return t("files.folder.sourceChanged");
  switch (code) {
    case "DOCUMENT_CLIPBOARD_EMPTY": return t("files.transfer.noFilesToPaste");
    case "filehistory.path_conflict": return t(context === "rename" ? "files.rename.conflict" : "files.folder.conflict");
    case "filehistory.path_invalid": return t(context === "rename" || context === "batchRename"
      ? "files.rename.invalid" : "files.transfer.failed");
    case "filehistory.move_recovery_required": return t("files.folder.recoverMove");
    case "filehistory.exclusive_move_unavailable": return t("files.folder.cannotMove");
    default:
      if (context === "batchRename") return t("files.batch.unknown");
      return t(context === "rename" ? "files.rename.failed" : "files.transfer.failed");
  }
}

function transferCount(value: unknown): number {
  if (!value || typeof value !== "object" || !("count" in value)
    || typeof value.count !== "number" || !Number.isSafeInteger(value.count) || value.count < 0) {
    throw new Error(t("files.transfer.failed"));
  }
  return value.count;
}

// The native picker and copy can outlive the files page. Keep only their
// status for this session, never the selection, handles or clipboard state.
export const useFileExportStore = defineStore("fileExport", () => {
  const session = useWorkspaceSessionStore();
  const protection = useWorkspaceProtectionStore();
  const workspaceChanging = computed(() =>
    session.isTransitioning || mayEndWorkspaceSession(protection.busyOperation));
  const pendingCount = ref(0);
  const message = ref("");
  let generation = 0;
  watch([() => session.activeWorkspaceId, () => session.sessionEpoch], () => {
    generation++;
    pendingCount.value = 0;
    message.value = "";
  }, { flush: "sync" });

  async function runExport(
    count: number,
    send: () => Promise<ExportOutcome | null>,
  ): Promise<ExportOutcome | null> {
    if (workspaceChanging.value) return { type: "info", message: t("files.transfer.waitForWorkspace") };
    if (pendingCount.value) return { type: "info", message: t("files.transfer.exporting", { count: pendingCount.value }) };
    const request = ++generation;
    pendingCount.value = count;
    message.value = "";
    try {
      const outcome = await send().catch((error: unknown): ExportOutcome =>
        ({ type: "error", message: transferError(error, "export"), grantExpired: documentGrantExpired(error) }));
      if (request !== generation) return null;
      message.value = outcome?.message ?? "";
      return outcome;
    } finally {
      if (request === generation) pendingCount.value = 0;
    }
  }

  async function submit(action: "export" | "exportFolders", handles: string[], folder: string): Promise<void> {
    if (!handles.length) return;
    await runExport(handles.length, async () => {
      const result = await useHostBridge().request("document.transferRequested", action === "exportFolders"
        ? { action, handles }
        : { action, handles, folder });
      const count = transferCount(result);
      if (!count) return null;
      return count === handles.length
        ? { type: "success", message: t(`files.transfer.${action}Done`, { count }) }
        : { type: "error", message: t("files.transfer.exportUnknown") };
    });
  }

  function submitRevision(entryHandle: string, documentId: string, revisionId: string) {
    return runExport(1, async () => {
      const receipt = await useHostBridge().request("document.transferRequested", {
        action: "exportRevision", entryHandle, documentId, revisionId,
      });
      if (receipt && typeof receipt === "object" && "action" in receipt && receipt.action === "exportRevision" &&
          "entryHandle" in receipt && receipt.entryHandle === entryHandle &&
          "revisionId" in receipt && receipt.revisionId === revisionId &&
          "count" in receipt && "fileName" in receipt) {
        if (receipt.count === 0 && receipt.fileName === null) {
          return { type: "info", message: t("recordLinks.exportCancelled") };
        }
        const name = receipt.fileName;
        if (receipt.count === 1 && typeof name === "string" && name.trim() && !/[\\/:\r\n]/.test(name)) {
          return { type: "success", message: t("recordLinks.exportDone", { name }) };
        }
      }
      return { type: "error", message: t("files.transfer.exportUnknown") };
    });
  }

  function submitRecordPins(payload: RecordPinExportRequest) {
    const copies = pinCopies(payload.selections.map(item => item.pin));
    return runExport(copies.length, async () => {
      let receipt: unknown;
      try {
        receipt = await useHostBridge().request("document.transferRequested", payload);
      } catch (error) {
        const code = error instanceof Error && "code" in error ? error.code : "";
        if (code === "DOCUMENT_PINS_CHANGED") {
          return { type: "error", message: t("files.results.pinChanged"), pinChanged: true };
        }
        if (code === "DOCUMENT_EXPORT_DUPLICATE") {
          return { type: "error", message: t("files.pinExport.duplicate") };
        }
        if (!code) return { type: "error", message: t("files.transfer.exportUnknown"), needsCheck: true };
        throw error;
      }
      if (!verifiedDelivery(receipt, copies)) {
        return { type: "error", message: t("files.transfer.exportUnknown"), needsCheck: true };
      }
      if (receipt.cancelled) return { type: "info", message: t("recordLinks.exportCancelled"), receipt };
      if (receipt.count === copies.length) {
        return { type: "success", message: t("files.pinExport.done", { count: receipt.count }), receipt };
      }
      const uncertain = receipt.items.filter(item => item.status === "unknown").length;
      return {
        type: "error", receipt,
        message: t("files.pinExport.partial", { count: receipt.count, total: copies.length, uncertain }),
      };
    });
  }

  return { pendingCount, workspaceChanging, message, submit, submitRevision, submitRecordPins };
});

export function useFileTransfers(blocked: () => boolean) {
  const session = useWorkspaceSessionStore();
  const store = useDocumentWorkspaceStore();
  const browsingFolder = ref("/");
  const folder = computed(() => browsingFolder.value === "/" ? "" : browsingFolder.value);
  const folders = shallowRef<readonly string[]>([]);
  const folderReload = ref(0);
  const folderParent = ref<string | null>(null);
  const folderFailure = ref("");
  watch(folderParent, () => { folderFailure.value = ""; }, { flush: "sync" });
  watch([browsingFolder, () => session.fileHistoryEnabled], () => {
    folderParent.value = null;
    folderFailure.value = "";
  }, { flush: "sync" });
  const renameTarget = shallowRef<FileMoveEntry | null>(null);
  const renameError = ref("");
  const cutEntries = shallowRef<readonly FileMoveEntry[]>([]);
  const movePlan = shallowRef<MovePlan | null>(null);
  const moveError = ref("");
  const recheck = ref(0);
  let pendingCut: readonly FileMoveEntry[] | null = null;
  let submittedMove: { entries: readonly FileMoveEntry[]; replaced: boolean } | null = null;
  const fileExport = useFileExportStore();
  const localBusy = ref(false);
  const localMessage = ref("");
  const transferBusy = computed(() => localBusy.value || fileExport.pendingCount > 0);
  const exportBlocked = computed(() => transferBusy.value || fileExport.workspaceChanging);
  const transferMessage = computed({
    get: () => fileExport.pendingCount
      ? t("files.transfer.exporting", { count: fileExport.pendingCount })
      : fileExport.message || localMessage.value || (fileExport.workspaceChanging ? t("files.transfer.waitForWorkspace") : ""),
    set(value: string) {
      fileExport.message = "";
      localMessage.value = value;
    },
  });
  const folderLoadFailed = ref(false);
  const folderOptions = computed(() => [
    { label: t("files.folder.all"), value: "/" },
    { label: t("files.folder.root"), value: "" },
    ...folders.value.map(value => ({ label: value, value })),
  ]);
  let owner = 0;
  let folderRead = 0;
  function retire(): void {
    owner++;
    folderRead++;
    localBusy.value = false;
    transferMessage.value = "";
    folderLoadFailed.value = false;
    folderParent.value = null;
    folderFailure.value = "";
    renameTarget.value = null;
    renameError.value = "";
    clearCut();
    folders.value = [];
    browsingFolder.value = "/";
  }
  watch([() => session.activeWorkspaceId, () => session.sessionEpoch], retire, { flush: "sync" });
  onBeforeUnmount(() => { owner++; folderRead++; });

  watch([
    () => session.fileHistoryEnabled, () => session.activeWorkspaceId, () => session.sessionEpoch,
    () => store.topologyRevision, folderReload,
  ], async () => {
    const request = ++folderRead;
    if (!session.fileHistoryEnabled || !session.activeWorkspaceId) return;
    try {
      const result = await requestWorkspaceV2UiAction({ method: "fileHistory.folders", params: {} });
      if (request !== folderRead) return;
      folders.value = parseFileFolders(result);
      folderLoadFailed.value = false;
    } catch {
      if (request === folderRead) folderLoadFailed.value = true;
    }
  }, { immediate: true });

  function canRun(context: Operation): boolean {
    return !transferBusy.value && !blocked() && (!movePlan.value || context === "move");
  }

  async function run(
    operation: (current: () => boolean) => Promise<void>,
    context: Exclude<Operation, "export"> = "transfer",
  ): Promise<void> {
    if (!canRun(context)) return;
    const epoch = owner;
    const feedback = {
      createFolder: folderFailure, rename: renameError,
      transfer: transferMessage, move: moveError,
    }[context];
    localBusy.value = true;
    feedback.value = "";
    try {
      await operation(() => epoch === owner);
    } catch (error) {
      if (epoch === owner) feedback.value = transferError(error, context);
    } finally {
      if (epoch === owner) localBusy.value = false;
    }
  }

  function createFolders(plan: FolderCreation): void {
    const { folder: parent, previewId, names, batch } = plan;
    if (!session.writable || !session.fileHistoryEnabled || !session.activeWorkspaceId ||
        fileExport.workspaceChanging || parent !== folderParent.value || parent !== folder.value || !names.length) return;
    void run(async current => {
      try {
        const result = await requestWorkspaceV2UiAction({
          method: "fileHistory.createFolders", params: { folder: parent, previewId, names },
        });
        if (result.count !== names.length) throw new Error("unexpected folder count");
      } catch (error) {
        // A lost reply may still have committed the directory list.
        if (current()) folderReload.value++;
        throw error;
      }
      if (!current()) return;
      const paths = names.map(name => targetPath(parent, name));
      folderRead++;
      folders.value = [...new Set([...folders.value, ...paths])].sort();
      const stillHere = parent === folderParent.value && parent === folder.value;
      folderParent.value = null;
      if (stillHere && !batch) browsingFolder.value = paths[0]!;
      transferMessage.value = batch
        ? t("files.folder.createdMany", { count: names.length, folder: parent || t("files.folder.root") })
        : t("files.folder.created");
    }, "createFolder");
  }

  function isRenameSource(entry: DocumentEntry): entry is DocumentEntry & { effectiveRevisionId: string } {
    return entry.status === "active" && entry.availability === "available" && !!entry.effectiveRevisionId &&
      entry.capabilities.includes("unlink");
  }

  function canRename(entry: DocumentEntry): boolean {
    return session.writable && session.fileHistoryEnabled && !!session.activeWorkspaceId &&
      !blocked() && !transferBusy.value && store.phase === "ready" && store.selectedHandles.length <= 1 &&
      isRenameSource(entry);
  }

  // A search can show several directories at once. Never infer the parent
  // from the folder picker, which also represents the entire workspace.
  const batchSelection = computed(() => {
    const count = store.selectedHandles.length;
    if (count < 2 || count > MAX_TRANSFER_FILES || !session.writable || !session.fileHistoryEnabled ||
        !session.activeWorkspaceId || fileExport.workspaceChanging || blocked() ||
        store.phase !== "ready" || store.listPending || cutEntries.value.length) return null;
    const selected = new Set(store.selectedHandles);
    const entries: FileMoveEntry[] = [];
    let parent: string | undefined;
    for (const item of store.entries) {
      if (!selected.has(item.entryHandle)) continue;
      if (!isRenameSource(item)) return "files.batch.unavailable";
      const source = parentFolderOf(item.relativePath);
      if (parent !== undefined && parent !== source) return "files.batch.mixed";
      parent = source;
      entries.push({
        documentId: item.documentId, expectedPath: item.relativePath, expectedRevisionId: item.effectiveRevisionId,
      });
    }
    if (parent === undefined || entries.length !== count) return "files.batch.unavailable";
    return { kind: "rename", folder: parent, entries } satisfies MovePlan;
  });

  function startBatchRename(): void {
    const plan = batchSelection.value;
    if (!plan || typeof plan === "string" || transferBusy.value || movePlan.value || renameTarget.value) return;
    moveError.value = "";
    movePlan.value = plan;
  }

  function stillSelected(plan: MovePlan): boolean {
    const selection = batchSelection.value;
    // Handles may be renewed while the dialog is open. Compare the original
    // documents, paths, revisions and numbering order, never the new handles.
    return !!selection && typeof selection !== "string" && selection.entries.length === plan.entries.length &&
      plan.entries.every((entry, index) => {
        const item = selection.entries[index]!;
        return item.documentId === entry.documentId && item.expectedPath === entry.expectedPath &&
          item.expectedRevisionId === entry.expectedRevisionId;
      });
  }

  function startRename(entry: DocumentEntry): void {
    if (renameTarget.value) return;
    const index = store.entries.findIndex(item => item.entryHandle === entry.entryHandle);
    const current = store.entries[index];
    if (!current || !canRename(current) || !current.effectiveRevisionId || current.documentId !== entry.documentId ||
        current.relativePath !== entry.relativePath || current.effectiveRevisionId !== entry.effectiveRevisionId) {
      return selectionExpired();
    }
    if (store.primaryHandle !== current.entryHandle || !store.selectedHandles.includes(current.entryHandle)) store.selectAt(index);
    renameError.value = "";
    renameTarget.value = {
      documentId: current.documentId, expectedPath: current.relativePath, expectedRevisionId: current.effectiveRevisionId,
    };
  }

  function renameFile(name: string): void {
    const target = renameTarget.value;
    if (!target || transferBusy.value) return;
    const current = store.primaryEntry;
    if (!current || !canRename(current) || !store.selectedHandles.includes(current.entryHandle) ||
        current.documentId !== target.documentId || current.relativePath !== target.expectedPath ||
        current.effectiveRevisionId !== target.expectedRevisionId) {
      renameError.value = t("files.folder.selectionExpired");
      return;
    }
    void run(async active => {
      const result = await requestWorkspaceV2UiAction({
        method: "fileHistory.rename", params: { renameTo: name, entry: target },
      });
      if (!active()) return;
      if (result.count !== 1) throw Error(t("files.rename.failed"));
      // The host change notification reissues the current query and rebinds selection by document ID.
      renameTarget.value = null;
      transferMessage.value = t("files.rename.done", { name });
    }, "rename");
  }

  function selectionExpired(): void {
    transferMessage.value = t("files.folder.selectionExpired");
  }

  function clearCut(): void {
    pendingCut = null;
    cutEntries.value = [];
    movePlan.value = null;
    moveError.value = "";
  }

  watch([() => session.writable, () => session.fileHistoryEnabled], ([writable, enabled]) => {
    if (!writable || !enabled) clearCut();
  }, { flush: "sync" });
  watch(browsingFolder, () => { movePlan.value = null; }, { flush: "sync" });

  function invalidateMove(plan?: MovePlan): void {
    // A late preview from a dismissed dialog must not retire the current cut.
    if (plan && movePlan.value !== plan) return;
    clearCut();
    transferMessage.value = t(plan?.kind === "rename" ? "files.batch.sourceChanged" : "files.move.sourceChanged");
  }

  function reviewMove(): void {
    if (cutEntries.value.length) checkMove({ kind: "cut", entries: cutEntries.value, folder: folder.value });
  }

  async function moveFiles(
    plan: MovePlan, names: readonly string[], current: () => boolean,
  ): Promise<void> {
    const { folder: destination, entries } = plan;
    if (names.length !== entries.length) throw Error("move batch changed");
    const targets = entries.map((entry, index) => {
      const name = names[index]!;
      return name === basenameOf(entry.expectedPath) ? entry : { ...entry, targetName: name };
    });
    const attempt = { entries, replaced: false };
    const inPlace = plan.kind === "rename";
    if (!inPlace) submittedMove = attempt;
    const ownsAttempt = () => current() && (inPlace ? movePlan.value === plan : cutEntries.value === entries);
    const finish = (message: string) => {
      clearCut();
      transferMessage.value = attempt.replaced ? message + " " + t("files.transfer.notQueued") : message;
    };
    try {
      const result = await requestWorkspaceV2UiAction({
        method: "fileHistory.organize", params: { folder: destination, entries: targets },
      });
      if (!ownsAttempt()) return;
      if (result.count !== entries.length) throw Error("incomplete move response");
      const moved = entries.filter((entry, i) => entry.expectedPath !== targetPath(destination, names[i]!));
      finish(t(inPlace ? "files.batch.done" : "files.transfer.moveDone", { count: moved.length }));
    } catch (error) {
      if (!ownsAttempt()) return;
      // A conflict normally keeps the batch available to retry in another
      // folder. Never make a superseded batch eligible for that retry.
      if (attempt.replaced) return finish(transferError(error, "move"));
      if (isMoveSourceInvalid(error)) {
        invalidateMove(inPlace ? plan : undefined);
        return;
      }
      if (error instanceof Error && "code" in error && error.code === "filehistory.path_conflict") {
        if (movePlan.value === plan) {
          moveError.value = t(inPlace ? "files.batch.changed" : "files.move.changed");
          recheck.value++;
          return;
        }
        if (entries.length > 1 && destination === folder.value) {
          movePlan.value = plan;
          return;
        }
      }
      if (inPlace) {
        // A missing receipt cannot authorize the same file operation again.
        finish(transferError(error, "batchRename"));
        return;
      }
      throw error;
    } finally {
      if (submittedMove === attempt) submittedMove = null;
    }
  }

  function confirmMove(plan: MovePlan, names: readonly string[]): void {
    if (plan.kind === "cut") return checkMove(plan, names);
    if (movePlan.value !== plan || !canRun("move")) return;
    if (!stillSelected(plan)) return invalidateMove(plan);
    void run(current => moveFiles(plan, names, current), "move");
  }

  // The manual review button never falls back to pasting external files.
  // Confirming an edited list must check ownership a second time.
  function checkMove(plan: MovePlan, names?: readonly string[]): void {
    const matches = () => movePlan.value === (names ? plan : null) && plan.entries === cutEntries.value &&
      plan.folder === folder.value && session.writable && session.fileHistoryEnabled && !blocked();
    if (!matches()) return;
    void run(async current => {
      const owned = await cutRequest(plan.entries);
      if (owned === null || !current() || !matches()) return;
      if (owned === 0) {
        clearCut();
        transferMessage.value = t("files.move.clipboardChanged");
        return;
      }
      if (owned !== 1) throw Error(t("files.transfer.failed"));
      if (names) await moveFiles(plan, names, current);
      else {
        moveError.value = "";
        movePlan.value = plan;
      }
    }, names ? "move" : "transfer");
  }

  function cutSelection(handles: string[]): FileMoveEntry[] {
    const selected = new Set(handles);
    return store.entries.flatMap(item =>
      selected.has(item.entryHandle) && item.effectiveRevisionId && item.capabilities.includes("unlink")
        ? [{ documentId: item.documentId, expectedRevisionId: item.effectiveRevisionId, expectedPath: item.relativePath }]
        : []);
  }

  // Both the initial cut and a later ownership check can be superseded.
  // Stop tracking before organize: once sent, the move must keep its receipt.
  async function cutRequest(
    entries: readonly FileMoveEntry[], handles?: string[],
  ): Promise<number | null> {
    pendingCut = entries;
    try {
      const result = await useHostBridge().request("document.transferRequested", handles
        ? { action: "cut", handles }
        : { action: "checkCut", handles: [] });
      return pendingCut === entries ? transferCount(result) : null;
    } catch (error) {
      if (pendingCut === entries) throw error;
      return null;
    } finally {
      if (pendingCut === entries) pendingCut = null;
    }
  }

  async function requestCut(handles: string[], current: () => boolean): Promise<void> {
    const entries = cutSelection(handles);
    if (!session.writable || entries.length !== handles.length) return selectionExpired();
    const count = await cutRequest(entries, handles);
    if (!current() || count === null || !session.writable) return;
    if (count !== entries.length) return selectionExpired();
    cutEntries.value = entries;
    transferMessage.value = t("files.transfer.cutDone", { count: entries.length });
  }

  function transfer(action: Transfer, entry?: DocumentEntry): void {
    const handles = action === "paste" ? [] : entry && !store.selectedHandles.includes(entry.entryHandle)
      ? [entry.entryHandle] : [...store.selectedHandles];
    if (action !== "paste" && !handles.length) return;
    if (action === "export" || action === "exportFolders") {
      if (!canRun("export") || handles.length > MAX_TRANSFER_FILES) return;
      localMessage.value = "";
      void fileExport.submit(action, handles, folder.value);
      return;
    }
    // A replacement during an export must retire an older cut before run's busy
    // guard. Once organize has been sent, keep its receipt and don't queue input.
    const waiting = pendingCut ?? (transferBusy.value ? cutEntries.value : null);
    if (waiting?.length && (action === "cut" || action === "copy")) {
      const next = action === "cut" && handles.length === waiting.length ? cutSelection(handles) : [];
      if (next.length === waiting.length && waiting.every((item, i) =>
        item.documentId === next[i]?.documentId && item.expectedRevisionId === next[i]?.expectedRevisionId
        && item.expectedPath === next[i]?.expectedPath)) return;
      if (submittedMove?.entries === waiting) {
        submittedMove.replaced = true;
        return;
      }
      clearCut();
      transferMessage.value = t("files.transfer.cutReplaced");
      return;
    }
    // The clipboard check and the move must belong to the same destination
    // and workspace, even if focus or the session changes during the check.
    const destination = folder.value;
    void run(async current => {
      // A failed replacement must never leave an older move armed.
      if (action === "copy" || action === "cut") clearCut();
      if (handles.length > MAX_TRANSFER_FILES) return;
      if (action === "cut") return requestCut(handles, current);
      const bridge = useHostBridge();
      if (action === "paste" && cutEntries.value.length) {
        const pending = cutEntries.value;
        const owned = await cutRequest(pending);
        if (owned === null || !current() || pending !== cutEntries.value || blocked() || destination !== folder.value) return;
        if (owned === 1) {
          if (!session.writable) return selectionExpired();
          const names = pending.map(item => basenameOf(item.expectedPath));
          const plan: MovePlan = { kind: "cut", entries: pending, folder: destination };
          // Same-batch collisions cannot be fixed by choosing another folder.
          // The sidecar resolves all collisions, including on-disk aliases.
          if (new Set(names.map(moveNameKey)).size < names.length) {
            movePlan.value = plan;
            return;
          }
          await moveFiles(plan, names, current);
          return;
        }
        if (owned !== 0) throw Error(t("files.transfer.failed"));
        clearCut();
      }
      const result = await bridge.request("document.transferRequested", { action, handles, folder: destination });
      if (!current()) return;
      const count = transferCount(result);
      if (count) transferMessage.value = t(`files.transfer.${action}Done`, { count });
    });
  }

  function openWith(entryHandle: string): void {
    void run(async () => {
      await useHostBridge().request("document.openRequested", { entryHandle, mode: "chooseApplication" });
    });
  }

  return {
    browsingFolder, folder, folderReload, folderParent, folderFailure,
    folders, folderOptions, folderLoadFailed, createFolders,
    renameTarget, renameError, canRename, startRename, renameFile, batchSelection, startBatchRename,
    cutEntries, transferBusy, exportBlocked, transferMessage, transfer, openWith,
    movePlan, moveError, recheck, reviewMove, confirmMove, invalidateMove, clearCut,
  };
}
