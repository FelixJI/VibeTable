<script setup lang="ts">
/**
 * PastePanel — pure-presentation panel for the two-phase paste flow.
 *
 * Reads `pasteStore` (phase, plan, result, summaryText, acked) and `uiStore`
 * (pastePanelOpen) and EMITS user intent (confirm / cancel). It does NOT call
 * `pasteService` — `WorkspaceView` translates `confirm` into the apply call.
 *
 * The shell is a standard NModal (mask + focus trap + autofocus); the card
 * content is kept as-is. Keyboard/overlay dismissal routes through
 * `requestCancel`, so it stays locked while an apply is awaiting the
 * authoritative host receipt.
 *
 * Note: the brief template used an "overflow" phase for a redirect UI; the real
 * `pasteStore.PastePhase` includes "overflow" too (set when `plan.overflow`
 * is true), so that branch renders the redirect hint as designed.
 */
import { computed } from "vue";
import { NCard, NModal, NButton, NSpace, NCheckbox, NIcon, NTag, NText } from "naive-ui";
import { X } from "@lucide/vue";
import PasteChanges from "./PasteChanges.vue";
import { usePasteStore } from "@/stores/pasteStore";
import { useUiStore } from "@/stores/uiStore";
import { errorsByRow } from "@/stores/pasteFlowHelpers";
import { t } from "@/i18n";

const paste = usePasteStore();
const ui = useUiStore();

const emit = defineEmits<{
  confirm: [];
  cancel: [];
}>();

const titleKey = computed(() => {
  if (paste.origin === "transform") {
    if (paste.phase === "applied") return "transform.result";
    if (paste.phase === "error") return "transform.error";
    return "transform.pending";
  }
  if (paste.phase === "applied") return "paste.title.result";
  if (paste.phase === "error") return "paste.title.error";
  return "paste.title.preview";
});

const diagnostics = computed(() => errorsByRow(paste.plan));
const finished = computed(() => paste.phase === "applied");
const preview = computed(() => (paste.phase === "previewing" || paste.phase === "applying") ? paste.plan : null);
const undoHint = computed(() => {
  if (finished.value && paste.result?.outcome === "committed" && paste.result.updatedRowKeys.length) {
    return paste.result.undo && paste.result.dataRevision ? "paste.undo.ready" : "paste.undo.unavailable";
  }
  if (!hasError.value && preview.value?.summary.updateRows) {
    return preview.value.canUndo ? "paste.undo.preview" : "paste.undo.none";
  }
  return null;
});

const hasWarning = computed(() =>
  diagnostics.value.some((g) => g.diagnostics.some((d) => d.severity === "warning")),
);

const hasError = computed(() =>
  (paste.plan?.summary.errorCount ?? 0) > 0
  || diagnostics.value.some((g) => g.diagnostics.some((d) => d.severity === "error")),
);

const canConfirm = computed(() =>
  paste.phase === "previewing"
  && !hasError.value
  && (!hasWarning.value || paste.acked),
);

// An apply request is already committed to the host and cannot be cancelled.
// Keeping dismissal disabled until the authoritative result arrives prevents
// a late `table.pasteApplied` receipt from reopening a panel the user just
// closed and makes the terminal state explicit to automation/accessibility.
const canDismiss = computed(() => paste.phase !== "applying");

function requestCancel(): void {
  if (!canDismiss.value) return;
  // Close the surface in the same event turn. The parent still owns/reset the
  // paste workflow through the cancel event, but visibility must not depend
  // on a parent render round-trip (notably from NCard's header-extra slot).
  ui.closePastePanel();
  emit("cancel");
}
</script>

<template>
  <NModal
    :show="ui.pastePanelOpen"
    :mask-closable="false"
    :close-on-esc="canDismiss"
    @update:show="(value: boolean) => { if (!value) requestCancel(); }"
  >
    <NCard
      class="paste-panel"
      :class="{ 'with-preview': preview?.rows?.length }"
      :bordered="true"
      size="small"
      role="dialog"
      aria-modal="true"
      :aria-label="t(titleKey)"
      data-testid="paste-panel"
      :data-phase="paste.phase"
    >
      <template #header>{{ t(titleKey) }}</template>
      <template #header-extra>
        <NButton
          size="tiny"
          quaternary
          :aria-label="t(finished ? 'paste.done' : 'paste.cancel')"
          :title="t(finished ? 'paste.done' : 'paste.cancel')"
          :disabled="!canDismiss"
          data-testid="paste-close"
          @click.stop="requestCancel"
        >
          <template #icon><NIcon :size="15"><X /></NIcon></template>
        </NButton>
      </template>

      <div class="paste-body">
        <NText v-if="paste.error" type="error" role="alert" data-testid="paste-error">
          {{ paste.error }}
        </NText>
        <NText v-if="paste.summaryText" depth="3" data-testid="paste-summary">
          {{ paste.summaryText }}
        </NText>

        <PasteChanges v-if="preview?.rows?.length" :plan="preview" />
        <NText
          v-if="undoHint"
          data-testid="paste-undo-hint"
          :type="undoHint === 'paste.undo.none' || undoHint === 'paste.undo.unavailable' ? 'warning' : 'default'"
        >
          {{ t(undoHint) }}
        </NText>

        <div v-if="paste.phase === 'overflow'" class="paste-overflow" data-testid="paste-overflow">
          {{ t("paste.overflow") }}
        </div>

        <div v-if="!finished && diagnostics.length" class="paste-diagnostics" data-testid="paste-diagnostics">
          <div v-for="g of diagnostics" :key="g.rowIndex">
            <NTag
              v-for="(d, i) in g.diagnostics"
              :key="i"
              :type="d.severity === 'error' ? 'error' : 'warning'"
              size="small"
            >
              {{ t("paste.diagnostic.rowCol", { row: g.rowIndex + 1, col: d.columnIndex + 1, message: d.message }) }}
            </NTag>
          </div>
        </div>

        <NCheckbox
          v-if="hasWarning && preview"
          :checked="paste.acked"
          data-testid="paste-ack"
          @update:checked="paste.toggleAck()"
        >
          {{ t("paste.ack") }}
        </NCheckbox>
      </div>

      <template #action>
        <NSpace justify="end">
          <NButton
            size="small"
            :disabled="!canDismiss"
            data-testid="paste-cancel"
            @click.stop="requestCancel"
          >
            {{ t(finished ? "paste.done" : "paste.cancel") }}
          </NButton>
          <NButton
            v-if="!finished"
            size="small"
            type="primary"
            :disabled="!canConfirm"
            data-testid="paste-confirm"
            @click="emit('confirm')"
          >
            {{ t("paste.confirm") }}
          </NButton>
        </NSpace>
      </template>
    </NCard>
  </NModal>
</template>

<style scoped>
/* Standard NModal positioning centers the card; only the size stays fixed. */
.paste-panel {
  width: min(408px, calc(100vw - 32px));
  max-height: calc(100vh - 40px);
  box-shadow: var(--vt-shadow-3);
}
.paste-panel.with-preview { width: min(700px, calc(100vw - 32px)); }
.paste-panel :deep(.n-card__content) { min-height: 0; overflow-y: auto; }
.paste-body { display: grid; gap: 10px; overflow-wrap: anywhere; }
.paste-body > * { min-width: 0; }
.paste-diagnostics {
  max-height: 200px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: var(--vt-space-1);
  margin: var(--vt-space-2) 0;
}
.paste-overflow {
  background: rgba(255, 166, 0, 0.15);
  border: 1px solid var(--vt-color-warning);
  border-radius: var(--vt-radius-sm);
  padding: var(--vt-space-2);
  color: var(--vt-color-warning);
}
</style>
