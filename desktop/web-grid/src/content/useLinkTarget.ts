import { computed, ref, shallowRef, watch } from "vue";
import type { DocumentBridgeEntry, FileRevisionV2 } from "@/contracts";
import { t } from "@/i18n";
import { revisionLabel } from "@/i18n/formatRevision";
import { hasRevisionGrant, supportsLinkContent } from "./linkVersions";

export function useLinkTarget(
  listRevisions: (document: DocumentBridgeEntry) => Promise<readonly FileRevisionV2[]>,
  rememberHistory: (document: DocumentBridgeEntry, revisions: readonly FileRevisionV2[]) => void,
  sourceRevision?: string | null,
) {
  const selectedDocument = shallowRef<DocumentBridgeEntry | null>(null);
  const mode = ref<"follow" | "revision">(sourceRevision ? "revision" : "follow");
  const modeOptions = computed(() => [
    { label: t("recordLinks.follow"), value: "follow" },
    { label: t("recordLinks.pin"), value: "revision" },
  ]);
  const revisionId = ref<string | null>(null);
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
  const selectedRevision = computed({
    get: () => revisionId.value,
    set: (value: string | null) => {
      revisionId.value = revisionOptions.value.some(option => option.value === value && !option.disabled) ? value : null;
    },
  });

  watch([selectedDocument, mode], async ([document, nextMode], [previous], onCleanup) => {
    // A moved source needs a fresh grant and history. Revalidate the pin the
    // user chose, without borrowing a selection from a different document.
    const pin = sourceRevision !== undefined && document && previous?.documentId === document.documentId
      ? revisionId.value ?? sourceRevision : sourceRevision;
    let retired = false;
    onCleanup(() => { retired = true; });
    revisionId.value = null;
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
      // Opening from a specific historical file must never silently select the live revision.
      if (pin) {
        selectedRevision.value = pin;
        if (!selectedRevision.value) historyError.value = t("recordLinks.revisionUnavailable");
      }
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
    return revisionId.value ? { documentId, revisionId: revisionId.value } : null;
  });
  return {
    selectedDocument, mode, modeOptions, selectedRevision, revisionOptions, historyLoading, historyError, target,
  };
}
