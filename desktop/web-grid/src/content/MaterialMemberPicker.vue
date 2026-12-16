<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NButton, NSelect } from "naive-ui";
import type { DocumentBridgeEntry, FileRevisionV2 } from "@/contracts";
import type { MaterialMember } from "@/contracts/generated/workbench";
import { t } from "@/i18n";
import { defaultDocumentQuery } from "@/services/documentWorkspaceService";
import { useContentModelService } from "./contentModelService";
import { effectiveLabel, hasRevisionGrant, supportsLinkContent } from "./linkVersions";
import { materialPurposes, sameMember } from "./materialMembers";
import { useLinkTarget } from "./useLinkTarget";

const props = defineProps<{
  anchorId?: string;
  members: readonly MaterialMember[];
  disabled: boolean;
}>();
const emit = defineEmits<{
  add: [member: MaterialMember, document: DocumentBridgeEntry, revisions: readonly FileRevisionV2[]];
}>();
const service = useContentModelService();
let history: readonly FileRevisionV2[] = [];
const {
  selectedDocument, mode, revisionOptions, selectedRevision, historyLoading, historyError, target,
} = useLinkTarget(service.listRevisions, (_, revisions) => { history = revisions; });
mode.value = "revision";
const purpose = ref<MaterialMember["purpose"]>(props.anchorId ? "draft" : "supporting");
const purposes = computed(materialPurposes);
const search = ref("");
const candidates = shallowRef<readonly DocumentBridgeEntry[]>([]);
const cursor = ref<string | null>(null);
const loading = ref(false);
const failure = ref("");
let generation = 0;
const options = computed(() => candidates.value.map(item => ({
  label: item.relativePath, value: item.documentId,
})));
const duplicate = computed(() => {
  const selection = target.value;
  return selection && props.members.some(item => sameMember(item, selection));
});

async function load(next: string | null): Promise<void> {
  const request = ++generation;
  loading.value = true;
  failure.value = "";
  try {
    if (props.anchorId) {
      // The first pin is always a deliberate revision of the inspected document.
      const files = await service.resolveDocuments([props.anchorId], () => generation === request);
      if (request !== generation) return;
      const file = files.get(props.anchorId);
      if (file?.status !== "active") throw new Error(t("recordLinks.documentUnavailable"));
      selectedDocument.value = file;
      return;
    }
    const query = defaultDocumentQuery("", next);
    const value = search.value.trim();
    const page = await service.listDocuments(value ? {
      ...query, logic: "or", filters: [
        { field: "displayName", operator: "contains", value },
        { field: "relativePath", operator: "contains", value },
      ],
    } : query);
    if (request !== generation) return;
    const files = new Map((next ? candidates.value : []).map(item => [item.documentId, item]));
    for (const file of page.entries) {
      if (file.status === "active") files.set(file.documentId, file);
      else files.delete(file.documentId);
    }
    candidates.value = [...files.values()];
    cursor.value = page.nextCursor;
    if (selectedDocument.value) selectedDocument.value = files.get(selectedDocument.value.documentId) ?? null;
  } catch (error) {
    if (request !== generation) return;
    // A topology change invalidates all pages of the old cursor.
    if (next) {
      cursor.value = null;
      candidates.value = [];
      selectedDocument.value = null;
    }
    failure.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (request === generation) loading.value = false;
  }
}

watch(search, (_, __, cleanup) => {
  generation++;
  selectedDocument.value = null;
  candidates.value = [];
  cursor.value = null;
  loading.value = true;
  const timer = setTimeout(() => void load(null), 180);
  cleanup(() => clearTimeout(timer));
}, { flush: "sync" });
onBeforeUnmount(() => { generation++; });
void load(null);

function select(id: string | null): void {
  if (props.disabled || props.anchorId) return;
  selectedDocument.value = candidates.value.find(item => item.documentId === id) ?? null;
}

function add(): void {
  const file = selectedDocument.value;
  const selection = target.value;
  if (!file || !selection?.revisionId || props.disabled || loading.value || duplicate.value) return;
  emit("add", {
    documentId: file.documentId, revisionId: selection.revisionId, purpose: purpose.value, representative: false,
  }, file, history);
  selectedDocument.value = null;
  search.value = "";
}
</script>

<template>
  <div class="material-picker">
    <strong>{{ t(anchorId ? "materials.first" : "materials.pick") }}</strong>
    <NSelect v-if="!anchorId" :value="selectedDocument?.documentId ?? null" data-testid="material-document"
      filterable remote clearable size="small" :options="options" :loading="loading" :disabled="disabled"
      :aria-label="t('recordLinks.pick')" :placeholder="t('recordLinks.pick')"
      :node-props="option => ({ 'data-testid': 'material-document-option', 'data-document-id': option.value })"
      @search="search = $event" @update:value="select" />
    <NButton v-if="cursor" size="tiny" data-testid="material-more" :disabled="disabled || loading"
      @click="load(cursor)">{{ t("files.loadMore") }}</NButton>
    <small v-if="failure" role="alert">{{ t("recordLinks.readFilesFailed") }} {{ failure }}
      <NButton size="tiny" data-testid="material-retry" :disabled="disabled" @click="load(null)">{{ t("files.retry") }}</NButton>
    </small>
    <small v-else-if="loading" role="status">{{ t("materials.loading") }}</small>
    <template v-if="selectedDocument">
      <small>{{ selectedDocument.relativePath }} · {{ t("workspaceV2.fileTree.effective") }} · {{ effectiveLabel(selectedDocument) }}</small>
      <small v-if="!supportsLinkContent(selectedDocument)" role="alert">{{ t("recordLinks.unsupportedHint") }}</small>
      <small v-else-if="!hasRevisionGrant(selectedDocument) || historyError" role="alert">
        {{ t("recordLinks.historyFailed") }} {{ historyError ?? t("recordLinks.noRevisionGrant") }}
      </small>
      <template v-else>
        <NSelect :key="selectedDocument.documentId" v-model:value="selectedRevision" filterable size="small"
          data-testid="material-revision" :options="revisionOptions" :disabled="disabled || historyLoading" :loading="historyLoading"
          :aria-label="t('recordLinks.pickRevision')" :placeholder="t('recordLinks.pickRevision')"
          :node-props="option => ({ 'data-testid': 'material-revision-option', 'data-revision-id': option.value })" />
        <small v-if="revisionOptions.some(option => option.disabled)">{{ t("recordLinks.mimeMismatchHint") }}</small>
        <small v-if="duplicate" data-testid="material-duplicate" role="alert">{{ t("materials.duplicate") }}</small>
      </template>
    </template>
    <div class="picker-actions">
      <NSelect v-model:value="purpose" size="small" data-testid="material-purpose" :options="purposes" :disabled="disabled"
        :aria-label="t('materials.purpose')"
        :node-props="option => ({ 'data-testid': 'material-purpose-option', 'data-purpose': option.value })" />
      <NButton size="small" data-testid="material-add" :disabled="disabled || loading || !target || !!duplicate" @click="add">
        {{ t("materials.add") }}
      </NButton>
    </div>
  </div>
</template>

<style scoped>
.material-picker { display: grid; gap: 8px; padding: 12px; border-radius: var(--vt-radius-lg); background: var(--vt-color-primary-50); }
.material-picker small { overflow-wrap: anywhere; color: var(--vt-fg-secondary); }
.material-picker [role=alert] { color: var(--vt-color-danger); }
.picker-actions { display: flex; gap: 8px; }
</style>
