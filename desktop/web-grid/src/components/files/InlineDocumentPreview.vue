<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { t } from "@/i18n";
import { useHostBridge } from "@/services/bridgeContext";

const props = defineProps<{ handle: string; mode: "inline" | "text" }>();
type Block = { type: "heading" | "paragraph"; text: string }
  | { type: "table" | "sheet"; name?: string; rows: string[][] };

function isBlock(value: unknown): value is Block {
  if (!value || typeof value !== "object" || !("type" in value)) return false;
  if (value.type === "paragraph" || value.type === "heading") return "text" in value && typeof value.text === "string";
  return (value.type === "table" || value.type === "sheet")
    && (value.type !== "sheet" || ("name" in value && typeof value.name === "string"))
    && "rows" in value && Array.isArray(value.rows)
    && value.rows.every(row => Array.isArray(row) && row.every(cell => typeof cell === "string"));
}

function columnName(index: number) {
  return (index > 26 ? "A" : "") + String.fromCharCode(65 + (index - 1) % 26);
}

type Preview = { kind: "workbook" | "document"; blocks: Block[]; truncated: boolean }
  | { kind: "text"; text: string; truncated: boolean } | { kind: "image"; source: string }
  | { kind: "unavailable" } | { kind: "loading" } | { kind: "error"; message: string };
const preview = ref<Preview>({ kind: "loading" });
const sheet = ref(0);
const blocks = computed(() => {
  const current = preview.value;
  if (current.kind === "document") return current.blocks;
  if (current.kind === "workbook") return current.blocks.slice(sheet.value, sheet.value + 1);
  return [];
});
watch(() => [props.handle, props.mode] as const, async ([handle, mode], _, onCleanup) => {
  sheet.value = 0;
  let active = true;
  onCleanup(() => { active = false; });
  preview.value = { kind: "loading" };
  try {
    const reply = await useHostBridge().request("document.previewRequested", { entryHandle: handle, mode });
    if (!active) return;
    if (!reply || typeof reply !== "object" || !("entryHandle" in reply) || reply.entryHandle !== handle ||
      !("preview" in reply) || !reply.preview || typeof reply.preview !== "object") throw Error(t("files.failed"));
    const data = reply.preview;
    if ("kind" in data && (data.kind === "document" || data.kind === "workbook")
      && "blocks" in data && Array.isArray(data.blocks) && data.blocks.length && data.blocks.every(isBlock)) {
      preview.value = { kind: data.kind, blocks: data.blocks, truncated: "truncated" in data && data.truncated === true };
    } else if ("kind" in data && data.kind === "text" && "text" in data && typeof data.text === "string") {
      preview.value = { kind: "text", text: data.text, truncated: "truncated" in data && data.truncated === true };
    } else if ("kind" in data && data.kind === "image" && "source" in data && typeof data.source === "string"
      && /^data:image\/(png|jpeg|gif|webp);base64,/.test(data.source)) {
      preview.value = { kind: "image", source: data.source };
    } else preview.value = { kind: "unavailable" };
  } catch (error) {
    if (active) preview.value = { kind: "error", message: error instanceof Error ? error.message : t("files.failed") };
  }
}, { immediate: true });
</script>
<template>
  <section class="inline-preview">
    <template v-if="preview.kind === 'workbook' || preview.kind === 'document'">
      <div v-if="preview.kind === 'workbook'" class="sheet-tabs">
        <button v-for="(block, index) in preview.blocks" :key="index" :aria-pressed="sheet === index"
          type="button" @click="sheet = index">{{ block.type === "sheet" ? block.name : "" }}</button>
      </div>
      <small v-if="preview.truncated">{{ t("files.preview.partial") }}</small>
      <article :class="{ paper: preview.kind === 'document' }">
        <template v-for="(block, index) in blocks" :key="index">
          <h3 v-if="block.type === 'heading'">{{ block.text }}</h3>
          <p v-else-if="block.type === 'paragraph'">{{ block.text }}</p>
          <div v-else-if="'rows' in block" class="table-scroll">
            <table>
              <thead v-if="block.type === 'sheet'">
                <tr><th></th><th v-for="col in Math.max(0, ...block.rows.map(row => row.length - 1))" :key="col" scope="col">{{ columnName(col) }}</th></tr>
              </thead>
              <tbody>
                <tr v-for="(row, r) in block.rows" :key="r">
                  <template v-for="(cell, c) in row" :key="c">
                    <th v-if="block.type === 'sheet' && c === 0" scope="row">{{ cell }}</th>
                    <td v-else>{{ cell }}</td>
                  </template>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </article>
    </template>
    <template v-else-if="preview.kind === 'text'">
      <pre>{{ preview.text }}</pre><small v-if="preview.truncated">{{ t("files.preview.excerpt") }}</small>
    </template>
    <img v-else-if="preview.kind === 'image'" :src="preview.source" :alt="t('files.action.preview')" />
    <p v-else role="status">{{ preview.kind === 'loading' ? t('history.loading') : preview.kind === 'error' ? preview.message : t('files.preview.inlineUnavailable') }}</p>
  </section>
</template>
<style scoped>
.inline-preview { flex: 1; min-height: 0; overflow: auto; padding: 14px; color: var(--vt-fg); }
.inline-preview pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.inline-preview img { display: block; max-width: 100%; height: auto; margin: auto; }
.paper { padding: clamp(14px, 4vw, 44px); border: 1px solid var(--vt-border); background: var(--vt-bg); white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.75; }
.paper p { margin: 0 0 .65em; min-height: 1em; }
.paper h3 { margin: 0 0 .8em; font-size: 1.35em; }
.sheet-tabs { display: flex; overflow: auto; gap: 4px; margin-bottom: 8px; }
.sheet-tabs button { padding: 6px 12px; white-space: nowrap; cursor: pointer; border: none; color: var(--vt-fg-secondary); background: var(--vt-bg-subtle); }
.sheet-tabs [aria-pressed=true] { color: var(--vt-color-primary-600); box-shadow: inset 0 -2px currentColor; }
.table-scroll { overflow: auto; max-height: 60vh; }
table { border-collapse: separate; border-spacing: 0; width: 100%; font-variant-numeric: tabular-nums; }
th, td { padding: 6px 10px; border-right: 1px solid var(--vt-border); border-bottom: 1px solid var(--vt-border); }
th { position: sticky; background: var(--vt-bg-subtle); color: var(--vt-fg-secondary); }
thead th { top: 0; z-index: 1; }
tbody th { left: 0; }
td { min-width: 5em; max-width: 24em; white-space: pre-wrap; overflow-wrap: anywhere; }
.inline-preview small, .inline-preview > p { color: var(--vt-fg-secondary); }
</style>
