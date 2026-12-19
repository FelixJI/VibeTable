<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from "vue";
import { NButton, NIcon, NInput, NInputNumber, NProgress, NSelect } from "naive-ui";
import { ChevronDown, CircleAlert, FileSearch, ListFilter, RefreshCw, Search, X } from "@lucide/vue";
import type { SearchHit, SearchSort } from "@/contracts/generated/workbench";
import { useRevisionTimeFormat, utcFilterInstant } from "@/composables/useSystemTimeZone";
import { t } from "@/i18n";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useWorkspaceSearchStore } from "./workspaceSearchStore";
import WorkspaceSearchResult from "./WorkspaceSearchResult.vue";

const emit = defineEmits<{ open: [hit: SearchHit] }>();
const search = useWorkspaceSearchStore();
const workspace = useWorkspaceStore();
const timeFormat = useRevisionTimeFormat();
const searchInput = ref<InstanceType<typeof NInput> | null>(null);
const results = ref<HTMLOListElement | null>(null);

const kindOptions = computed(() => ["all", "record", "attachment", "file"]
  .map(value => ({ label: t(`workspaceSearch.kind.${value}`), value })));
const selectedKind = computed<SearchHit["kind"] | "all">({
  get: () => {
    const kind = search.filterValue("kind", "eq");
    return kind === "file" || kind === "record" || kind === "attachment" ? kind : "all";
  },
  set: (kind) => search.setFilter("kind", "eq", kind === "all" ? null : kind),
});

function containsFilter(field: "tableId" | "fieldId" | "mimeType") {
  return computed({
    get: () => String(search.filterValue(field, "contains") ?? ""),
    set: (value: string) => search.setFilter(field, "contains", value),
  });
}

function numberFilter(operator: "gte" | "lte") {
  return computed({
    get: () => {
      const value = search.filterValue("sizeBytes", operator);
      return typeof value === "number" ? value : null;
    },
    set: (value: number | null) => search.setFilter("sizeBytes", operator, value),
  });
}

const tableFilter = containsFilter("tableId");
const fieldFilter = containsFilter("fieldId");
const mimeFilter = containsFilter("mimeType");
const extensionFilter = computed({
  get: () => String(search.filterValue("extension", "eq") ?? ""),
  set: (value: string) => search.setFilter("extension", "eq", value.trim().replace(/^\.+/u, "").toLowerCase()),
});
const statusFilter = computed({
  get: () => {
    const value = search.filterValue("status", "eq");
    return typeof value === "string" ? value : null;
  },
  set: (value: string | null) => search.setFilter("status", "eq", value),
});
const minimumSize = numberFilter("gte");
const maximumSize = numberFilter("lte");

const statusOptions = computed(() => [
  "active", "indexed", "truncated", "unsupported", "failed",
  "passwordProtected", "noTextLayer", "resourceLimited", "cancelled", "deleted",
].map((value) => ({ label: t(`workspaceSearch.status.${value}`), value })));

const sortOptions = computed(() => ["score", "revisionTime", "title", "sizeBytes"]
  .map(value => ({ label: t(`workspaceSearch.sort.${value}`), value })));
const selectedSort = computed({
  get: () => search.sorts[0]?.field ?? "score",
  set: (field: SearchSort["field"]) => {
    search.sorts = [{ field, direction: field === "title" ? "asc" : "desc" }];
  },
});

function dateInput(operator: "after" | "before"): string {
  const value = search.filterValue("revisionTime", operator);
  return typeof value === "string" ? value.slice(0, 16) : "";
}

function updateDate(operator: "after" | "before", event: Event): void {
  if (!(event.target instanceof HTMLInputElement)) return;
  search.setFilter("revisionTime", operator, utcFilterInstant(event.target.value));
}

const building = computed(() => search.status.state === "building");
const progress = computed(() => {
  if (!search.status.total) return null;
  return Math.min(100, Math.round(search.status.processed * 100 / search.status.total));
});

const publicCode = computed(() => {
  const code = search.errorCode;
  return code && /^workspace_search\.[a-z0-9_]+$/.test(code) ? code : null;
});
const error = computed(() => {
  const code = search.errorCode;
  if (!code) return null;
  switch (code) {
    case "workspace_search.cursor_stale":
      return t("workspaceSearch.error.cursor");
    case "workspace_search.hit_missing":
      return t("workspaceSearch.error.missing");
    case "workspace_search.target_mismatch":
      return t("workspaceSearch.open.invalid");
    case "workspace_search.cancelled":
      return t("workspaceSearch.error.cancelled");
    case "workspace_search.restore_rebuild_required":
    case "workspace_search.corrupt":
      return t("workspaceSearch.error.rebuild");
    case "workspace_search.busy":
      return t("workspaceSearch.error.busy");
    case "workspace_search.disk_full":
      return t("workspaceSearch.error.storage");
    default:
      return t("workspaceSearch.error");
  }
});

function focusResult(index: number): void {
  if (index < 0) searchInput.value?.focus();
  else results.value?.children[index]?.querySelector("button")?.focus();
}

function moveFocus(event: KeyboardEvent, index: number): void {
  if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  if (event.key === "ArrowDown" && index + 1 < search.hits.length) {
    event.preventDefault();
    focusResult(index + 1);
  } else if (event.key === "ArrowUp" && index >= 0) {
    event.preventDefault();
    focusResult(index - 1);
  }
}

async function loadMore(): Promise<void> {
  const firstNew = search.hits.length;
  const focused = document.activeElement;
  await search.search({ append: true });
  await nextTick();
  if (document.activeElement === focused || document.activeElement === document.body) {
    focusResult(firstNew);
  }
}

onMounted(() => void search.refreshStatus());
</script>

<template>
  <main class="search-workspace" data-testid="workspace-search-view">
    <div class="search-content">
      <header class="search-header">
        <div>
          <h1>{{ t("workspaceSearch.title") }}</h1>
          <p>{{ t("workspaceSearch.description") }}</p>
        </div>
        <div
          class="index-state"
          :data-state="search.status.state"
          :data-generation="search.status.generation"
        >
          <span class="index-label" role="status" :title="t('workspaceSearch.generation', { generation: search.status.generation })">
            {{ t(`workspaceSearch.state.${search.status.state}`) }}
            <template v-if="building && progress !== null">{{ progress }}%</template>
          </span>
          <NButton
            size="small"
            quaternary
            :key="building ? 'cancel' : 'rebuild'"
            :data-testid="building ? 'workspace-search-cancel' : 'workspace-search-rebuild'"
            :loading="search.cancelling"
            @click="building ? search.cancelRebuild() : search.rebuild()"
          >
            <template #icon><NIcon><X v-if="building" /><RefreshCw v-else /></NIcon></template>
            {{ t(building ? "workspaceSearch.cancel" : "workspaceSearch.rebuild") }}
          </NButton>
        </div>
      </header>
      <NProgress v-if="building && progress !== null" type="line" :percentage="progress" :show-indicator="false" processing />

      <form class="search-console" role="search" :aria-label="t('workspaceSearch.form')" @submit.prevent="search.search()">
        <div class="search-line">
          <NInput
            ref="searchInput"
            v-model:value="search.query"
            size="large"
            clearable
            autofocus
            :input-props="{ 'aria-label': t('workspaceSearch.title') }"
            :placeholder="t('workspaceSearch.placeholder')"
            data-testid="workspace-search-input"
            @keydown="moveFocus($event, -1)"
          >
            <template #prefix><NIcon :size="18"><Search /></NIcon></template>
          </NInput>
          <NButton
            attr-type="submit"
            type="primary"
            size="large"
            :disabled="!search.canSearch"
            :loading="search.searching && !search.completed"
            data-testid="workspace-search-submit"
          >
            {{ t("workspaceSearch.submit") }}
          </NButton>
        </div>

        <div class="search-controls">
          <NSelect
            v-model:value="selectedKind"
            class="kind-select"
            data-testid="workspace-search-kind"
            :options="kindOptions"
            :aria-label="t('workspaceSearch.kind.label')"
          />
          <NSelect
            v-model:value="selectedSort"
            class="sort-select"
            data-testid="workspace-search-sort"
            :options="sortOptions"
            :aria-label="t('workspaceSearch.sort.label')"
          />
          <div class="scope-options" role="radiogroup" :aria-label="t('workspaceSearch.scope.label')">
            <label v-for="scope in (['current', 'history'] as const)" :key="scope" class="scope-toggle">
              <input
                v-model="search.scope"
                type="radio"
                name="workspace-search-scope"
                :data-testid="`workspace-search-scope-${scope}`"
                :value="scope"
              />
              {{ t(`workspaceSearch.scope.${scope}`) }}
            </label>
          </div>
        </div>

        <div class="filter-bar">
          <details class="advanced-filters" data-testid="workspace-search-filters">
            <summary>
              <ListFilter :size="15" aria-hidden="true" />
              {{ t("workspaceSearch.filters.title") }}
              <span v-if="search.filters.length" class="filter-count">{{ search.filters.length }}</span>
              <ChevronDown class="disclosure" :size="14" aria-hidden="true" />
            </summary>
            <div class="filter-mode">
              <span>{{ t("workspaceSearch.logic") }}</span>
              <div role="group" class="segmented" :aria-label="t('workspaceSearch.logic')">
                <button
                  v-for="value in (['and', 'or'] as const)"
                  :key="value"
                  type="button"
                  :aria-pressed="search.logic === value"
                  @click="search.logic = value"
                >
                  {{ t(`workspaceSearch.logic.${value}`) }}
                </button>
              </div>
            </div>
            <div class="filter-grid">
              <label>
                <span>{{ t("workspaceSearch.filters.table") }}</span>
                <NInput v-model:value="tableFilter" data-testid="workspace-search-filter-table" placeholder="orders" clearable />
              </label>
              <label>
                <span>{{ t("workspaceSearch.filters.field") }}</span>
                <NInput v-model:value="fieldFilter" data-testid="workspace-search-filter-field" placeholder="invoice" clearable />
              </label>
              <label>
                <span>{{ t("workspaceSearch.filters.mime") }}</span>
                <NInput v-model:value="mimeFilter" data-testid="workspace-search-filter-mime" placeholder="application/pdf" clearable />
              </label>
              <label>
                <span>{{ t("workspaceSearch.filters.extension") }}</span>
                <NInput v-model:value="extensionFilter" data-testid="workspace-search-filter-extension" placeholder="pdf" clearable />
              </label>
              <label>
                <span>{{ t("workspaceSearch.filters.minimumSize") }}</span>
                <NInputNumber v-model:value="minimumSize" data-testid="workspace-search-filter-minimum-size" :min="0" :max="Number.MAX_SAFE_INTEGER" :precision="0" placeholder="0" clearable />
              </label>
              <label>
                <span>{{ t("workspaceSearch.filters.maximumSize") }}</span>
                <NInputNumber v-model:value="maximumSize" data-testid="workspace-search-filter-maximum-size" :min="0" :max="Number.MAX_SAFE_INTEGER" :precision="0" :placeholder="t('workspaceSearch.filters.noLimit')" clearable />
              </label>
              <label v-for="bound in (['after', 'before'] as const)" :key="bound">
                <span>{{ t(`workspaceSearch.filters.${bound}`) }}</span>
                <input
                  class="native-input"
                  type="datetime-local"
                  :data-testid="`workspace-search-filter-${bound}`"
                  :value="dateInput(bound)"
                  @input="updateDate(bound, $event)"
                />
              </label>
              <label>
                <span>{{ t("workspaceSearch.filters.status") }}</span>
                <NSelect
                  v-model:value="statusFilter"
                  data-testid="workspace-search-filter-status"
                  clearable
                  :placeholder="t('workspaceSearch.filters.anyStatus')"
                  :options="statusOptions"
                />
              </label>
            </div>
          </details>
          <button
            v-if="search.filters.length || search.logic === 'or'"
            class="clear-filters"
            type="button"
            data-testid="workspace-search-clear-filters"
            @click="search.clearFilters()"
          >
            <X :size="14" aria-hidden="true" />{{ t("workspaceSearch.filters.clear") }}
          </button>
        </div>
        <p v-if="search.invalidRange" class="invalid-range" role="alert">
          {{ t(`workspaceSearch.filters.invalid.${search.invalidRange}`) }}
        </p>
      </form>

      <div v-if="error || search.pageExpired" class="search-error" :role="error ? 'alert' : 'status'">
        <CircleAlert :size="16" aria-hidden="true" />
        <div>
          {{ error || t("workspaceSearch.error.cursor") }}
          <small v-if="publicCode">{{ publicCode }}</small>
        </div>
        <NButton
          v-if="(search.requestFailure || search.pageExpired) && search.canSearch && !search.status.errorCode"
          size="small"
          data-testid="workspace-search-retry"
          @click="search.search()"
        >
          {{ t("workspaceSearch.retry") }}
        </NButton>
      </div>

      <section v-if="search.hits.length" class="result-section" :aria-busy="search.searching">
        <div class="result-heading">
          <div role="status"><h2>{{ t("workspaceSearch.results", { count: search.hits.length }) }}</h2></div>
          <span>{{ t("workspaceSearch.resultHint") }}</span>
        </div>
        <ol ref="results" class="result-list">
          <li v-for="(hit, index) in search.hits" :key="hit.hitId" @keydown="moveFocus($event, index)">
            <WorkspaceSearchResult
              :hit="hit"
              :resolving="search.resolvingHitId === hit.hitId"
              :history="search.scope === 'history'"
              :time-format="timeFormat"
              :table-name="hit.openTarget.tableId ? workspace.displayNames[hit.openTarget.tableId] : undefined"
              @open="emit('open', $event)"
            />
          </li>
        </ol>
        <NButton
          v-if="search.nextCursor"
          block
          secondary
          :loading="search.searching"
          data-testid="workspace-search-more"
          @click="loadMore"
        >
          {{ t("workspaceSearch.more") }}
        </NButton>
      </section>
      <section v-else-if="!error && !search.invalidRange" class="empty-state" :class="{ 'empty-state--initial': !search.completed }" role="status">
        <template v-if="search.searching">
          <Search :size="28" aria-hidden="true" />
          <strong>{{ t("workspaceSearch.searching") }}</strong>
        </template>
        <template v-else-if="search.completed && building">
          <FileSearch :size="28" aria-hidden="true" />
          <strong>{{ t("workspaceSearch.state.building") }}</strong>
          <span>{{ t("workspaceSearch.indexPending") }}</span>
        </template>
        <template v-else-if="search.completed">
          <Search :size="28" aria-hidden="true" />
          <strong>{{ t("workspaceSearch.empty.title") }}</strong>
          <span>{{ t("workspaceSearch.empty.description") }}</span>
        </template>
        <template v-else>
          <FileSearch :size="28" aria-hidden="true" />
          <strong>{{ t(search.query.trim() ? "workspaceSearch.draft" : "workspaceSearch.initial.title") }}</strong>
          <span>{{ t(search.scope === "history" ? "workspaceSearch.historyHint" : "workspaceSearch.initial.description") }}</span>
        </template>
      </section>
    </div>
  </main>
</template>

<style scoped>
.search-workspace {
  container: search / inline-size;
  height: 100%;
  overflow: auto;
  padding: 24px clamp(16px, 4vw, 48px);
  color: var(--vt-fg);
  background: var(--vt-bg-subtle);
}
.search-content { max-width: 1040px; margin: 0 auto; }
.search-header, .index-state, .search-controls, .scope-options, .scope-toggle,
.filter-mode, .result-heading, .index-label, summary, .clear-filters {
  display: flex;
  align-items: center;
  gap: 10px;
}
.search-header, .result-heading { justify-content: space-between; flex-wrap: wrap; }
.search-header { margin-bottom: 16px; }
h1, h2, p { margin: 0; }
h1 { font-size: var(--vt-font-heading); font-weight: 600; }
.search-header p { margin-top: 3px; font-size: var(--vt-font-caption); color: var(--vt-fg-secondary); }
.index-state { flex-wrap: wrap; font-size: var(--vt-font-caption); color: var(--vt-fg-secondary); }
.index-label { gap: 7px; font-variant-numeric: tabular-nums; }
.index-label::before {
  content: "";
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--vt-fg-muted);
}
[data-state="ready"] .index-label::before { background: var(--vt-color-success); }
[data-state="building"] .index-label::before { background: var(--vt-color-primary-500); }
[data-state="failed"] .index-label::before, [data-state="degraded"] .index-label::before { background: var(--vt-color-warning); }
.search-console, .result-list {
  background: var(--vt-bg);
  border: 1px solid var(--vt-border);
  border-radius: var(--vt-radius-lg);
}
.search-console { padding: 16px 18px 12px; }
.search-line { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; }
.search-line .n-button { min-width: 90px; }
.search-controls, .filter-mode, .scope-options { flex-wrap: wrap; }
.search-controls { margin: 12px 0; }
.kind-select { width: 140px; }
.sort-select { width: 165px; }
.scope-options { gap: 14px; margin-inline-start: 6px; }
.scope-toggle { gap: 6px; cursor: pointer; }
.scope-toggle input { accent-color: var(--vt-color-primary-500); margin: 0; }
.filter-bar { position: relative; border-top: 1px solid var(--vt-border-subtle); padding-top: 10px; }
summary, .clear-filters { width: fit-content; gap: 6px; color: var(--vt-fg-secondary); cursor: pointer; font-size: var(--vt-font-caption); min-height: 24px; }
summary { list-style: none; font-weight: 500; }
summary:hover, .clear-filters:hover, details[open] summary { color: var(--vt-fg-accent); }
details[open] .disclosure { transform: rotate(180deg); }
.filter-count { min-width: 18px; padding: 0 4px; border-radius: var(--vt-radius-sm); text-align: center; color: var(--vt-fg-accent); background: var(--vt-color-primary-50); }
.clear-filters { position: absolute; top: 10px; right: 0; border: 0; padding: 0; background: transparent; }
.filter-mode { margin-top: 10px; color: var(--vt-fg-secondary); font-size: var(--vt-font-caption); }
.segmented { display: flex; padding: 3px; background: var(--vt-bg-sunken); border-radius: var(--vt-radius-md); }
.segmented button {
  padding: 4px 10px;
  color: var(--vt-fg-secondary);
  background: transparent;
  border: 0;
  border-radius: var(--vt-radius-sm);
  cursor: pointer;
}
.segmented button[aria-pressed="true"] { color: var(--vt-fg-accent); background: var(--vt-bg); box-shadow: var(--vt-shadow-1); }
.filter-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin: 12px 0 4px; }
.filter-grid label { display: grid; min-width: 0; gap: 5px; color: var(--vt-fg-secondary); font-size: var(--vt-font-caption); }
.native-input { min-width: 0; min-height: 34px; padding: 0 10px; border: 1px solid var(--vt-border-strong); border-radius: var(--vt-radius-md); color: var(--vt-fg); background: var(--vt-bg); font: inherit; }
.invalid-range { margin-top: 10px; color: var(--vt-color-danger); }
.search-error { display: flex; gap: 10px; align-items: center; padding: 12px 14px; margin-top: 16px; border-radius: var(--vt-radius-md); color: var(--vt-color-warning); background: var(--vt-color-warning-50); }
.search-error div { flex: 1; overflow-wrap: anywhere; }
.search-error small { display: block; font-size: var(--vt-font-caption); }
.result-section { margin-top: 20px; }
.result-heading { margin: 0 2px 10px; font-size: var(--vt-font-caption); color: var(--vt-fg-secondary); }
h2 { font-size: var(--vt-font-body); color: var(--vt-fg); font-weight: 600; }
.result-list { margin: 0 0 12px; padding: 0; list-style: none; overflow: clip; }
.result-list li + li { border-top: 1px solid var(--vt-border-subtle); }
.empty-state { display: grid; justify-items: center; text-align: center; gap: 6px; max-width: 460px; margin: clamp(40px, 9vh, 90px) auto; color: var(--vt-fg-secondary); }
.empty-state svg { margin-bottom: 6px; color: var(--vt-fg-muted); }
.empty-state strong { font-size: var(--vt-font-label); font-weight: 600; color: var(--vt-fg); }
@container search (max-width: 760px) {
  .filter-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .scope-options { flex-basis: 100%; margin-inline-start: 0; }
  .result-heading span { display: none; }
}
@container search (max-width: 520px) {
  .search-console { padding: 12px; }
  .search-line .n-button { min-width: 0; }
  .filter-grid { grid-template-columns: minmax(0, 1fr); }
  .kind-select, .sort-select { flex: 1 1 120px; min-width: 0; }
}
@container search (max-width: 340px) {
  .clear-filters { position: static; margin-top: 6px; }
}
</style>
