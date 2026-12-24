<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NButton } from "naive-ui";
import type { RecordDocumentReference } from "@/contracts/generated/workbench";
import { t } from "@/i18n";
import type { FileRevisionTreeProjection } from "@/contracts/workspaceV2Bridge";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";
import { useContentModelService } from "./contentModelService";
import { hasFollowMimeMismatch, linkVersions, supportsLinkContent } from "./linkVersions";

const props = defineProps<{
  entry: DocumentEntry;
  workspaceScope: string;
  revisionTree?: FileRevisionTreeProjection | null;
}>();
const emit = defineEmits<{ locateRecord: [tableId: string, recordId: string] }>();
const service = useContentModelService();
const pageSize = 20;
const offset = ref(0);
const total = ref(0);
const items = shallowRef<readonly RecordDocumentReference[]>([]);
const versions = computed(() => linkVersions(items.value, () => props.entry, () => props.revisionTree));
const loading = ref(false);
const failure = ref<string | null>(null);
let generation = 0;

// The names are a read-time plain-text projection. Blank or malformed values
// fall back explicitly, and an unavailable record never shows its last known
// title or summary; the link identity stays the only stable reference.
function displayText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text || null;
}

const rows = computed(() => items.value.map(item => {
  const available = item.recordAvailable === true;
  const table = displayText(item.tableDisplayName);
  const title = available ? displayText(item.recordTitle) : null;
  const summary = available ? displayText(item.recordSummary) : null;
  return {
    item,
    showIdentity: !title || !table,
    available,
    tableLabel: table ?? t("recordLinks.referenceTableUnnamed"),
    title: title ?? t("recordLinks.referenceRecordUntitled"),
    summary: summary && summary !== title ? summary : null,
  };
}));

async function readPage(nextOffset: number): Promise<void> {
  const request = ++generation;
  loading.value = true;
  failure.value = null;
  offset.value = nextOffset;
  try {
    const page = await service.listLinksByDocument({ documentId: props.entry.documentId, offset: nextOffset, limit: pageSize });
    if (request !== generation) return;
    if (nextOffset > 0 && nextOffset >= page.total) {
      // A concurrent unlink may have removed the last page.
      await readPage(Math.max(0, Math.floor((page.total - 1) / pageSize) * pageSize));
      return;
    }
    items.value = page.items;
    total.value = page.total;
  } catch (error) {
    if (request !== generation) return;
    items.value = [];
    total.value = 0;
    failure.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (request === generation) loading.value = false;
  }
}

watch([() => props.workspaceScope, () => props.entry.documentId], () => {
  items.value = [];
  total.value = 0;
  void readPage(0);
}, { immediate: true, flush: "sync" });
onBeforeUnmount(() => { generation += 1; });
</script>

<template>
  <section class="document-references" :aria-label="t('recordLinks.references')" data-testid="document-references">
    <p v-if="loading" role="status">{{ t("recordLinks.loading") }}</p>
    <p v-else-if="failure" role="alert" data-testid="document-references-error">{{ t("recordLinks.readFailed") }} {{ failure }}</p>
    <p v-else-if="total === 0" data-testid="document-references-empty">{{ t("recordLinks.noReferences") }}</p>
    <template v-else>
      <p role="status" data-testid="document-references-count">
        {{ t("recordLinks.range", { first: offset + 1, last: offset + items.length, total }) }}
      </p>
      <ul>
        <li v-for="row in rows" :key="row.item.link.linkId" data-testid="document-reference"
          :data-link-id="row.item.link.linkId" :data-table-id="row.item.link.tableId"
          :data-record-id="row.item.link.recordId" :data-role="row.item.link.role"
          :data-mode="row.item.link.revisionId == null ? 'follow' : 'revision'" :data-revision-id="row.item.link.revisionId">
          <div class="reference-body">
            <strong v-if="row.available" class="reference-title" data-testid="document-reference-title">{{ row.title }}</strong>
            <strong v-else class="reference-title reference-unavailable" data-testid="document-reference-unavailable">
              {{ t("recordLinks.recordUnavailable") }}
            </strong>
            <small data-testid="document-reference-table">{{ row.tableLabel }} · {{ t(`recordLinks.role.${row.item.link.role}`) }}</small>
            <small data-testid="document-reference-version" :title="row.item.link.revisionId ?? undefined"
              :data-has-update="versions.get(row.item.link.linkId)?.updated">{{ versions.get(row.item.link.linkId)?.label }}</small>
            <small v-if="row.summary" class="reference-summary" :title="row.summary" data-testid="document-reference-summary">{{ row.summary }}</small>
            <small v-if="!supportsLinkContent(entry)" data-testid="document-reference-unsupported">{{ t("recordLinks.unsupported") }}</small>
            <small v-else-if="hasFollowMimeMismatch(entry, row.item.link.revisionId)" data-testid="document-reference-mime-mismatch">
              {{ t("recordLinks.followMimeMismatch") }}
            </small>
            <details class="reference-identity" :open="row.showIdentity" data-testid="document-reference-identity">
              <summary>{{ t("recordLinks.referenceShowIds") }}</summary>
              <dl class="reference-ids" data-testid="document-reference-ids">
                <dt>{{ t("recordLinks.referenceTableId") }}</dt><dd>{{ row.item.link.tableId }}</dd>
                <dt>{{ t("recordLinks.referenceRecordId") }}</dt><dd>{{ row.item.link.recordId }}</dd>
              </dl>
            </details>
          </div>
          <NButton size="tiny" data-testid="document-reference-locate" :disabled="!row.available"
            @click="emit('locateRecord', row.item.link.tableId, row.item.link.recordId)">{{ t("recordLinks.locateRecord") }}</NButton>
        </li>
      </ul>
    </template>
    <footer>
      <NButton v-if="offset > 0" size="tiny" data-testid="document-references-prev" :disabled="loading"
        @click="readPage(Math.max(0, offset - pageSize))">{{ t("recordLinks.previous") }}</NButton>
      <NButton v-if="offset + pageSize < total" size="tiny" data-testid="document-references-next" :disabled="loading"
        @click="readPage(offset + pageSize)">{{ t("recordLinks.next") }}</NButton>
      <NButton size="tiny" data-testid="document-references-refresh" :disabled="loading" @click="readPage(offset)">{{ t("recordLinks.refresh") }}</NButton>
    </footer>
  </section>
</template>

<style scoped>
.document-references { flex: 0 1 auto; overflow: auto; padding: 8px 16px; border-bottom: 1px solid var(--vt-border); }
.document-references p { margin: 4px 0; }
.document-references ul { display: grid; gap: 5px; margin: 5px 0; padding: 0; list-style: none; }
.document-references li { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; padding: 7px 8px; border: 1px solid var(--vt-border); border-radius: var(--vt-radius-md); }
.document-references li > .n-button { flex: none; margin-top: 1px; }
.reference-body { display: grid; flex: 1 1 auto; gap: 1px; min-width: 0; overflow-wrap: anywhere; }
.reference-title { font-weight: 550; color: var(--vt-fg); }
.reference-unavailable { font-weight: 500; color: var(--vt-color-danger); }
.document-references li small { color: var(--vt-fg-secondary); font-size: var(--vt-font-caption); }
.reference-summary { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.reference-identity { margin-top: 2px; font-size: var(--vt-font-caption); color: var(--vt-fg-secondary); }
.reference-identity summary { cursor: pointer; width: fit-content; }
.reference-ids { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0 6px; margin: 2px 0 0; }
.reference-ids dt { color: var(--vt-fg-muted); }
.reference-ids dd { margin: 0; color: var(--vt-fg-secondary); user-select: text; }
.document-references footer { display: flex; gap: 5px; }
</style>
