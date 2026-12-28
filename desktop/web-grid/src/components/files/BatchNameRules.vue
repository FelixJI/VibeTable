<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { NButton } from "naive-ui";
import { CodeXml, Undo2 } from "@lucide/vue";
import { t } from "@/i18n";
import { evaluateNames } from "./nameExpression";

const props = defineProps<{
  sources: readonly { stem: string; folder: string; suffix: string }[];
  busy: boolean;
  editing: boolean;
  canUndo: boolean;
}>();
const emit = defineEmits<{
  fill: [names: string[]];
  edit: [editing: boolean];
  undo: [];
}>();

const numbering = 'index.padStart(3, "0") + "-" + stem';
const expression = ref(numbering);
const editor = ref<HTMLTextAreaElement | null>(null);
const issue = ref("");
const hasFolder = computed(() => props.sources.some(source => source.folder));

const sample = computed(() => {
  const first = props.sources[0];
  if (!first) return "";
  const result = evaluateNames(expression.value, [first]);
  return result.ok ? result.names[0] + first.suffix : "";
});

function showScript(): void {
  issue.value = "";
  emit("edit", true);
  void nextTick(() => {
    editor.value?.focus();
    editor.value?.select();
  });
}

function apply(): void {
  if (props.busy) return;
  const result = evaluateNames(expression.value, props.sources);
  if (!result.ok) {
    issue.value = t(result.error === "syntax" ? "files.batch.syntax" : "files.batch.limit",
      { position: result.position });
    editor.value?.focus();
    return;
  }
  emit("fill", result.names);
  emit("edit", false);
}
</script>

<template>
  <div class="name-rules">
    <div v-if="!editing" class="rule-line">
      <span>{{ t("files.batch.original") }}</span>
      <NButton size="tiny" secondary :disabled="busy" data-testid="batch-number"
        @click="emit('fill', sources.map(({ stem }, i) => String(i + 1).padStart(3, '0') + '-' + stem))">
        {{ t("files.batch.number") }}
      </NButton>
      <NButton v-if="hasFolder" size="tiny" secondary :disabled="busy" data-testid="batch-folder"
        @click="emit('fill', sources.map(({ stem, folder }) => folder ? folder + '-' + stem : stem))">
        {{ t("files.batch.folder") }}
      </NButton>
      <NButton size="tiny" secondary :disabled="busy" data-testid="batch-script" @click="showScript">
        <template #icon><CodeXml :size="14" aria-hidden="true" /></template>
        {{ t("files.batch.script") }}
      </NButton>
      <NButton v-if="canUndo" text size="tiny" class="rule-end" :disabled="busy" data-testid="batch-undo"
        @click="emit('undo')">
        <template #icon><Undo2 :size="14" aria-hidden="true" /></template>
        {{ t("files.batch.undo") }}
      </NButton>
    </div>
    <template v-else>
      <label for="batch-expression">{{ t("files.batch.language") }}</label>
      <textarea id="batch-expression" ref="editor" v-model="expression" rows="2" autocomplete="off" spellcheck="false"
        :disabled="busy" :aria-invalid="!!issue" aria-describedby="batch-help batch-error" @input="issue = ''" />
      <div id="batch-error" role="alert">{{ issue }}</div>
      <div id="batch-help">
        {{ t("files.batch.variables") }}
        <details>
          <summary>{{ t("files.batch.help") }}</summary>
          <p>{{ t("files.batch.syntaxHelp") }}</p>
          <code>{{ numbering }}</code>
          <code>folder + "-" + stem.trim().replaceAll("{{ t("files.batch.old") }}", "{{ t("files.batch.new") }}")</code>
        </details>
      </div>
      <div class="rule-line">
        <span v-if="sample" class="rule-sample" :title="sample">{{ t("files.batch.sample", { name: sample }) }}</span>
        <NButton size="small" class="rule-end" :disabled="busy" @click="emit('edit', false)">
          {{ t("files.batch.discard") }}
        </NButton>
        <NButton size="small" secondary type="primary" :disabled="busy" data-testid="batch-fill" @click="apply">
          {{ t("files.batch.fill") }}
        </NButton>
      </div>
    </template>
  </div>
</template>

<style scoped>
.name-rules { display: grid; gap: 6px; min-width: 0; }
.rule-line { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.rule-sample { flex: 1; white-space: pre; overflow: hidden; text-overflow: ellipsis; line-height: 1.5; max-height: 1.5em; }
.rule-end { margin-left: auto; }
.rule-line > span, #batch-help { font-size: var(--vt-font-caption); color: var(--vt-fg-secondary); }
textarea, code { font: 13px/1.5 Consolas, monospace; overflow-wrap: anywhere; }
textarea { padding: 6px 10px; border: 1px solid var(--vt-border); border-radius: var(--vt-radius-md);
  color: var(--vt-fg); background: var(--vt-bg); resize: vertical; min-width: 0; max-height: 20vh; }
textarea:focus { outline: 2px solid var(--vt-focus-ring); outline-offset: 1px; }
#batch-error { color: var(--vt-color-danger-600); }
#batch-error:empty { display: none; }
summary { cursor: pointer; color: var(--vt-fg); width: fit-content; }
p { margin: 4px 0; }
code { display: block; color: var(--vt-fg); user-select: text; }
</style>
