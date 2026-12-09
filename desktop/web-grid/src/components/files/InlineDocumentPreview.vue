<script setup lang="ts">
import { ref, watch } from "vue";
import { t } from "@/i18n";
import { useHostBridge } from "@/services/bridgeContext";

const props = defineProps<{ handle: string; mode: "inline" | "text" }>();
type Preview = { kind: "text"; text: string; truncated: boolean } | { kind: "image"; source: string }
  | { kind: "unavailable" } | { kind: "loading" } | { kind: "error"; message: string };
const preview = ref<Preview>({ kind: "loading" });
watch(() => [props.handle, props.mode] as const, async ([handle, mode], _, onCleanup) => {
  let active = true;
  onCleanup(() => { active = false; });
  preview.value = { kind: "loading" };
  try {
    const reply = await useHostBridge().request("document.previewRequested", { entryHandle: handle, mode });
    if (!active) return;
    if (!reply || typeof reply !== "object" || !("entryHandle" in reply) || reply.entryHandle !== handle ||
      !("preview" in reply) || !reply.preview || typeof reply.preview !== "object") throw Error(t("files.failed"));
    const data = reply.preview;
    if ("kind" in data && data.kind === "text" && "text" in data && typeof data.text === "string") {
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
    <template v-if="preview.kind === 'text'">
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
.inline-preview small, .inline-preview p { color: var(--vt-fg-secondary); }
</style>
