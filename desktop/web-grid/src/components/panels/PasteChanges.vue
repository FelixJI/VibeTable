<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { NButton } from "naive-ui";
import type { PastePlan } from "@/contracts";
import { t } from "@/i18n";
import { useTableStore } from "@/stores/tableStore";

const props = defineProps<{ plan: PastePlan }>();
const table = useTableStore();
const pageSize = 20;
const page = ref(0);
const viewport = ref<HTMLElement | null>(null);
const headings = computed(() => {
  const labels = new Map<string, { title: string; order: number }>();
  table.schema?.forEach((column, order) => {
    const heading = { title: column.title || column.name, order };
    labels.set(column.name, heading);
    if (column.fieldId) labels.set(column.fieldId, heading);
  });
  table.editSchema?.forEach((column, order) => {
    const heading = labels.get(column.name) ?? { title: column.name, order };
    labels.set(column.storageName, heading);
  });
  return labels;
});

const items = computed(() => {
  const list: { index: number; field?: string }[] = [];
  // The wire object is keyed by physical field name, not by target position.
  const order = (name: string) => headings.value.get(name)?.order ?? Number.MAX_SAFE_INTEGER;
  props.plan.rows.forEach((row, index) => {
    const columns = Object.keys(row.changes).sort((a, b) => order(a) - order(b));
    if (!columns.length) list.push({ index });
    else for (const field of columns) list.push({ index, field });
  });
  return list;
});
const start = computed(() => page.value * pageSize);
const visible = computed(() => items.value.slice(start.value, start.value + pageSize).map(({ index, field }) => {
  const row = props.plan.rows[index]!;
  const change = field ? row.changes[field] : undefined;
  const invalid = row.diagnostics.some(issue => issue.severity === "error");
  return {
    number: index + 1,
    id: row.targetRowKey,
    label: field ? headings.value.get(field)?.title ?? field : "",
    status: invalid ? t("paste.changes.invalid") : row.kind === "insert" ? t("paste.changes.insert")
      : row.kind === "skip" ? t("paste.changes.skipped") : !change ? t("paste.changes.unchanged") : "",
    change,
  };
}));

function describe(value: unknown, exact?: string): string {
  if (exact !== undefined) return exact;
  if (value === null) return t("paste.changes.null");
  if (value === "") return t("paste.changes.empty");
  return JSON.stringify(value) ?? "—";
}

watch(() => props.plan, () => { page.value = 0; });
watch([page, () => props.plan], ([current, plan], [previous, priorPlan]) => {
  const list = viewport.value;
  if (!list) return;
  list.scrollTop = 0;
  if (current !== previous && plan === priorPlan) list.focus();
}, { flush: "post" });
</script>

<template>
  <div v-if="items.length" class="changes">
    <div ref="viewport" class="viewport" role="region" tabindex="0" :aria-label="t('paste.changes.title')">
      <table data-testid="paste-changes" :aria-label="t('paste.changes.title')">
        <thead>
          <tr>
            <th scope="col">{{ t("paste.changes.target") }}</th>
            <th scope="col">{{ t("paste.changes.before") }}</th>
            <th scope="col">{{ t("paste.changes.after") }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(item, index) in visible" :key="start + index">
            <th scope="row">
              <span class="line">{{ t("paste.changes.line", { row: item.number }) }}</span>
              <strong v-if="item.label">{{ item.label }}</strong>
              <span v-if="item.id != null" class="record">{{ item.id }}</span>
              <span v-if="item.status && item.change" class="state">{{ item.status }}</span>
            </th>
            <template v-if="item.change">
              <td><span class="value">{{ describe(item.change.before, item.change.beforeText) }}</span></td>
              <td class="incoming"><span class="value">{{ describe(item.change.after, item.change.afterText) }}</span></td>
            </template>
            <td v-else colspan="2" class="state">{{ item.status }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="items.length > pageSize" class="pagination">
      <NButton size="small" :disabled="page === 0" data-testid="paste-previous" @click="page--">
        {{ t("paste.changes.previous") }}
      </NButton>
      <span aria-live="polite">
        {{ t("paste.changes.range", { start: start + 1, end: start + visible.length, total: items.length }) }}
      </span>
      <NButton size="small" :disabled="start + visible.length >= items.length" data-testid="paste-next" @click="page++">
        {{ t("paste.changes.next") }}
      </NButton>
    </div>
  </div>
</template>

<style scoped>
.viewport {
  overflow: auto;
  max-height: min(44vh, 420px);
  border: 1px solid var(--vt-border);
  border-radius: var(--vt-radius-sm);
}
.viewport:focus-visible { outline: 2px solid var(--vt-focus-ring); }
table {
  width: 100%;
  table-layout: fixed;
  border-spacing: 0;
  font-size: 13px;
  color: var(--vt-fg);
}
th, td {
  padding: 8px 12px;
  text-align: left;
  vertical-align: top;
  overflow-wrap: anywhere;
  font-weight: normal;
}
thead th {
  position: sticky;
  top: 0;
  font-weight: 600;
  background: var(--vt-bg-sunken);
  border-bottom: 1px solid var(--vt-border);
}
tbody tr + tr > * { border-top: 1px solid var(--vt-border); }
.line, .record, .state { color: var(--vt-fg-secondary); }
.line { margin-right: 6px; }
.record { display: block; font-size: 12px; }
.incoming { background: var(--vt-color-success-50); }
.value { white-space: pre-wrap; }
.pagination {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 8px;
  color: var(--vt-fg-secondary);
  font-size: 12px;
}
@media (max-width: 520px) {
  th, td { padding: 7px; }
  .line { display: block; }
}
</style>
