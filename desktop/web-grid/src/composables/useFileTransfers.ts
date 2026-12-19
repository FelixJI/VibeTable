import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { parseFileFolders, type WorkspaceV2UiAction } from "@/contracts/workspaceV2Bridge";
import { t } from "@/i18n";
import { useHostBridge } from "@/services/bridgeContext";
import { requestWorkspaceV2UiAction } from "@/services/workspaceV2UiPort";
import { useDocumentWorkspaceStore, type DocumentEntry } from "@/stores/documentWorkspaceStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";

export type Transfer = "copy" | "cut" | "export" | "paste";
type CutEntries = WorkspaceV2UiAction<"fileHistory.organize">["params"]["entries"];

function transferError(error: unknown, creatingFolder: boolean): string {
  const code = error instanceof Error && "code" in error ? error.code : "";
  if (creatingFolder) {
    if (code === "filehistory.path_conflict") return t("files.folder.nameConflict");
    if (code === "filehistory.path_invalid") return t("files.folder.invalidName");
    return t("files.folder.createFailed");
  }
  switch (code) {
    case "filehistory.path_conflict": return t("files.folder.conflict");
    case "filehistory.move_recovery_required": return t("files.folder.recoverMove");
    case "filehistory.exclusive_move_unavailable": return t("files.folder.cannotMove");
    case "filehistory.revision_conflict":
    case "filehistory.document_not_found":
    case "filehistory.path_stale": return t("files.folder.sourceChanged");
    default: return t("files.transfer.failed");
  }
}

function transferCount(value: unknown): number {
  if (!value || typeof value !== "object" || !("count" in value)
    || typeof value.count !== "number" || !Number.isSafeInteger(value.count) || value.count < 0) {
    throw new Error(t("files.transfer.failed"));
  }
  return value.count;
}

export function useFileTransfers(blocked: () => boolean) {
  const session = useWorkspaceSessionStore();
  const store = useDocumentWorkspaceStore();
  const browsingFolder = ref("/");
  const folder = computed(() => browsingFolder.value === "/" ? "" : browsingFolder.value);
  const folders = shallowRef<readonly string[]>([]);
  const folderReload = ref(0);
  const folderName = ref<string | null>(null);
  const folderFailure = ref("");
  const invalidFolderName = computed(() => /[<>:"/\\|?*]|\.$/.test(folderName.value?.trim() ?? ""));
  const folderFeedback = computed(() => invalidFolderName.value ? t("files.folder.invalidName") : folderFailure.value);
  watch(folderName, () => { folderFailure.value = ""; }, { flush: "sync" });
  const cutEntries = shallowRef<CutEntries>([]);
  const transferBusy = ref(false);
  const transferMessage = ref("");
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
    transferBusy.value = false;
    transferMessage.value = "";
    folderLoadFailed.value = false;
    folderName.value = null;
    cutEntries.value = [];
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

  async function run(
    operation: (current: () => boolean) => Promise<void>,
    context: "transfer" | "createFolder" = "transfer",
  ): Promise<void> {
    if (transferBusy.value || blocked()) return;
    const epoch = owner;
    const feedback = context === "createFolder" ? folderFailure : transferMessage;
    transferBusy.value = true;
    feedback.value = "";
    try {
      await operation(() => epoch === owner);
    } catch (error) {
      if (epoch === owner) feedback.value = transferError(error, context === "createFolder");
    } finally {
      if (epoch === owner) transferBusy.value = false;
    }
  }

  function createFolder(): void {
    const name = folderName.value?.trim();
    if (!name || invalidFolderName.value || !session.writable) return;
    const destination = folder.value ? folder.value + "/" + name : name;
    void run(async current => {
      await requestWorkspaceV2UiAction({ method: "fileHistory.organize", params: { folder: destination, entries: [] } });
      if (!current()) return;
      folderRead++;
      folders.value = [...new Set([...folders.value, destination])].sort();
      browsingFolder.value = destination;
      folderName.value = null;
      transferMessage.value = t("files.folder.created");
    }, "createFolder");
  }

  function selectionExpired(): void {
    transferMessage.value = t("files.folder.selectionExpired");
  }

  function transfer(action: Transfer, entry?: DocumentEntry): void {
    const handles = action === "paste" ? [] : entry && !store.selectedHandles.includes(entry.entryHandle)
      ? [entry.entryHandle] : [...store.selectedHandles];
    if (action !== "paste" && !handles.length) return;
    // The clipboard check and the move must belong to the same destination
    // and workspace, even if focus or the session changes during the check.
    const destination = folder.value;
    void run(async current => {
      const bridge = useHostBridge();
      // A failed replacement must never leave an older move armed.
      if (action === "copy" || action === "cut") cutEntries.value = [];
      if (action === "cut") {
        const selected = new Set(handles);
        const entries = store.entries.flatMap(item =>
          selected.has(item.entryHandle) && item.effectiveRevisionId && item.capabilities.includes("unlink")
            ? [{ documentId: item.documentId, expectedRevisionId: item.effectiveRevisionId, expectedPath: item.relativePath }]
            : []);
        if (!session.writable || entries.length !== handles.length) return selectionExpired();
        const result = await bridge.request("document.transferRequested", { action, handles });
        if (!current()) return;
        if (transferCount(result) !== entries.length) return selectionExpired();
        cutEntries.value = entries;
        transferMessage.value = t("files.transfer.cutDone", { count: entries.length });
        return;
      }
      if (action === "paste" && cutEntries.value.length) {
        const pending = cutEntries.value;
        const result = await bridge.request("document.transferRequested", { action: "checkCut", handles: [] });
        if (!current() || pending !== cutEntries.value || blocked() || destination !== folder.value) return;
        const owned = transferCount(result);
        if (owned === 1) {
          if (!session.writable) return selectionExpired();
          await requestWorkspaceV2UiAction({ method: "fileHistory.organize", params: { folder: destination, entries: pending } });
          if (!current()) return;
          transferMessage.value = t("files.transfer.moveDone", { count: pending.length });
          cutEntries.value = [];
          return;
        }
        if (owned !== 0) throw Error(t("files.transfer.failed"));
        cutEntries.value = [];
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
    browsingFolder, folder, folderReload, folderName, folderFeedback, invalidFolderName,
    folderOptions, folderLoadFailed, createFolder,
    cutEntries, transferBusy, transferMessage, transfer, openWith,
  };
}
