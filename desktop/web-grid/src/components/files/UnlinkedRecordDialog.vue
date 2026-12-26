<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NButton, NModal } from "naive-ui";
import type { RecordDocumentSummary, UnlinkedRecord, UnlinkedRecordPage } from "@/contracts";
import type { RecordFileSource } from "@/content/recordFileSource";
import { t } from "@/i18n";
import { useHostBridge } from "@/services/bridgeContext";

const props = defineProps<{ source: RecordFileSource; summary: RecordDocumentSummary }>();
const emit = defineEmits<{ close: []; refresh: []; locate: [recordId: string] }>();
const bridge = useHostBridge();
const limit = 50;
const count = props.summary.matchedRecords - props.summary.linkedRecords;
const page = shallowRef<UnlinkedRecordPage | null>(null);
const body = ref<HTMLElement | null>(null);
const loading = ref(false);
const problem = ref<"changed" | "readError" | null>(null);
let closed = false;

function close(): void {
  closed = true;
  emit("close");
}
onBeforeUnmount(() => { closed = true; });
onMounted(async () => {
  void read(0);
  // While the first page loads, the modal's focus sentinel is hidden from screen readers.
  await nextTick();
  if (!closed) body.value?.focus({ preventScroll: true });
});

function validPage(value: unknown, offset: number): value is UnlinkedRecordPage {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<UnlinkedRecordPage>;
  return data.tableId === props.source.scope.tableId && data.offset === offset
    && Number.isSafeInteger(data.matchedRecords) && Number.isSafeInteger(data.linkedRecords)
    && typeof data.version === "string" && data.version !== "" && Array.isArray(data.items)
    && data.items.every((row: UnlinkedRecord) => row && typeof row.recordId === "string" && row.recordId
      && (typeof row.title === "string" || row.title === null)
      && (typeof row.summary === "string" || row.summary === null));
}

// Only retain one page. Check the observed table and link revisions before
// switching pages or opening a row, even when the total did not change.
async function read(offset: number, target?: UnlinkedRecord): Promise<void> {
  if (closed || loading.value) return;
  loading.value = true;
  const previous = page.value;
  try {
    const data = await bridge.request("document.unlinkedRecordsRequested", {
      recordScope: props.source.scope, labelFields: props.source.labelFields ?? [], offset, limit,
    });
    if (closed) return;
    if (!validPage(data, offset)) {
      problem.value = "readError";
    } else if (data.matchedRecords !== props.summary.matchedRecords || data.linkedRecords !== props.summary.linkedRecords
      || (previous && data.version !== previous.version)) {
      problem.value = "changed";
    } else if (data.items.length !== Math.min(limit, count - offset)
      || new Set(data.items.map(row => row.recordId)).size !== data.items.length) {
      problem.value = "readError";
    } else if (target) {
      const current = data.items[previous?.items.indexOf(target) ?? -1];
      if (current?.recordId !== target.recordId || current.title !== target.title || current.summary !== target.summary) {
        problem.value = "changed";
      } else emit("locate", current.recordId);
    } else {
      page.value = data;
    }
  } catch {
    if (!closed) problem.value = "readError";
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <NModal :show="true" :auto-focus="false" preset="card" :title="t('files.results.unlinked')" style="width: min(580px, 94vw)"
    @update:show="value => { if (!value) close(); }">
    <div ref="body" class="unlinked-records" data-testid="unlinked-records" tabindex="-1"
      role="group" :aria-label="t('files.results.unlinked')" :aria-busy="loading">
      <div class="hint">{{ t("files.results.unlinkedHint", { table: source.title }) }}</div>
      <template v-if="problem">
        <div role="alert">{{ problem === "changed" ? t("files.results.changed") : t("files.results.readError") }}</div>
        <NButton size="small" data-testid="unlinked-refresh" @click="emit('refresh')">{{ t("files.results.refresh") }}</NButton>
      </template>
      <template v-else-if="page">
        <div :key="page.offset" class="rows">
          <button v-for="row in page.items" :key="row.recordId" type="button" class="record"
            data-testid="unlinked-record" :disabled="loading" @click="read(page.offset, row)">
            <span class="labels">
              <strong>{{ row.title || row.summary || t("files.results.noText") }}</strong>
              <span v-if="row.title && row.summary">{{ row.summary }}</span>
              <small>{{ row.recordId }}</small>
            </span>
            <span class="action">{{ t("files.results.locate") }}</span>
          </button>
        </div>
        <div class="footer">
          <span role="status">{{ loading ? t("files.results.checking") : t("files.results.range", {
            start: page.offset + 1, end: page.offset + page.items.length, total: count,
          }) }}</span>
          <NButton size="small" data-testid="unlinked-previous" :disabled="loading || !page.offset"
            @click="read(page.offset - limit)">{{ t("files.results.previous") }}</NButton>
          <NButton size="small" data-testid="unlinked-next" :disabled="loading || page.offset + limit >= count"
            @click="read(page.offset + limit)">{{ t("files.results.next") }}</NButton>
        </div>
      </template>
      <span v-else role="status">{{ t("files.results.checking") }}</span>
    </div>
  </NModal>
</template>

<style scoped>
.unlinked-records { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; }
.hint, small { color: var(--vt-fg-muted); overflow-wrap: anywhere; }
.rows { width: 100%; max-height: min(50vh, 460px); overflow: auto; }
.record { display: flex; align-items: center; gap: 14px; width: 100%; padding: 9px 10px; text-align: left;
  background: transparent; border: 0; border-bottom: 1px solid var(--vt-border); font: inherit; color: inherit; cursor: pointer; }
.record:hover, .record:focus-visible { background: var(--vt-color-primary-50); }
.record:focus-visible { outline: 2px solid var(--vt-focus-ring); outline-offset: -2px; }
.record:disabled { cursor: progress; }
.labels { display: grid; min-width: 0; gap: 2px; overflow-wrap: anywhere; }
.action { flex: none; margin-left: auto; color: var(--vt-fg-accent); }
.footer { display: flex; width: 100%; align-items: center; flex-wrap: wrap; gap: 8px; }
.footer > span { margin-right: auto; }
</style>
