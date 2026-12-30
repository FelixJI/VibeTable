<script setup lang="ts">
import { computed, nextTick, provide, ref, watch } from "vue";
import { NButton, NTag } from "naive-ui";
import { GitBranch } from "@lucide/vue";
import type { FileRevisionTreeProjection } from "@/stores/workspaceProtectionStore";
import type { FileRevisionV2 } from "@/contracts/workspaceV2";
import { currentLocale, t } from "@/i18n";
import { useRevisionTimeFormat } from "@/composables/useSystemTimeZone";
import { formatRevisionTime, revisionNumber } from "@/i18n/formatRevision";
import type { DocumentDiffCompletedPayload, DocumentDiffChange, DocumentDiffReportFormat } from "@/contracts";
import type { DocumentDiffExportOutcome, DocumentDiffPhase } from "@/stores/documentWorkspaceStore";
import DocumentDiffPanel, { createDocumentDiffClipboard, DOCUMENT_DIFF_CLIPBOARD_KEY } from "./DocumentDiffPanel.vue";

interface TreeRow {
  readonly revision: FileRevisionV2;
  readonly level: number;
  readonly lane: number;
  readonly fork: string | null;
  readonly hasChildren: boolean;
  readonly expanded: boolean;
  readonly effective: boolean;
  readonly onEffectivePath: boolean;
}

const props = withDefaults(defineProps<{
  tree: FileRevisionTreeProjection | null;
  busy: boolean;
  requestedRevisionId?: string | null;
  canCompare?: boolean;
  diffPhase?: DocumentDiffPhase;
  diffResult?: DocumentDiffCompletedPayload | null;
  diffChanges?: readonly DocumentDiffChange[];
  diffNextCursor?: string | null;
  diffPageBusy?: boolean;
  diffError?: string | null;
  diffExportBusy?: boolean;
  diffExportOutcome?: DocumentDiffExportOutcome | null;
  diffExportError?: string | null;
  /** Workspace-relative path of the compared document; part of a copied location. */
  diffDocumentPath?: string | null;
  /** Writes to the system clipboard through the host bridge. */
  copyText?: (text: string) => Promise<void>;
}>(), {
  canCompare: false,
  requestedRevisionId: null,
  diffPhase: "idle",
  diffResult: null,
  diffExportBusy: false,
  diffExportOutcome: null,
  diffExportError: null,
  diffDocumentPath: null,
});
const emit = defineEmits<{
  restore: [revision: FileRevisionV2];
  upgrade: [revision: FileRevisionV2];
  activate: [revision: FileRevisionV2];
  compare: [revision: FileRevisionV2];
  cancelCompare: [];
  nextPage: [];
  closeCompare: [];
  exportCompare: [format: DocumentDiffReportFormat];
}>();

const expanded = ref<ReadonlySet<string>>(new Set());
const collapsed = ref<ReadonlySet<string>>(new Set());
const pathOnly = ref(false);
const showAutosaves = ref(false);
const focusedRevisionId = ref<string | null>(null);
const treeRows = ref<HTMLElement | null>(null);

function treeItem(revisionId: string) {
  return treeRows.value?.querySelector<HTMLElement>(`[role="treeitem"][data-revision-id="${revisionId}"]`);
}

const revisionTimeFormat = useRevisionTimeFormat();

// Coalesce language changes before paint. Scroll only if the same row or
// action is still focused once the new labels can be measured.
watch(revisionTimeFormat, (_format, _previous, onCleanup) => {
  const active = document.activeElement;
  if (!active || !treeRows.value?.contains(active)) return;
  const frame = requestAnimationFrame(() => {
    if (document.activeElement === active) active.scrollIntoView?.({ block: "nearest" });
  });
  onCleanup(() => cancelAnimationFrame(frame));
}, { flush: "post" });

const revisionIndex = computed(() => {
  const parents = new Map<string, string | null>();
  const children = new Map<string | null, FileRevisionV2[]>();
  let hasBranch = false;
  for (const revision of props.tree?.revisions ?? []) {
    parents.set(revision.revisionId, revision.parentRevisionId);
    const siblings = children.get(revision.parentRevisionId);
    if (siblings) {
      siblings.push(revision);
      hasBranch = true;
    } else {
      children.set(revision.parentRevisionId, [revision]);
    }
  }
  for (const siblings of children.values()) {
    if (siblings.length < 2) continue;
    siblings.sort((left, right) => {
      const leftOrdinal = left.revisionOrdinal || Number.MAX_SAFE_INTEGER;
      const rightOrdinal = right.revisionOrdinal || Number.MAX_SAFE_INTEGER;
      return leftOrdinal - rightOrdinal
        || (left.localSequence ?? 0) - (right.localSequence ?? 0)
        || left.createdAt.localeCompare(right.createdAt)
        || left.revisionId.localeCompare(right.revisionId);
    });
  }
  return { parents, children, hasBranch };
});

const childMap = computed(() => revisionIndex.value.children);
const hasBranch = computed(() => revisionIndex.value.hasBranch);

function ancestorPath(id: string | null): ReadonlySet<string> {
  const path = new Set<string>();
  const parents = revisionIndex.value.parents;
  while (id && !path.has(id)) {
    const parent = parents.get(id);
    if (parent === undefined) break;
    path.add(id);
    id = parent;
  }
  return path;
}

const effectivePath = computed(() => ancestorPath(props.tree?.effectiveRevisionId ?? null));
const requestedPath = computed(() => ancestorPath(props.requestedRevisionId));

const collapsibleAutosaves = computed(() => (props.tree?.revisions ?? []).filter(revision =>
  revision.kind === "autosave" && !isProvisional(revision) &&
  revision.revisionId !== props.tree?.effectiveRevisionId && !requestedPath.value.has(revision.revisionId) &&
  (childMap.value.get(revision.revisionId)?.length ?? 0) <= 1).length);

watch(() => props.tree?.documentId, () => {
  pathOnly.value = false;
  expanded.value = new Set();
  collapsed.value = new Set();
});
watch(hasBranch, available => { if (!available) pathOnly.value = false; });

const rows = computed<TreeRow[]>(() => {
  const result: TreeRow[] = [];
  const pending = [...(childMap.value.get(null) ?? [])]
    .reverse().map((revision) => ({ revision, level: 1, lane: 0, fork: null as string | null }));
  while (pending.length > 0) {
    const { revision, level, lane, fork } = pending.pop()!;
    if (pathOnly.value && !effectivePath.value.has(revision.revisionId)) continue;
    let childFork = fork;
    let childLevel = level;
    const children = childMap.value.get(revision.revisionId) ?? [];
    const forceVisible = isProvisional(revision)
      || revision.kind !== "autosave"
      || revision.revisionId === props.tree?.effectiveRevisionId
      || requestedPath.value.has(revision.revisionId)
      || children.length > 1;
    if (showAutosaves.value || forceVisible) {
      const rowExpanded = expanded.value.has(revision.revisionId)
        || effectivePath.value.has(revision.revisionId)
        || requestedPath.value.has(revision.revisionId);
      const visibleExpanded = children.length > 0
        && rowExpanded
        && !collapsed.value.has(revision.revisionId);
      result.push({
        revision,
        level, lane, fork,
        hasChildren: children.length > 0 && (!pathOnly.value || revision.revisionId !== props.tree?.effectiveRevisionId),
        expanded: visibleExpanded && (!pathOnly.value || revision.revisionId !== props.tree?.effectiveRevisionId),
        effective: revision.revisionId === props.tree?.effectiveRevisionId,
        onEffectivePath: effectivePath.value.has(revision.revisionId),
      });
      if (!visibleExpanded) continue;
      childLevel += 1;
      childFork = null;
    }
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const split = children.length > 1;
      pending.push({ revision: children[index]!, level: childLevel,
        lane: lane + (split ? 1 : 0),
        fork: split ? revisionNumber(revision) : childFork });
    }
  }
  return result;
});

watch(rows, (next) => {
  if (!next.some((row) => row.revision.revisionId === focusedRevisionId.value)) {
    focusedRevisionId.value =
      next.find((row) => row.effective)?.revision.revisionId
      ?? next[0]?.revision.revisionId
      ?? null;
  }
}, { immediate: true });

// Navigate once, including when the requested revision arrives after the
// document. Expanding another branch must not pull focus back to this result.
watch(
  [() => props.requestedRevisionId, () => requestedPath.value.size > 0],
  async ([requested, available]) => {
    if (!requested || !available) return;
    pathOnly.value = false;
    if (collapsed.value.size) {
      const next = new Set(collapsed.value);
      for (const id of requestedPath.value) if (id !== requested) next.delete(id);
      if (next.size !== collapsed.value.size) collapsed.value = next;
    }
    focusedRevisionId.value = requested;
    await nextTick();
    if (props.requestedRevisionId === requested && focusedRevisionId.value === requested) {
      revealRevision(requested);
    }
  },
  { immediate: true },
);

function revealRevision(id: string): void {
  const target = treeItem(id);
  target?.focus();
  target?.scrollIntoView?.({ block: "nearest" });
}

async function locateCurrent() {
  const id = props.tree?.effectiveRevisionId;
  if (!id) return;
  if (collapsed.value.size) {
    collapsed.value = new Set([...collapsed.value].filter(key => !effectivePath.value.has(key)));
    await nextTick();
  }
  if (props.tree?.effectiveRevisionId === id) revealRevision(id);
}

function toggle(revisionId: string): void {
  const nextExpanded = new Set(expanded.value);
  const nextCollapsed = new Set(collapsed.value);
  const row = rows.value.find((item) => item.revision.revisionId === revisionId);
  if (row?.expanded) {
    nextExpanded.delete(revisionId);
    nextCollapsed.add(revisionId);
  } else {
    nextCollapsed.delete(revisionId);
    nextExpanded.add(revisionId);
  }
  expanded.value = nextExpanded;
  collapsed.value = nextCollapsed;
}

// Only the active revision and its actions belong in the tab order.
function rowTabIndex(row: TreeRow): 0 | -1 {
  return focusedRevisionId.value === row.revision.revisionId ? 0 : -1;
}

function focusRow(index: number): void {
  const row = rows.value[index];
  if (!row) return;
  focusedRevisionId.value = row.revision.revisionId;
  void nextTick(() => treeItem(row.revision.revisionId)?.focus());
}

function onKeydown(event: KeyboardEvent, row: TreeRow, index: number): void {
  if (event.key === "ArrowDown") focusRow(Math.min(rows.value.length - 1, index + 1));
  else if (event.key === "ArrowUp") focusRow(Math.max(0, index - 1));
  else if (event.key === "Home") focusRow(0);
  else if (event.key === "End") focusRow(rows.value.length - 1);
  else if (event.key === "ArrowRight" && row.hasChildren) {
    if (!row.expanded) toggle(row.revision.revisionId);
    else focusRow(index + 1);
  } else if (event.key === "ArrowLeft") {
    if (row.expanded) {
      toggle(row.revision.revisionId);
    } else if (row.revision.parentRevisionId) {
      for (let parentIndex = index - 1; parentIndex >= 0; parentIndex -= 1) {
        if ((rows.value[parentIndex]?.level ?? row.level) < row.level) {
          focusRow(parentIndex);
          break;
        }
      }
    } else {
      return;
    }
  }
  else return;
  event.preventDefault();
}

function isProvisional(revision: FileRevisionV2): boolean {
  return revision.revisionOrdinal === 0;
}

function revisionAuthor(author: string): string {
  if (author.startsWith("operation:")) return t("workspaceV2.fileTree.actor.operation");
  if (author === "workspace-file-watcher") return t("workspaceV2.fileTree.actor.watcher");
  return author;
}

const systemComments: Record<string, string> = {
  "Imported into workspace": "imported",
  "Ingested from files/": "watched",
  "Restored from file history": "restored",
  "Upgraded to a formal file revision": "upgraded",
  "Relinked external file": "relinked",
  "Confirmed as a new external file": "confirmed",
  "Confirmed as an external copy": "copied",
};

function revisionComment(comment: string): string {
  return Object.hasOwn(systemComments, comment)
    ? t(`workspaceV2.fileTree.comment.${systemComments[comment]}`)
    : comment;
}

const diffPanel = ref<InstanceType<typeof DocumentDiffPanel> | null>(null);
const clipboard = createDocumentDiffClipboard();
provide(DOCUMENT_DIFF_CLIPBOARD_KEY, clipboard);

watch([
  () => props.tree?.documentId,
  () => props.tree?.effectiveRevisionId,
  () => props.canCompare,
], clipboard.clearCopyFeedback);

function pairCopyLabel(revisionId: string): string {
  const status = clipboard.copyStatus("pair:" + revisionId);
  if (status === false) return t("workspace.clipboard.copy.failed");
  return t(status ? "workspaceV2.fileTree.diff.pairCopied" : "workspaceV2.fileTree.diff.copyPair");
}

function copyRevisionPair(historicalRevisionId: string): void {
  if (!props.copyText || !props.tree?.effectiveRevisionId) return;
  const { documentId, effectiveRevisionId } = props.tree;
  const text = JSON.stringify({ documentId, historicalRevisionId, effectiveRevisionId });
  void clipboard.copyValue(props.copyText, text, "pair:" + historicalRevisionId, "workspaceV2.fileTree.diff.pairCopied");
}

async function compareRevision(revision: FileRevisionV2): Promise<void> {
  emit("compare", revision);
  await nextTick();
  if (props.diffPhase !== "idle") diffPanel.value?.scrollFeedbackIntoView();
}
</script>

<template>
  <section class="file-revision-tree" data-testid="file-revision-tree">
    <header>
      <div>
        <strong :title="t('workspaceV2.fileTree.hint')">{{ t("workspaceV2.fileTree.title") }} · {{ tree?.revisions.length ?? 0 }}</strong>
      </div>
      <NButton v-if="tree?.effectiveRevisionId" size="tiny" quaternary data-testid="locate-current" @click="locateCurrent">
        {{ t("workspaceV2.fileTree.locate") }}
      </NButton>
      <NButton v-if="hasBranch && tree?.effectiveRevisionId" size="tiny" :aria-pressed="pathOnly"
        :type="pathOnly ? 'primary' : 'default'" secondary data-testid="current-path" @click="pathOnly = !pathOnly">
        {{ t(pathOnly ? "workspaceV2.fileTree.allBranches" : "workspaceV2.fileTree.pathOnly") }}
      </NButton>
      <NButton
        v-if="collapsibleAutosaves"
        data-testid="toggle-autosaves"
        size="tiny"
        quaternary
        :aria-pressed="showAutosaves"
        @click="showAutosaves = !showAutosaves"
      >
        {{ showAutosaves ? t("workspaceV2.fileTree.hideAutosaves") : t("workspaceV2.fileTree.showAutosaves") }} ({{ collapsibleAutosaves }})
      </NButton>
    </header>

    <div class="history-content">
      <DocumentDiffPanel
        ref="diffPanel"
        :diff-phase="diffPhase"
        :diff-result="diffResult"
        :diff-changes="diffChanges"
        :diff-next-cursor="diffNextCursor"
        :diff-page-busy="diffPageBusy"
        :diff-error="diffError"
        :diff-export-busy="diffExportBusy"
        :diff-export-outcome="diffExportOutcome"
        :diff-export-error="diffExportError"
        :diff-document-path="diffDocumentPath"
        :copy-text="copyText"
        @cancel-compare="emit('cancelCompare')"
        @close-compare="emit('closeCompare')"
        @next-page="emit('nextPage')"
        @export-compare="emit('exportCompare', $event)"
      />

      <div v-if="!tree?.revisions.length" class="tree-empty">
        <GitBranch :size="23" />
        <strong>{{ t("workspaceV2.fileTree.empty") }}</strong>
        <p>{{ t("workspaceV2.fileTree.emptyHint") }}</p>
      </div>

      <div
        v-else
        ref="treeRows"
        class="tree-rows"
        role="tree"
        :aria-label="t('workspaceV2.fileTree.title')"
        :aria-description="t('workspaceV2.fileTree.keyboard')"
        :data-has-branch="hasBranch"
      >
        <div
          v-for="(row, index) in rows"
          :key="row.revision.revisionId"
          v-memo="[
            row, index, pathOnly, currentLocale, revisionTimeFormat, busy, canCompare, copyText, diffPhase === 'busy',
            requestedRevisionId === row.revision.revisionId, rowTabIndex(row),
            clipboard.copyStatus('pair:' + row.revision.revisionId),
          ]"
          class="tree-row"
          :class="{
            effective: row.effective,
            requested: row.revision.revisionId === requestedRevisionId,
            provisional: isProvisional(row.revision),
            'effective-path': row.onEffectivePath,
          }"
          role="treeitem"
          :aria-level="row.level"
          :aria-expanded="row.hasChildren ? row.expanded : undefined"
          :aria-current="row.effective ? 'true' : undefined"
          :tabindex="rowTabIndex(row)"
          :data-revision-id="row.revision.revisionId"
          :style="{ '--tree-lane': pathOnly ? 0 : row.lane }"
          @focusin="focusedRevisionId = row.revision.revisionId"
          @keydown="onKeydown($event, row, index)"
        >
          <button
            v-if="row.hasChildren"
            type="button"
            class="tree-toggle"
            :aria-label="row.expanded ? t('workspaceV2.fileTree.collapse') : t('workspaceV2.fileTree.expand')"
            tabindex="-1"
            @click="toggle(row.revision.revisionId)"
            @keydown.stop
          ></button>
          <span v-else aria-hidden="true"></span>
          <span class="tree-node" aria-hidden="true"></span>
          <div class="tree-copy">
            <span>
              <strong>
                {{ revisionNumber(row.revision) }}
              </strong>
              <small v-if="row.fork && !pathOnly" class="fork-origin"><GitBranch :size="12" />{{ t("workspaceV2.fileTree.from", { version: row.fork }) }}</small>
              <NTag v-if="row.effective" size="small" type="success">{{ t("workspaceV2.fileTree.effective") }}</NTag>
              <NTag v-if="isProvisional(row.revision)" size="small" type="warning">{{ t("workspaceV2.fileTree.provisional") }}</NTag>
              <NTag v-else-if="row.revision.kind === 'restore'" size="small" type="warning">{{ t("workspaceV2.fileTree.restored") }}</NTag>
              <NTag v-else-if="row.revision.kind === 'autosave'" size="small">{{ t("workspaceV2.fileTree.autosave") }}</NTag>
            </span>
            <small :title="row.revision.createdAt">
              {{ formatRevisionTime(row.revision.createdAt, revisionTimeFormat) ?? "—" }} · {{ revisionAuthor(row.revision.createdBy) }}
            </small>
            <p v-if="row.revision.comment">{{ revisionComment(row.revision.comment) }}</p>
          </div>
          <div
            class="tree-actions"
            @keydown.stop
            @keydown.esc.prevent="focusRow(index)"
          >
            <template v-if="!isProvisional(row.revision)">
              <template v-if="canCompare && !row.effective">
                <button
                  type="button"
                  class="compare"
                  :tabindex="rowTabIndex(row)"
                  :disabled="busy || diffPhase === 'busy'"
                  data-testid="compare-revision"
                  @click="compareRevision(row.revision)"
                >{{ t("workspaceV2.fileTree.diff.compare") }}</button>
                <button
                  v-if="copyText && tree?.effectiveRevisionId"
                  type="button"
                  :tabindex="rowTabIndex(row)"
                  :disabled="busy"
                  data-testid="file-history-copy-version-pair"
                  @click="copyRevisionPair(row.revision.revisionId)"
                >{{ pairCopyLabel(row.revision.revisionId) }}</button>
              </template>
              <button
                type="button"
                :tabindex="rowTabIndex(row)"
                :disabled="busy"
                @click="emit('upgrade', row.revision)"
              >{{ t(childMap.has(row.revision.revisionId) ? "workspaceV2.fileTree.branch" : "workspaceV2.fileTree.upgrade") }}</button>
              <button
                v-if="!row.effective || row.revision.formalVersion === null"
                type="button"
                class="restore"
                :tabindex="rowTabIndex(row)"
                :disabled="busy"
                @click="emit('restore', row.revision)"
              >{{ t(row.revision.formalVersion === null ? "workspaceV2.fileTree.promote" : "workspaceV2.fileTree.restore") }}</button>
              <button
                v-if="!childMap.has(row.revision.revisionId) && !row.effective"
                type="button"
                :tabindex="rowTabIndex(row)"
                :disabled="busy"
                @click="emit('activate', row.revision)"
              >{{ t("workspaceV2.fileTree.activate") }}</button>
            </template>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.file-revision-tree { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.history-content { flex: 1; min-height: 0; overflow: auto; }
.file-revision-tree > header {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--vt-border);
  background: var(--vt-bg-subtle);
}
.file-revision-tree > header > div { display: flex; min-width: 0; flex-direction: column; }
.file-revision-tree header strong { font-weight: 580; }
.tree-empty { display: flex; min-height: 240px; align-items: center; justify-content: center; flex-direction: column; color: var(--vt-fg-muted); text-align: center; }
.tree-empty strong { margin-top: 8px; color: var(--vt-fg-secondary); }
.tree-empty p { max-width: 280px; margin: 4px 0; font-size: var(--vt-font-caption); }
.tree-rows { padding: 4px 0 18px; }
/* As deferred rows wrap, let the browser anchor the focused revision
   instead of the first visible row. Leave unfocused lists alone. */
.tree-rows:focus-within .tree-row:not(:focus-within) { overflow-anchor: none; }
.fork-origin { display: inline-flex; align-items: center; gap: 3px; }
.tree-row::before {
  content: "";
  position: absolute;
  inset-block: 0;
  left: calc(var(--tree-indent) + 27px);
  border-left: 1px solid var(--vt-border-strong);
}
.tree-row:first-child::before { top: 17px; }
.tree-row:last-child::before { bottom: calc(100% - 17px); }
.tree-row.effective-path::before { border-color: var(--vt-color-primary-200); }
.tree-row.effective .tree-node { background: var(--vt-color-primary-500); }
.tree-row {
  --tree-indent: calc(10px + min(4, var(--tree-lane)) * 12px);
  /* Keep all revisions navigable without laying out every off-screen action. */
  content-visibility: auto;
  contain-intrinsic-block-size: auto 110px;
  position: relative;
  display: grid;
  grid-template-columns: 18px 14px minmax(0, 1fr);
  align-items: start;
  gap: 5px;
  min-height: 62px;
  padding: 8px 10px 8px var(--tree-indent);
  outline: none;
}
.tree-row.requested {
  background: color-mix(in srgb, var(--vt-color-primary-500) 10%, transparent);
  box-shadow: inset 3px 0 var(--vt-color-primary-500);
}
.tree-row:focus-visible { box-shadow: inset 0 0 0 2px var(--vt-focus-ring); }
.tree-row.effective { background: var(--vt-color-primary-50); }
.tree-toggle {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  padding: 0;
  color: var(--vt-fg-muted);
  border: 0;
  border-radius: 4px;
  background: transparent;
  cursor: pointer;
}
.tree-toggle:hover { background: var(--vt-bg-sunken); }
.tree-toggle::before {
  content: "";
  width: 5px;
  height: 5px;
  border-right: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: translateX(-1px) rotate(-45deg);
}
.tree-row[aria-expanded="true"] .tree-toggle::before { transform: translateY(-1px) rotate(45deg); }
.tree-node {
  box-sizing: border-box;
  position: relative;
  width: 9px;
  height: 9px;
  margin-top: 4px;
  border: 2px solid var(--vt-border-strong);
  border-radius: 50%;
  background: var(--vt-bg);
}
.tree-row.effective-path .tree-node { border-color: var(--vt-color-primary-500); }
.tree-copy { overflow-wrap: anywhere; display: flex; min-width: 0; flex-direction: column; gap: 2px; }
.tree-copy > span { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; }
.tree-copy strong { font-size: var(--vt-font-body); font-weight: 600; }
.tree-copy small,
.tree-copy p { color: var(--vt-fg-muted); font-size: var(--vt-font-caption); }
.tree-copy p { margin: 1px 0 0; overflow-wrap: anywhere; }
.tree-actions { grid-column: 3; display: flex; flex-wrap: wrap; gap: 2px 4px; margin-inline-start: -5px; }
.tree-actions button {
  padding: 3px 5px;
  min-height: 24px;
  border: 0;
  border-radius: var(--vt-radius-sm);
  background: transparent;
  color: var(--vt-fg-secondary);
  font: inherit;
  font-size: var(--vt-font-caption);
  line-height: var(--vt-line-base);
  text-align: start;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.tree-actions .compare { color: var(--vt-fg-accent); }
.tree-actions .restore { color: var(--vt-color-warning); }
.tree-actions button:hover:enabled { background: var(--vt-bg-sunken); }
.tree-actions .restore:hover:enabled { background: var(--vt-color-warning-50); }
.tree-actions button:disabled { opacity: .55; cursor: not-allowed; }
.tree-actions button:focus-visible, .tree-toggle:focus-visible {
  outline: 2px solid var(--vt-focus-ring);
  outline-offset: -1px;
}
</style>
