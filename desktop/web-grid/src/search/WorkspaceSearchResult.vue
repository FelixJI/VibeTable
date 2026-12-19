<script setup lang="ts">
import { computed } from "vue";
import { ChevronRight, FileText, LoaderCircle, Paperclip, Table2, TriangleAlert } from "@lucide/vue";
import type { SearchHit } from "@/contracts/generated/workbench";
import { t } from "@/i18n";

const props = defineProps<{
  hit: SearchHit;
  history: boolean;
  resolving: boolean;
  timeFormat: Intl.DateTimeFormat;
  tableName?: string;
}>();
const emit = defineEmits<{ open: [hit: SearchHit] }>();

const icons = { record: Table2, attachment: Paperclip, file: FileText };
const metadata = computed(() => new Map(props.hit.metadata.map(({ key, value }) => [key, value])));
const source = computed(() => {
  const path = metadata.value.get("relativePath");
  if (typeof path === "string" && path !== props.hit.title) return path;
  return props.tableName;
});
const revision = computed(() => {
  const version = metadata.value.get("formalVersion");
  if (typeof version === "number") return t("workspaceSearch.version", { version });
  return props.history && props.hit.kind === "file" ? t("workspaceSearch.revision") : null;
});
const extraction = computed(() => {
  const status = metadata.value.get("extractionStatus");
  if (typeof status !== "string") return null;
  const key = `workspaceSearch.status.${status}`;
  const label = t(key);
  return label === key ? null : label;
});
const partial = computed(() => metadata.value.get("extractionStatus") === "indexed"
  && !!metadata.value.get("extractionErrorCode"));
const revisionTime = computed(() => {
  const timestamp = Date.parse(props.hit.revisionTime);
  return Number.isFinite(timestamp) ? props.timeFormat.format(timestamp) : null;
});

// The index supplies plain text. Only mark a literal span in the original display string.
function highlight(text: string) {
  const term = props.hit.highlights[0]?.toLowerCase();
  const index = term ? text.toLowerCase().indexOf(term) : -1;
  if (!term || index < 0 || text.slice(index, index + term.length).toLowerCase() !== term) {
    return { before: text, match: "", after: "" };
  }
  return {
    before: text.slice(0, index),
    match: text.slice(index, index + term.length),
    after: text.slice(index + term.length),
  };
}

const title = computed(() => highlight(props.hit.title));
const snippet = computed(() =>
  props.hit.snippet && props.hit.snippet !== props.hit.title ? highlight(props.hit.snippet) : null);
</script>

<template>
  <button
    class="result-card"
    type="button"
    data-testid="workspace-search-result"
    :data-kind="hit.kind"
    :aria-busy="resolving"
    :aria-disabled="resolving"
    @click="!resolving && emit('open', hit)"
    @keydown.enter.prevent="!resolving && !$event.repeat && emit('open', hit)"
  >
    <span class="result-icon"><component :is="icons[hit.kind]" :size="18" aria-hidden="true" /></span>
    <span class="result-copy">
      <span class="result-title">
        <strong :title="hit.title">{{ title.before }}<mark v-if="title.match">{{ title.match }}</mark>{{ title.after }}</strong>
        <span class="kind">{{ t(`workspaceSearch.kind.${hit.kind}`) }}</span>
        <span v-if="metadata.get('documentStatus') === 'deleted'" class="warning">
          {{ t("workspaceSearch.status.deleted") }}
        </span>
      </span>
      <span v-if="snippet" class="result-snippet">{{ snippet.before }}<mark v-if="snippet.match">{{ snippet.match }}</mark>{{ snippet.after }}</span>
      <span class="result-meta">
        <span v-if="source" class="source" :title="source">{{ source }}</span>
        <span v-if="revision" :title="hit.sourceRevision">{{ revision }}</span>
        <time v-if="revisionTime" :datetime="hit.revisionTime" :title="hit.revisionTime">{{ revisionTime }}</time>
        <span v-if="extraction" :class="{ warning: metadata.get('extractionStatus') !== 'indexed' }">
          {{ extraction }}
        </span>
        <span v-if="partial" class="warning" data-testid="workspace-search-coverage-warning">
          <TriangleAlert :size="13" aria-hidden="true" />
          {{ t("workspaceSearch.partialCoverage") }}
        </span>
      </span>
    </span>
    <span v-if="resolving" class="opening" role="status">
      <LoaderCircle :size="16" aria-hidden="true" />
      {{ t("workspaceSearch.opening") }}
    </span>
    <ChevronRight v-else class="chevron" :size="16" aria-hidden="true" />
  </button>
</template>

<style scoped>
.result-card {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: start;
  gap: 12px;
  width: 100%;
  padding: 15px 18px;
  border: 0;
  background: var(--vt-bg);
  color: var(--vt-fg);
  text-align: left;
  cursor: pointer;
  transition: background var(--vt-duration-fast) var(--vt-ease);
}
.result-card:hover, .result-card:focus-visible { background: var(--vt-bg-subtle); }
.result-card:focus-visible { outline: 2px solid var(--vt-focus-ring); outline-offset: -2px; }
.result-card[aria-busy="true"] { cursor: progress; }
.result-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: var(--vt-radius-md);
  color: var(--vt-fg-accent);
  background: var(--vt-color-primary-50);
}
[data-kind="record"] .result-icon { background: var(--vt-color-success-50); color: var(--vt-color-success-600); }
[data-kind="attachment"] .result-icon { background: var(--vt-bg-sunken); color: var(--vt-fg-secondary); }
.result-copy { display: grid; min-width: 0; gap: 4px; }
.result-title, .result-meta, .warning, .opening { display: flex; align-items: center; gap: 8px; min-width: 0; }
.result-title strong, .source { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.result-title strong { font-size: var(--vt-font-label); font-weight: 600; }
.kind, .result-meta, .warning, .opening { color: var(--vt-fg-muted); font-size: var(--vt-font-caption); }
.kind { flex-shrink: 0; }
.result-snippet { color: var(--vt-fg-secondary); overflow-wrap: anywhere; }
mark { border-radius: 2px; background: var(--vt-color-warning-50); color: var(--vt-color-warning); font-weight: 600; }
.result-meta { flex-wrap: wrap; column-gap: 14px; row-gap: 3px; }
.source { max-width: 100%; }
.warning { gap: 4px; color: var(--vt-color-warning); }
.warning svg { flex-shrink: 0; }
.chevron, .opening { align-self: center; color: var(--vt-fg-muted); }
.result-card:hover .chevron, .opening { color: var(--vt-fg-accent); }
.opening svg { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@container search (max-width: 550px) {
  .result-card { gap: 8px; padding: 12px; grid-template-columns: auto minmax(0, 1fr); }
  .chevron { display: none; }
  .opening { grid-column: 2; }
}
</style>
