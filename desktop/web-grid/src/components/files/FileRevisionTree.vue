<script setup lang="ts">
import { computed, nextTick, ref, watch, type CSSProperties } from "vue";
import { NAlert, NButton, NIcon, NTag } from "naive-ui";
import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  RotateCcw,
  Sparkles,
} from "@lucide/vue";
import { useUiStore } from "@/stores/uiStore";
import type { FileRevisionTreeProjection } from "@/stores/workspaceProtectionStore";
import type { FileRevisionV2 } from "@/contracts/workspaceV2";
import { t } from "@/i18n";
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

const ui = useUiStore();
const expanded = ref<ReadonlySet<string>>(new Set());
const collapsed = ref<ReadonlySet<string>>(new Set());
const pathOnly = ref(false);
const showAutosaves = ref(false);
const focusedRevisionId = ref<string | null>(null);
const treeRows = ref<HTMLElement | null>(null);

function treeItem(revisionId: string) {
  return treeRows.value?.querySelector<HTMLElement>(`[role="treeitem"][data-revision-id="${revisionId}"]`);
}

// Deep trees format thousands of timestamps per render; constructing one
// formatter per row is pure overhead. A single computed instance keeps the
// exact same output while rebuilding only when the UI locale changes.
const revisionTimeFormat = computed(() => new Intl.DateTimeFormat(ui.locale, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
}));

const childMap = computed(() => {
  const map = new Map<string | null, FileRevisionV2[]>();
  for (const revision of props.tree?.revisions ?? []) {
    const siblings = map.get(revision.parentRevisionId) ?? [];
    siblings.push(revision);
    map.set(revision.parentRevisionId, siblings);
  }
  for (const children of map.values()) {
    children.sort((left, right) => {
      const leftOrdinal = left.revisionOrdinal || Number.MAX_SAFE_INTEGER;
      const rightOrdinal = right.revisionOrdinal || Number.MAX_SAFE_INTEGER;
      return leftOrdinal - rightOrdinal
        || (left.localSequence ?? 0) - (right.localSequence ?? 0)
        || left.createdAt.localeCompare(right.createdAt)
        || left.revisionId.localeCompare(right.revisionId);
    });
  }
  return map;
});

const effectivePath = computed(() => {
  const path = new Set<string>();
  const revisions = new Map((props.tree?.revisions ?? []).map((revision) => [revision.revisionId, revision]));
  let cursor = props.tree?.effectiveRevisionId ?? null;
  while (cursor && !path.has(cursor)) {
    path.add(cursor);
    cursor = revisions.get(cursor)?.parentRevisionId ?? null;
  }
  return path;
});

const requestedPath = computed(() => {
  const path = new Set<string>();
  const revisions = new Map((props.tree?.revisions ?? []).map((revision) => [revision.revisionId, revision]));
  let cursor = props.requestedRevisionId;
  while (cursor && revisions.has(cursor) && !path.has(cursor)) {
    path.add(cursor);
    cursor = revisions.get(cursor)?.parentRevisionId ?? null;
  }
  return path;
});

// Reveal only the requested ancestors on a new navigation or delayed tree
// arrival. A later manual collapse remains effective until the next request.
watch([() => props.requestedRevisionId, () => requestedPath.value.size > 0], ([requested, available]) => {
  if (!requested || !available) return;
  pathOnly.value = false;
  if (!collapsed.value.size) return;
  const next = new Set(collapsed.value);
  for (const id of requestedPath.value) if (id !== requested) next.delete(id);
  if (next.size !== collapsed.value.size) collapsed.value = next;
}, { immediate: true });

const collapsibleAutosaves = computed(() => (props.tree?.revisions ?? []).filter(revision =>
  revision.kind === "autosave" && !isProvisional(revision) &&
  revision.revisionId !== props.tree?.effectiveRevisionId && !requestedPath.value.has(revision.revisionId) &&
  (childMap.value.get(revision.revisionId)?.length ?? 0) <= 1).length);

const hasBranch = computed(() =>
  [...childMap.value.values()].some((children) => children.length > 1));

watch(() => props.tree?.documentId, () => { pathOnly.value = false; });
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
        fork: split ? revisionLabel(revision) : childFork });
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

watch(
  [() => props.requestedRevisionId, rows],
  async ([requestedRevisionId, next]) => {
    if (!requestedRevisionId || !next.some((row) => row.revision.revisionId === requestedRevisionId)) return;
    focusedRevisionId.value = requestedRevisionId;
    await nextTick();
    const target = treeItem(requestedRevisionId);
    target?.focus();
    target?.scrollIntoView?.({ block: "nearest" });
  },
  { immediate: true },
);

async function locateCurrent() {
  const id = props.tree?.effectiveRevisionId;
  if (!id) return;
  collapsed.value = new Set([...collapsed.value].filter(key => !effectivePath.value.has(key)));
  await nextTick();
  const target = treeItem(id);
  target?.focus();
  target?.scrollIntoView?.({ block: "nearest" });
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

function formatDate(value: string): string {
  return revisionTimeFormat.value.format(new Date(value));
}

function isProvisional(revision: FileRevisionV2): boolean {
  return revision.revisionOrdinal === 0;
}

function revisionLabel(revision: FileRevisionV2): string {
  if (revision.formalVersion !== null) return `V${revision.formalVersion}`;
  if (isProvisional(revision)) return `p${revision.localSequence}`;
  return `r${revision.revisionOrdinal}`;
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
const pairCopyFeedback = ref<{ key: string; succeeded: boolean } | null>(null);
function revisionPair(historicalRevisionId: string): string {
  const { documentId, effectiveRevisionId } = props.tree!;
  return JSON.stringify({ documentId, historicalRevisionId, effectiveRevisionId });
}

async function copyRevisionPair(historicalRevisionId: string): Promise<void> {
  if (!props.tree?.effectiveRevisionId || !props.copyText) return;
  const key = revisionPair(historicalRevisionId);
  try {
    await props.copyText(key);
    pairCopyFeedback.value = { key, succeeded: true };
  } catch {
    pairCopyFeedback.value = { key, succeeded: false };
  }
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
const copyFeedback = ref<{ changeId: string; succeeded: boolean } | null>(null);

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
  copyFeedback.value = null;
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
  const sessionId = props.diffResult?.session?.sessionId;
  let succeeded = false;
  try {
    await props.copyText(text);
    succeeded = true;
  } catch {
    // Keep the raw location available for selection if the native clipboard fails.
    if (props.diffResult?.session?.sessionId === sessionId && !isExpanded(change)) toggleExpanded(change);
  }
  if (props.diffResult?.session?.sessionId === sessionId) copyFeedback.value = { changeId: change.changeId, succeeded };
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
        <ul class="diff-coverage" aria-label="覆盖度">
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
          <NButton v-if="copyText" size="tiny" quaternary data-testid="diff-copy-location" aria-live="polite" @click="copyLocation(change)">
            {{ t(copyFeedback?.changeId !== change.changeId ? 'workspaceV2.fileTree.diff.copyLocation'
              : copyFeedback.succeeded ? 'workspaceV2.fileTree.diff.locationCopied' : 'workspace.clipboard.copy.failed') }}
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
      :data-has-branch="hasBranch"
    >
      <div
        v-for="(row, index) in rows"
        :key="row.revision.revisionId"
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
        :tabindex="focusedRevisionId === row.revision.revisionId ? 0 : -1"
        :data-revision-id="row.revision.revisionId"
        :style="{ '--tree-lane': pathOnly ? 0 : row.lane }"
        @focus="focusedRevisionId = row.revision.revisionId"
        @keydown="onKeydown($event, row, index)"
      >
        <button
          class="tree-toggle"
          :class="{ hidden: !row.hasChildren }"
          :aria-label="row.expanded ? t('workspaceV2.fileTree.collapse') : t('workspaceV2.fileTree.expand')"
          :tabindex="-1"
          @click="toggle(row.revision.revisionId)"
          @keydown.stop
        >
          <ChevronDown v-if="row.expanded" :size="13" />
          <ChevronRight v-else :size="13" />
        </button>
        <span class="tree-node" aria-hidden="true"></span>
        <div class="tree-copy">
          <span>
            <strong>
              {{ revisionLabel(row.revision) }}
            </strong>
            <small v-if="row.fork && !pathOnly" class="fork-origin"><GitBranch :size="12" />{{ t("workspaceV2.fileTree.from", { version: row.fork }) }}</small>
            <NTag v-if="row.effective" size="small" type="success">{{ t("workspaceV2.fileTree.effective") }}</NTag>
            <NTag v-if="isProvisional(row.revision)" size="small" type="warning">{{ t("workspaceV2.fileTree.provisional") }}</NTag>
            <NTag v-else-if="row.revision.kind === 'restore'" size="small" type="warning">{{ t("workspaceV2.fileTree.restored") }}</NTag>
            <NTag v-else-if="row.revision.kind === 'autosave'" size="small">{{ t("workspaceV2.fileTree.autosave") }}</NTag>
          </span>
          <small>{{ formatDate(row.revision.createdAt) }} · {{ revisionAuthor(row.revision.createdBy) }}</small>
          <p v-if="row.revision.comment">{{ revisionComment(row.revision.comment) }}</p>
        </div>
        <div class="tree-actions">
          <NButton
            v-if="canCompare && !isProvisional(row.revision) && !row.effective"
            size="tiny"
            quaternary
            :loading="diffPhase === 'busy'"
            :disabled="busy || diffPhase === 'busy'"
            data-testid="compare-revision"
            @click="compareRevision(row.revision)"
            @keydown.stop
          >
            {{ t("workspaceV2.fileTree.diff.compare") }}
          </NButton>
          <NButton
            v-if="canCompare && copyText && tree?.effectiveRevisionId && !isProvisional(row.revision) && !row.effective"
            size="tiny"
            quaternary
            :disabled="busy"
            data-testid="file-history-copy-version-pair"
            aria-live="polite"
            @click="copyRevisionPair(row.revision.revisionId)"
            @keydown.stop
          >
            {{ t(pairCopyFeedback?.key !== revisionPair(row.revision.revisionId) ? 'workspaceV2.fileTree.diff.copyPair'
              : pairCopyFeedback.succeeded ? 'workspaceV2.fileTree.diff.pairCopied' : 'workspace.clipboard.copy.failed') }}
          </NButton>
          <NButton
            v-if="!isProvisional(row.revision)"
            size="tiny"
            quaternary
            :disabled="busy"
            @click="emit('upgrade', row.revision)"
            @keydown.stop
          >
            <template #icon><NIcon><Sparkles /></NIcon></template>
            {{ t(childMap.has(row.revision.revisionId) ? "workspaceV2.fileTree.branch" : "workspaceV2.fileTree.upgrade") }}
          </NButton>
          <NButton
            v-if="!isProvisional(row.revision) && (!row.effective || row.revision.formalVersion === null)"
            size="tiny"
            quaternary
            type="warning"
            :disabled="busy"
            @click="emit('restore', row.revision)"
            @keydown.stop
          >
            <template #icon><NIcon><RotateCcw /></NIcon></template>
            {{ t(row.revision.formalVersion === null ? "workspaceV2.fileTree.promote" : "workspaceV2.fileTree.restore") }}
          </NButton>
          <NButton
            v-if="!isProvisional(row.revision) && !childMap.has(row.revision.revisionId) && !row.effective"
            size="tiny"
            quaternary
            :disabled="busy"
            @click="emit('activate', row.revision)"
            @keydown.stop
          >
            {{ t("workspaceV2.fileTree.activate") }}
          </NButton>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.file-revision-tree { min-height: 0; }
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
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--vt-border);
  background: var(--vt-bg-subtle);
}
.file-revision-tree > div[aria-live] > .n-alert { margin: 10px 12px 0; }
.diff-busy-content { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.file-revision-tree > header > div { display: flex; min-width: 0; flex-direction: column; }
.file-revision-tree header strong { font-weight: 580; }
.file-revision-tree header small { color: var(--vt-fg-muted); font-size: var(--vt-font-caption); }
.tree-empty { display: flex; min-height: 240px; align-items: center; justify-content: center; flex-direction: column; color: var(--vt-fg-muted); text-align: center; }
.tree-empty strong { margin-top: 8px; color: var(--vt-fg-secondary); }
.tree-empty p { max-width: 280px; margin: 4px 0; font-size: var(--vt-font-caption); }
.tree-rows { padding: 4px 0 18px; }
.fork-origin { display: inline-flex; align-items: center; gap: 3px; }
.tree-row:not(:last-child)::before {
  content: "";
  position: absolute;
  inset-block: 17px -17px;
  left: calc(37px + min(4, var(--tree-lane)) * 12px);
  border-left: 1px solid var(--vt-border-strong);
}
.tree-row.effective-path::before { border-color: var(--vt-color-primary-200); }
.tree-row.effective .tree-node { background: var(--vt-color-primary-500); }
.tree-row {
  position: relative;
  display: grid;
  grid-template-columns: 18px 14px minmax(100px, 1fr);
  align-items: start;
  gap: 5px;
  min-height: 62px;
  padding: 8px 10px 8px calc(10px + min(4, var(--tree-lane)) * 12px);
  outline: none;
}
.tree-row.requested {
  background: color-mix(in srgb, var(--vt-color-primary-500) 10%, transparent);
  box-shadow: inset 3px 0 var(--vt-color-primary-500);
}
.tree-row:focus-visible { box-shadow: inset 0 0 0 2px var(--vt-focus-ring); }
.tree-row.effective { background: var(--vt-color-primary-50); }
:root.dark .tree-row.effective { background: rgba(91, 139, 255, .12); }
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
.tree-toggle.hidden { visibility: hidden; }
.tree-node {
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
.tree-actions { grid-column: 3; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-start; gap: 2px; }
@media (max-width: 480px) {
  .tree-row { grid-template-columns: 16px 12px minmax(80px, 1fr); }
  .tree-actions { grid-column: 3; justify-content: flex-start; }
}
</style>
