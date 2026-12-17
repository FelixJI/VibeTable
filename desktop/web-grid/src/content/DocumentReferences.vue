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
        <li v-for="item in items" :key="item.link.linkId" data-testid="document-reference"
          :data-link-id="item.link.linkId" :data-table-id="item.link.tableId"
          :data-record-id="item.link.recordId" :data-role="item.link.role"
          :data-mode="item.link.revisionId == null ? 'follow' : 'revision'" :data-revision-id="item.link.revisionId">
          <div>
            <strong>{{ item.link.tableId }} / {{ item.link.recordId }}</strong>
            <small>{{ t(`recordLinks.role.${item.link.role}`) }}</small>
            <small data-testid="document-reference-version" :title="item.link.revisionId ?? undefined"
              :data-has-update="versions.get(item.link.linkId)?.updated">{{ versions.get(item.link.linkId)?.label }}</small>
            <small v-if="!supportsLinkContent(entry)" data-testid="document-reference-unsupported">{{ t("recordLinks.unsupported") }}</small>
            <small v-else-if="hasFollowMimeMismatch(entry, item.link.revisionId)" data-testid="document-reference-mime-mismatch">
              {{ t("recordLinks.followMimeMismatch") }}
            </small>
            <small v-if="!item.recordAvailable" data-testid="document-reference-unavailable">{{ t("recordLinks.recordUnavailable") }}</small>
          </div>
          <NButton size="tiny" data-testid="document-reference-locate" :disabled="!item.recordAvailable"
            @click="emit('locateRecord', item.link.tableId, item.link.recordId)">{{ t("recordLinks.locateRecord") }}</NButton>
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
.document-references li { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 5px; border: 1px solid var(--vt-border); border-radius: 6px; }
.document-references li div { display: grid; min-width: 0; overflow-wrap: anywhere; }
.document-references li small { color: var(--vt-fg-muted); }
.document-references footer { display: flex; gap: 5px; }
</style>
