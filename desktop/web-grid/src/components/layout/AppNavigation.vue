<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { NButton, NIcon, NTooltip } from "naive-ui";
import {
  HelpCircle,
  Database,
  Files,
  Home,
  LayoutTemplate,
  Blocks,
  Search,
  GitCompareArrows,
  Settings,
  Table2,
} from "@lucide/vue";
import type { AppView } from "@/stores/uiStore";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import { t } from "@/i18n";
import brandIconUrl from "@/assets/brand/vibetable.png";

export interface PluginAppNavEntry {
  readonly key: string;
  readonly label: string;
}

const ui = useUiStore();
const workspaceSession = useWorkspaceSessionStore();
const protection = useWorkspaceProtectionStore();
const props = defineProps<{
  pluginApps?: readonly PluginAppNavEntry[];
  activePluginAppKey?: string | null;
  pluginOpenCompletion?: number;
}>();
const emit = defineEmits<{
  navigate: [view: AppView];
  openAdmin: [];
  openHelp: [];
  openPluginApp: [key: string];
}>();

const primary = computed(() => [
  { view: "home" as const, icon: Home, label: "nav.home" },
  { view: "tables" as const, icon: Table2, label: "nav.tables" },
  // 导入不是一级入口：导入/导入管理全部调制到数据表内（DataSourceViewBar）。
  { view: "files" as const, icon: Files, label: "nav.files" },
  { view: "search" as const, icon: Search, label: "nav.search" },
  ...(workspaceSession.conflictEnabled ? [{
    view: "conflicts" as const,
    icon: GitCompareArrows,
    label: "workspaceV2.nav.conflicts",
  }] : []),
  { view: "plugins" as const, icon: Blocks, label: "nav.plugins" },
]);

function navigate(view: AppView) {
  // 任何平台导航都会接管插件应用视口；乐观高亮同时退位。
  pendingPluginAppKey.value = null;
  emit("navigate", view);
}

// 插件应用入口的打开是异步的（先 describeAction 再授权视口）。点击即高亮：
// 点击意图（pending）优先于当前真实键——已有 A 打开时点击 B，往返期间高亮
// 跟随点击的 B；成功（真实键变为 B）或用户导航离开后由真实状态接管/清除。
// 打开失败或目录已变化时，恢复实际页面的选中状态。
const pendingPluginAppKey = ref<string | null>(null);
const effectivePluginAppKey = computed(() =>
  pendingPluginAppKey.value ?? props.activePluginAppKey ?? null);
watch(() => props.activePluginAppKey, (key) => {
  if (key) pendingPluginAppKey.value = null;
});
watch(() => [ui.activePluginApp, props.pluginOpenCompletion] as const, () => {
  pendingPluginAppKey.value = null;
});

// 点击后鼠标可能仍停在入口上。打开应用、移出和移除入口都要结束
// 本次悬停，避免旧计时器在同标识的应用重新挂载时弹出提示。
const hoveredAppKey = ref<string | null>(null);
const pluginHintKey = ref<string | null>(null);
watch(hoveredAppKey, (key, _, onCleanup) => {
  pluginHintKey.value = null;
  if (!key) return;
  const timer = window.setTimeout(() => { pluginHintKey.value = key; }, 450);
  onCleanup(() => window.clearTimeout(timer));
}, { flush: "sync" });

watch(() => props.pluginApps, (apps) => {
  if (pendingPluginAppKey.value && !apps?.some((item) => item.key === pendingPluginAppKey.value)) {
    pendingPluginAppKey.value = null;
  }
  if (hoveredAppKey.value && !apps?.some((item) => item.key === hoveredAppKey.value)) {
    hoveredAppKey.value = null;
  }
});

function openPluginApp(key: string) {
  hoveredAppKey.value = null;
  pendingPluginAppKey.value = key;
  emit("openPluginApp", key);
}
</script>

<template>
  <nav class="app-navigation" :aria-label="t('nav.application')">
    <img class="brand-mark" :src="brandIconUrl" alt="" aria-hidden="true" />

    <div class="nav-scroll-region">
    <div class="nav-group nav-group--primary">
      <NTooltip v-for="item in primary" :key="item.view" placement="right" :delay="450">
        <template #trigger>
          <NButton
            quaternary
            class="nav-button"
            :class="{ 'nav-button--active': !effectivePluginAppKey && ui.activeView === item.view }"
            :aria-label="t(item.label)"
            :aria-current="!effectivePluginAppKey && ui.activeView === item.view ? 'page' : undefined"
            :data-testid="'testid' in item && item.testid ? item.testid : `nav-${item.view}`"
            @click="navigate(item.view)"
          >
            <template #icon><NIcon :size="19"><component :is="item.icon" /></NIcon></template>
            <span
              v-if="item.view === 'conflicts' && protection.pendingConflictCount"
              class="nav-badge"
              :aria-label="t('workspaceV2.conflict.count', { count: protection.pendingConflictCount })"
            >
              {{ Math.min(99, protection.pendingConflictCount) }}
            </span>
          </NButton>
        </template>
        {{ t(item.label) }}
      </NTooltip>
    </div>

    <div v-if="pluginApps && pluginApps.length" class="nav-group nav-group--apps">
      <NTooltip
        v-for="item in pluginApps"
        :key="item.key"
        placement="right"
        trigger="manual"
        :show="pluginHintKey === item.key"
      >
        <template #trigger>
          <NButton
            quaternary
            class="nav-button nav-button--plugin-app"
            :class="{ 'nav-button--active': effectivePluginAppKey === item.key }"
            :aria-label="item.label"
            :aria-current="effectivePluginAppKey === item.key ? 'page' : undefined"
            :data-testid="`nav-plugin-app-${item.key}`"
            @mouseenter="hoveredAppKey = item.key"
            @mouseleave="hoveredAppKey = null"
            @click="openPluginApp(item.key)"
          >
            <template #icon><NIcon :size="17"><LayoutTemplate /></NIcon></template>
          </NButton>
        </template>
        {{ item.label }} · {{ item.key }}
      </NTooltip>
    </div>

    </div>
    <div class="nav-group nav-group--secondary">
      <NTooltip placement="right" :delay="450">
        <template #trigger>
          <NButton
            quaternary
            class="nav-button"
            :aria-label="t('nav.admin')"
            data-testid="nav-admin"
            @click="emit('openAdmin')"
          >
            <template #icon><NIcon :size="19"><Database /></NIcon></template>
          </NButton>
        </template>
        {{ t("nav.admin") }}
      </NTooltip>
      <NTooltip placement="right" :delay="450">
        <template #trigger>
          <NButton
            quaternary
            class="nav-button"
            :aria-label="t('nav.help')"
            data-testid="nav-help"
            @click="emit('openHelp')"
          >
            <template #icon><NIcon :size="19"><HelpCircle /></NIcon></template>
          </NButton>
        </template>
        {{ t("nav.help") }}
      </NTooltip>
      <NTooltip placement="right" :delay="450">
        <template #trigger>
          <NButton
            quaternary
            class="nav-button"
            :class="{ 'nav-button--active': !effectivePluginAppKey && ui.activeView === 'settings' }"
            :aria-label="t('nav.settings')"
            :aria-current="!effectivePluginAppKey && ui.activeView === 'settings' ? 'page' : undefined"
            data-testid="nav-settings"
            @click="navigate('settings')"
          >
            <template #icon><NIcon :size="19"><Settings /></NIcon></template>
          </NButton>
        </template>
        {{ t("nav.settings") }}
      </NTooltip>
    </div>
  </nav>
</template>

<style scoped>
.app-navigation {
  position: relative;
  z-index: 30;
  display: flex;
  flex: 0 0 52px;
  flex-direction: column;
  align-items: center;
  height: 100%;
  padding: 10px 6px 8px;
  border-right: 1px solid var(--vt-border);
  background: var(--vt-bg);
}
.brand-mark {
  width: 24px;
  height: 24px;
  margin: 1px 0 14px;
  border-radius: 7px;
  object-fit: cover;
}
.nav-group {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: 100%;
}
.nav-scroll-region {
  flex: 1 1 0;
  min-height: 0;
  width: 100%;
  overflow-y: auto;
  overflow-x: hidden;
}
.nav-group--secondary {
  flex: 0 0 auto;
  margin-top: 8px;
}
.nav-group--apps {
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px dashed var(--vt-border);
}
.nav-button--plugin-app {
  height: 32px;
}
.nav-button {
  position: relative;
  width: 40px;
  height: 36px;
  flex-shrink: 0;
  color: var(--vt-fg-muted);
  border-radius: var(--vt-radius-md);
}
.nav-badge {
  position: absolute;
  top: 2px;
  right: 3px;
  display: grid;
  min-width: 15px;
  height: 15px;
  place-items: center;
  padding: 0 3px;
  color: white;
  border: 2px solid var(--vt-bg);
  border-radius: 999px;
  background: var(--vt-color-danger-500);
  font-size: 8px;
  font-weight: 700;
  line-height: 1;
}
.nav-button:hover {
  color: var(--vt-fg);
  background: var(--vt-bg-sunken);
}
.nav-button.nav-button--active {
  color: var(--vt-color-primary-500);
  background: var(--vt-color-primary-50);
}
:root.dark .nav-button.nav-button--active {
  background: rgba(91, 139, 255, 0.14);
}
</style>
