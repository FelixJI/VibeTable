import { computed, ref, shallowRef, watch } from "vue";
import type { DocumentBridgeEntry, FileRevisionV2 } from "@/contracts";
import { t } from "@/i18n";
import { revisionLabel } from "./linkVersions";

export function useLinkTarget(listRevisions: (document: DocumentBridgeEntry) => Promise<readonly FileRevisionV2[]>) {
  const selectedDocument = shallowRef<DocumentBridgeEntry | null>(null);
  const mode = ref<"follow" | "revision">("follow");
  const modeOptions = computed(() => [
    { label: t("recordLinks.follow"), value: "follow" },
    { label: t("recordLinks.pin"), value: "revision" },
  ]);
  const revisionId = ref<string | null>(null);
  const historyLoading = ref(false);
  const historyError = ref<string | null>(null);
  const revisions = shallowRef<readonly FileRevisionV2[]>([]);
  const selectedRevision = computed({
    get: () => revisionId.value,
    set: (value: string | null) => {
      revisionId.value = revisions.value.some(item => item.revisionId === value) ? value : null;
    },
  });
  const revisionOptions = computed(() => revisions.value.map(item => {
    const current = item.revisionId === selectedDocument.value?.effectiveRevisionId;
    return {
      value: item.revisionId,
      label: [revisionLabel(item), current && t("workspaceV2.fileTree.effective"), item.createdAt].filter(Boolean).join(" · "),
    };
  }));

  watch([selectedDocument, mode], async ([document, nextMode], _previous, onCleanup) => {
    // Retire even an A → B → A selection; a pin always requires an explicit fresh choice.
    let retired = false;
    onCleanup(() => { retired = true; });
    revisionId.value = null;
    revisions.value = [];
    historyLoading.value = false;
    historyError.value = null;
    if (!document || nextMode !== "revision") return;
    if (!document.capabilities.includes("history") || !document.effectiveRevisionId) {
      historyError.value = t("recordLinks.historyUnavailable");
      return;
    }
    historyLoading.value = true;
    try {
      const result = await listRevisions(document);
      if (!retired) revisions.value = result;
    } catch (error) {
      if (!retired) historyError.value = error instanceof Error ? error.message : String(error);
    } finally {
      if (!retired) historyLoading.value = false;
    }
  }, { flush: "sync" });

  const target = computed(() => {
    const documentId = selectedDocument.value?.documentId;
    if (!documentId) return null;
    if (mode.value === "follow") return { documentId, revisionId: null };
    return revisionId.value ? { documentId, revisionId: revisionId.value } : null;
  });
  return {
    selectedDocument, mode, modeOptions, selectedRevision, revisionOptions, historyLoading, historyError, target,
  };
}
