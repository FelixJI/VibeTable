import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { hasRevisionGrant, supportsLinkContent } from "@/content/linkVersions";
import type { DocumentTablePayload } from "@/contracts";
import { getLocale, t } from "@/i18n";
import { useDocumentWorkspaceStore, type DocumentEntry } from "@/stores/documentWorkspaceStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { useTableAdminStore } from "@/stores/tableAdminStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

export type CreateFromDocuments = (payload: DocumentTablePayload) => Promise<string | null>;
type PinnedEntry = DocumentEntry & { effectiveRevisionId: string; versionLabel: string };
type Preview = {
  entries: readonly PinnedEntry[];
  name: string;
  language: DocumentTablePayload["documentSource"]["language"];
};

const limit = 100;
// DocumentTableSource.Valid measures the workspace-relative path in UTF-8.
const pathByteLimit = 5000;
const utf8 = new TextEncoder();
function canRecord(entry: DocumentEntry): entry is PinnedEntry {
  return entry.availability === "available" && !!entry.effectiveRevisionId && !!entry.versionLabel
    && hasRevisionGrant(entry) && supportsLinkContent(entry, entry);
}

export function useDocumentLedger(
  create: () => CreateFromDocuments | undefined,
  blocked: () => boolean,
  openTable: (id: string) => void,
) {
  const files = useDocumentWorkspaceStore();
  const session = useWorkspaceSessionStore();
  const workspace = useWorkspaceStore();
  const admin = useTableAdminStore();
  const preview = shallowRef<Preview | null>(null);
  const notice = ref("");
  const feedback = computed(() => {
    const last = admin.ledgerSubmission;
    if (preview.value || !last) return notice.value;
    if (last.state === "pending") return t("documentLedger.waiting", { name: last.name });
    if (last.state !== "created") return t("documentLedger.unknown", { name: last.name });
    const name = workspace.displayNames[last.tableId];
    return name ? t("documentLedger.created", { name }) : notice.value;
  });
  const busy = ref(false);
  const failure = ref("");
  const duplicate = ref("");
  const names = computed(() => [...Object.values(workspace.displayNames), duplicate.value].filter(Boolean));
  const ready = computed(() => !!create() && session.writable && !!session.activeWorkspaceId
    && session.fileHistoryEnabled && !session.isTransitioning && files.phase === "ready"
    && admin.phase !== "deleting" && admin.phase !== "submitting"
    && (!admin.ledgerSubmission || admin.ledgerSubmission.state === "created")
    && !files.renewingGrants && !files.listPending && !blocked());
  const selected = computed(() => {
    const handles = new Set(files.selectedHandles);
    return files.entries.filter(entry => handles.has(entry.entryHandle));
  });
  const error = computed(() => {
    const draft = preview.value;
    if (!draft || busy.value) return "";
    if (failure.value) return failure.value;
    // A grant renewal can replace handles without changing what was reviewed.
    const current = selected.value;
    if (!ready.value || draft.language !== getLocale() || current.length !== files.selectedHandles.length
      || draft.entries.length !== current.length || draft.entries.some((entry, i) => {
        const next = current[i];
        return !next || !canRecord(next) || entry.documentId !== next.documentId
          || entry.effectiveRevisionId !== next.effectiveRevisionId || entry.relativePath !== next.relativePath
          || entry.versionLabel !== next.versionLabel;
      })) return t("documentLedger.changed");
    return "";
  });

  function open(): void {
    if (!ready.value || preview.value || !files.selectedHandles.length) return;
    admin.ledgerSubmission = null;
    notice.value = "";
    if (files.selectedHandles.length > limit) {
      notice.value = t("documentLedger.limit", { limit, count: files.selectedHandles.length });
      return;
    }
    const entries = selected.value;
    if (entries.length !== files.selectedHandles.length) {
      notice.value = t("documentLedger.changed");
      return;
    }
    const snapshot: PinnedEntry[] = [];
    for (const entry of entries) {
      if (utf8.encode(entry.relativePath).length > pathByteLimit) {
        notice.value = t("documentLedger.pathTooLong", {
          position: snapshot.length + 1, name: entry.displayName, limit: pathByteLimit,
        });
        return;
      }
      if (!canRecord(entry)) {
        notice.value = t("documentLedger.unsupported", { path: entry.relativePath });
        return;
      }
      snapshot.push({ ...entry });
    }
    const base = t("documentLedger.defaultName");
    const existing = new Set(names.value);
    let name = base;
    for (let i = 2; existing.has(name); i++) name = base + " (" + i + ")";
    preview.value = { name, language: getLocale(), entries: snapshot };
  }

  function retire(): void {
    preview.value = null;
    failure.value = "";
    duplicate.value = "";
    notice.value = "";
    busy.value = false;
  }

  async function confirm(name: string): Promise<void> {
    const draft = preview.value;
    const request = create();
    if (!draft || busy.value || error.value || !request || names.value.includes(name)) return;
    busy.value = true;
    admin.ledgerSubmission = { state: "pending", name };
    const submission = admin.ledgerSubmission;
    function unconfirmed(): void {
      admin.ledgerSubmission = { state: "unknown", name };
      if (draft === preview.value) failure.value = t("documentLedger.unknown", { name });
    }
    try {
      const id = await request({
        displayName: name,
        documentSource: {
          language: draft.language,
          items: draft.entries.map(entry => ({
            documentId: entry.documentId, expectedPath: entry.relativePath,
            expectedRevisionId: entry.effectiveRevisionId, versionLabel: entry.versionLabel,
          })),
        },
      });
      if (admin.ledgerSubmission !== submission) return;
      if (!id) return unconfirmed();
      // A late confirmation can inform the remounted file view. Never take
      // over the user's navigation when the original preview has closed.
      if (draft !== preview.value) {
        admin.ledgerSubmission = { state: "created", name, tableId: id };
        return;
      }
      admin.ledgerSubmission = null;
      retire();
      openTable(id);
    } catch (reason) {
      if (admin.ledgerSubmission !== submission) return;
      const code = reason instanceof Error && "code" in reason ? reason.code : "";
      if (code !== "TABLE_NAME_DUPLICATE" && code !== "TABLE_DOCUMENT_SOURCE_CHANGED"
        && code !== "TABLE_DOCUMENT_PIN_UNAVAILABLE") return unconfirmed();
      admin.ledgerSubmission = null;
      if (draft !== preview.value) return;
      if (code === "TABLE_NAME_DUPLICATE") duplicate.value = name;
      else failure.value = t(code === "TABLE_DOCUMENT_SOURCE_CHANGED" ? "documentLedger.changed" : "documentLedger.pinFailed");
    } finally {
      if (draft === preview.value) busy.value = false;
    }
  }

  watch([() => files.selectedHandles, () => files.entries], () => { notice.value = ""; });
  watch([() => session.activeWorkspaceId, () => session.sessionEpoch, () => session.isTransitioning], retire, { flush: "sync" });
  onBeforeUnmount(retire);
  return { preview, names, ready, feedback, error, busy, open, confirm, close: () => { if (!busy.value) retire(); } };
}
