<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { NButton, NInput, NSelect } from "naive-ui";
import { utcFilterInstant } from "@/composables/useSystemTimeZone";
import type { FileDocumentFilter, FileDocumentFilterField, FileDocumentQuery } from "@/contracts/workspaceV2Bridge";
import { t } from "@/i18n";

const props = defineProps<{
  open: boolean;
  filters: readonly FileDocumentFilter[];
  logic: FileDocumentQuery["logic"];
  hasName: boolean;
}>();
const emit = defineEmits<{
  close: [];
  change: [filters: readonly FileDocumentFilter[]];
  logic: [logic: FileDocumentQuery["logic"]];
}>();

type Field = Exclude<FileDocumentFilterField, "documentId">;
type Operator = FileDocumentFilter["operator"];
const fields = {
  displayName: ["eq", "contains"],
  relativePath: ["eq", "contains"],
  extension: ["eq", "contains"],
  mimeType: ["eq", "contains"],
  sizeBytes: ["eq", "gt", "gte", "lt", "lte"],
  effectiveRevisionCreatedAt: ["eq", "before", "after"],
  status: ["eq"],
} as const satisfies Record<Field, readonly Operator[]>;

const field = ref<Field>("extension");
const operator = ref<Operator>("eq");
const value = ref("");
const invalid = ref(false);
const atLimit = computed(() => props.filters.length + Number(props.hasName) >= 20);
const fieldLabel = (key: FileDocumentFilterField) =>
  t(key === "effectiveRevisionCreatedAt" ? "files.column.revisionTime" : `files.filter.${key}`);
const operatorLabel = (key: Operator) => t(`files.filter.operator.${key}`);
const fieldOptions = computed(() => (Object.keys(fields) as Field[]).map(key => ({ value: key, label: fieldLabel(key) })));
const operatorOptions = computed(() => fields[field.value].map(key => ({ value: key, label: operatorLabel(key) })));
const statusOptions = computed(() => ["active", "deleted"].map(key => ({ value: key, label: t(`files.filter.${key}`) })));
const message = computed(() => {
  if (atLimit.value) return t("files.filter.limit");
  if (!invalid.value) return "";
  if (field.value === "sizeBytes") return t("files.filter.invalidSize");
  if (field.value === "effectiveRevisionCreatedAt") return t("files.filter.invalidTime");
  return t("files.filter.required");
});

watch(field, next => {
  operator.value = "eq";
  value.value = next === "status" ? "active" : "";
  invalid.value = false;
});
watch(value, () => { invalid.value = false; }, { flush: "sync" });

function parseValue(): string | number | null {
  const raw = value.value.trim();
  switch (field.value) {
    case "sizeBytes": return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
    case "extension": return raw.replace(/^\.+/, "").toLowerCase() || null;
    case "status": return raw === "active" || raw === "deleted" ? raw : null;
    case "effectiveRevisionCreatedAt": return utcFilterInstant(raw);
    default: return raw || null;
  }
}

function add(event: Event): void {
  if (atLimit.value || (event instanceof KeyboardEvent && event.isComposing)) return;
  const parsed = parseValue();
  if (parsed === null) {
    invalid.value = true;
    return;
  }
  const next = { field: field.value, operator: operator.value, value: parsed };
  if (!props.filters.some(item => item.field === next.field && item.operator === next.operator && item.value === next.value)) {
    emit("change", [...props.filters, next]);
  }
  if (field.value !== "status") value.value = "";
}

function filterLabel(item: FileDocumentFilter): string {
  let display = String(item.value);
  if (item.field === "status") display = t(`files.filter.${display}`);
  if (item.field === "effectiveRevisionCreatedAt") display = display.replace("T", " ").replace(/(?:\.000)?Z$/, " UTC");
  return `${fieldLabel(item.field)} ${operatorLabel(item.operator)} ${display}`;
}
</script>

<template>
  <div v-if="open" class="filter-editor" role="group" :aria-label="t('files.filter.toggle')" @keydown.esc.stop="emit('close')">
    <NSelect :value="logic" size="small" data-testid="file-filter-logic" :aria-label="t('files.filter.logic')"
      :options="[{ value: 'and', label: t('files.filter.and') }, { value: 'or', label: t('files.filter.or') }]"
      @update:value="emit('logic', $event)" />
    <NSelect v-model:value="field" size="small" data-testid="file-filter-field" :aria-label="t('files.filter.field')" :options="fieldOptions" />
    <NSelect v-model:value="operator" size="small" data-testid="file-filter-operator" :aria-label="t('files.filter.operator')" :options="operatorOptions" />
    <NSelect v-if="field === 'status'" v-model:value="value" size="small" data-testid="file-filter-value"
      :aria-label="t('files.filter.status')" :options="statusOptions" />
    <label v-else-if="field === 'effectiveRevisionCreatedAt'" class="filter-time">
      <input v-model="value" type="datetime-local" step="1" data-testid="file-filter-value"
        :aria-label="fieldLabel(field) + ' UTC'" :aria-invalid="invalid" @keydown.enter="add" />
      UTC
    </label>
    <NInput v-else v-model:value="value" size="small" data-testid="file-filter-value"
      :placeholder="field === 'extension' ? 'pdf' : field === 'sizeBytes' ? '1024' : t('files.filter.value')"
      :input-props="{ 'aria-label': t('files.filter.value'), 'aria-invalid': invalid, inputmode: field === 'sizeBytes' ? 'numeric' : 'text' }"
      :status="invalid ? 'error' : undefined" @keydown.enter="add" />
    <NButton size="small" data-testid="file-filter-add" :disabled="atLimit" @click="add">{{ t("files.filter.add") }}</NButton>
    <span v-if="message" class="filter-message" role="alert">{{ message }}</span>
  </div>
  <div v-if="filters.length" class="filter-summary">
    <span>{{ t(logic === "and" ? "files.filter.and" : "files.filter.or") }}</span>
    <button v-for="(item, index) in filters" :key="`${item.field}-${index}`" type="button" class="filter-chip"
      :title="filterLabel(item)" :aria-label="t('files.filter.remove', { filter: filterLabel(item) })"
      :data-testid="`file-filter-chip-${index}`" @click="emit('change', filters.filter((_, i) => i !== index))">
      {{ filterLabel(item) }} <span aria-hidden="true">×</span>
    </button>
    <NButton text size="tiny" @click="emit('change', [])">{{ t("files.filter.clear") }}</NButton>
  </div>
</template>

<style scoped>
.filter-editor {
  display: grid;
  grid-template-columns: 1fr 1.2fr 1fr 2fr auto;
  flex: 1 0 100%;
  min-width: 0;
  gap: 8px;
}
.filter-editor > * { min-width: 0; }
.filter-message { grid-column: 1 / -1; font-size: var(--vt-font-caption); color: var(--vt-color-danger-600); }
.filter-time { display: flex; align-items: center; gap: 6px; font-size: var(--vt-font-caption); color: var(--vt-fg-secondary); }
.filter-time input {
  flex: 1;
  min-width: 0;
  min-height: 28px;
  padding: 0 6px;
  border: 1px solid var(--vt-border-strong);
  border-radius: var(--vt-radius-md);
  color: var(--vt-fg);
  background: var(--vt-bg);
  font: inherit;
}
.filter-summary { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; flex-basis: 100%; min-width: 0; color: var(--vt-fg-secondary); font-size: var(--vt-font-caption); }
.filter-chip {
  max-width: 100%;
  overflow: hidden;
  padding: 3px 8px;
  color: var(--vt-fg-secondary);
  font-size: var(--vt-font-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
  border: 1px solid var(--vt-border);
  border-radius: 999px;
  background: var(--vt-bg);
  cursor: pointer;
}
.filter-chip:hover { color: var(--vt-color-danger-600); border-color: var(--vt-color-danger-500); }
.filter-chip:focus-visible, .filter-time input:focus-visible { outline: 2px solid var(--vt-focus-ring); outline-offset: 2px; }
@media (max-width: 680px) {
  .filter-editor { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .filter-time, .filter-editor > button { grid-column: 1 / -1; }
}
</style>
