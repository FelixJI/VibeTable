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
const labels = shallowRef<FilterLabels>(new Map());
const description = computed(() => pending.value
  ? t("files.results.readingRule") : recordFilterLabel(props.source, labels.value));

watch([() => props.source, () => props.refreshing], async ([source, refreshing], previous, onCleanup) => {
  if (previous?.[0] !== source) expanded.value = false;
  labels.value = new Map();
  const terms = relationFilters(source);
  pending.value = false;
  if (!terms.length || !props.lookup || refreshing) return;
  let current = true;
  onCleanup(() => { current = false; });
  pending.value = true;
  try {
    const resolved = await readFilterLabels(source, terms, props.lookup, () => current);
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
