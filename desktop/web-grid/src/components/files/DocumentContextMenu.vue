<script setup lang="ts">
import { computed, h, onBeforeUnmount, onMounted } from "vue";
import type { Component, HTMLAttributes } from "vue";
import { NDropdown, NIcon, type DropdownOption } from "naive-ui";
import { ExternalLink, Eye, FolderSearch, History, LocateFixed, Pencil, Trash2, FileText, Info } from "@lucide/vue";
import type { DocumentCapability, DocumentEntry } from "@/stores/documentWorkspaceStore";
import type { Transfer } from "@/composables/useFileTransfers";
import { t } from "@/i18n";

export type DocumentMenuAction = Exclude<DocumentCapability, "diff"> | "openWith" | "properties" | "rename" | Transfer;
type MenuItem =
  | (DropdownOption & { key: DocumentMenuAction; type?: never })
  | { type: "divider"; key: string };

// canRename is opt-in: only an explicit `true` offers the rename entry, so
// the parent decides per target (available, writable, not a folder...).
const props = defineProps<{ entry: DocumentEntry; x: number; y: number; canRename?: boolean; overTransferLimit?: boolean; exportBlocked?: boolean }>();
const emit = defineEmits<{
  action: [action: DocumentMenuAction, entry: DocumentEntry];
  close: [];
}>();

// The menu teleports to document.body and NDropdown only reacts to
// in-document interactions, so a native window blur must still dismiss it.
const close = () => emit("close");
onMounted(() => {
  window.addEventListener("blur", close);
});
onBeforeUnmount(() => {
  window.removeEventListener("blur", close);
});

function menuIcon(icon: Component): () => ReturnType<typeof h> {
  return () => h(NIcon, { size: 15 }, { default: () => h(icon) });
}

const dangerProps = {
  role: "menuitem",
  class: "document-menu-danger",
  "data-testid": "document-unlink",
} as HTMLAttributes;

// Explorer's rename key, shown as a hint on the entry (the parent handles F2).
const RENAME_SHORTCUT = "F2";
const renameProps = {
  role: "menuitem",
  "data-testid": "document-rename",
  "aria-keyshortcuts": RENAME_SHORTCUT,
} as HTMLAttributes;

// NDropdown only renders submenu arrows in its suffix slot, so the key hint
// travels inside the label as a right-aligned element.
function renameLabel(): ReturnType<typeof h> {
  return h("span", { class: "document-menu-label" }, [
    t("files.rename.action"),
    h("kbd", { class: "document-menu-shortcut" }, RENAME_SHORTCUT),
  ]);
}

const options = computed(() => {
  const capabilities = props.entry.capabilities;
  const items: MenuItem[] = [];
  if (capabilities.includes("open")) {
    items.push({ key: "open", label: t("files.action.open"), icon: menuIcon(ExternalLink), props: { role: "menuitem" } });
    items.push({ key: "openWith", label: t("files.action.openWith"), icon: menuIcon(ExternalLink), props: { role: "menuitem" } });
  }
  if (capabilities.includes("inlinePreview")) {
    items.push({ key: "inlinePreview", label: t("files.action.asText"), icon: menuIcon(FileText), props: { role: "menuitem" } });
  }
  items.push({ key: "properties", label: t("files.action.properties"), icon: menuIcon(Info), props: { role: "menuitem" } });
  for (const key of ["copy", "cut", "export", "paste"] as const) {
    if (key === "paste" || (key === "cut" ? capabilities.includes("unlink") : capabilities.includes("dragOut")))
      items.push({ key, label: t(`files.transfer.${key}`),
        disabled: (key !== "paste" && props.overTransferLimit) || (key === "export" && props.exportBlocked),
        props: { role: "menuitem" } });
  }
  if (capabilities.includes("preview") || capabilities.includes("inlinePreview")) {
    items.push({ key: "preview", label: t("files.action.preview"), icon: menuIcon(Eye), props: { role: "menuitem" } });
  }
  if (capabilities.includes("reveal") || capabilities.includes("relink")) {
    items.push({ key: "divider-location", type: "divider" });
    if (props.entry.availability === "missing" && capabilities.includes("relink")) {
      items.push({ key: "relink", label: t("files.action.relink"), icon: menuIcon(LocateFixed), props: { role: "menuitem" } });
    } else if (capabilities.includes("reveal")) {
      items.push({ key: "reveal", label: t("files.action.reveal"), icon: menuIcon(FolderSearch), props: { role: "menuitem" } });
    }
  }
  if (capabilities.includes("history")) {
    items.push({ key: "history", label: t("files.action.history"), icon: menuIcon(History), props: { role: "menuitem" } });
  }
  if (props.canRename === true) {
    items.push({
      key: "rename",
      label: renameLabel,
      icon: menuIcon(Pencil),
      props: renameProps,
    });
  }
  if (capabilities.includes("unlink")) {
    items.push({ key: "divider-unlink", type: "divider" });
    items.push({ key: "unlink", label: t("files.action.unlink"), icon: menuIcon(Trash2), props: dangerProps });
  }
  return items;
});

function onSelect(key: string | number): void {
  const item = options.value.find(option => option.key === key);
  if (item && item.type !== "divider" && !item.disabled) emit("action", item.key, props.entry);
}
</script>

<template>
  <NDropdown
    :show="true"
    trigger="manual"
    placement="bottom-start"
    :x="x"
    :y="y"
    :options="options"
    data-testid="document-context-menu"
    role="menu"
    @select="onSelect"
    @update:show="(value: boolean) => { if (!value) emit('close'); }"
    @clickoutside="emit('close')"
  />
</template>

<style>
/* NDropdown teleports the menu to document.body, so the danger variant of the
   unlink entry needs a global rule to reach it. */
.n-dropdown .n-dropdown-option-body.document-menu-danger,
.n-dropdown .n-dropdown-option-body.document-menu-danger:hover {
  color: var(--vt-color-danger-600);
}
.n-dropdown .n-dropdown-option-body__label .document-menu-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--vt-space-4);
}
.n-dropdown .document-menu-shortcut {
  padding: 0 6px;
  border: 1px solid var(--vt-border);
  border-radius: var(--vt-radius-sm);
  color: var(--vt-fg-muted);
  font: inherit;
  font-size: var(--vt-font-caption);
  line-height: 18px;
}
</style>
