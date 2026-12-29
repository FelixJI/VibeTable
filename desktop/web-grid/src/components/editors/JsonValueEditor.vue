<script setup lang="ts">
import { ref, toRaw, watch } from "vue";
import { GridStateNumberError, parseGridStateJson, unavailableJsonCell } from "@/contracts/gridStateJson";
import { t } from "@/i18n";

const props = withDefaults(defineProps<{
  modelValue: unknown;
  readonly?: boolean;
  serverError?: string | null;
  errorPath?: string | null;
}>(), {
  readonly: false,
  serverError: null,
  errorPath: null,
});

const emit = defineEmits<{
  "update:modelValue": [value: unknown];
  validityChanged: [valid: boolean];
}>();

const text = ref(format(props.modelValue));
const parseError = ref<string | null>(null);

let lastDraft: unknown;
watch(() => props.modelValue, (value) => {
  if (!parseError.value && toRaw(value) !== lastDraft) text.value = format(value);
});

function update(event: Event): void {
  text.value = (event.target as HTMLTextAreaElement).value;
  try {
    const parsed = parseGridStateJson(text.value);
    lastDraft = parsed;
    parseError.value = null;
    emit("validityChanged", true);
    emit("update:modelValue", parsed);
  } catch (error) {
    parseError.value = t(error instanceof GridStateNumberError ? "grid.json.precision" : "grid.json.invalid");
    emit("validityChanged", false);
  }
}

function format(value: unknown): string {
  if (value === unavailableJsonCell) return "";
  return JSON.stringify(value, null, 2) ?? "null";
}
</script>

<template>
  <div class="json-editor" :class="{ invalid: parseError || serverError }">
    <p v-if="modelValue === unavailableJsonCell" role="alert">{{ t("grid.json.unavailable") }}</p>
    <textarea
      v-else
      :value="text"
      :readonly="readonly"
      spellcheck="false"
      aria-label="JSON editor"
      data-testid="json-editor-input"
      @input="update"
    />
    <p v-if="parseError" data-testid="json-editor-error" role="alert">
      {{ parseError }}
    </p>
    <p v-if="serverError" data-testid="json-editor-server-error" role="alert">
      <code v-if="errorPath">{{ errorPath }}</code>
      {{ serverError }}
    </p>
  </div>
</template>

<style scoped>
.json-editor { overflow: hidden; border: 1px solid var(--vt-border); border-radius: var(--vt-radius-md); background: var(--vt-bg-sunken); }
.json-editor.invalid { border-color: var(--vt-color-danger); }
textarea { box-sizing: border-box; width: 100%; min-height: 132px; padding: 10px; border: 0; outline: 0; color: var(--vt-fg); background: transparent; font: 12px/1.55 Consolas, "SFMono-Regular", monospace; resize: vertical; }
p { margin: 0; padding: 6px 9px; border-top: 1px solid color-mix(in srgb, var(--vt-color-danger) 40%, var(--vt-border)); color: var(--vt-color-danger); font-size: 11px; }
code { margin-right: 6px; }
</style>
