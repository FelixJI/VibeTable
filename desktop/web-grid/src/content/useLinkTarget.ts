import { computed, ref, shallowRef, watch } from "vue";
import type { DocumentBridgeEntry, FileRevisionV2 } from "@/contracts";
import { t } from "@/i18n";
import { revisionLabel } from "@/i18n/formatRevision";
import { hasRevisionGrant, supportsLinkContent } from "./linkVersions";
import type { SourceDocument } from "./documentReferenceNavigation";

export function useLinkTarget(
  listRevisions: (document: DocumentBridgeEntry) => Promise<readonly FileRevisionV2[]>,
  rememberHistory: (document: DocumentBridgeEntry, revisions: readonly FileRevisionV2[]) => void,
  source?: SourceDocument,
) {
  const selectedDocument = shallowRef<DocumentBridgeEntry | null>(null);
  const mode = ref<"follow" | "revision">(source?.revisionId ? "revision" : "follow");
  const modeOptions = computed(() => [
    { label: t("recordLinks.follow"), value: "follow" },
    { label: t("recordLinks.pin"), value: "revision" },
  ]);
  // File-list refreshes temporarily clear the grant. Remember only the
  // user's intended pin, never permission to submit it.
  const requestedRevision = ref<string | null>(source?.revisionId ?? null);
  const historyLoading = ref(false);
  const historyError = ref<string | null>(null);
  const revisions = shallowRef<readonly FileRevisionV2[]>([]);
  const revisionOptions = computed(() => revisions.value.map(item => {
    const document = selectedDocument.value;
    const current = item.revisionId === document?.effectiveRevisionId;
    const mismatch = !supportsLinkContent(document, item);
    return {
      value: item.revisionId,
      ...(mismatch ? { disabled: true } : {}),
      label: [revisionLabel(item), mismatch && t("recordLinks.mimeMismatch"),
        current && t("workspaceV2.fileTree.effective"), item.createdAt].filter(Boolean).join(" · "),
    };
  }));
  function availableRevision(id: string | null): string | null {
    return revisionOptions.value.some(option => option.value === id && !option.disabled) ? id : null;
  }

  const selectedRevision = computed({
    get: () => availableRevision(requestedRevision.value),
    set: (value: string | null) => {
      // Ignore stale menu events while a replacement history is loading.
      if (historyLoading.value) return;
      requestedRevision.value = availableRevision(value);
      if (requestedRevision.value) historyError.value = null;
    },
  });

  watch([selectedDocument, mode], async ([document, nextMode], _, onCleanup) => {
    let retired = false;
    onCleanup(() => { retired = true; });
    if (!source || (document && document.documentId !== source.documentId)) requestedRevision.value = null;
    revisions.value = [];
    historyLoading.value = false;
    historyError.value = null;
    if (!document || !supportsLinkContent(document) || nextMode !== "revision") return;
    if (!hasRevisionGrant(document)) {
      historyError.value = t("recordLinks.noRevisionGrant");
      return;
    }
    if (!document.capabilities.includes("history") || !document.effectiveRevisionId) {
      historyError.value = t("recordLinks.historyUnavailable");
      return;
    }
    historyLoading.value = true;
    try {
      const result = await listRevisions(document);
      if (retired) return;
      revisions.value = result;
      rememberHistory(document, result);
      if (requestedRevision.value && !selectedRevision.value) historyError.value = t("recordLinks.revisionUnavailable");
    } catch (error) {
      if (!retired) historyError.value = error instanceof Error ? error.message : String(error);
    } finally {
      if (!retired) historyLoading.value = false;
    }
  }, { flush: "sync" });

  const target = computed(() => {
    const document = selectedDocument.value;
    if (!document) return null;
    const { documentId } = document;
    if (mode.value === "follow") return { documentId, revisionId: null };
    if (!hasRevisionGrant(document) || !supportsLinkContent(document)) return null;
    return selectedRevision.value ? { documentId, revisionId: selectedRevision.value } : null;
  });
  return {
    selectedDocument, mode, modeOptions, selectedRevision, revisionOptions, historyLoading, historyError, target,
  };
}
