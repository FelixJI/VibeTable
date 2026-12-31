import { useHostBridge } from "./bridgeContext";
import { useTableAdminStore } from "@/stores/tableAdminStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { collectionsFromChanged } from "./collectionsProjection";
import type { CollectionsChangedPayload, DocumentTablePayload, TableCopyScope } from "@/contracts";

function confirmedTableId(
  changed: CollectionsChangedPayload, existing: ReadonlySet<string>, displayName: string,
): string | null {
  const id = changed.createdTableId;
  return id && !existing.has(id) && changed.tables.includes(id) && changed.displayNames[id] === displayName
    ? id : null;
}

/**
 * tableAdminService wires `tableAdminStore` to the host bridge:
 *   - outbound `tableAdmin.createRequested` / `tableAdmin.deleteRequested` /
 *     `admin.openRequested` carry the user's create/delete/open-admin intent,
 *   - the correlated create/delete replies are projected into the single
 *     shared catalog in `workspaceStore` through the same pure mapping the
 *     subscription owner (`workspaceService`) uses (#509).
 *
 * This service deliberately does NOT subscribe to `database.opened` or
 * `database.collectionsChanged`: the workspace service owns those broadcasts,
 * and the admin store keeps only the form/submission state it needs.
 *
 * The host assigns table identities. Ordinary creates start with an empty
 * schema. Document selections and duplicates create a populated table in a
 * single request, so file lists never send individual row mutations.
 */
export function useTableAdminService(): {
  init: (onTableCreated?: (tableId: string) => void | Promise<void>) => void;
  dispose: () => void;
  createTable: () => Promise<void>;
  createFromDocuments: (payload: DocumentTablePayload) => Promise<string | null>;
  deleteTable: (name: string) => Promise<void>;
  duplicateTable: (collection: string, displayName: string, scope?: TableCopyScope) => Promise<boolean>;
  verifyCreation: () => Promise<string | null>;
  openAdmin: () => void;
} {
  const bridge = useHostBridge();
  const store = useTableAdminStore();
  const workspace = useWorkspaceStore();
  const ui = useUiStore();
  const session = useWorkspaceSessionStore();
  let createdCallback: ((tableId: string) => void | Promise<void>) | undefined;
  let operationSequence = 0;
  let disposed = false;

  function init(
    onTableCreated?: (tableId: string) => void | Promise<void>,
  ): void {
    // A repeated init only refreshes the callback; there is no broadcast
    // subscription to duplicate (the workspace service owns the catalog).
    if (disposed) return;
    createdCallback = onTableCreated;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (store.creation) {
      store.creation = { ...store.creation, state: "unknown", checking: false };
    }
    // Bumping operationSequence retires continuations already awaiting a
    // host reply, so a late response cannot settle the shared store, close
    // the modal, write the shared catalog, or fire the retired
    // createdCallback for a newer owner.
    operationSequence += 1;
    createdCallback = undefined;
  }

  /**
   * Project a correlated create/delete reply into the shared workspace
   * catalog. The reply carries a full authoritative snapshot, so response and
   * the following broadcast converge through the identical projection; the
   * store keeps its array identity when the content did not change.
   */
  function applyCatalog(changed: CollectionsChangedPayload): void {
    workspace.setCollections(
      collectionsFromChanged(changed),
      changed.displayNames,
    );
  }

  /**
   * A create/delete reply belongs to the workspace/session that submitted
   * it. After a switch the new session owns the admin flow, so a late
   * terminal only retires locally: the host may still have committed, and
   * we never claim a rollback or resend.
   */
  function ownsSession(): () => boolean {
    const workspaceId = session.activeWorkspaceId;
    const epoch = session.sessionEpoch;
    const transitioning = session.isTransitioning;
    return () => session.activeWorkspaceId === workspaceId
      && session.sessionEpoch === epoch
      && session.isTransitioning === transitioning;
  }

  async function createTable(): Promise<void> {
    if (disposed || !store.canSubmit) return;
    store.beginSubmit();
    await submitCreation(store.form.name.trim());
  }

  function closeVisibleReceipt(): void {
    if (!ui.createModalOpen || store.phase === "deleting") return;
    store.succeed();
    ui.closeCreate();
  }

  async function submitCreation(
    displayName: string, copy?: { collection: string; scope: TableCopyScope },
  ): Promise<boolean> {
    const sequence = ++operationSequence;
    const sessionIsCurrent = ownsSession();
    const existingIds = new Set(workspace.collections.map(item => item.collection));
    const handle = copy
      ? bridge.requestWithHandle("tableAdmin.duplicateRequested", {
        collection: copy.collection, displayName,
        copyRecords: copy.scope.copyRecords, copyViews: copy.scope.copyViews,
      })
      : bridge.requestWithHandle("tableAdmin.createRequested", { displayName });
    store.creation = {
      kind: copy ? "duplicate" : "create", name: displayName, requestId: handle.requestId,
      existingIds, state: "pending", checking: false,
    };
    const submission = store.creation;
    const isCurrent = () => !disposed && sessionIsCurrent() && store.creation === submission;
    try {
      const changed = await handle.promise as CollectionsChangedPayload;
      if (!isCurrent()) return false;
      const id = confirmedTableId(changed, existingIds, displayName);
      if (!id) {
        throw new Error(copy ? "主机未返回复制数据表的权威标识。" : "主机未返回新建数据表的权威标识。");
      }
      if (sequence !== operationSequence) {
        submission.state = "unknown";
        return false;
      }
      applyCatalog(changed);
      store.creation = null;
      if (!copy && store.phase === "submitting") {
        store.succeed();
        ui.closeCreate();
        void createdCallback?.(id);
      } else {
        // Reopening a receipt is a check, not a request to navigate.
        closeVisibleReceipt();
      }
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      const code = (error as { code?: string } | null)?.code;
      if (!handle.sent || code === "TABLE_NAME_DUPLICATE" || code === "TABLE_DUPLICATE_UNSUPPORTED"
        || code === "BAD_WORKSPACE_SCOPE" || code === "BAD_PAYLOAD" || code === "BACKEND_UNAVAILABLE") {
        store.creation = null;
      } else {
        submission.state = "unknown";
      }
      if (copy) {
        // The copy caller reports a definite rejection. Do not turn the
        // receipt into an unrelated empty create form behind that message.
        if (!store.creation) closeVisibleReceipt();
        throw error instanceof Error ? error : new Error("复制数据表失败。");
      }
      if (store.phase === "submitting"
        || (!store.creation && ui.createModalOpen && store.phase === "creating")) {
        store.form.name = displayName;
        store.fail(error instanceof Error ? error.message : "创建数据表失败。");
      }
      return false;
    }
  }

  async function verifyCreation(): Promise<string | null> {
    const submission = store.creation;
    if (disposed || !submission || submission.checking || session.isTransitioning) return null;
    const sessionIsCurrent = ownsSession();
    const sequence = operationSequence;
    const isCurrent = () => !disposed && sessionIsCurrent() && store.creation === submission;
    submission.checking = true;
    try {
      const changed = await bridge.request("tableAdmin.verifyCreateRequested", {
        createRequestId: submission.requestId,
      }) as CollectionsChangedPayload;
      if (!isCurrent()) return null;
      if (sequence !== operationSequence) {
        submission.state = "unknown";
        return null;
      }
      const id = confirmedTableId(changed, submission.existingIds, submission.name);
      applyCatalog(changed);
      if (!id) {
        submission.state = "unverified";
        return null;
      }
      store.creation = null;
      closeVisibleReceipt();
      return id;
    } catch (error) {
      if (isCurrent()) {
        submission.state = (error as { code?: string } | null)?.code === "TABLE_CREATE_PENDING"
          ? "pending" : "unavailable";
      }
      return null;
    } finally {
      if (isCurrent()) submission.checking = false;
    }
  }

  async function createFromDocuments(payload: DocumentTablePayload): Promise<string | null> {
    if (disposed || !session.writable || !session.activeWorkspaceId || session.isTransitioning
      || store.phase === "deleting" || store.phase === "submitting") return null;
    const sequence = ++operationSequence;
    const sessionIsCurrent = ownsSession();
    const existing = new Set(workspace.collections.map(item => item.collection));
    const changed = await bridge.request("tableAdmin.createFromDocumentsRequested", payload) as CollectionsChangedPayload;
    if (sequence !== operationSequence || !sessionIsCurrent()) return null;
    const id = confirmedTableId(changed, existing, payload.displayName);
    if (!id) return null;
    applyCatalog(changed);
    return id;
  }

  async function deleteTable(name: string): Promise<void> {
    if (disposed) return;
    store.requestDelete(name);
    const sequence = ++operationSequence;
    const sessionIsCurrent = ownsSession();
    try {
      // Wire contract is { collection }, NOT { name }.
      const changed = await bridge.request(
        "tableAdmin.deleteRequested",
        { collection: name },
      ) as CollectionsChangedPayload;
      if (sequence !== operationSequence || store.phase !== "deleting" || !sessionIsCurrent()) return;
      applyCatalog(changed);
      if (changed.deletedTableId !== name || changed.tables.includes(name)) {
        throw new Error("主机返回的集合目录仍包含待删除数据表。");
      }
      store.succeed();
      ui.closeDelete();
    } catch (error) {
      if (sequence !== operationSequence || store.phase !== "deleting" || !sessionIsCurrent()) return;
      const mapped = error as Error;
      store.fail(mapped.message || "删除数据表失败。");
    }
  }

  /**
   * 复制数据表：单一闭合意图 `tableAdmin.duplicateRequested`
   * 结构必选，记录与视图按 scope 选择，由主机在同一权威事务中复制。
   * 前端不做任何逐行伪复制；主机回复权威目录快照（含 createdTableId）。
   */
  async function duplicateTable(
    collection: string,
    displayName: string,
    scope: TableCopyScope = { copyRecords: true, copyViews: true },
  ): Promise<boolean> {
    if (disposed || store.creation || session.isTransitioning || !collection || !displayName.trim()) {
      return false;
    }
    return submitCreation(displayName.trim(), { collection, scope });
  }

  function openAdmin(): void {
    if (disposed) return;
    bridge.notify("admin.openRequested", {
      floatingButtonEnabled: ui.adminFloatingButton,
      confirmClose: ui.adminConfirmClose,
      releaseWhenIdle: ui.adminReleaseWhenIdle,
    });
  }

  return { init, dispose, createTable, createFromDocuments, deleteTable, duplicateTable, verifyCreation, openAdmin };
}
