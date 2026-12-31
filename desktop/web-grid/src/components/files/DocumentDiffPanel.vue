<script lang="ts">
import { computed, onScopeDispose, ref, type InjectionKey } from "vue";
import { t } from "@/i18n";

interface CopyFeedback {
  id: string;
  succeeded: boolean;
  successMessage: string;
}

export function createDocumentDiffClipboard() {
  const feedback = ref<CopyFeedback | null>(null);
  let copyRequest = 0;

  function clearCopyFeedback(): void {
    copyRequest += 1;
    feedback.value = null;
  }

  onScopeDispose(clearCopyFeedback);

  const copyAnnouncement = computed(() => {
    const result = feedback.value;
    return result ? t(result.succeeded ? result.successMessage : "workspace.clipboard.copy.failed") : "";
  });

  function copyStatus(id: string): boolean | undefined {
    const result = feedback.value;
    return result?.id === id ? result.succeeded : undefined;
  }

  // Only the latest clipboard action can post feedback or expand a failed location.
  async function copyValue(
    write: (text: string) => Promise<void>,
    text: string,
    id: string,
    successMessage: string,
  ): Promise<boolean | undefined> {
    clearCopyFeedback();
    const request = copyRequest;
    let succeeded = true;
    try {
      await write(text);
    } catch {
      succeeded = false;
    }
    if (request !== copyRequest) return;
    feedback.value = { id, succeeded, successMessage };
    return succeeded;
  }

  return { clearCopyFeedback, copyAnnouncement, copyStatus, copyValue };
}

export const DOCUMENT_DIFF_CLIPBOARD_KEY: InjectionKey<ReturnType<typeof createDocumentDiffClipboard>> =
  Symbol("documentDiffClipboard");
</script>

<script setup lang="ts">
import { inject, nextTick, watch, type CSSProperties } from "vue";
import { NAlert, NButton } from "naive-ui";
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

const props = withDefaults(defineProps<{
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
  diffPhase: "idle",
  diffResult: null,
  diffExportBusy: false,
  diffExportOutcome: null,
  diffExportError: null,
  diffDocumentPath: null,
});
const emit = defineEmits<{
  cancelCompare: [];
  closeCompare: [];
  nextPage: [];
  exportCompare: [format: DocumentDiffReportFormat];
}>();

const panel = ref<HTMLElement | null>(null);
const diffFeedback = ref<HTMLElement | null>(null);
const { clearCopyFeedback, copyAnnouncement, copyStatus, copyValue } = inject(
  DOCUMENT_DIFF_CLIPBOARD_KEY, createDocumentDiffClipboard, true,
);
watch([() => props.copyText, () => props.diffResult?.session?.sessionId], clearCopyFeedback);

function scrollFeedbackIntoView(): void {
  diffFeedback.value?.scrollIntoView?.({ block: "nearest" });
}

defineExpose({ scrollFeedbackIntoView });

function locationCopyLabel(changeId: string): string {
  const status = copyStatus("location:" + changeId);
  if (status === false) return t("workspace.clipboard.copy.failed");
  return t(status ? "workspaceV2.fileTree.diff.locationCopied" : "workspaceV2.fileTree.diff.copyLocation");
}

// A ready session still needs its first page. Until it is verified, a
// summary of zero groups must not be shown as a completed comparison.
const waiting = computed(() => props.diffPhase === "busy"
  || (props.diffPageBusy && !props.diffChanges?.length));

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
  void nextTick(() => {
    panel.value?.querySelectorAll("article[data-change-id]")[next]?.scrollIntoView?.({ block: "nearest" });
  });
}

async function copyLocation(change: DocumentDiffChange): Promise<void> {
  if (!props.copyText) return;
  const text = [props.diffDocumentPath, diffLocation(change), diffRawLocation(change)].filter(Boolean).join(" · ");
  const succeeded = await copyValue(props.copyText, text, "location:" + change.changeId, "workspaceV2.fileTree.diff.locationCopied");
  // Keep the raw location available for manual selection when the host fails.
  if (succeeded === false && !isExpanded(change)) toggleExpanded(change);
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
  <div ref="panel" class="document-diff-panel">
    <!-- A locale change must not announce every copy button. -->
    <span role="status" class="copy-status">{{ copyAnnouncement }}</span>
    <div ref="diffFeedback" class="diff-feedback" aria-live="polite">
      <NAlert
        v-if="waiting"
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
    <section v-if="!waiting && diffResult?.outcome === 'ready'" class="diff-details" data-testid="diff-details">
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
      <article v-for="(change, index) in filteredDiffChanges" :key="change.changeId"
        :data-change-id="change.changeId" :class="{ 'diff-current': index === diffPosition }" :aria-current="index === diffPosition ? 'true' : undefined">
        <header class="diff-change-header">
          <strong>{{ changeLabel(change) }} · {{ diffLocation(change) }}</strong>
          <NButton size="tiny" quaternary :aria-expanded="isExpanded(change)" data-testid="diff-expand" @click="toggleExpanded(change)">
            {{ t(isExpanded(change) ? 'workspaceV2.fileTree.diff.collapse' : 'workspaceV2.fileTree.diff.expand') }}
          </NButton>
          <NButton v-if="copyText" size="tiny" quaternary data-testid="diff-copy-location" @click="copyLocation(change)">
            {{ locationCopyLabel(change.changeId) }}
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
  </div>
</template>

<style scoped>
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
.diff-feedback > .n-alert { margin: 10px 12px 0; }
.diff-busy-content { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.diff-change-header strong { font-weight: 580; }
</style>
