import { computed, nextTick, ref, shallowRef, watch, type Ref } from "vue";
import type { SearchHit, SearchResolveResult } from "@/contracts/generated/workbench";
import type {
  DocumentEntry,
  DocumentWorkspacePhase,
} from "@/stores/documentWorkspaceStore";
import type { DocumentWorkspaceIntent } from "@/services/documentWorkspaceService";
import type { LookupValueProvenance } from "@/contracts";

export interface WorkspaceSearchLookupNavigation {
  readonly source: LookupValueProvenance;
  readonly queryRequested: false;
  readonly open: "content" | "attachment";
  readonly fieldId: string | null;
}

export interface WorkspaceSearchNavigationPorts {
  resolveHit(hit: SearchHit): Promise<SearchResolveResult | null>;
  getDocuments(): readonly DocumentEntry[];
  getDocumentPhase(): DocumentWorkspacePhase;
  dispatchDocument(intent: DocumentWorkspaceIntent): void;
  selectDocument(index: number): void;
  showDocumentHistory(): void;
  readDocumentHistory(documentId: string): void;
  setLookupNavigation(target: WorkspaceSearchLookupNavigation): void;
  navigate(view: "files"): void;
  warnStale(): void;
  reportInvalid(): void;
}

/**
 * Resolves a derived search hit against authority, then coordinates the stable
 * product target.  The page container only wires ports; it owns no search
 * navigation state or stale-result policy.
 */
export function createWorkspaceSearchNavigation(
  ports: WorkspaceSearchNavigationPorts,
): {
  readonly requestedRevisionId: Ref<string | null>;
  readonly locatingFile: Readonly<Ref<boolean>>;
  open(hit: SearchHit): Promise<void>;
  openDocument(documentId: string, sourceRevision?: string | null, showPinnedHistory?: boolean): void;
  retryLocation(): void;
  retire(): void;
} {
  const location = shallowRef<{
    readonly documentId: string;
    readonly sourceRevision: string | null;
    readonly showPinnedHistory: boolean;
  } | null>(null);
  const locatingFile = computed(() => location.value !== null && !location.value.showPinnedHistory);
  const requestedRevisionId = ref<string | null>(null);
  let awaitingPage = false;
  let openEpoch = 0;

  watch(
    () => [ports.getDocuments(), ports.getDocumentPhase()] as const,
    ([entries, phase]) => {
      const pending = location.value;
      if (!awaitingPage || !pending || (phase !== "ready" && phase !== "failed")) return;
      awaitingPage = false;
      // The file pane owns load errors and its retry. A failed read is not
      // evidence that the target disappeared.
      if (phase === "failed") return;
      const index = entries.findIndex((entry) => entry.documentId === pending.documentId);
      const entry = entries[index];
      if (!entry || (pending.showPinnedHistory && (entry.status !== "active" || !entry.capabilities.includes("history")))) {
        ports.warnStale();
        return;
      }
      ports.selectDocument(index);
      if (pending.showPinnedHistory || entry.status === "deleted" ||
          pending.sourceRevision === null || pending.sourceRevision !== entry.effectiveRevisionId) {
        requestedRevisionId.value = pending.sourceRevision;
        ports.showDocumentHistory();
        ports.readDocumentHistory(pending.documentId);
      }
    },
  );

  async function open(indexedHit: SearchHit): Promise<void> {
    retire();
    const epoch = openEpoch;
    const resolved = await ports.resolveHit(indexedHit);
    if (epoch !== openEpoch || !resolved) return;
    if (resolved.status === "stale") {
      ports.warnStale();
      return;
    }
    const hit = resolved.hit;
    const target = hit.openTarget;
    if (target.kind === "file") {
      if (!target.documentId) {
        ports.reportInvalid();
        return;
      }
      openDocument(target.documentId, hit.sourceRevision);
      return;
    }
    if (!target.tableId || !target.recordId ||
        (target.kind === "attachment" && !target.fieldId)) {
      ports.reportInvalid();
      return;
    }
    // The lookup controller owns table selection, navigation and the record read together.
    ports.setLookupNavigation({
      source: {
        collection: target.tableId,
        collectionLabel: target.tableId,
        itemId: target.recordId,
        recordLabel: target.recordId,
        fieldId: target.fieldId ?? "",
        fieldLabel: target.fieldId ?? "",
        value: null,
      },
      queryRequested: false,
      open: target.kind === "attachment" ? "attachment" : "content",
      fieldId: target.fieldId,
    });
  }

  function openDocument(documentId: string, sourceRevision: string | null = null, showPinnedHistory = false): void {
    ports.navigate("files");
    retire();
    const epoch = openEpoch;
    // The pane sees the target before mounting and skips its broad list read.
    location.value = { documentId, sourceRevision, showPinnedHistory };
    void nextTick(() => {
      if (epoch !== openEpoch) return;
      awaitingPage = true;
      ports.dispatchDocument({
        type: "document.listRequested",
        scope: { kind: "global" },
        authority: "workspace",
        query: {
          logic: "and",
          filters: [{ field: "documentId", operator: "eq", value: documentId }],
          sort: [{ field: "documentId", direction: "asc" }],
          limit: 1,
          cursor: null,
        },
      });
    });
  }

  function retryLocation(): void {
    const target = location.value;
    if (target && !awaitingPage) {
      openDocument(target.documentId, target.sourceRevision, target.showPinnedHistory);
    }
  }

  function retire(): void {
    openEpoch += 1;
    awaitingPage = false;
    location.value = null;
    requestedRevisionId.value = null;
  }

  return { requestedRevisionId, locatingFile, open, openDocument, retryLocation, retire };
}
