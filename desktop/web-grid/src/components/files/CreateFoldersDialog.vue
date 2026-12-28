<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NButton, NInput, NModal } from "naive-ui";
import { Folder } from "@lucide/vue";
import type { FolderCreation } from "@/composables/useFileTransfers";
import type { WorkspaceV2RpcResult } from "@/contracts/workspaceV2Bridge";
import { t } from "@/i18n";
import { requestWorkspaceV2UiAction } from "@/services/workspaceV2UiPort";
import { planFolderNames } from "./folderNames";

const props = defineProps<{ parent: string; busy: boolean; blocked: boolean; error: string }>();
const emit = defineEmits<{ cancel: []; edit: []; confirm: [plan: FolderCreation] }>();
const draft = ref("");
const batch = ref(false);
const editor = ref<HTMLElement>();
const results = ref<HTMLElement>();
const checking = ref(false);
const failed = ref(false);
const requireReview = ref(false);
const preview = shallowRef<WorkspaceV2RpcResult<"fileHistory.previewFolders"> | null>(null);
let generation = 0;

const plan = computed(() => planFolderNames(draft.value, props.parent));
const candidates = computed(() => plan.value.rows.filter(row => !row.issue).map(row => row.name));
const states = computed(() => new Map(preview.value?.targets.map(target => [target.name, target.state])));
const available = computed(() => preview.value?.targets.filter(target => target.state === "available").map(target => target.name) ?? []);
const invalid = computed(() => plan.value.tooMany || (!batch.value && !!plan.value.rows[0]?.issue));
const feedback = computed(() => {
  if (plan.value.tooMany) return t("files.folder.limit");
  if (invalid.value) return t("files.folder.invalidName");
  if (props.error) return props.error;
  if (failed.value) return t("files.folder.checkFailed");
  if (!batch.value && preview.value && !available.value.length) return t("files.folder.nameConflict");
  return "";
});
const locked = computed(() => props.busy || props.blocked || checking.value);
const canSubmit = computed(() => !locked.value && !invalid.value &&
  (preview.value ? available.value.length > 0 : candidates.value.length > 0));
const action = computed(() => {
  if (preview.value) return available.value.length === 1
    ? t("files.folder.commitOne")
    : t("files.folder.commit", { count: available.value.length });
  if (requireReview.value || failed.value) return t("files.folder.recheck");
  return t(batch.value ? "files.folder.preview" : "files.folder.create");
});

function invalidate(): void {
  generation++;
  checking.value = false;
  preview.value = null;
  failed.value = false;
}

watch([draft, batch], () => {
  invalidate();
  emit("edit");
}, { flush: "sync" });
watch(() => props.error, error => {
  if (error) {
    // Never submit again after a lost or rejected reply without showing
    // which names already exist on disk and in the workspace.
    requireReview.value = true;
    invalidate();
  }
}, { flush: "sync" });
watch(() => props.blocked, invalidate, { flush: "sync" });
onBeforeUnmount(invalidate);
watch([editor, batch], ([root, multi]) => {
  root?.querySelector<HTMLElement>(multi ? "textarea" : "input")?.focus();
}, { flush: "post" });
watch(preview, result => {
  if (result && batch.value) results.value?.focus();
}, { flush: "post" });

function paste(event: ClipboardEvent): void {
  if (batch.value || props.busy) return;
  const text = event.clipboardData?.getData("text/plain");
  if (!text || !/[\r\n\t]/.test(text)) return;
  event.preventDefault();
  const input = editor.value?.querySelector("input");
  const start = input?.selectionStart ?? draft.value.length;
  const end = input?.selectionEnd ?? start;
  batch.value = true;
  draft.value = draft.value.slice(0, start) + text + draft.value.slice(end);
}

function confirm(): void {
  if (!preview.value || !canSubmit.value) return;
  emit("confirm", {
    folder: props.parent, previewId: preview.value.previewId, names: available.value, batch: batch.value,
  });
}

async function submit(): Promise<void> {
  if (!canSubmit.value) return;
  if (preview.value) return confirm();
  const ticket = ++generation;
  const names = candidates.value;
  checking.value = true;
  failed.value = false;
  emit("edit");
  try {
    const result = await requestWorkspaceV2UiAction({
      method: "fileHistory.previewFolders", params: { folder: props.parent, names },
    });
    if (ticket !== generation) return;
    if (result.targets.length !== names.length || result.targets.some((row, i) => row.name !== names[i])) {
      throw new Error("folder preview does not match input");
    }
    preview.value = result;
  } catch {
    if (ticket === generation) failed.value = true;
  } finally {
    if (ticket === generation) checking.value = false;
  }
  if (ticket === generation && !batch.value && !requireReview.value && !preview.value?.missingParent) confirm();
}

function cancel(): void {
  if (props.busy) return;
  invalidate();
  emit("cancel");
}
</script>

<template>
  <NModal :show="true" :auto-focus="false" preset="card" style="width: min(560px, calc(100vw - 28px))"
    :title="t('files.folder.create')" :closable="!busy" :mask-closable="!busy" :close-on-esc="!busy"
    @update:show="value => { if (!value) cancel(); }">
    <div class="folder-form" data-testid="folder-dialog">
      <div class="destination">
        <Folder :size="16" aria-hidden="true" />
        <span>{{ t("files.folder.destination") }}</span>
        <strong dir="ltr">files/<bdi>{{ parent }}</bdi></strong>
      </div>
      <div class="folder-body">
        <div class="folder-label">
          <strong>{{ t(batch ? "files.folder.names" : "files.folder.name") }}</strong>
          <NButton v-if="!batch || !draft" size="tiny" text type="primary" :disabled="busy"
            data-testid="folder-mode" @click="batch = !batch">{{ t(batch ? "files.folder.single" : "files.folder.batch") }}</NButton>
        </div>
        <div ref="editor" @paste.capture="paste">
          <NInput v-model:value="draft" :type="batch ? 'textarea' : 'text'" :rows="4" :disabled="busy"
            :placeholder="t(batch ? 'files.folder.placeholder' : 'files.folder.name')"
            :status="feedback ? 'error' : undefined"
            :input-props="{
              'aria-label': t(batch ? 'files.folder.names' : 'files.folder.name'), 'aria-invalid': !!feedback,
              'aria-describedby': feedback ? 'folder-feedback' : 'folder-note',
            }"
            @keydown.enter="!batch && !$event.isComposing && submit()" />
        </div>
        <span id="folder-note">{{ t(batch && preview ? "files.folder.skip" : "files.folder.hint") }}</span>
        <template v-if="batch && !plan.tooMany && (plan.rows.length || plan.blankCount)">
          <div class="folder-summary" role="status">
            <span>{{ t("files.folder.review", { count: plan.rows.length, blank: plan.blankCount }) }}</span>
            <strong v-if="preview">{{ t("files.folder.result", { count: available.length, skipped: plan.rows.length - available.length }) }}</strong>
          </div>
          <ol v-if="plan.rows.length" ref="results" class="folder-list" tabindex="0" :aria-label="t('files.folder.names')">
            <li v-for="row in plan.rows" :key="row.line">
              <span class="line">{{ row.line }}</span>
              <bdi>{{ row.name }}</bdi>
              <span :class="{ problem: row.issue || states.get(row.name) === 'occupied' }">
                {{ t('files.folder.' + (row.issue ?? states.get(row.name) ?? "pending")) }}
              </span>
            </li>
          </ol>
        </template>
        <span v-if="!batch && preview && !available.length">{{ t('files.folder.' + preview.targets[0]!.state) }}</span>
        <span v-if="preview?.missingParent && available.length">{{ t("files.folder.missingParent") }}</span>
        <div v-if="feedback" id="folder-feedback" class="problem" role="alert">{{ feedback }}</div>
      </div>
    </div>
    <template #footer>
      <div class="folder-actions">
        <NButton :disabled="busy" @click="cancel">{{ t("common.cancel") }}</NButton>
        <NButton type="primary" data-testid="folder-submit" :disabled="!canSubmit" :loading="busy || checking"
          @click="submit">{{ action }}</NButton>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
.folder-form, .folder-body { display: flex; flex-direction: column; gap: 10px; }
.folder-form { max-height: calc(100dvh - 175px); }
.folder-body { overflow: auto; }
.folder-body > :not(.folder-list), .destination { flex: none; }
@media (max-height: 580px) {
  .folder-form, .folder-body { gap: 6px; }
}
.destination, .folder-label, .folder-summary, .folder-actions { display: flex; align-items: center; gap: 8px; }
.destination { padding: 10px 12px; background: var(--vt-bg-subtle); border-radius: var(--vt-radius-md); }
.destination > :not(strong) { flex: none; }
.destination strong { overflow-wrap: anywhere; max-height: 10vh; overflow: auto; }
.folder-label, .folder-summary { justify-content: space-between; flex-wrap: wrap; }
.folder-summary, #folder-note, .folder-body > span, .folder-list span { font-size: var(--vt-font-caption); color: var(--vt-fg-secondary); }
.folder-summary strong { color: var(--vt-fg); }
.folder-list { margin: 0; padding: 0; min-height: 90px; max-height: min(28vh, 300px); overflow: auto; border: 1px solid var(--vt-border); border-radius: var(--vt-radius-md); }
.folder-list:focus-visible { outline: 2px solid var(--vt-focus-ring); outline-offset: -2px; }
.folder-list li { display: grid; grid-template-columns: 3ch minmax(0, 1fr) fit-content(42%); gap: 12px; align-items: center; padding: 7px 12px; }
.folder-list li + li { border-top: 1px solid var(--vt-border); }
.folder-list bdi { white-space: pre-wrap; overflow-wrap: anywhere; }
.folder-list span { text-align: right; overflow-wrap: anywhere; }
.line { font-variant-numeric: tabular-nums; }
.folder-list .problem, .problem { color: var(--vt-color-danger-600); }
.folder-actions { justify-content: flex-end; flex-wrap: wrap; }
</style>
