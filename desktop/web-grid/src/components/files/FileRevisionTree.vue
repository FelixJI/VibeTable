<script setup lang="ts">
import { computed, nextTick, ref, watch, type CSSProperties } from "vue";
import { NAlert, NButton, NTag } from "naive-ui";
import { GitBranch } from "@lucide/vue";
import type { FileRevisionTreeProjection } from "@/stores/workspaceProtectionStore";
import type { FileRevisionV2 } from "@/contracts/workspaceV2";
import { currentLocale, t } from "@/i18n";
import { useRevisionTimeFormat } from "@/composables/useSystemTimeZone";
import { formatRevisionTime, revisionNumber } from "@/i18n/formatRevision";
import type { DocumentDiffCompletedPayload, DocumentDiffChange, DocumentDiffChangeKind, DocumentDiffReportFormat, DocumentDiffRichRun, DocumentDiffRichSnippet } from "@/contracts";
import type { DocumentDiffExportOutcome, DocumentDiffPhase } from "@/stores/documentWorkspaceStore";

function diffRunStyle(run: DocumentDiffRichRun): CSSProperties {
  return {
    fontWeight: run.bold === null ? undefined : run.bold ? "bold" : "normal",
    fontStyle: run.italic === null ? undefined : run.italic ? "italic" : "normal",
    textDecoration: [run.underline ? "underline" : "", run.strike ? "line-through" : ""].filter(Boolean).join(" "),
    fontSize: run.fontSizePt === null ? undefined : `${run.fontSizePt}pt`,
    fontFamily: run.fontFamily === null ? undefined : JSON.stringify(run.fontFamily),
    color: run.foreground ?? undefined,
    backgroundColor: run.background ?? undefined,
  };
}

function diffLocation(change: DocumentDiffChange): string {
  const location = change.location;
  const pieces = [t(`workspaceV2.fileTree.diff.part.${location.part}`)];
  for (const [name, value] of [["section", location.sectionIndex], ["table", location.tableIndex],
    ["row", location.rowIndex], ["column", location.columnIndex], ["paragraph", location.paragraphIndex]] as const) {
    if (value !== null) pieces.push(t(`workspaceV2.fileTree.diff.location.${name}`, { index: value + 1 }));
  }
  if (location.sheetName !== null) pieces.push(location.sheetName);
  if (location.cellAddress !== null) pieces.push(location.cellAddress);
  if (location.nearestHeading !== null) pieces.push(location.nearestHeading);
  return pieces.join(" · ");
}

function changeLabel(change: DocumentDiffChange): string {
  if (props.diffResult?.session?.provider === "xlsxBuiltIn" && change.location.part === "worksheet") {
    const text = change.after?.runs[0]?.text ?? change.before?.runs[0]?.text;
    if (text?.startsWith("formula: ")) return t("workspaceV2.fileTree.diff.formulaChange");
    if (text?.startsWith("cache: ")) return t("workspaceV2.fileTree.diff.cachedValueChange");
  }
  return t(`workspaceV2.fileTree.diff.kind.${change.kind}`);
}

/** Raw zero-based coordinates in the contract's own spelling; the canonical form for tooling. */
function diffRawLocation(change: DocumentDiffChange): string {
  const location = change.location;
  const parts = [`part=${location.part}`];
  for (const [name, value] of [["sectionIndex", location.sectionIndex], ["paragraphIndex", location.paragraphIndex],
    ["tableIndex", location.tableIndex], ["rowIndex", location.rowIndex], ["columnIndex", location.columnIndex]] as const) {
    if (value !== null) parts.push(`${name}=${value}`);
  }
  for (const [name, value] of [["nearestHeading", location.nearestHeading], ["sheetName", location.sheetName],
    ["cellAddress", location.cellAddress]] as const) {
    if (value !== null) parts.push(`${name}=${value}`);
  }
  return parts.join(" ");
}

/** Distinct style attributes in a snippet, so a format-only change is readable without JSON. */
function diffStyleSummary(snippet: DocumentDiffRichSnippet | null): string {
  if (!snippet) return "";
  const styles = new Set<string>();
  for (const run of snippet.runs) {
    if (run.bold !== null) styles.add(t(run.bold ? "workspaceV2.fileTree.diff.style.bold" : "workspaceV2.fileTree.diff.style.notBold"));
    if (run.italic !== null) styles.add(t(run.italic ? "workspaceV2.fileTree.diff.style.italic" : "workspaceV2.fileTree.diff.style.notItalic"));
    if (run.underline !== null) styles.add(t(run.underline ? "workspaceV2.fileTree.diff.style.underline" : "workspaceV2.fileTree.diff.style.noUnderline"));
    if (run.strike !== null) styles.add(t(run.strike ? "workspaceV2.fileTree.diff.style.strike" : "workspaceV2.fileTree.diff.style.noStrike"));
    if (run.fontSizePt !== null) styles.add(t("workspaceV2.fileTree.diff.style.size", { size: run.fontSizePt }));
    if (run.fontFamily !== null) styles.add(t("workspaceV2.fileTree.diff.style.family", { family: run.fontFamily }));
    if (run.foreground !== null) styles.add(t("workspaceV2.fileTree.diff.style.foreground", { color: run.foreground }));
    if (run.background !== null) styles.add(t("workspaceV2.fileTree.diff.style.background", { color: run.background }));
    if (run.styleName !== null) styles.add(t("workspaceV2.fileTree.diff.style.name", { name: run.styleName }));
  }
  return [...styles].join(" · ");
}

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

const diffFeedback = ref<HTMLElement | null>(null);
type CopyKind = "pair" | "location";
const copyFeedback = ref<{ kind: CopyKind; id: string; succeeded: boolean } | null>(null);
let copyRequest = 0;

function clearCopyFeedback(): void {
  copyRequest += 1;
  copyFeedback.value = null;
}

watch([
  () => props.tree?.documentId,
  () => props.tree?.effectiveRevisionId,
  () => props.canCompare,
  () => props.copyText,
  () => props.diffResult?.session?.sessionId,
], clearCopyFeedback);

function copyStatus(kind: CopyKind, id: string): boolean | undefined {
  const result = copyFeedback.value;
  return result?.kind === kind && result.id === id ? result.succeeded : undefined;
}

function copyLabel(kind: CopyKind, id: string): string {
  const status = copyStatus(kind, id);
  if (status === false) return t("workspace.clipboard.copy.failed");
  if (kind === "pair") return t(status ? "workspaceV2.fileTree.diff.pairCopied" : "workspaceV2.fileTree.diff.copyPair");
  return t(status ? "workspaceV2.fileTree.diff.locationCopied" : "workspaceV2.fileTree.diff.copyLocation");
}

// Only the latest clipboard action can post feedback or expand a failed location.
async function copyValue(kind: CopyKind, id: string, text: string): Promise<boolean | undefined> {
  if (!props.copyText) return;
  clearCopyFeedback();
  const request = copyRequest;
  let succeeded = true;
  try {
    await props.copyText(text);
  } catch {
    succeeded = false;
  }
  if (request !== copyRequest) return;
  copyFeedback.value = { kind, id, succeeded };
  return succeeded;
}

function copyRevisionPair(historicalRevisionId: string): void {
  if (!props.tree?.effectiveRevisionId) return;
  const { documentId, effectiveRevisionId } = props.tree;
  void copyValue("pair", historicalRevisionId, JSON.stringify({ documentId, historicalRevisionId, effectiveRevisionId }));
}

async function compareRevision(revision: FileRevisionV2): Promise<void> {
  emit("compare", revision);
  await nextTick();
  if (props.diffPhase !== "idle") diffFeedback.value?.scrollIntoView?.({ block: "nearest" });
}

const diffMessage = computed(() => {
  const result = props.diffResult;
  if (!result) {
    if (props.diffPhase !== "failed") return null;
    const key = `workspaceV2.fileTree.diff.failure.${props.diffError ?? "generic"}`;
    const message = t(key);
    return message === key ? t("workspaceV2.fileTree.diff.failure.generic") : message;
  }
  if (result.outcome === "ready") {
    const summary = result.session.summary;
    return t("workspaceV2.fileTree.diff.groups", {
      total: summary.totalChangeGroups, insertions: summary.insertions,
      deletions: summary.deletions, replacements: summary.replacements,
    });
  }
  return t(`workspaceV2.fileTree.diff.failure.${result.failure ?? "generic"}`);
});

const kindOrder: Record<DocumentDiffChangeKind, number> = {
  insert: 0, delete: 1, replace: 2, move: 3, format: 4, table: 5, comment: 6, other: 7,
};

const diffKindFilter = ref<"all" | DocumentDiffChangeKind>("all");
const expandedChanges = ref<ReadonlySet<string>>(new Set());
const diffPosition = ref(-1);

const diffKindCounts = computed(() => {
  const counts = new Map<DocumentDiffChangeKind, number>();
  for (const change of props.diffChanges ?? []) counts.set(change.kind, (counts.get(change.kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => ({ kind, count }))
    .sort((a, b) => kindOrder[a.kind] - kindOrder[b.kind]);
});

const filteredDiffChanges = computed(() => {
  const changes = props.diffChanges ?? [];
  return diffKindFilter.value === "all" ? changes : changes.filter(change => change.kind === diffKindFilter.value);
});

function coverageCount(status: "partial" | "notCovered"): number {
  const areas = props.diffResult?.outcome === "ready" ? props.diffResult.session.coverage.areas : [];
  return areas.filter(area => area.status === status).length;
}
const coverageLimited = computed(() => coverageCount("partial") + coverageCount("notCovered") > 0);
const coveragePartial = computed(() => coverageCount("partial"));
const coverageMissing = computed(() => coverageCount("notCovered"));

// Every comparison starts fresh: a new session has its own filter, selection and expansion state.
watch(() => props.diffResult?.session?.sessionId, () => {
  diffKindFilter.value = "all";
  expandedChanges.value = new Set();
  diffPosition.value = -1;
});
watch(diffKindFilter, () => { diffPosition.value = -1; });

function setDiffKindFilter(value: string): void {
  diffKindFilter.value = value === "all" || value in kindOrder ? value as "all" | DocumentDiffChangeKind : "all";
}

function isExpanded(change: DocumentDiffChange): boolean {
  return expandedChanges.value.has(change.changeId);
}

function toggleExpanded(change: DocumentDiffChange): void {
  const next = new Set(expandedChanges.value);
  if (next.has(change.changeId)) next.delete(change.changeId); else next.add(change.changeId);
  expandedChanges.value = next;
}

function stepDiff(delta: -1 | 1): void {
  const last = filteredDiffChanges.value.length - 1;
  if (last < 0) return;
  const next = Math.min(last, Math.max(0, diffPosition.value + delta));
  if (next === diffPosition.value) return;
  diffPosition.value = next;
  const id = filteredDiffChanges.value[next]?.changeId;
  void nextTick(() => {
    document.getElementById(id ? `diff-change-${id}` : "")?.scrollIntoView?.({ block: "nearest" });
  });
}

async function copyLocation(change: DocumentDiffChange): Promise<void> {
  if (!props.copyText) return;
  const text = [props.diffDocumentPath, diffLocation(change), diffRawLocation(change)].filter(Boolean).join(" · ");
  // Keep the raw location available for manual selection when the host fails.
  if (await copyValue("location", change.changeId, text) === false && !isExpanded(change)) toggleExpanded(change);
}

const diffExportMessage = computed(() => {
  const code = props.diffExportError;
  if (!code) return null;
  const key = `workspaceV2.fileTree.diff.export.failed.${code}`;
  const message = t(key);
  return message === key ? t("workspaceV2.fileTree.diff.export.failed.generic", { code }) : message;
});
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

    <!-- A locale change must not announce thousands of copy buttons. -->
    <span role="status" class="copy-status">
      {{ copyFeedback ? copyLabel(copyFeedback.kind, copyFeedback.id) : "" }}
    </span>
    <div class="history-content">
      <div ref="diffFeedback" aria-live="polite">
        <NAlert
          v-if="diffPhase === 'busy'"
          type="info"
          :show-icon="true"
          data-testid="diff-busy"
        >
          <div class="diff-busy-content">
            <span>{{ t("workspaceV2.fileTree.diff.busy") }}</span>
            <NButton size="tiny" data-testid="diff-cancel" @click="emit('cancelCompare')">
              {{ t("common.cancel") }}
            </NButton>
          </div>
        </NAlert>
        <NAlert
          v-else-if="diffMessage"
          :type="diffPhase === 'failed' || diffResult?.session?.warnings.length ? 'warning' : 'success'"
          :show-icon="true"
          data-testid="diff-result"
        >
          {{ diffMessage }}
        </NAlert>
      </div>
      <section v-if="diffResult?.outcome === 'ready'" class="diff-details" data-testid="diff-details">
        <div class="diff-toolbar">
          <label class="diff-filter">
            <span>{{ t('workspaceV2.fileTree.diff.filter.label') }}</span>
            <select :value="diffKindFilter" data-testid="diff-kind-filter" @change="setDiffKindFilter(($event.target as HTMLSelectElement).value)">
              <option value="all">{{ t('workspaceV2.fileTree.diff.filter.all') }}</option>
              <option v-for="entry in diffKindCounts" :key="entry.kind" :value="entry.kind">
                {{ t(`workspaceV2.fileTree.diff.kind.${entry.kind}`) }} ({{ entry.count }})
              </option>
            </select>
          </label>
          <span class="diff-position" data-testid="diff-position">
            {{ t('workspaceV2.fileTree.diff.filter.count', { shown: filteredDiffChanges.length, total: diffChanges?.length ?? 0 }) }}
          </span>
          <NButton size="tiny" quaternary :disabled="diffPosition <= 0" data-testid="diff-previous" @click="stepDiff(-1)">
            {{ t('workspaceV2.fileTree.diff.previous') }}
          </NButton>
          <NButton size="tiny" quaternary :disabled="diffPosition >= filteredDiffChanges.length - 1" data-testid="diff-next" @click="stepDiff(1)">
            {{ t('workspaceV2.fileTree.diff.next') }}
          </NButton>
          <template v-if="diffResult.session.canExportComparisonArtifact">
            <NButton size="tiny" :loading="diffExportBusy" :disabled="diffExportBusy" data-testid="diff-export-html" @click="emit('exportCompare', 'html')">
              {{ t('workspaceV2.fileTree.diff.export.html') }}
            </NButton>
            <NButton size="tiny" :loading="diffExportBusy" :disabled="diffExportBusy" data-testid="diff-export-json" @click="emit('exportCompare', 'json')">
              {{ t('workspaceV2.fileTree.diff.export.json') }}
            </NButton>
          </template>
        </div>
        <p v-if="diffExportBusy" role="status" data-testid="diff-export-busy">{{ t('workspaceV2.fileTree.diff.export.busy') }}</p>
        <p v-else-if="diffExportOutcome?.outcome === 'saved'" role="status" data-testid="diff-export-saved">
          {{ t('workspaceV2.fileTree.diff.export.saved', { fileName: diffExportOutcome.fileName, pages: diffExportOutcome.pagesRead, count: diffExportOutcome.changeCount }) }}
        </p>
        <p v-else-if="diffExportOutcome?.outcome === 'cancelled'" role="status" data-testid="diff-export-cancelled">{{ t('workspaceV2.fileTree.diff.export.cancelled') }}</p>
        <p v-if="diffExportError" role="alert" data-testid="diff-export-error">{{ diffExportMessage }}</p>
        <p v-if="diffResult.session.format === 'xlsx' && diffResult.session.summary.totalChangeGroups === 0">
          {{ t('workspaceV2.fileTree.diff.spreadsheetEqual') }}
        </p>
        <p v-else-if="diffResult.session.summary.totalChangeGroups === 0 && !coverageLimited && !diffResult.session.warnings.length">
          {{ t(diffResult.session.format === 'binary' ? 'workspaceV2.fileTree.diff.identical' : 'workspaceV2.fileTree.diff.semanticEqual') }}
        </p>
        <p v-if="diffResult.session.summary.totalChangeGroups === 0 && coverageLimited" class="diff-coverage-warning" data-testid="diff-zero-limited">
          {{ t('workspaceV2.fileTree.diff.coverage.limitedZero', { partial: coveragePartial, missing: coverageMissing }) }}
        </p>
        <p v-for="warning in diffResult.session.warnings" :key="warning" role="status">
          {{ t(`workspaceV2.fileTree.diff.warning.${warning}`) }}
        </p>
        <details class="diff-coverage-details" :open="coverageLimited" data-testid="diff-coverage">
          <summary>
            {{ t('workspaceV2.fileTree.diff.coverage.title') }}
            <span v-if="coverageLimited" class="diff-coverage-warning">{{ t('workspaceV2.fileTree.diff.coverage.limited', { partial: coveragePartial, missing: coverageMissing }) }}</span>
          </summary>
          <ul class="diff-coverage" :aria-label="t('workspaceV2.fileTree.diff.coverage.title')">
            <li v-for="area in diffResult.session.coverage.areas" :key="area.area" :data-coverage-area="area.area" :data-coverage-status="area.status">
              {{ t(`workspaceV2.fileTree.diff.coverage.area.${area.area}`) }}: {{ t(`workspaceV2.fileTree.diff.coverage.status.${area.status}`) }}
            </li>
          </ul>
        </details>
        <p v-if="diffChanges?.length && !filteredDiffChanges.length" data-testid="diff-filter-empty">{{ t('workspaceV2.fileTree.diff.filter.empty') }}</p>
        <article v-for="(change, index) in filteredDiffChanges" :id="`diff-change-${change.changeId}`" :key="change.changeId"
          :data-change-id="change.changeId" :class="{ 'diff-current': index === diffPosition }" :aria-current="index === diffPosition ? 'true' : undefined">
          <header class="diff-change-header">
            <strong>{{ changeLabel(change) }} · {{ diffLocation(change) }}</strong>
            <NButton size="tiny" quaternary :aria-expanded="isExpanded(change)" data-testid="diff-expand" @click="toggleExpanded(change)">
              {{ t(isExpanded(change) ? 'workspaceV2.fileTree.diff.collapse' : 'workspaceV2.fileTree.diff.expand') }}
            </NButton>
            <NButton v-if="copyText" size="tiny" quaternary data-testid="diff-copy-location" @click="copyLocation(change)">
              {{ copyLabel("location", change.changeId) }}
            </NButton>
          </header>
          <div class="diff-columns" :class="{ 'diff-collapsed': !isExpanded(change) }">
            <div><small>{{ t('workspaceV2.fileTree.diff.before') }}</small><pre v-if="change.before"><span v-for="(run, runIndex) in change.before.runs" :key="runIndex" :style="diffRunStyle(run)" :data-diff-role="run.role">{{ run.text }}</span></pre></div>
            <div><small>{{ t('workspaceV2.fileTree.diff.after') }}</small><pre v-if="change.after"><span v-for="(run, runIndex) in change.after.runs" :key="runIndex" :style="diffRunStyle(run)" :data-diff-role="run.role">{{ run.text }}</span></pre></div>
          </div>
          <dl v-if="isExpanded(change)" class="diff-meta" data-testid="diff-change-meta">
            <dt>{{ t('workspaceV2.fileTree.diff.location.raw') }}</dt><dd><code>{{ diffRawLocation(change) }}</code></dd>
            <template v-if="diffStyleSummary(change.before)"><dt>{{ t('workspaceV2.fileTree.diff.before') }}</dt><dd>{{ diffStyleSummary(change.before) }}</dd></template>
            <template v-if="diffStyleSummary(change.after)"><dt>{{ t('workspaceV2.fileTree.diff.after') }}</dt><dd>{{ diffStyleSummary(change.after) }}</dd></template>
            <dt>{{ t('workspaceV2.fileTree.diff.confidence') }}</dt><dd>{{ t(`workspaceV2.fileTree.diff.confidence.${change.confidence}`) }}</dd>
          </dl>
        </article>
        <NButton v-if="diffNextCursor" size="tiny" :loading="diffPageBusy" data-testid="diff-next-page" @click="emit('nextPage')">{{ t('files.loadMore') }}</NButton>
        <NButton size="tiny" data-testid="diff-close" @click="emit('closeCompare')">{{ t('common.close') }}</NButton>
      </section>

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
            copyStatus('pair', row.revision.revisionId),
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
                >{{ copyLabel("pair", row.revision.revisionId) }}</button>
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
.copy-status { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.diff-details { padding: 12px; }
.diff-details article { margin: 10px 0; }
.diff-details article.diff-current { outline: 2px solid var(--vt-focus-ring); outline-offset: 4px; border-radius: 4px; }
.diff-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; }
.diff-filter { display: inline-flex; align-items: center; gap: 6px; font-size: var(--vt-font-caption); color: var(--vt-fg-muted); }
.diff-filter select { max-width: 180px; }
.diff-position { font-size: var(--vt-font-caption); color: var(--vt-fg-muted); margin-right: auto; }
.diff-change-header { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.diff-change-header strong { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.diff-columns { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.diff-columns > div { min-width: 0; }
.diff-columns pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 360px; overflow: auto; padding: 6px; background: var(--vt-bg-subtle); }
.diff-collapsed pre { max-height: 180px; }
.diff-meta { display: grid; grid-template-columns: auto 1fr; gap: 2px 10px; margin: 6px 0 0; font-size: var(--vt-font-caption); color: var(--vt-fg-muted); }
.diff-meta dd { margin: 0; overflow-wrap: anywhere; }
.diff-meta code { user-select: all; }
.diff-coverage-details { margin: 8px 0; font-size: var(--vt-font-caption); color: var(--vt-fg-muted); }
.diff-coverage-details summary { cursor: pointer; }
.diff-coverage { padding-left: 18px; }
.diff-coverage li[data-coverage-status="partial"], .diff-coverage li[data-coverage-status="notCovered"] { color: var(--vt-fg); font-weight: 520; }
.diff-coverage-warning { color: var(--vt-color-warning); font-weight: 520; }
.diff-details > p[role="status"], .diff-details > p[role="alert"] { font-size: var(--vt-font-caption); margin: 4px 0; }
.diff-details > p[role="alert"] { color: var(--vt-color-danger); }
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
.history-content > div[aria-live] > .n-alert { margin: 10px 12px 0; }
.diff-busy-content { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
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
