<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { ChevronLeft, ChevronRight, Folder } from "@lucide/vue";
import { t } from "@/i18n";

const props = defineProps<{
  items: readonly { name: string; path: string }[];
  disabled: boolean;
  topLevel: boolean;
}>();
const emit = defineEmits<{ enter: [path: string] }>();

const pageSize = 6;
const page = ref(1);
const pages = computed(() => Math.max(1, Math.ceil(props.items.length / pageSize)));
const visibleItems = computed(() => props.items.slice((page.value - 1) * pageSize, page.value * pageSize));
const label = computed(() => t(props.topLevel ? "files.folder.topCount" : "files.folder.childCount", {
  count: props.items.length,
}));

watch(pages, count => { page.value = Math.min(page.value, count); });
</script>

<template>
  <nav class="folder-children" data-testid="file-folder-children" :aria-label="label">
    <div class="folder-header">
      <span aria-hidden="true">{{ label }}</span>
      <div v-if="pages > 1" class="folder-pagination">
        <button type="button" :disabled="disabled" :aria-disabled="page === 1"
          :aria-label="t('files.folder.prevPage')" @click="page = Math.max(1, page - 1)">
          <ChevronLeft :size="14" aria-hidden="true" />
        </button>
        <span aria-live="polite">{{ page }} / {{ pages }}</span>
        <button type="button" :disabled="disabled" :aria-disabled="page === pages"
          :aria-label="t('files.folder.nextPage')" @click="page = Math.min(pages, page + 1)">
          <ChevronRight :size="14" aria-hidden="true" />
        </button>
      </div>
    </div>
    <div class="folder-items">
      <button v-for="item in visibleItems" :key="item.path" type="button"
        :disabled="disabled" :title="item.path" :aria-label="item.name" @click="emit('enter', item.path)">
        <Folder :size="16" aria-hidden="true" />
        <bdi>{{ item.name }}</bdi>
      </button>
    </div>
  </nav>
</template>

<style scoped>
.folder-children {
  display: grid;
  min-width: 0;
  gap: 6px;
}
.folder-header, .folder-pagination {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--vt-fg-secondary);
  font-size: var(--vt-font-caption);
}
.folder-header {
  flex-wrap: wrap;
  justify-content: space-between;
}
.folder-items {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}
.folder-children button {
  display: flex;
  align-items: center;
  min-width: 0;
  color: var(--vt-fg);
  background: var(--vt-bg);
  border: 1px solid var(--vt-border);
  border-radius: var(--vt-radius-md);
  cursor: pointer;
}
.folder-items button {
  gap: 6px;
  min-height: 28px;
  padding: 3px 6px;
  font: inherit;
}
.folder-pagination button {
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
}
.folder-children button > svg { flex: none; }
.folder-children button:disabled, .folder-children button[aria-disabled="true"] {
  opacity: 0.55;
  cursor: default;
}
.folder-children button:hover:not(:disabled, [aria-disabled="true"]) {
  background: var(--vt-bg-subtle);
  border-color: var(--vt-border-strong);
}
.folder-children button:focus-visible {
  outline: 2px solid var(--vt-focus-ring);
  outline-offset: -2px;
}
.folder-items bdi {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: pre;
}
</style>
