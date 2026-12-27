<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NButton, NIcon } from "naive-ui";
import { FileQuestion } from "@lucide/vue";
import type { FileDocumentSummary, PendingFileChange, WorkspaceV2UiAction } from "@/contracts/workspaceV2Bridge";
import { requestWorkspaceV2UiAction } from "@/services/workspaceV2UiPort";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { t } from "@/i18n";
import { formatBytes } from "@/i18n/formatBytes";
import { formatRevisionTime } from "@/i18n/formatRevision";

type Apply = WorkspaceV2UiAction<"fileHistory.applyPendingChange">;
type Original = Pick<FileDocumentSummary, "documentId" | "relativePath" | "effectiveRevisionId"
  | "effectiveRevisionCreatedAt" | "formalVersion" | "revisionOrdinal" | "localSequence"> & { versionLabel?: string };
const props = defineProps<{ change: PendingFileChange; timeFormat: Intl.DateTimeFormat }>();
const emit = defineEmits<{ apply: [action: Apply] }>();
const store = useDocumentWorkspaceStore();
const protection = useWorkspaceProtectionStore();
const session = useWorkspaceSessionStore();
const pageSize = 20;
const ids = computed(() => props.change.candidateDocumentIds);
const pageCount = computed(() => Math.ceil(ids.value.length / pageSize));
const page = ref(0);
const multiple = computed(() => ids.value.length > 1);

// Only a genuinely unique, already visible original can be confirmed directly.
// Snapshot it once so a later list refresh never silently substitutes a new revision.
const recheck = ids.value.length === 1 && protection.pendingOriginalChecks.has(ids.value[0]!);
const visible = ids.value.length === 1 && !recheck
  ? store.entries.find(item => item.documentId === ids.value[0] && item.status === "active")
  : null;
const initial = visible?.effectiveRevisionId ? { ...visible, effectiveRevisionId: visible.effectiveRevisionId } : null;
const rows = shallowRef<readonly Original[]>(initial ? [initial] : []);
const selected = shallowRef<Original | null>(initial);
const pageIds = computed(() => ids.value.slice(page.value * pageSize, (page.value + 1) * pageSize));
const phase = ref<"idle" | "visible" | "loading" | "ready" | "checking" | "failed" | "changed">(
  recheck ? "changed" : initial ? "visible" : "idle",
);
const busy = computed(() => phase.value === "loading" || phase.value === "checking"
  || protection.busyOperation !== null || session.isTransitioning);
let generation = 0;

function clear(next: "changed" | "failed" | "loading"): void {
  generation++;
  selected.value = null;
  rows.value = [];
  phase.value = next;
}

function version(item: Original): string {
  if (item.versionLabel) return item.versionLabel;
  if (item.formalVersion != null) return `V${item.formalVersion}`;
  if (item.revisionOrdinal) return `r${item.revisionOrdinal}`;
  if (item.localSequence) return `p${item.localSequence}`;
  return formatRevisionTime(item.effectiveRevisionCreatedAt, props.timeFormat) ?? item.effectiveRevisionCreatedAt;
}

async function query(batch: readonly string[]): Promise<readonly Original[]> {
  const { documents, nextCursor } = await requestWorkspaceV2UiAction({
    method: "fileHistory.queryDocuments", purpose: "pendingCandidates",
    params: {
      logic: "and", filters: [{ field: "documentId", operator: "in", value: batch }],
      sort: [], limit: batch.length, cursor: null,
    },
  });
  const byId = new Map(documents.map(item => [item.documentId, item]));
  if (nextCursor !== null || new Set(batch).size !== batch.length ||
      byId.size !== documents.length || documents.some(item => !batch.includes(item.documentId))) {
    throw new Error("file_history.unexpected_candidates");
  }
  // Reply order is unrelated to the pending change's page boundaries.
  return batch.flatMap(id => {
    const item = byId.get(id);
    return item?.status === "active" && item.effectiveRevisionId ? [item] : [];
  });
}

async function load(index: number): Promise<void> {
  if (busy.value || index < 0 || index >= pageCount.value) return;
  clear("loading");
  page.value = index;
  const request = generation;
  const batch = pageIds.value;
  try {
    const found = await query(batch);
    if (request !== generation) return;
    if (!found.length) return clear("changed");
    rows.value = found;
    if (!multiple.value) selected.value = found[0]!;
    phase.value = "ready";
  } catch {
    if (request === generation) clear("failed");
  }
}

function choose(event: Event, item: Original): void {
  if (busy.value || !rows.value.includes(item)) return;
  const input = event.target;
  if (!(input instanceof HTMLInputElement) || !input.checked || input.value !== item.documentId) {
    return clear("failed");
  }
  selected.value = item;
}

async function apply(action: Apply["params"]["action"]): Promise<void> {
  if (busy.value || !protection.pendingFileChanges.includes(props.change)) return;
  const needsOriginal = action === "move" || action === "copy" || action === "delete";
  const item = needsOriginal ? selected.value : null;
  if (needsOriginal && (!item || !ids.value.includes(item.documentId))) return;
  if (item && phase.value !== "visible") {
    const request = ++generation;
    phase.value = "checking";
    try {
      const [current] = await query([item.documentId]);
      if (request !== generation) return;
      if (!current || current.relativePath !== item.relativePath ||
          current.effectiveRevisionId !== item.effectiveRevisionId) return clear("changed");
      phase.value = "ready";
      if (busy.value || selected.value !== item) return;
    } catch {
      if (request === generation) clear("failed");
      return;
    }
  }
  if (multiple.value) selected.value = null;
  emit("apply", {
    method: "fileHistory.applyPendingChange",
    params: {
      changeId: props.change.changeId, action, documentId: item?.documentId ?? null,
      expectedEffectiveRevisionId: item?.effectiveRevisionId ?? null,
    },
  });
}

watch(() => protection.pendingFileChanges, () => {
  page.value = 0;
  if (phase.value !== "idle") clear("changed");
}, { flush: "sync" });
watch(() => store.entries, entries => {
  const item = selected.value;
  if (!item) return;
  const current = entries.find(entry => entry.documentId === item.documentId);
  if ((!current && phase.value === "visible") || (current && (current.status !== "active" ||
      current.relativePath !== item.relativePath || current.effectiveRevisionId !== item.effectiveRevisionId))) {
    clear("changed");
  }
}, { flush: "sync" });
onBeforeUnmount(() => { generation++; });
</script>

<template>
  <article class="pending-change-card" :data-testid="`pending-change-${change.changeId}`">
    <span class="pending-change-icon" aria-hidden="true">
      <NIcon :size="18"><FileQuestion /></NIcon>
    </span>
    <div class="pending-change-copy">
      <strong><bdi>{{ change.relativePath }}</bdi></strong>
      <small>{{ change.missing
        ? t("files.pending.missing")
        : t("files.pending.observed", { size: formatBytes(change.observedSize) }) }}</small>
    </div>
    <div v-if="ids.length" class="originals" :data-testid="`pending-candidate-${change.changeId}`">
      <div class="original-tools">
        <NButton size="small" secondary :disabled="busy" :data-testid="`pending-load-${change.changeId}`"
          @click="load(page)">
          {{ phase === "idle" ? t("files.pending.show", { count: ids.length }) : t("files.pending.reload") }}
        </NButton>
        <span v-if="phase === 'loading' || phase === 'checking'" role="status">{{ t("files.pending.checking") }}</span>
        <span v-else-if="phase === 'failed'" role="alert">{{ t("files.pending.failed") }}</span>
        <span v-else-if="phase === 'changed'" role="alert">{{ t("files.pending.changed") }}</span>
        <small v-else-if="multiple && !selected">{{ t("files.pending.choose") }}</small>
        <template v-if="pageCount > 1 && phase !== 'idle'">
          <NButton size="tiny" :disabled="busy || !page" :data-testid="`pending-prev-${change.changeId}`"
            @click="load(page - 1)">{{ t("recordLinks.previous") }}</NButton>
          <small>{{ t("files.pending.page", { page: page + 1, total: pageCount }) }}</small>
          <NButton size="tiny" :disabled="busy || page + 1 >= pageCount" :data-testid="`pending-next-${change.changeId}`"
            @click="load(page + 1)">{{ t("recordLinks.next") }}</NButton>
        </template>
      </div>
      <small v-if="rows.length && rows.length < pageIds.length" role="status">{{ t("files.pending.partial") }}</small>
      <div v-if="multiple && rows.length" class="original-list" role="radiogroup"
        :aria-label="`${t('files.pending.candidate')} · ${change.relativePath}`">
        <label v-for="item in rows" :key="item.documentId" :class="{ chosen: selected === item }">
          <input type="radio" :checked="selected === item" @change="choose($event, item)" :name="`original-${change.changeId}`"
            :value="item.documentId" :disabled="busy" />
          <bdi>{{ item.relativePath }}</bdi>
          <small>{{ version(item) }}</small>
        </label>
      </div>
      <div v-if="selected" class="original-summary">
        <small>{{ t("files.pending.candidate") }}</small>
        <bdi>{{ selected.relativePath }}</bdi>
        <small>{{ version(selected) }}</small>
      </div>
    </div>
    <div class="pending-change-actions">
      <NButton v-if="!change.missing" size="small" :disabled="busy" :data-testid="`pending-new-${change.changeId}`"
        @click="apply('new')">{{ t("files.pending.new") }}</NButton>
      <template v-if="!change.missing && ids.length">
        <NButton size="small" :disabled="busy || !selected" :data-testid="`pending-move-${change.changeId}`"
          @click="apply('move')">{{ t("files.pending.move") }}</NButton>
        <NButton size="small" :disabled="busy || !selected" :data-testid="`pending-copy-${change.changeId}`"
          @click="apply('copy')">{{ t("files.pending.copy") }}</NButton>
      </template>
      <NButton v-if="change.missing && ids.length" size="small" type="error" :disabled="busy || !selected"
        :data-testid="`pending-delete-${change.changeId}`" @click="apply('delete')">{{ t("files.pending.delete") }}</NButton>
      <NButton size="small" quaternary :disabled="busy" :data-testid="`pending-dismiss-${change.changeId}`"
        @click="apply('dismiss')">{{ t("files.pending.dismiss") }}</NButton>
    </div>
  </article>
</template>

<style scoped>
.pending-change-card { display: grid; grid-template-columns: 34px minmax(0, 1fr); align-items: center; gap: 10px; padding: 11px; border: 1px solid var(--vt-border); border-radius: var(--vt-radius-lg); background: var(--vt-bg-subtle); }
.pending-change-icon { display: grid; place-items: center; width: 32px; height: 32px; color: var(--vt-color-warning); border-radius: 9px; background: color-mix(in srgb, var(--vt-color-warning) 10%, var(--vt-bg)); }
.pending-change-copy, .originals { display: grid; min-width: 0; gap: 4px; }
.originals, .pending-change-actions { grid-column: 1 / -1; }
small { color: var(--vt-fg-muted); }
bdi { white-space: pre-wrap; overflow-wrap: anywhere; }
.original-tools, .pending-change-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.pending-change-actions { justify-content: flex-end; }
.original-list { max-height: min(24vh, 220px); overflow: auto; background: var(--vt-bg); border: 1px solid var(--vt-border); border-radius: var(--vt-radius-md); }
.original-summary, label { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 8px; padding: 7px 9px; }
label { cursor: pointer; }
label:hover, .chosen { background: var(--vt-color-primary-50); }
input { accent-color: var(--vt-color-primary-500); }
[role=alert] { color: var(--vt-color-danger-600); }
</style>
