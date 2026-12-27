<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { ChevronDown } from "@lucide/vue";
import type { RecordFileSource } from "@/content/recordFileSource";
import {
  type FilterLabels, type FilterLookup, readFilterLabels, recordFilterLabel, relationFilters,
} from "@/content/recordFilterLabel";
import { t } from "@/i18n";

const props = defineProps<{
  source: RecordFileSource;
  lookup?: FilterLookup;
  refreshing: boolean;
}>();
const expanded = ref(false);
const pending = ref(false);
const labelRevision = ref(0);
const labels = shallowRef<FilterLabels>(new Map());
const description = computed(() => pending.value
  ? t("files.results.readingRule") : recordFilterLabel(props.source, labels.value));

const inputs = [() => props.source, () => props.refreshing, () => props.lookup, labelRevision] as const;
watch(inputs, async ([source, refreshing, lookup], previous, onCleanup) => {
  if (previous?.[0] !== source) expanded.value = false;
  labels.value = new Map();
  const terms = relationFilters(source);
  pending.value = false;
  if (!terms.length || !lookup || refreshing) return;
  let current = true;
  // Direct relation IDs keep the same file scope when their display names change.
  const targets = new Set<string>();
  const stop = lookup.onTargetChanged(table => {
    if (!current || !targets.has(table)) return;
    current = false;
    labelRevision.value++;
  });
  onCleanup(() => { current = false; stop(); });
  pending.value = true;
  try {
    const resolved = await readFilterLabels(source, terms, lookup, () => current, table => targets.add(table));
    if (current) labels.value = resolved;
  } catch {
    // A missing label is shown as unavailable, never as a raw key or an unfiltered query.
    if (current) labels.value = new Map();
  } finally {
    if (current) pending.value = false;
  }
}, { immediate: true });
</script>

<template>
  <button v-if="source.scope.keyword || source.scope.filters.length" type="button"
    class="record-filter" data-testid="record-filter-details" :aria-expanded="expanded"
    :title="t(expanded ? 'files.results.collapseRule' : 'files.results.expandRule')"
    @click="expanded = !expanded">
    <span>{{ description }}</span>
    <ChevronDown :size="14" aria-hidden="true" />
  </button>
  <span v-else class="record-filter-all">{{ description }}</span>
</template>

<style scoped>
.record-filter-all, .record-filter { min-width: 0; font: inherit; color: var(--vt-fg-muted); }
.record-filter {
  display: inline-flex; gap: 4px; align-items: center; text-align: left; padding: 1px 3px;
  border: 0; border-radius: 3px; cursor: pointer; background: transparent;
}
.record-filter svg { flex: none; }
.record-filter:hover, .record-filter:focus-visible { background: var(--vt-bg); color: var(--vt-fg); }
.record-filter:focus-visible { outline: 2px solid var(--vt-focus-ring); outline-offset: 1px; }
.record-filter span { max-height: 1.55em; overflow: hidden; text-overflow: ellipsis; white-space: pre; }
.record-filter[aria-expanded="true"] { flex-basis: 100%; }
.record-filter[aria-expanded="true"] svg { transform: rotate(180deg); }
.record-filter[aria-expanded="true"] span {
  white-space: pre-wrap; overflow-wrap: anywhere; overflow: auto; max-height: 8em; user-select: text;
}
</style>
