<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { NButton, NModal, NSelect } from "naive-ui";
import type { RecordDocumentSummary } from "@/contracts";
import type { ApplyDocumentMatchesRequest, DocumentMatchItem, DocumentMatchPreview } from "@/contracts/documentMatches";
import { useContentModelService } from "@/content/contentModelService";
import {
  confirmedMatches, matchFailure, matchFields, maxMatchBatch, maxMatchRecords, validMatchPreview,
} from "@/content/documentMatches";
import type { RecordFileSource } from "@/content/recordFileSource";
import type { FilterLookup } from "@/content/recordFilterLabel";
import { t } from "@/i18n";
import { revisionNumber } from "@/i18n/formatRevision";
import { useHostBridge } from "@/services/bridgeContext";
import RecordFilterLabel from "./RecordFilterLabel.vue";

const props = defineProps<{
  source: RecordFileSource;
  summary: RecordDocumentSummary | null;
  fieldIds: readonly string[];
  readOnly: boolean;
  lookup?: FilterLookup;
}>();
const emit = defineEmits<{ close: []; refresh: []; settled: [] }>();
const bridge = useHostBridge();
const service = useContentModelService();
const fields = shallowRef<ReturnType<typeof matchFields>>([]);
const fieldId = ref<string | null>(null);
const preview = shallowRef<DocumentMatchPreview | null>(null);
const loading = ref(false);
const saving = ref(false);
const reviewing = ref(false);
const applied = ref(0);
const problem = ref<ReturnType<typeof matchFailure> | null>(null);
const roles = ["reference", "source", "supporting", "output"] as const;
const role = ref<ApplyDocumentMatchesRequest["role"]>("source");
const roleOptions = computed(() => roles.map(value => ({ value, label: t(`recordLinks.role.${value}`) })));
const mode = ref<ApplyDocumentMatchesRequest["versionMode"]>("follow");
const modeOptions = computed(() => [
  { value: "follow", label: t("recordLinks.follow") },
  { value: "pinned", label: t("recordLinks.pin") },
]);
const body = ref<HTMLElement | null>(null);
const list = ref<HTMLElement | null>(null);
let selectionPage = 0;
const selected = ref(new Set<string>());
const page = ref(0);
const pageSize = 50;
const categories = ["all", "ready", "attention", "linked"] as const;
const category = ref<typeof categories[number]>("all");
const groups = computed(() => {
  const all = preview.value?.items ?? [];
  const ready = all.filter(item => item.state === "ready");
  const attention = all.filter(item => item.state !== "ready" && item.state !== "linked");
  const linked = all.filter(item => item.state === "linked");
  return { all: [...ready, ...attention, ...linked], ready, attention, linked };
});
const picks = computed(() => groups.value.ready.filter(item => selected.value.has(item.recordId)));
const unsupported = computed(() => mode.value === "pinned" && picks.value.some(item => !item.document?.pinnable));
const shown = computed(() => reviewing.value ? picks.value : groups.value[category.value]);
const rows = computed(() => shown.value.slice(page.value * pageSize, (page.value + 1) * pageSize));
const range = computed(() => t("files.results.range", {
  start: page.value * pageSize + 1, end: page.value * pageSize + rows.value.length, total: shown.value.length,
}));
const available = computed(() => rows.value.filter(item => item.state === "ready"));
const fullPage = computed(() => available.value.length > 0 && available.value.every(item => selected.value.has(item.recordId)));
const canAddPage = computed(() => picks.value.length + available.value.filter(item => !selected.value.has(item.recordId)).length <= maxMatchBatch);
let generation = 0;
let closed = false;

function close(): void {
  if (saving.value) return;
  closed = true;
  emit("close");
}

function invalidate(): void {
  generation++;
  preview.value = null;
  selected.value.clear();
  loading.value = false;
  reviewing.value = false;
  problem.value = "stale";
}

watch([() => props.source, () => props.summary, () => JSON.stringify(props.fieldIds)], () => {
  // A batch can deliver its own change event before the durable response.
  if (!saving.value && !applied.value && !problem.value) invalidate();
}, { flush: "sync" });

onBeforeUnmount(() => { closed = true; });
onMounted(async () => {
  void focusBody();
  if (!props.summary) return invalidate();
  if (props.summary.matchedRecords > maxMatchRecords) { problem.value = "limit"; return; }
  if (!props.fieldIds.length) { problem.value = "noField"; return; }
  const current = ++generation;
  const tableId = props.source.scope.tableId;
  loading.value = true;
  try {
    const schema = await bridge.request("schema.getTable", { tableId });
    if (closed || generation !== current) return;
    fields.value = matchFields(schema, tableId, props.fieldIds);
    if (!fields.value.length) problem.value = "noField";
    else if (fields.value.length === 1) await chooseField(fields.value[0]!.value);
  } catch (error) {
    if (!closed && generation === current) problem.value = matchFailure(error, false);
  } finally {
    if (generation === current) loading.value = false;
  }
});

async function chooseField(id: string): Promise<void> {
  const summary = props.summary;
  if (closed || saving.value || reviewing.value || !summary || problem.value
    || !fields.value.some(field => field.value === id)) return;
  const current = ++generation;
  fieldId.value = id;
  page.value = 0;
  category.value = "all";
  selected.value.clear();
  preview.value = null;
  loading.value = true;
  try {
    const request = { recordScope: props.source.scope, fieldId: id, recordVersion: summary.version };
    const result = await service.previewMatches(request);
    if (closed || generation !== current) return;
    if (!validMatchPreview(result, request, summary)) return invalidate();
    preview.value = result;
  } catch (error) {
    if (!closed && generation === current) problem.value = matchFailure(error, false);
  } finally {
    if (generation === current) loading.value = false;
  }
}

function keyLabel(key: string): string {
  return key.trim() ? JSON.stringify(key) : t("fileMatch.blankKey");
}

function toggle(item: DocumentMatchItem): void {
  if (item.state !== "ready" || reviewing.value) return;
  if (!selected.value.delete(item.recordId) && selected.value.size < maxMatchBatch) selected.value.add(item.recordId);
}

function togglePage(): void {
  const remove = fullPage.value;
  if (!remove && !canAddPage.value) return;
  for (const item of available.value) {
    if (remove) selected.value.delete(item.recordId);
    else selected.value.add(item.recordId);
  }
}

async function focusBody(): Promise<void> {
  await nextTick();
  if (closed || !body.value) return;
  body.value.scrollTop = 0;
  body.value.focus({ preventScroll: true });
}

async function changePage(index: number): Promise<void> {
  if (saving.value || index < 0 || index * pageSize >= shown.value.length) return;
  page.value = index;
  await nextTick();
  if (!closed) list.value?.focus();
}

function review(value: boolean): void {
  if (saving.value || (value && (!picks.value.length || unsupported.value))) return;
  if (value) selectionPage = page.value;
  reviewing.value = value;
  page.value = value ? 0 : selectionPage;
  void focusBody();
}

async function confirm(): Promise<void> {
  const batch = preview.value;
  if (closed || props.readOnly || saving.value || !reviewing.value || !batch || !props.summary || problem.value
    || !picks.value.length || unsupported.value || applied.value) return;
  const items = picks.value.map(({ recordId, document }) => ({
    recordId, documentId: document!.documentId, revisionId: document!.revisionId,
  }));
  saving.value = true;
  try {
    const receipt = await service.applyMatches({
      preview: { recordScope: props.source.scope, fieldId: batch.fieldId, recordVersion: batch.recordVersion },
      items, versionMode: mode.value, role: role.value, fileVersion: batch.fileVersion,
    });
    if (closed) return;
    if (confirmedMatches(receipt, items.length)) applied.value = items.length;
    else problem.value = "unknown";
  } catch (error) {
    if (!closed) problem.value = matchFailure(error, true);
  } finally {
    saving.value = false;
    if (!closed) {
      preview.value = null;
      selected.value.clear();
      reviewing.value = false;
      if (applied.value || problem.value === "unknown" || problem.value === "previous") emit("settled");
      void focusBody();
    }
  }
}
</script>

<template>
  <NModal :show="true" :auto-focus="false" :closable="!saving" :close-on-esc="!saving" :mask-closable="!saving"
    preset="card" :title="t(reviewing ? 'fileMatch.reviewTitle' : 'fileMatch.title')" style="width: min(800px, 95vw)"
    @update:show="value => { if (!value) close(); }">
    <div ref="body" class="match" data-testid="document-match" tabindex="-1" role="group"
      :aria-label="t(reviewing ? 'fileMatch.reviewTitle' : 'fileMatch.title')" :aria-busy="loading || saving">
      <div class="context">
        <strong>{{ source.title }}</strong>
        <RecordFilterLabel :source="source" :lookup="lookup" :refreshing="false" />
      </div>
      <div v-if="applied" role="status" class="outcome" data-testid="match-done">
        <strong>{{ t("fileMatch.complete", { count: applied }) }}</strong>
        <span>{{ t("fileMatch.unchanged") }}</span>
      </div>
      <div v-else-if="problem" role="alert" data-testid="match-problem" class="outcome">
        <strong>{{ t(`fileMatch.${problem}`) }}</strong>
        <NButton v-if="problem !== 'limit' && problem !== 'noField' && problem !== 'readOnly'" size="small" data-testid="match-refresh"
          @click="emit('refresh')">{{ t("files.results.refresh") }}</NButton>
      </div>
      <template v-else>
        <div class="controls">
          <label class="field">{{ t("fileMatch.field") }}
            <NSelect data-testid="match-field" :value="fieldId" :options="fields" :disabled="reviewing || !fields.length"
              :placeholder="t('fileMatch.choose')" :aria-label="t('fileMatch.field')" @update:value="chooseField" />
          </label>
          <label>{{ t("recordLinks.role") }}
            <NSelect v-model:value="role" data-testid="match-role" :options="roleOptions" :disabled="reviewing || readOnly"
              :aria-label="t('recordLinks.role')" />
          </label>
          <label>{{ t("fileMatch.version") }}
            <NSelect v-model:value="mode" data-testid="match-mode" :options="modeOptions" :disabled="reviewing || readOnly"
              :aria-label="t('fileMatch.version')" />
          </label>
        </div>
        <div v-if="readOnly && !saving" role="status">{{ t("fileMatch.readOnly") }}</div>
        <div class="hint">{{ t(reviewing ? "fileMatch.unchanged" : "fileMatch.rule") }}</div>
        <span v-if="loading" role="status">{{ t("fileMatch.checking") }}</span>
        <template v-else-if="preview">
          <div v-if="!reviewing" class="scope" data-testid="match-scope">{{ t("fileMatch.scope", {
            count: preview.items.length, files: preview.activeDocuments,
          }) }}</div>
          <strong v-else role="status" data-testid="match-review-summary">{{ t("fileMatch.summary", {
            count: picks.length, role: t(`recordLinks.role.${role}`), version: t(`fileMatch.${mode}`),
          }) }}</strong>
          <div v-if="!reviewing" class="bar" role="group" :aria-label="t('fileMatch.categories')">
            <button v-for="name in categories" :key="name" type="button" class="choice"
              :data-testid="`match-${name}`" :aria-pressed="category === name" @click="category = name; page = 0">
              {{ t(`fileMatch.${name}`) }} <b>{{ groups[name].length }}</b>
            </button>
            <NButton v-if="available.length" size="small" text type="primary" data-testid="match-select-page"
              :disabled="readOnly || (!fullPage && !canAddPage)" @click="togglePage">
              {{ t(fullPage ? "fileMatch.clearPage" : "fileMatch.selectPage", { count: available.length }) }}
            </NButton>
          </div>
          <div ref="list" :key="`${category}-${reviewing}-${page}`" class="list" tabindex="0"
            role="group" :aria-label="rows.length ? range : t('fileMatch.empty')">
            <div v-for="item in rows" :key="item.recordId" class="match-row" data-testid="match-row"
              :data-state="item.state" :class="{ selected: selected.has(item.recordId) }">
              <label v-if="item.document" class="pair">
                <input v-if="!reviewing" type="checkbox" :checked="selected.has(item.recordId)"
                  :disabled="readOnly || (!selected.has(item.recordId) && selected.size >= maxMatchBatch)"
                  data-testid="match-select" @change="toggle(item)" />
                <span class="key"><b>{{ keyLabel(item.key) }}</b><small>{{ item.recordId }}</small></span>
                <span class="path">{{ item.document.relativePath }}</span>
                <span class="stamp">{{ revisionNumber(item.document) }}
                  <small v-if="!item.document.pinnable">{{ t("fileMatch.cannotPin") }}</small>
                </span>
              </label>
              <div v-else class="exception">
                <span class="key"><b>{{ keyLabel(item.key) }}</b><small>{{ item.recordId }}</small></span>
                <span>{{ t(`fileMatch.${item.state}`, { count: item.fileCount ?? 0 }) }}
                  <small v-for="path in item.examplePaths" :key="path">{{ path }}</small>
                </span>
              </div>
            </div>
            <span v-if="!rows.length" class="empty">{{ t("fileMatch.empty") }}</span>
          </div>
          <div v-if="shown.length > pageSize" class="pager">
            <span>{{ range }}</span>
            <NButton size="small" :disabled="!page || saving" data-testid="match-previous" @click="changePage(page - 1)">{{ t("files.results.previous") }}</NButton>
            <NButton size="small" :disabled="(page + 1) * pageSize >= shown.length || saving" data-testid="match-next"
              @click="changePage(page + 1)">{{ t("files.results.next") }}</NButton>
          </div>
          <div v-if="unsupported" role="alert">{{ t("fileMatch.unsupported") }}</div>
        </template>
      </template>
      <div class="actions">
        <span v-if="preview && !reviewing" role="status">{{ t("fileMatch.selected", { count: picks.length, max: maxMatchBatch }) }}</span>
        <NButton v-if="reviewing" :disabled="saving" data-testid="match-back" @click="review(false)">
          {{ t("fileMatch.change") }}
        </NButton>
        <NButton v-else data-testid="match-close" @click="close">{{ t(applied || problem ? "common.close" : "common.cancel") }}</NButton>
        <NButton v-if="reviewing" type="primary" :loading="saving" :disabled="saving || readOnly" data-testid="match-confirm" @click="confirm">
          {{ t("fileMatch.confirm", { count: picks.length }) }}
        </NButton>
        <NButton v-else-if="preview" type="primary" data-testid="match-review"
          :disabled="readOnly || !picks.length || unsupported" @click="review(true)">{{ t("fileMatch.review") }}</NButton>
      </div>
    </div>
  </NModal>
</template>

<style scoped>
.match { display: flex; flex-direction: column; gap: 12px; max-height: min(82dvh, 100dvh - 124px); overflow: auto; outline: none; }
.context, .bar, .pager, .actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.context strong { overflow-wrap: anywhere; }
.controls { display: grid; grid-template-columns: 1.25fr 1fr 1fr; gap: 12px; }
.controls label { display: grid; gap: 4px; min-width: 0; font-size: 13px; }
.hint, small, .pager { color: var(--vt-fg-muted); font-size: 12px; }
.outcome { display: grid; gap: 8px; justify-items: start; padding: 14px 0; }
.scope { font-weight: 500; }
.bar { gap: 5px; }
.choice { padding: 5px 9px; cursor: pointer; background: transparent; color: inherit; border: 1px solid var(--vt-border);
  border-radius: 5px; font: inherit; font-size: 13px; }
.choice[aria-pressed="true"] { border-color: var(--vt-fg-accent); color: var(--vt-fg-accent); background: var(--vt-color-primary-50); }
.bar .n-button { margin-left: auto; }
.list { min-height: 6rem; overflow: auto; border-block: 1px solid var(--vt-border); }
.list:focus-visible { outline: 2px solid var(--vt-focus-ring); outline-offset: -2px; }
.match-row + .match-row { border-top: 1px solid var(--vt-border); }
.pair, .exception { display: grid; align-items: center; gap: 10px; padding: 9px 12px; overflow-wrap: anywhere; }
.pair { grid-template-columns: 18px minmax(100px, 1fr) minmax(120px, 2fr) auto; }
.exception { grid-template-columns: minmax(100px, 1fr) minmax(120px, 2fr); padding-left: 40px; }
.pair:has(input:enabled) { cursor: pointer; }
.pair:has(input:enabled):hover, .selected { background: var(--vt-color-primary-50); }
.pair:focus-within { outline: 2px solid var(--vt-focus-ring); outline-offset: -2px; }
.pair input { width: 16px; height: 16px; margin: 0; accent-color: var(--vt-fg-accent); }
.pair .key { grid-column: 2; }
.key b, .path, small { white-space: pre-wrap; }
small { display: block; }
.stamp { color: var(--vt-fg-accent); font-weight: 600; }
.empty { display: block; text-align: center; padding: 21px; }
.pager, .actions { justify-content: flex-end; }
.pager > span, .actions > span { margin-right: auto; }
@media (max-width: 640px) {
  .match { gap: 7px; }
  .controls { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 10px; }
  .controls .field { grid-column: 1 / -1; grid-template-columns: auto minmax(0, 1fr); align-items: center; gap: 10px; }
  .hint, .scope, .actions > span { font-size: 12px; line-height: 1.45; }
  .choice { padding: 4px 7px; font-size: 12px; }
  .actions { gap: 6px; }
  .pair, .exception { grid-template-columns: 18px 1fr auto; gap: 4px 8px; padding: 8px; }
  .exception .key { grid-column: 2 / -1; }
  .exception > span + span, .path { grid-area: 2 / 2 / auto / -1; }
  .stamp { grid-area: 1 / 3; }
}
@media (max-height: 560px) {
  .match { gap: 7px; }
  .list { min-height: min(9rem, 36dvh); }
}
</style>
