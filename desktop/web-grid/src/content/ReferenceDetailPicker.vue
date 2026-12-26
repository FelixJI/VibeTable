<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import type { FieldDefinitionV2 } from "@/contracts";
import type { RecordDocumentReference } from "@/contracts/generated/workbench";
import { t } from "@/i18n";
import { useHostBridge } from "@/services/bridgeContext";
import type { ReferenceDetail } from "./documentReferenceNavigation";

const props = defineProps<{
  items: readonly RecordDocumentReference[];
  selected?: ReferenceDetail;
}>();
const emit = defineEmits<{ choose: [detail: ReferenceDetail] }>();
const bridge = useHostBridge();
const tables = computed(() => {
  const names = new Map<string, string>();
  for (const item of props.items) {
    if (!item.recordAvailable) continue;
    const id = item.link.tableId;
    names.set(id, item.tableDisplayName?.trim() || id);
  }
  return Array.from(names, ([id, name]) => ({ id, name }));
});
const tableId = ref("");
const fields = shallowRef<readonly FieldDefinitionV2[]>([]);
const status = ref<"idle" | "loading" | "ready" | "failed">("idle");
let generation = 0;

async function load(id: string): Promise<void> {
  const request = ++generation;
  tableId.value = id;
  fields.value = [];
  status.value = "loading";
  try {
    const schema = await bridge.request("schema.getTable", { tableId: id });
    if (generation !== request) return;
    if (schema.tableId !== id) {
      status.value = "failed";
      return;
    }
    fields.value = schema.fields.filter(field => field.logicalType === "text" && field.lifecycle.state === "active");
    status.value = "ready";
  } catch {
    if (generation === request) status.value = "failed";
  }
}

onMounted(() => {
  const only = tables.value.length === 1 ? tables.value[0] : undefined;
  if (only) void load(only.id);
});
onBeforeUnmount(() => { generation += 1; });
</script>

<template>
  <div class="detail-picker" role="group" :aria-label="t('recordLinks.detail.choose')">
    <p>{{ t("recordLinks.detail.hint") }}</p>
    <div v-if="tables.length > 1" class="choices">
      <button v-for="table in tables" :key="table.id" type="button" data-testid="reference-detail-table"
        :data-table-id="table.id" :aria-pressed="tableId === table.id" @click="load(table.id)">
        {{ table.name }}<small v-if="tables.some(other => other.id !== table.id && other.name === table.name)"> · {{ table.id }}</small>
      </button>
    </div>
    <p v-else>{{ tables[0]?.name }}</p>
    <p v-if="status === 'loading'" role="status">{{ t("recordLinks.detail.loading") }}</p>
    <div v-else-if="status === 'failed'" role="alert">
      {{ t("recordLinks.detail.failed") }}
      <button type="button" @click="load(tableId)">{{ t("files.retry") }}</button>
    </div>
    <template v-else-if="status === 'ready'">
      <p v-if="!fields.length" role="status">{{ t("recordLinks.detail.none") }}</p>
      <div v-else class="choices">
        <button v-for="field in fields" :key="field.identity.fieldId" type="button"
          data-testid="reference-detail-choice"
          :aria-pressed="selected?.tableId === tableId && selected.fieldId === field.identity.fieldId"
          @click="emit('choose', { tableId, fieldId: field.identity.fieldId })">
          {{ field.displayName }}
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.detail-picker { font-size: var(--vt-font-caption); color: var(--vt-fg-secondary); }
.detail-picker p { margin: 5px 0; }
.choices { display: flex; flex-wrap: wrap; gap: 5px; padding-block: 4px; }
.choices + .choices { margin-top: 4px; padding-top: 8px; border-top: 1px solid var(--vt-border); }
button {
  border: 1px solid var(--vt-border); border-radius: var(--vt-radius-md); padding: 4px 8px;
  background: transparent; color: var(--vt-fg); font: inherit; cursor: pointer;
  max-width: 100%; text-align: start; overflow-wrap: anywhere;
}
button:hover, button[aria-pressed="true"] { background: var(--vt-color-primary-50); border-color: var(--vt-color-primary-500); }
button:focus-visible { outline: 2px solid var(--vt-color-primary-500); outline-offset: -2px; }
</style>
