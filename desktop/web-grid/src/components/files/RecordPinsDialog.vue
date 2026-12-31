<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NAlert, NButton, NModal } from "naive-ui";
import { documentGrantExpired, useFileExportStore, type ExportOutcome } from "@/composables/useFileTransfers";
import type { DocumentEntry } from "@/contracts/documentListPage";
import type { RecordDocumentSummary, RecordPin, RecordPinPage } from "@/contracts";
import { useContentModelService, type RecordPinAction } from "@/content/contentModelService";
import type { RecordFileSource } from "@/content/recordFileSource";
import { sameRecordPin, validPinPage } from "@/content/recordPins";
import { t } from "@/i18n";
import { revisionLabel } from "@/i18n/formatRevision";
import { useHostBridge } from "@/services/bridgeContext";
import { pinCopies } from "@/content/recordPinDelivery";
import RecordPinComparison from "./RecordPinComparison.vue";
import RecordPinDelivery from "./RecordPinDelivery.vue";

const props = defineProps<{
  source: RecordFileSource;
  summary: RecordDocumentSummary | null;
  topologyRevision: number | null;
  entries: readonly DocumentEntry[];
}>();
const emit = defineEmits<{ close: [refresh: boolean] }>();
const bridge = useHostBridge();
const service = useContentModelService();
const limit = 50;
const labelFields = props.source.labelFields ?? [];
const page = shallowRef<RecordPinPage | null>(null);
const body = ref<HTMLElement | null>(null);
const busy = ref(false);
const problem = ref<"pinChanged" | "pinReadError" | "pinGrantExpired" | null>(null);
const failed = ref<"open" | "compare" | null>(null);
const comparison = shallowRef<{ pin: RecordPin; entryHandle: string; trigger: HTMLElement } | null>(null);
const exporting = ref(false);
const delivery = shallowRef<(ExportOutcome & { linkId: string }) | null>(null);
const selected = ref<string[]>([]);
const selectedPins = computed(() => page.value?.items.filter(pin => selected.value.includes(pin.linkId)) ?? []);
const copies = computed(() => pinCopies(selectedPins.value));
const reviewing = ref(false);
const outcome = shallowRef<ExportOutcome | null>(null);
let replacedGrants = false;
let closed = false;

function current(): boolean {
  return !closed && !!props.summary && props.topologyRevision !== null && !problem.value;
}

function close(refresh = false): void {
  if (closed || exporting.value) return;
  closed = true;
  emit("close", refresh || replacedGrants);
}

onBeforeUnmount(() => { closed = true; });
onMounted(async () => {
  void read(0);
  await nextTick();
  if (!closed) body.value?.focus({ preventScroll: true });
});

async function query(offset: number, size: number): Promise<RecordPinPage | null> {
  const request = { recordScope: props.source.scope, labelFields, offset, limit: size };
  try {
    const data = await bridge.request("document.recordPinsRequested", request);
    if (!current()) return null;
    if (!validPinPage(data, request)) problem.value = "pinReadError";
    else if (data.version !== props.summary?.version || data.topologyRevision !== props.topologyRevision
      || (page.value && data.total !== page.value.total)) problem.value = "pinChanged";
    else return data;
  } catch {
    if (current()) problem.value = "pinReadError";
  }
  return null;
}

async function read(offset: number): Promise<void> {
  if (!current() || busy.value) return;
  busy.value = true;
  failed.value = null;
  delivery.value = null;
  try {
    const result = await query(offset, limit);
    if (result && current()) {
      selected.value = [];
      page.value = result;
    }
  } finally {
    busy.value = false;
  }
}

function previewSelection(): void {
  if (!current() || busy.value || comparison.value || !copies.value.length) return;
  delivery.value = null;
  failed.value = null;
  reviewing.value = true;
}

async function leaveSelection(): Promise<void> {
  if (busy.value) return;
  reviewing.value = false;
  if (outcome.value) selected.value = [];
  outcome.value = null;
  await nextTick();
  const focus = selected.value.length ? '[data-testid="record-pins-preview"]' : '[data-testid="record-pin-select"]';
  if (current()) body.value?.querySelector<HTMLElement>(focus)?.focus();
}

async function exportSelection(): Promise<void> {
  const reviewed = page.value;
  const pins = selectedPins.value;
  if (!current() || busy.value || !reviewing.value || outcome.value || !reviewed || !pins.length) return;
  busy.value = true;
  try {
    const selections = await service.prepareRecordPins(
      pins, replacedGrants ? null : props.entries, reviewed.topologyRevision, current, () => { replacedGrants = true; },
    );
    if (!current()) return;
    if (!selections) {
      problem.value = "pinChanged";
      return;
    }
    const fresh = await query(reviewed.offset, limit);
    if (!current() || !fresh) return;
    if (pins.some(pin => !sameRecordPin(pin, fresh.items.find(row => row.linkId === pin.linkId)))) {
      problem.value = "pinChanged";
      return;
    }
    exporting.value = true;
    const result = await useFileExportStore().submitRecordPins({
      action: "exportRevisions", version: reviewed.version, topologyRevision: reviewed.topologyRevision,
      query: { recordScope: props.source.scope, labelFields, offset: reviewed.offset, limit },
      selections,
    });
    // Keep the submitted receipt through list refreshes. The export
    // store discards replies from retired workspace sessions.
    if (closed || !result) return;
    if (result.grantExpired) grantExpired();
    else if (result.pinChanged) problem.value = "pinChanged";
    else outcome.value = result;
  } catch (error) {
    if (!current()) return;
    if (documentGrantExpired(error)) grantExpired();
    else if (!exporting.value) problem.value = "pinChanged";
    else outcome.value = { type: "error", message: t("files.transfer.exportUnknown"), needsCheck: true };
  } finally {
    exporting.value = false;
    busy.value = false;
  }
}

async function returnToPins(): Promise<void> {
  const target = comparison.value?.trigger;
  comparison.value = null;
  await nextTick();
  if (current()) target?.focus({ preventScroll: true });
}

function onShowChange(show: boolean): void {
  if (show) return;
  if (comparison.value && current()) void returnToPins();
  else close();
}

function pinLabel(pin: RecordPin): string {
  const { pinned, effective } = pin.versions;
  if (!pinned) return t(effective ? "files.results.pinMissing" : "files.results.originalMissing");
  return t("files.results.pinLabel", { version: revisionLabel(pinned) });
}

function actionLabel(label: string, pin: RecordPin, compare = false): string {
  const { effective, relativePath } = pin.versions;
  return [
    label, pinLabel(pin), compare && effective && t("files.results.currentLabel", { version: revisionLabel(effective) }),
    pin.title, pin.recordId, t(`recordLinks.role.${pin.role}`), relativePath,
  ].filter(Boolean).join(" · ");
}

function grantExpired(): void {
  if (!current()) return;
  comparison.value = null;
  replacedGrants = true;
  problem.value = "pinGrantExpired";
}

async function usePin(pin: RecordPin, index: number, action: RecordPinAction, event: MouseEvent): Promise<void> {
  if (!current() || busy.value || comparison.value || !pin.versions.pinned || !page.value) return;
  const trigger = event.currentTarget;
  const offset = page.value.offset + index;
  busy.value = true;
  failed.value = null;
  delivery.value = null;
  // An off-page grant replaces the visible list's handles. Ignore those
  // until the modal closes and the parent refreshes the original query.
  const visible = replacedGrants ? undefined : props.entries.find(entry => entry.documentId === pin.documentId);
  if (!visible) replacedGrants = true;
  try {
    const grant = await service.prepareRecordPin(pin, action, visible, current, async entry => {
      const result = await query(offset, 1);
      if (!result || !current()) return false;
      if (!sameRecordPin(pin, result.items[0]) || entry.effectiveRevisionId !== pin.versions.effective?.revisionId
        || entry.relativePath !== pin.versions.relativePath) {
        problem.value = "pinChanged";
        return false;
      }
      return true;
    });
    if (!grant || !current()) return;
    if (action === "open") {
      await grant.open();
      return;
    }
    if (action === "compare") {
      if (trigger instanceof HTMLElement) comparison.value = { pin, entryHandle: grant.entryHandle, trigger };
      else failed.value = "compare";
      return;
    }
    exporting.value = true;
    const result = await useFileExportStore().submitRevision(grant.entryHandle, pin.documentId, pin.revisionId);
    if (!current() || !result) return;
    if (result.grantExpired) grantExpired();
    else delivery.value = { ...result, linkId: pin.linkId };
  } catch (error) {
    if (!current()) return;
    if (documentGrantExpired(error)) grantExpired();
    else if (action === "export") {
      delivery.value = {
        linkId: pin.linkId, type: "error",
        message: exporting.value ? t("files.transfer.exportUnknown") : t("recordLinks.exportUnavailable"),
      };
    } else failed.value = action;
  } finally {
    exporting.value = false;
    busy.value = false;
  }
}
</script>

<template>
  <NModal :show="true" :auto-focus="false" preset="card" :title="t('files.results.pins')" style="width: min(720px, 94vw)"
    :closable="!exporting" :close-on-esc="!exporting" :mask-closable="!exporting"
    @update:show="onShowChange">
    <div ref="body" class="pin-review" data-testid="record-pins" tabindex="-1"
      role="group" :aria-label="t('files.results.pins')" :aria-busy="busy">
      <RecordPinComparison v-if="comparison && current()" :pin="comparison.pin"
        :entry-handle="comparison.entryHandle" @back="returnToPins" @refresh="close(true)"
        @grant-expired="grantExpired" />
      <RecordPinDelivery v-else-if="reviewing && (current() || exporting || outcome)"
        :table="source.title" :copies="copies" :stale="!current()"
        :links="selectedPins.length" :busy="busy" :outcome="outcome" @back="leaveSelection" @confirm="exportSelection" />
      <div v-else class="hint">{{ t("files.results.pinHint", { table: source.title }) }}</div>
      <template v-if="!current()">
        <div role="alert">{{ t(`files.results.${problem ?? "pinChanged"}`) }}</div>
        <NButton size="small" data-testid="record-pins-refresh" :disabled="exporting" @click="close(true)">
          {{ t("files.results.refresh") }}
        </NButton>
      </template>
      <template v-else-if="page && page.total">
        <div v-if="!comparison && !reviewing" class="scope">{{ t("files.pinExport.scope") }}</div>
        <div v-show="!comparison && !reviewing" :key="`pins-${page.offset}`" class="rows">
          <div v-for="(pin, index) in page.items" :key="pin.linkId" class="pin" data-testid="record-pin">
            <div class="details">
              <div class="record">
                <input v-if="pin.versions.pinned" v-model="selected" type="checkbox" :value="pin.linkId"
                  data-testid="record-pin-select" :disabled="busy"
                  :aria-label="actionLabel(t('files.pinExport.select'), pin)" />
                <strong>{{ pin.title || pin.summary || t("files.results.noText") }}</strong>
                <span v-if="pin.title && pin.summary">{{ pin.summary }}</span>
                <small>{{ pin.recordId }}</small>
              </div>
              <div class="file">
                <span class="role">{{ t(`recordLinks.role.${pin.role}`) }}</span>
                <span>{{ pin.versions.relativePath || pin.documentId }}</span>
              </div>
            </div>
            <div class="versions">
              <strong>{{ pinLabel(pin) }}</strong>
              <span v-if="pin.versions.effective">{{ t("files.results.currentLabel", { version: revisionLabel(pin.versions.effective) }) }}</span>
            </div>
            <div v-if="pin.versions.pinned" class="actions">
              <NButton size="small" data-testid="record-pin-compare" :disabled="busy"
                :aria-label="actionLabel(t('files.results.comparePin'), pin, true)"
                @click="usePin(pin, index, 'compare', $event)">{{ t("files.results.comparePin") }}</NButton>
              <NButton size="small" data-testid="record-pin-open" :disabled="busy"
                :aria-label="actionLabel(t('recordLinks.openPin'), pin)"
                @click="usePin(pin, index, 'open', $event)">{{ t("recordLinks.openPin") }}</NButton>
              <NButton size="small" data-testid="record-pin-export" :disabled="busy"
                :aria-label="actionLabel(t('recordLinks.exportFixed'), pin)"
                @click="usePin(pin, index, 'export', $event)">{{ t("recordLinks.exportFixed") }}</NButton>
            </div>
            <small v-else class="missing">{{ pin.revisionId }}</small>
            <NAlert v-if="delivery?.linkId === pin.linkId" class="delivery" :type="delivery.type"
              data-testid="record-pin-outcome" role="status">{{ delivery.message }}</NAlert>
          </div>
        </div>
        <div v-if="failed" role="alert">{{ t(failed === "open" ? "recordLinks.openPinnedFailed" : "files.results.compareUnavailable") }}</div>
        <NButton v-if="failed === 'compare'" size="small" data-testid="record-pins-refresh" @click="close(true)">
          {{ t("files.results.refresh") }}
        </NButton>
        <div v-if="!comparison && !reviewing" class="footer">
          <span role="status">{{ busy ? t("files.results.checking") : t("files.results.pinRange", {
            start: page.offset + 1, end: page.offset + page.items.length, total: page.total,
          }) }}</span>
          <template v-if="page.total > limit">
            <NButton size="small" data-testid="record-pins-previous" :disabled="busy || !page.offset"
              @click="read(page.offset - limit)">{{ t("files.results.previous") }}</NButton>
            <NButton size="small" data-testid="record-pins-next" :disabled="busy || page.offset + limit >= page.total"
              @click="read(page.offset + limit)">{{ t("files.results.next") }}</NButton>
          </template>
        </div>
        <div v-if="!comparison && !reviewing" class="footer">
          <span role="status">{{ t("files.pinExport.selected", { links: selectedPins.length }) }}</span>
          <NButton size="small" type="primary" data-testid="record-pins-preview"
            :disabled="busy || !selectedPins.length" @click="previewSelection">
            {{ t("files.pinExport.preview", { count: copies.length }) }}
          </NButton>
        </div>
      </template>
      <span v-else role="status">{{ t(page ? "files.results.noPins" : "files.results.checking") }}</span>
    </div>
  </NModal>
</template>

<style scoped>
.pin-review { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; overflow-wrap: anywhere; }
.hint, small, .versions span { color: var(--vt-fg-muted); }
.scope { font-size: var(--vt-font-caption); }
.record input { width: 17px; height: 17px; margin: 0; align-self: center; accent-color: var(--vt-fg-accent); }
.record input:focus-visible { outline: 2px solid var(--vt-fg-accent); outline-offset: 2px; }
.rows { width: 100%; max-height: min(48vh, 460px); padding-inline: 4px; box-sizing: border-box; overflow: auto; }
.pin { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: 16px; align-items: center;
  padding: 12px 0; border-bottom: 1px solid var(--vt-border); }
.delivery { grid-column: 1 / -1; min-width: 0; overflow-wrap: anywhere; }
.actions { display: grid; gap: 6px; }
.details, .versions { display: grid; gap: 4px; min-width: 0; }
.record, .file, .footer { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 8px; }
.file { white-space: pre-wrap; }
.role { color: var(--vt-fg-accent); }
.missing { width: 12ch; }
.footer { width: 100%; align-items: center; }
.footer > span { margin-right: auto; }
@media (max-width: 600px) {
  .pin { grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
  .details { grid-column: 1 / -1; }
  .missing { width: 20ch; }
}
</style>
