<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from "vue";
import { NButton, NIcon } from "naive-ui";
import { AlertTriangle, Eye, FileQuestion, History } from "@lucide/vue";
import type { DocumentEntry, InspectorTab } from "@/stores/documentWorkspaceStore";
import type { FileRevisionV2 } from "@/contracts/workspaceV2";
import type { FileRevisionTreeProjection } from "@/stores/workspaceProtectionStore";
import SystemDocumentPane from "./SystemDocumentPane.vue";
import InlineDocumentPreview from "./InlineDocumentPreview.vue";
import FileRevisionTree from "@/components/files/FileRevisionTree.vue";
import { t } from "@/i18n";
import type { DocumentDiffCompletedPayload, DocumentDiffChange, DocumentDiffReportFormat } from "@/contracts";
import type { DocumentDiffExportOutcome, DocumentDiffPhase } from "@/stores/documentWorkspaceStore";
import DocumentReferences from "@/content/DocumentReferences.vue";
import type { ReferencePageAnchor } from "@/content/documentReferenceNavigation";
import MaterialGroups from "@/content/MaterialGroups.vue";

const props = defineProps<{
  entry: DocumentEntry | null;
  activeTab: InspectorTab;
  historyOnly?: boolean;
  renewingMaterialId?: string | null;
  busy: boolean;
  workspaceScope?: string | null;
  pathsEnabled?: boolean;
  readOnly?: boolean;
  canChooseRecord?: boolean;
  requestedRevisionId?: string | null;
  revisionTree?: FileRevisionTreeProjection | null;
  referencePage?: ReferencePageAnchor | null;
  referencePending?: boolean;
  historyLoading?: boolean;
  historyReadFailed?: boolean;
  diffPhase?: DocumentDiffPhase;
  diffResult?: DocumentDiffCompletedPayload | null;
  diffChanges?: readonly DocumentDiffChange[];
  diffNextCursor?: string | null;
  diffPageBusy?: boolean;
  diffError?: string | null;
  diffExportBusy?: boolean;
  diffExportOutcome?: DocumentDiffExportOutcome | null;
  diffExportError?: string | null;
  diffDocumentPath?: string | null;
  copyText?: (text: string) => Promise<void>;
}>();

const effectiveTab = computed<InspectorTab>(() =>
  props.historyOnly || (props.activeTab === "history" && props.entry?.capabilities.includes("history"))
    ? "history"
    : "preview");
const availableTabs = computed<InspectorTab[]>(() =>
  props.entry?.capabilities.includes("history")
    ? ["preview", "history"]
    : ["preview"]);
const previewTabElement = ref<HTMLButtonElement | null>(null);
const historyTabElement = ref<HTMLButtonElement | null>(null);
const referencesExpanded = ref(false);
const referenceList = ref<InstanceType<typeof DocumentReferences> | null>(null);
// A return anchor is handed down only while it is pending: collapsing the list
// drops it, so a later manual reopen starts from the first page.
const referencesPage = shallowRef<ReferencePageAnchor | null>(null);
// A list refresh can retire the whole page while the modal owns a draft.
// Retain only the anchor identity and display path, never the retired grant.
const materialAnchor = ref<Pick<DocumentEntry, "documentId" | "relativePath"> | null>(null);
watch(() => props.workspaceScope, () => {
  materialAnchor.value = null;
  referencesPage.value = null;
}, { flush: "sync" });
// A confirmed material temporarily hides its entry during grant renewal.
// Keep the live link reader (including any manual paging), never the grant.
const referenceDocumentId = computed(() => props.entry?.documentId ?? props.renewingMaterialId);
// A new grant for the same file must not reopen an explicitly closed list.
// Deselecting the file retires its page even when the child is unmounted.
let consumedPage: ReferencePageAnchor | null = null;
watch(
  [() => props.referencePage, () => props.workspaceScope, referenceDocumentId],
  ([anchor, scope, documentId]) => {
    if (!anchor || anchor.workspaceScope !== scope || anchor.documentId !== documentId) {
      referencesPage.value = null;
      return;
    }
    if (anchor === consumedPage) return;
    consumedPage = anchor;
    referencesPage.value = anchor;
    referencesExpanded.value = true;
  },
  { immediate: true },
);

function toggleReferences(): void {
  if (referencesExpanded.value && referencesPage.value) {
    emit("referenceSettled", referencesPage.value);
    referencesPage.value = null;
  }
  referencesExpanded.value = !referencesExpanded.value;
}

const emit = defineEmits<{
  tab: [tab: InspectorTab];
  referenceSettled: [anchor: ReferencePageAnchor];
  locateRecord: [tableId: string, recordId: string, anchor: ReferencePageAnchor];
  chooseRecord: [page: ReferencePageAnchor];
  locateMaterial: [documentId: string, revisionId: string];
  refreshDocuments: [];
  preview: [entry: DocumentEntry];
  showPaths: [entry: DocumentEntry];
  history: [entry: DocumentEntry];
  relink: [entry: DocumentEntry];
  restoreFileRevision: [entry: DocumentEntry, revision: FileRevisionV2];
  upgradeFileRevision: [entry: DocumentEntry, revision: FileRevisionV2];
  activateFileRevision: [entry: DocumentEntry, revision: FileRevisionV2];
  compareFileRevision: [entry: DocumentEntry, revision: FileRevisionV2];
  cancelFileDiff: [];
  nextDiffPage: [];
  closeFileDiff: [];
  exportFileDiff: [format: DocumentDiffReportFormat];
}>();

function unavailableTitle(entry: DocumentEntry): string {
  return t(`files.${entry.availability}.title`);
}

function unavailableHint(entry: DocumentEntry): string {
  return t(`files.${entry.availability}.hint`);
}

function activateTab(tab: InspectorTab): void {
  if (props.historyOnly) return;
  if (tab === "history") {
    if (!props.entry?.capabilities.includes("history")) return;
    emit("history", props.entry);
    return;
  }
  emit("tab", "preview");
}

async function moveTab(event: KeyboardEvent, currentTab: InspectorTab): Promise<void> {
  const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
  if (offset === 0) return;
  event.preventDefault();
  const currentIndex = availableTabs.value.indexOf(currentTab);
  if (currentIndex < 0) return;
  const targetIndex = (
    currentIndex + offset + availableTabs.value.length
  ) % availableTabs.value.length;
  const targetTab = availableTabs.value[targetIndex];
  if (targetTab === currentTab) return;
  activateTab(targetTab);
  await nextTick();
  (targetTab === "history" ? historyTabElement.value : previewTabElement.value)?.focus();
}
</script>

<template>
  <aside class="document-inspector" :aria-label="t('files.inspector')">
    <div v-if="!historyOnly" class="inspector-tabs" role="tablist">
      <button
        ref="previewTabElement"
        :class="{ active: effectiveTab === 'preview' }"
        role="tab"
        :aria-selected="effectiveTab === 'preview'"
        :tabindex="effectiveTab === 'preview' ? 0 : -1"
        @click="activateTab('preview')"
        @keydown="moveTab($event, 'preview')"
      >
        <NIcon :size="14"><Eye /></NIcon>{{ t("files.action.preview") }}
      </button>
      <button
        v-if="entry?.capabilities.includes('history')"
        ref="historyTabElement"
        :class="{ active: effectiveTab === 'history' }"
        role="tab"
        :aria-selected="effectiveTab === 'history'"
        :tabindex="effectiveTab === 'history' ? 0 : -1"
        @click="activateTab('history')"
        @keydown="moveTab($event, 'history')"
      >
        <NIcon :size="14"><History /></NIcon>{{ t("files.action.history") }}
      </button>
    </div>

    <MaterialGroups v-if="materialAnchor && workspaceScope" :key="'materials:' + workspaceScope"
      :anchor="materialAnchor" :selection="entry" :read-only="readOnly"
      @close="refresh => { materialAnchor = null; if (refresh) emit('refreshDocuments'); }"
      @locate="(doc, revision) => { materialAnchor = null; emit('locateMaterial', doc, revision); }" />
    <div v-if="!entry" class="inspector-empty">
      <span><NIcon :size="23"><FileQuestion /></NIcon></span>
      <strong>{{ t("files.inspector.empty") }}</strong>
      <p>{{ t("files.inspector.emptyHint") }}</p>
    </div>

    <header v-else class="inspector-heading">
      <strong :title="entry.displayName">{{ entry.displayName }}</strong>
      <small>{{ entry.versionLabel ?? t("files.authority.workspace") }}</small>
      <div v-if="workspaceScope || entry.capabilities.includes('inlinePreview')" class="inspector-links">
        <NButton v-if="entry.capabilities.includes('inlinePreview') && effectiveTab === 'preview'" size="tiny"
          @click="emit('preview', entry)">{{ t(entry.capabilities.includes("preview") ? "files.preview.system" : "files.preview.expand") }}</NButton>
        <template v-if="workspaceScope">
          <NButton size="tiny" data-testid="document-references-toggle" :aria-expanded="referencesExpanded"
            @click="toggleReferences">{{ t("recordLinks.references") }}</NButton>
          <NButton v-if="canChooseRecord && !readOnly" size="tiny" type="primary" secondary
            data-testid="document-reference-add"
            @click="emit('chooseRecord', { workspaceScope, documentId: entry.documentId, linkId: null, ...(referenceList?.position ?? { offset: 0 }) })">
            {{ t("recordLinks.chooseRecord") }}
          </NButton>
          <NButton v-if="pathsEnabled && entry.status === 'active' && entry.effectiveRevisionId" size="tiny"
            data-testid="path-inspect" aria-haspopup="dialog" @click="emit('showPaths', entry)">
            {{ t("files.paths.title") }}
          </NButton>
          <NButton size="tiny" data-testid="material-groups-toggle" aria-haspopup="dialog" :aria-expanded="!!materialAnchor"
            @click="materialAnchor = { documentId: entry.documentId, relativePath: entry.relativePath }">{{ t("materials.title") }}</NButton>
        </template>
      </div>
    </header>
    <DocumentReferences v-if="referencesExpanded && workspaceScope && referenceDocumentId" ref="referenceList"
      :key="workspaceScope" :entry="entry" :revision-tree="revisionTree" :workspace-scope="workspaceScope"
      :document-id="referenceDocumentId" :reference-page="referencesPage" :pending="referencePending"
      :preview="effectiveTab === 'preview'"
      @reference-settled="emit('referenceSettled', $event)"
      @locate-record="(tableId, recordId, anchor) => emit('locateRecord', tableId, recordId, anchor)" />

    <template v-if="entry">
      <div
        v-if="!['available', 'remote'].includes(entry.availability)
          && effectiveTab !== 'history'"
        class="missing-card"
      >
        <NIcon :size="17"><AlertTriangle /></NIcon>
        <div><strong>{{ unavailableTitle(entry) }}</strong><p>{{ unavailableHint(entry) }}</p></div>
        <NButton
          v-if="entry.capabilities.includes('relink')"
          size="tiny"
          @click="emit('relink', entry)"
        >
          {{ t("files.action.relink") }}
        </NButton>
      </div>

      <SystemDocumentPane v-else-if="effectiveTab === 'preview' && entry.capabilities.includes('inlinePreview')
        && entry.capabilities.includes('preview')"
        :key="entry.entryHandle" :handle="entry.entryHandle" />
      <InlineDocumentPreview v-else-if="effectiveTab === 'preview' && entry.capabilities.includes('inlinePreview')" :handle="entry.entryHandle" mode="inline" />
      <section v-else-if="effectiveTab === 'preview'" class="preview-stage">
        <span><NIcon :size="25"><Eye /></NIcon></span>
        <strong>
          {{ entry.capabilities.includes('preview')
            ? t("files.preview.waiting")
            : t("files.preview.unavailable") }}
        </strong>
        <p>
          {{ entry.capabilities.includes('preview')
            ? t("files.preview.hostHint")
            : t("files.preview.unavailableHint") }}
        </p>
        <NButton
          v-if="entry.capabilities.includes('preview')"
          size="small"
          @click="emit('preview', entry)"
        >
          {{ t("files.preview.retry") }}
        </NButton>
      </section>

      <section v-else-if="effectiveTab === 'history'" class="history-panel">
        <p v-if="historyReadFailed" data-testid="file-history-read-failed" role="alert" class="stale-revision">
          {{ t("recordLinks.historyFailed") }} {{ revisionTree ? t("recordLinks.cachedHistory") : "" }}
          <NButton size="tiny" :disabled="busy" @click="emit('history', entry)">{{ t("files.retry") }}</NButton>
        </p>
        <p v-else-if="!historyLoading && requestedRevisionId && !revisionTree?.revisions.some(item => item.revisionId === requestedRevisionId)"
          role="alert" class="stale-revision">{{ t("recordLinks.revisionUnavailable") }}</p>
        <p v-if="revisionTree && revisionTree.effectiveRevisionId !== entry.effectiveRevisionId" role="status" class="stale-revision">{{ t("files.history.syncing") }}</p>
        <!-- First entry into history defers the cached tree behind the fresh
             readTree so a huge tree is mounted once, not twice. -->
        <div
          v-if="historyLoading"
          class="history-loading"
          role="status"
          aria-live="polite"
          data-testid="file-history-loading"
        >
          <strong>{{ t("history.loading") }}</strong>
        </div>
        <FileRevisionTree
          v-else-if="!historyReadFailed || revisionTree"
          :tree="revisionTree ?? null"
          :busy="busy || !!historyOnly || !!historyReadFailed"
          :requested-revision-id="requestedRevisionId"
          :can-compare="entry.capabilities.includes('diff') && entry.effectiveRevisionId === revisionTree?.effectiveRevisionId"
          :diff-phase="diffPhase"
          :diff-result="diffResult"
          :diff-changes="diffChanges"
          :diff-next-cursor="diffNextCursor"
          :diff-page-busy="diffPageBusy"
          :diff-error="diffError"
          :diff-export-busy="diffExportBusy"
          :diff-export-outcome="diffExportOutcome"
          :diff-export-error="diffExportError"
          :diff-document-path="diffDocumentPath"
          :copy-text="copyText"
          @restore="emit('restoreFileRevision', entry, $event)"
          @upgrade="emit('upgradeFileRevision', entry, $event)"
          @activate="emit('activateFileRevision', entry, $event)"
          @compare="emit('compareFileRevision', entry, $event)"
          @cancel-compare="emit('cancelFileDiff')"
          @next-page="emit('nextDiffPage')"
          @close-compare="emit('closeFileDiff')"
          @export-compare="emit('exportFileDiff', $event)"
        />
      </section>
    </template>
  </aside>
</template>

<style scoped>
.document-inspector { display: flex; flex: 0 0 min(var(--inspector-width, 420px), 65%); flex-direction: column; min-width: 0; border-left: 1px solid var(--vt-border); background: var(--vt-bg); }
.inspector-tabs { display: flex; flex: 0 0 38px; gap: 2px; padding: 5px 8px 0; overflow-x: auto; border-bottom: 1px solid var(--vt-border); }
.inspector-tabs button { display: flex; align-items: center; gap: 6px; padding: 0 10px; color: var(--vt-fg-muted); border: 0; border-bottom: 2px solid transparent; background: transparent; cursor: pointer; white-space: nowrap; }
.inspector-tabs button.active { color: var(--vt-color-primary-500); border-bottom-color: var(--vt-color-primary-500); }
.inspector-empty, .preview-stage { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; padding: 28px; color: var(--vt-fg-muted); text-align: center; }
.inspector-empty > span, .preview-stage > span { display: grid; place-items: center; width: 46px; height: 46px; margin-bottom: 12px; color: var(--vt-color-primary-500); border-radius: 50%; background: var(--vt-color-primary-50); }
.inspector-empty strong, .preview-stage strong { color: var(--vt-fg-secondary); font-weight: 500; }
.inspector-empty p, .preview-stage p { max-width: 280px; margin: 4px 0 14px; font-size: var(--vt-font-caption); }
.inspector-heading { display: flex; flex-direction: column; padding: 13px 16px; border-bottom: 1px solid var(--vt-border); }
.inspector-heading strong { overflow: hidden; font-weight: 550; text-overflow: ellipsis; white-space: nowrap; }
.inspector-heading small { color: var(--vt-fg-muted); }
.inspector-links { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.missing-card { display: grid; grid-template-columns: 22px 1fr auto; align-items: start; gap: 8px; margin: 14px; padding: 12px; color: #9a6700; border: 1px solid color-mix(in srgb, var(--vt-color-warning) 34%, var(--vt-border)); border-radius: var(--vt-radius-lg); background: color-mix(in srgb, var(--vt-color-warning) 8%, var(--vt-bg)); }
.missing-card p { margin: 2px 0 0; color: var(--vt-fg-muted); font-size: var(--vt-font-caption); }
.stale-revision { margin: 8px 14px; color: var(--vt-fg-secondary); }
.history-panel { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow: auto; }
.history-loading { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; min-height: 240px; padding: 28px; color: var(--vt-fg-muted); text-align: center; }
.history-loading strong { color: var(--vt-fg-secondary); font-weight: 500; }
@media (max-width: 680px) {
  .document-inspector { min-width: 0; flex-basis: 100%; max-width: none; border-top: 1px solid var(--vt-border); border-left: 0; }
}
</style>
