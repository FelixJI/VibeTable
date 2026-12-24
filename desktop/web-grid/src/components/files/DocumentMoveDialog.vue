<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";
import { NButton, NModal } from "naive-ui";
import { ArrowRight, Folder, TriangleAlert } from "@lucide/vue";
import type { MovePlan } from "@/composables/useFileTransfers";
import { t } from "@/i18n";
import { requestWorkspaceV2UiAction } from "@/services/workspaceV2UiPort";
import { basenameOf, suffixOf, targetPath, validWindowsName } from "./fileNames";

const props = defineProps<{
  plan: MovePlan;
  busy: boolean;
  blocked: boolean;
  error: string;
  recheck: number;
}>();
const emit = defineEmits<{
  cancel: [];
  edit: [];
  confirm: [plan: MovePlan, names: readonly string[]];
}>();

// The component is mounted for one cut and one destination only. Keep drafts
// independent of list pagination, sorting and expiring entry handles.
const sources = props.plan.entries.map(entry => {
  const name = basenameOf(entry.expectedPath);
  const suffix = suffixOf(name);
  return { entry, name, suffix };
});
const drafts = ref(sources.map(({ name, suffix }) => name.slice(0, name.length - suffix.length)));
const folder = props.plan.folder;
const rows = computed(() => sources.map(({ entry, name, suffix }, index) => {
  const stem = drafts.value[index]!;
  const next = stem + suffix;
  const changed = next !== name;
  const invalid = !changed ? "" : !stem.trim() ? t("files.rename.empty")
    : !validWindowsName(next) ? t("files.rename.invalid")
    : suffixOf(next) !== suffix ? t("files.rename.noNewExtension")
    : name.toLowerCase() === next.toLowerCase() ? t("files.rename.caseOnly") : "";
  const stays = entry.expectedPath === targetPath(folder, next);
  return { entry, next, suffix, changed, invalid, stays };
}));

const refresh = ref(0);
const failure = ref("");
const conflicts = shallowRef<ReadonlyMap<string, string> | null>(null);
const fields = ref<HTMLElement | null>(null);
const loading = computed(() => !failure.value && !conflicts.value && !rows.value.some(row => row.invalid));
const problemCount = computed(() => rows.value.filter(({ entry, invalid }) =>
  invalid || conflicts.value?.has(entry.documentId)).length);
const moveCount = computed(() => rows.value.filter(row => !row.stays).length);
const canConfirm = computed(() => !props.busy && !props.blocked && !!conflicts.value
  && !problemCount.value && moveCount.value > 0);

watch([rows, refresh], () => emit("edit"));
watch([rows, refresh, () => props.recheck], ([items], previous, onCleanup) => {
  conflicts.value = null;
  failure.value = "";
  if (items.some(item => item.invalid)) return;
  let active = true;
  async function check(): Promise<void> {
    try {
      const { targets } = await requestWorkspaceV2UiAction({
        method: "fileHistory.previewMoves",
        params: { folder, entries: items.map(({ entry, changed, next }) =>
          changed ? { ...entry, targetName: next } : entry) },
      });
      if (!active) return;
      const pending = new Map(items.map(item => [item.entry.documentId, item.next]));
      const notes = new Map<string, string>();
      for (const target of targets) {
        const next = pending.get(target.documentId);
        if (!next) throw Error("unexpected move target");
        pending.delete(target.documentId);
        const reasons = [];
        if (target.duplicate) reasons.push(t("files.move.duplicate"));
        if (target.occupied) reasons.push(t("files.move.occupied") + " · " + targetPath(folder, next));
        if (reasons.length) notes.set(target.documentId, reasons.join(" · "));
      }
      if (pending.size || targets.length !== items.length) throw Error("incomplete move preview");
      conflicts.value = notes;
    } catch (error) {
      if (!active) return;
      const code = error instanceof Error && "code" in error ? error.code : "";
      failure.value = ["filehistory.document_not_found", "filehistory.path_stale", "filehistory.revision_conflict"]
        .includes(String(code)) ? t("files.folder.sourceChanged") : t("files.move.unavailable");
    }
  }
  // Clear the previous approval synchronously, debounce only the I/O.
  const timer = previous[0] && previous[0] !== items ? window.setTimeout(check, 180) : null;
  if (timer === null) void check();
  onCleanup(() => {
    active = false;
    if (timer !== null) window.clearTimeout(timer);
  });
}, { immediate: true, flush: "sync" });

// Paste can open the modal before the clipboard operation releases the
// inputs. Focus the first editable stem once, never a hidden focus sentinel.
let focused = false;
watch([fields, () => props.busy], ([root, busy]) => {
  if (!root || busy || focused) return;
  const input = root.querySelector("input");
  if (!input) return;
  focused = true;
  input.focus();
  input.select();
}, { flush: "post" });

function focusProblem(): void {
  const input = fields.value?.querySelector<HTMLInputElement>('input[aria-invalid="true"]');
  input?.focus();
  input?.select();
}

function confirm(): void {
  if (canConfirm.value) emit("confirm", props.plan, rows.value.map(row => row.next));
}
</script>

<template>
  <NModal :show="true" :auto-focus="false" preset="card" style="width: min(760px, calc(100vw - 32px))"
    :title="t('files.move.title', { count: rows.length })" :closable="!busy"
    :mask-closable="false" :close-on-esc="!busy" @update:show="value => { if (!value && !busy) emit('cancel'); }">
    <div class="move-review" data-testid="file-move-dialog">
      <div class="move-destination">
        <Folder :size="16" aria-hidden="true" />
        <span>{{ t("files.folder.destination") }}</span>
        <strong>{{ folder || t("files.folder.root") }}</strong>
      </div>
      <div class="move-summary" aria-live="polite">
        <span v-if="failure" class="issue" role="alert">{{ failure }}</span>
        <span v-else-if="loading">{{ t("files.move.checking") }}</span>
        <template v-else-if="problemCount">
          <TriangleAlert :size="15" class="issue" aria-hidden="true" />
          <strong class="issue">{{ t("files.move.problems", { count: problemCount }) }}</strong>
          <NButton text size="tiny" type="primary" @click="focusProblem">{{ t("files.move.find") }}</NButton>
        </template>
        <span v-else>{{ t("files.move.ready", { count: moveCount }) }}</span>
        <NButton text size="small" class="move-refresh" :disabled="busy || loading || rows.some(row => row.invalid)"
          @click="refresh++">{{ t("files.move.refresh") }}</NButton>
      </div>
      <div ref="fields" class="move-rows">
        <div class="move-row move-heading">
          <span>{{ t("files.move.from") }}</span><span />
          <span>{{ t("files.move.to") }}</span>
        </div>
        <div v-for="(row, index) in rows" :key="row.entry.documentId" class="move-row"
          :data-document-id="row.entry.documentId">
          <span class="move-path">{{ row.entry.expectedPath }}</span>
          <ArrowRight :size="14" aria-hidden="true" />
          <div class="move-editor">
            <label class="move-input">
              <input v-model="drafts[index]" :disabled="busy" :aria-label="t('files.move.input', { path: row.entry.expectedPath })"
                :aria-invalid="!!(row.invalid || conflicts?.has(row.entry.documentId))"
                :aria-describedby="'move-note-' + index" spellcheck="false" autocomplete="off" />
              <span v-if="row.suffix" class="move-suffix">{{ row.suffix }}</span>
            </label>
            <span :id="'move-note-' + index" class="move-note"
              :class="{ issue: row.invalid || conflicts?.has(row.entry.documentId) }">
              {{ row.invalid || conflicts?.get(row.entry.documentId) || (row.stays ? t("files.move.stays") : "") }}
            </span>
          </div>
        </div>
      </div>
      <div v-if="error" role="alert" class="issue">{{ error }}</div>
    </div>
    <template #footer>
      <div class="move-actions">
        <span>{{ t("files.move.hint") }}</span>
        <NButton data-testid="file-move-cancel" :disabled="busy" @click="emit('cancel')">{{ t("common.cancel") }}</NButton>
        <NButton type="primary" data-testid="file-move-submit" :disabled="!canConfirm" :loading="busy"
          @click="confirm">{{ t("files.move.confirm", { count: moveCount }) }}</NButton>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
.move-review { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.move-destination, .move-summary, .move-actions { display: flex; align-items: center; gap: 8px; }
.move-destination { padding: 10px 12px; background: var(--vt-bg-subtle); border-radius: var(--vt-radius-md); }
.move-destination > :not(strong), .move-refresh { flex: none; }
.move-destination strong { overflow-wrap: anywhere; max-height: 12vh; overflow: auto; }
.move-summary { min-height: 24px; flex-wrap: wrap; }
.move-refresh { margin-left: auto; }
.move-rows { max-height: min(420px, 45vh); overflow: auto; border: 1px solid var(--vt-border); border-radius: var(--vt-radius-md); }
.move-row { display: grid; grid-template-columns: minmax(0, 1fr) 16px minmax(0, 1fr); align-items: center; gap: 12px; padding: 10px 12px; }
.move-row + .move-row { border-top: 1px solid var(--vt-border); }
.move-heading { position: sticky; top: 0; background: var(--vt-bg-subtle); z-index: 1; }
.move-heading, .move-actions > span, .move-note { font-size: var(--vt-font-caption); color: var(--vt-fg-secondary); }
.move-path, .move-note, .move-suffix { overflow-wrap: anywhere; }
.move-input { display: flex; align-items: stretch; border: 1px solid var(--vt-border); border-radius: var(--vt-radius-md); overflow: hidden; }
.move-input:has([aria-invalid=true]) { border-color: var(--vt-color-danger-600); }
.move-input:focus-within { outline: 2px solid var(--vt-accent, #316cca); outline-offset: 1px; }
.move-input input { min-width: 0; flex: 1; padding: 6px 9px; font: inherit; background: var(--vt-bg); color: inherit; border: 0; outline: none; }
.move-suffix { display: flex; align-items: center; padding: 0 8px; background: var(--vt-bg-sunken); max-width: 44%; }
.move-editor { scroll-margin-top: 48px; }
.move-note:not(:empty) { display: block; margin-top: 4px; }
.issue { color: var(--vt-color-danger-600); }
.move-actions { flex-wrap: wrap; justify-content: flex-end; }
.move-actions > span { margin-right: auto; flex: 1 1 240px; }
@media (max-width: 620px) {
  .move-row { grid-template-columns: minmax(0, 1fr); gap: 5px; }
  .move-row > svg, .move-heading { display: none; }
}
</style>
