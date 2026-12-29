<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { NButton, NModal } from "naive-ui";
import { transformText, type TextChange, type TextSelection } from "@/grid/textTransform";
import { getLocale, t } from "@/i18n";

const props = defineProps<{ selection: TextSelection; checking: boolean; error: string }>();
const emit = defineEmits<{ confirm: [changes: readonly TextChange[]]; cancel: []; edit: [] }>();
const scripts = { trim: "value.trim()", upper: "value.toUpperCase()", lower: "value.toLowerCase()" };
const modes = ["trim", "upper", "lower", "custom"] as const;
const mode = ref<typeof modes[number]>("trim");
const custom = ref("value.trim().toUpperCase()");
const sample = 'value.padStart(5, "0")';
const expression = computed(() => mode.value === "custom" ? custom.value : scripts[mode.value]);
const preview = computed(() => transformText(props.selection, expression.value));
const changes = computed(() => preview.value.ok ? preview.value.changes : []);
// Each changed row consumes one operation in the mutation kernel. Blanks
// and unchanged cells remain visible in the counts but never consume one.
const maxChanges = 1_000;
const tooMany = computed(() => changes.value.length > maxChanges);
const canConfirm = computed(() => !props.checking && !tooMany.value && changes.value.length > 0);
const page = ref(0);
const comparison = ref<HTMLElement | null>(null);
const perPage = 20;
const pages = computed(() => Math.ceil(changes.value.length / perPage));
const visible = computed(() => changes.value.slice(page.value * perPage, (page.value + 1) * perPage));
watch([mode, custom], () => {
  page.value = 0;
  emit("edit");
}, { flush: "sync" });

async function turnPage(delta: -1 | 1): Promise<void> {
  page.value += delta;
  await nextTick();
  comparison.value?.focus();
}

function confirm(): void {
  if (canConfirm.value) emit("confirm", changes.value);
}
</script>

<template>
  <NModal :show="true" :mask-closable="false" @update:show="show => { if (!show) emit('cancel'); }">
    <!-- The modal focus trap looks for a div as its content root. -->
    <div class="transform" role="dialog" aria-modal="true" aria-labelledby="text-transform-title"
      data-testid="text-transform-dialog">
      <header>
        <h2 id="text-transform-title">{{ t("transform.open") }}</h2>
        <p>{{ selection.label }} · <strong>{{ selection.title }}</strong></p>
        <p class="muted">{{ t("transform.count", { total: selection.total, blank: selection.total - selection.cells.length }) }}</p>
      </header>
      <div class="body">
        <div class="modes" role="group" :aria-label="t('transform.mode')">
          <button v-for="key in modes" :key="key" type="button" :aria-pressed="mode === key"
            :disabled="checking" :data-testid="'transform-' + key" @click="mode = key">
            {{ t(`transform.${key}`) }}
          </button>
        </div>
        <div v-if="mode === 'custom'" class="script">
          <label for="transform-code">{{ t("transform.code") }}</label>
          <textarea id="transform-code" v-model="custom" spellcheck="false" rows="2"
            :disabled="checking" :aria-invalid="!preview.ok" aria-describedby="transform-hint"
            data-testid="transform-code" />
          <details>
            <summary>{{ t("transform.help") }}</summary>
            <p id="transform-hint" class="muted">{{ t("transform.hint") }}</p>
            <p class="methods">trim · toUpperCase · toLowerCase · replaceAll · padStart</p>
            <button type="button" class="example" :disabled="checking" @click="custom = sample">
              {{ t("transform.example") }} <code>{{ sample }}</code>
            </button>
          </details>
        </div>
        <p v-if="!preview.ok" class="error" role="alert">
          {{ t(`transform.${preview.error}`, { position: preview.position }) }}
        </p>
        <p v-else-if="!changes.length" class="muted" role="status">{{ t("transform.none") }}</p>
        <template v-else>
          <p role="status" class="counts" data-testid="transform-counts">
            {{ t("transform.changes", { count: changes.length, same: selection.cells.length - changes.length }) }}
          </p>
          <div ref="comparison" class="grid" :key="page" tabindex="0" role="region" :aria-label="t('transform.comparison')">
            <table data-testid="transform-changes">
              <thead><tr>
                <th scope="col">{{ t("transform.position") }}</th>
                <th scope="col">{{ t("transform.before") }}</th>
                <th scope="col">{{ t("transform.after") }}</th>
              </tr></thead>
              <tbody>
                <tr v-for="change in visible" :key="change.rowKey">
                  <th scope="row">{{ change.position }}</th>
                  <td><code>{{ JSON.stringify(change.before) }}</code></td>
                  <td><code>{{ JSON.stringify(change.after) }}</code></td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-if="pages > 1" class="pages">
            <NButton size="small" :disabled="!page" @click="turnPage(-1)">{{ t("transform.previous") }}</NButton>
            <span aria-live="polite">{{ page + 1 }} / {{ pages }}</span>
            <NButton size="small" :disabled="page + 1 >= pages" @click="turnPage(1)">{{ t("transform.next") }}</NButton>
          </div>
        </template>
      </div>
      <footer>
        <p v-if="tooMany" class="error" role="alert">
          {{ t("transform.batchLimit", { limit: maxChanges.toLocaleString(getLocale()) }) }}
        </p>
        <p v-else-if="error" class="error" role="alert">{{ error }}</p>
        <div class="actions">
          <NButton data-testid="transform-cancel" @click="emit('cancel')">{{ t("common.cancel") }}</NButton>
          <NButton type="primary" :disabled="!canConfirm" :loading="checking"
            data-testid="transform-confirm" @click="confirm">
            {{ checking ? t("transform.verifying") : t("transform.apply", { count: changes.length }) }}
          </NButton>
        </div>
      </footer>
    </div>
  </NModal>
</template>

<style scoped>
.transform {
  display: flex; flex-direction: column; width: min(680px, calc(100vw - 28px));
  max-height: calc(100vh - 36px); color: var(--vt-fg); background: var(--vt-bg);
  border: 1px solid var(--vt-border); border-radius: 12px; overflow: hidden;
  font-size: 14px; overflow-wrap: anywhere;
}
header, footer { padding: 16px 20px; }
header { border-bottom: 1px solid var(--vt-border); }
footer { border-top: 1px solid var(--vt-border); }
h2 { margin: 0 0 6px; font-size: 18px; }
p { margin: 0; }
.muted, .methods, .example { color: var(--vt-fg-muted); font-size: 13px; }
.body { min-height: 0; overflow: auto; padding: 16px 20px; }
.modes, .pages, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.modes, footer p { margin-bottom: 12px; }
.actions { justify-content: flex-end; }
.pages { justify-content: center; margin-top: 10px; }
button { cursor: pointer; font: inherit; color: inherit; background: transparent; }
button:disabled { cursor: default; }
.modes button, textarea { padding: 6px 10px; border: 1px solid var(--vt-border); border-radius: 6px; }
.modes button[aria-pressed="true"] { color: var(--vt-fg-accent); border-color: currentColor; font-weight: 600; }
.script { display: grid; gap: 6px; min-width: 0; margin-bottom: 12px; }
textarea { width: 100%; box-sizing: border-box; font: 14px/1.55 Consolas, monospace; color: inherit; background: var(--vt-bg); resize: vertical; }
summary { color: var(--vt-fg-accent); cursor: pointer; width: fit-content; }
details[open] > * + * { margin-top: 5px; }
.methods { font: 12px/1.5 Consolas, monospace; }
.example { border: 0; padding: 0; justify-self: start; text-align: start; color: var(--vt-fg-accent); }
.counts { margin-bottom: 8px; }
.grid { max-height: 36vh; overflow: auto; border: 1px solid var(--vt-border); border-radius: 6px; }
.grid:focus-visible { outline: 2px solid var(--vt-fg-accent); outline-offset: 2px; }
table { table-layout: fixed; width: 100%; border-spacing: 0; }
th, td { font-size: 13px; text-align: start; vertical-align: top; padding: 7px 9px; }
th:first-child { width: 48px; color: var(--vt-fg-muted); }
thead th { position: sticky; top: 0; background: var(--vt-bg); }
tbody th, td { border-top: 1px solid var(--vt-border); }
td { white-space: pre-wrap; }
td:last-child { font-weight: 600; }
.error { color: var(--vt-color-danger); }
@media (max-width: 480px) {
  header, footer, .body { padding: 12px 14px; }
  .modes { gap: 6px; }
  .modes button { padding: 5px 8px; }
}
@media (forced-colors: active) {
  .modes button[aria-pressed="true"] { outline: 2px solid Highlight; }
}
</style>
