<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { NAlert, NButton, NInput, NModal, type InputInst } from "naive-ui";
import type { DocumentEntry } from "@/contracts/documentListPage";
import { t } from "@/i18n";

const props = defineProps<{
  initialName: string;
  entries: readonly DocumentEntry[];
  existingNames: readonly string[];
  busy: boolean;
  error: string;
  blocked: boolean;
}>();
const emit = defineEmits<{ confirm: [trimmedName: string]; close: [] }>();

const draft = ref(props.initialName);
const name = computed(() => draft.value.trim());
const nameIssue = computed(() => {
  if (/\p{Cc}/u.test(draft.value)) return "documentLedger.nameControl";
  if (!name.value) return "documentLedger.nameRequired";
  if (name.value.length > 128) return "documentLedger.nameTooLong";
  if (props.existingNames.includes(name.value)) return "documentLedger.nameExists";
  return null;
});
const submitting = ref(false);
const locked = computed(() => props.busy || submitting.value);
const canConfirm = computed(() => !locked.value && !props.blocked && !nameIssue.value);

const input = ref<InputInst | null>(null);
watch(input, async (instance) => {
  if (!instance) return;
  await nextTick();
  if (!locked.value && instance === input.value) {
    instance.focus();
    instance.select();
  }
}, { flush: "post" });

async function confirm(): Promise<void> {
  if (!canConfirm.value) return;
  // Keep the dialog locked while the parent's busy state reaches this component.
  submitting.value = true;
  emit("confirm", name.value);
  await nextTick();
  submitting.value = false;
}

function onEnter(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  // The opening button may regain focus before Enter's default click.
  event.preventDefault();
  if (!event.repeat) void confirm();
}

function close(): void {
  if (!locked.value) emit("close");
}
</script>

<template>
  <NModal
    :show="true"
    preset="card"
    class="document-ledger-dialog"
    style="width: min(720px, calc(100vw - 32px))"
    :title="t('documentLedger.title')"
    :auto-focus="false"
    :closable="!locked"
    :mask-closable="!locked"
    :close-on-esc="!locked"
    @update:show="shown => { if (!shown) close(); }"
  >
    <div class="ledger-body" data-testid="document-ledger-dialog">
      <div class="ledger-field">
        <label for="document-ledger-table-name">{{ t("documentLedger.tableName") }}</label>
        <NInput
          ref="input"
          v-model:value="draft"
          :disabled="locked || blocked"
          :status="nameIssue ? 'error' : undefined"
          :input-props="{
            id: 'document-ledger-table-name',
            'aria-invalid': !!nameIssue,
            'aria-describedby': nameIssue ? 'document-ledger-name-feedback' : undefined,
          }"
          data-testid="document-ledger-name"
          @keydown.enter="onEnter"
        />
        <p v-if="nameIssue" id="document-ledger-name-feedback" class="ledger-feedback" role="alert">
          {{ t(nameIssue) }}
        </p>
      </div>

      <NAlert v-if="props.error" type="error" role="alert" class="ledger-error">
        {{ props.error }}
      </NAlert>

      <div class="ledger-preview">
        <p id="document-ledger-selection" class="ledger-selection">
          {{ t("documentLedger.selected", { count: props.entries.length }) }}
        </p>
        <div class="ledger-rows" tabindex="0" role="region" aria-labelledby="document-ledger-selection">
          <table>
            <colgroup>
              <col class="ledger-file-column" />
              <col />
              <col class="ledger-version-column" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">{{ t("documentLedger.fileName") }}</th>
                <th scope="col">{{ t("documentLedger.recordedPath") }}</th>
                <th scope="col">{{ t("documentLedger.recordedVersion") }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="entry in props.entries" :key="entry.documentId" data-testid="document-ledger-row">
                <th scope="row"><bdi>{{ entry.displayName }}</bdi></th>
                <td><bdi>{{ entry.relativePath }}</bdi></td>
                <td><bdi>{{ entry.versionLabel || entry.effectiveRevisionId }}</bdi></td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="ledger-description">{{ t("documentLedger.referenceHint") }}</p>
        <p class="ledger-description">{{ t("documentLedger.snapshotHint") }}</p>
      </div>
    </div>

    <template #footer>
      <div class="ledger-actions">
        <NButton :disabled="locked" data-testid="document-ledger-cancel" @click="close">
          {{ t(blocked ? "common.close" : "common.cancel") }}
        </NButton>
        <NButton
          type="primary"
          :disabled="!canConfirm"
          :loading="props.busy"
          data-testid="document-ledger-confirm"
          @click="confirm"
        >
          {{ t("documentLedger.confirm") }}
        </NButton>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
.ledger-body {
  display: grid;
  gap: var(--vt-space-4);
  max-height: max(8rem, calc(100dvh - 176px));
  overflow-y: auto;
  padding: 1px 2px;
}

.ledger-field,
.ledger-preview {
  display: grid;
  gap: var(--vt-space-2);
}

.ledger-field label,
.ledger-selection {
  font-weight: 600;
}

.ledger-feedback,
.ledger-selection,
.ledger-description {
  margin: 0;
}

.ledger-feedback {
  color: var(--vt-color-danger-600);
  font-size: var(--vt-font-caption);
}

.ledger-error {
  overflow-wrap: anywhere;
}

.ledger-rows {
  max-height: clamp(7rem, 38dvh, 24rem);
  overflow: auto;
  border: 1px solid var(--vt-border);
  border-radius: var(--vt-radius-md);
}

.ledger-rows:focus-visible {
  outline: 2px solid var(--vt-focus-ring);
  outline-offset: -2px;
}

.ledger-rows table {
  width: 100%;
  border-spacing: 0;
  table-layout: fixed;
  text-align: start;
}

.ledger-file-column {
  width: 30%;
}

.ledger-version-column {
  width: 24%;
}

.ledger-rows th,
.ledger-rows td {
  padding: var(--vt-space-2);
  overflow-wrap: anywhere;
  text-align: start;
  vertical-align: top;
}

.ledger-rows thead th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--vt-bg-subtle);
  color: var(--vt-fg-secondary);
  font-size: var(--vt-font-caption);
  border-bottom: 1px solid var(--vt-border);
}

.ledger-rows tbody tr + tr > * {
  border-top: 1px solid var(--vt-border);
}

.ledger-rows tbody th {
  font-weight: 600;
}

.ledger-rows bdi {
  white-space: break-spaces;
}

.ledger-description {
  color: var(--vt-fg-secondary);
  font-size: var(--vt-font-caption);
}

.ledger-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--vt-space-2);
}

@media (max-width: 560px) {
  /* Give paths their own line so a long directory remains readable. */
  .ledger-rows table,
  .ledger-rows thead,
  .ledger-rows tbody {
    display: block;
  }

  .ledger-rows thead {
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--vt-bg-subtle);
    border-bottom: 1px solid var(--vt-border);
  }

  .ledger-rows tr {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 6rem;
  }

  .ledger-rows thead th {
    position: static;
    border: 0;
  }

  .ledger-rows tr > :first-child {
    padding-bottom: 2px;
  }

  .ledger-rows tr > :nth-child(2) {
    grid-row: 2;
    grid-column: 1 / -1;
    padding-top: 0;
    color: var(--vt-fg-secondary);
    font-size: var(--vt-font-caption);
  }

  .ledger-rows tr > :last-child {
    padding-bottom: 2px;
    text-align: end;
  }

  .ledger-rows tbody tr + tr > :nth-child(2) {
    border: 0;
  }
}
</style>
