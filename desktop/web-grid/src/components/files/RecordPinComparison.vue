<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { NButton } from "naive-ui";
import type { RecordPin } from "@/contracts";
import { t } from "@/i18n";
import { revisionLabel } from "@/i18n/formatRevision";
import { useHostBridge } from "@/services/bridgeContext";
import { createClipboardService } from "@/services/clipboardService";
import { createDocumentDiffSession } from "@/services/documentDiffSession";
import { documentGrantExpired } from "@/composables/useFileTransfers";
import { createDocumentDiffState } from "@/stores/documentDiffState";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import DocumentDiffPanel from "./DocumentDiffPanel.vue";

const props = defineProps<{ pin: RecordPin; entryHandle: string }>();
const emit = defineEmits<{ back: []; refresh: []; grantExpired: [] }>();
const body = ref<HTMLElement | null>(null);
const bridge = useHostBridge();
const workspace = useWorkspaceSessionStore();
const state = reactive(createDocumentDiffState());
const comparison = createDocumentDiffSession(bridge, state, () => workspace.sessionEpoch);
const copyLocation = (text: string) => createClipboardService(bridge).writeText(text);
const ready = computed(() => state.diffResult?.session ?? null);

onMounted(() => {
  body.value?.focus({ preventScroll: true });
  const { pinned, effective } = props.pin.versions;
  if (!pinned || !effective || workspace.isTransitioning) return;
  void comparison.compare({
    entryHandle: props.entryHandle, historicalRevisionId: pinned.revisionId,
    expectedEffectiveRevisionId: effective.revisionId, operationId: crypto.randomUUID(),
  }, error => {
    if (documentGrantExpired(error)) emit("grantExpired");
  });
});

onBeforeUnmount(() => {
  const pending = state.diffPhase === "busy" ? state.diffTarget : null;
  comparison.dispose();
  if (pending) {
    const { entryHandle, operationId } = pending;
    void bridge.request("document.diffCancelRequested", { entryHandle, operationId })
      .catch(error => console.warn("Could not cancel the retired record comparison", error));
  }
});
</script>

<template>
  <section ref="body" class="comparison" data-testid="record-pin-comparison" tabindex="-1"
    :aria-label="t('files.results.comparePin')">
    <header>
      <NButton size="small" data-testid="record-pin-return" @click="emit('back')">
        {{ t("files.results.backToPins") }}
      </NButton>
      <strong>{{ pin.title || pin.recordId }}</strong>
      <span v-if="pin.summary">{{ pin.summary }}</span>
      <small v-if="pin.title">{{ pin.recordId }}</small>
    </header>
    <div class="source">{{ pin.versions.relativePath }}</div>
    <div v-if="pin.versions.pinned && pin.versions.effective" class="versions">
      <strong>{{ t("files.results.pinLabel", { version: revisionLabel(pin.versions.pinned) }) }}</strong>
      <span aria-hidden="true">→</span>
      <strong>{{ t("files.results.currentLabel", { version: revisionLabel(pin.versions.effective) }) }}</strong>
    </div>
    <div class="result">
      <template v-if="state.diffPhase === 'failed' && state.diffError === 'stale'">
        <p role="alert" data-testid="diff-result">{{ t("files.results.pinChanged") }}</p>
        <NButton size="small" data-testid="record-pins-refresh" @click="emit('refresh')">
          {{ t("files.results.refresh") }}
        </NButton>
      </template>
      <DocumentDiffPanel v-else :diff-phase="state.diffPhase" :diff-result="state.diffResult"
        :diff-changes="state.diffChanges" :diff-next-cursor="state.diffNextCursor"
        :diff-page-busy="state.diffPageBusy" :diff-error="state.diffError"
        :diff-export-busy="state.diffExportBusy" :diff-export-outcome="state.diffExportOutcome"
        :diff-export-error="state.diffExportError" :diff-document-path="pin.versions.relativePath"
        :copy-text="copyLocation" @cancel-compare="emit('back')" @close-compare="emit('back')"
        @next-page="ready && comparison.readPage(ready.sessionId, state.diffNextCursor, 50)"
        @export-compare="format => ready && comparison.exportDiff(ready.sessionId, format)" />
    </div>
  </section>
</template>

<style scoped>
.comparison { width: 100%; min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
header, .versions { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; }
header small, .source { color: var(--vt-fg-muted); }
.source { white-space: pre-wrap; }
.result { max-height: min(52vh, 560px); overflow: auto; }
</style>
