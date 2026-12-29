<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { NIcon } from "naive-ui";
import { Box, GitBranch, PackageOpen, Play, Power, RotateCcw, ShieldAlert, Trash2, Upload } from "@lucide/vue";
import type { PluginAction, PluginAuditEvent, PluginAuditSummaryEvent, PluginRisk, PluginSnapshot } from "@/contracts";
import { useSystemTimeZone } from "@/composables/useSystemTimeZone";
import { usePluginStore } from "@/stores/pluginStore";
import { createPluginCommandContext, usePluginService } from "@/services/pluginService";
import { useUiStore } from "@/stores/uiStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useTableStore } from "@/stores/tableStore";
import { projectPluginTheme } from "@/components/plugins/pluginTheme";
import { permissionDeclarations, permissionOverview } from "@/services/pluginPermissionDeclarations";
import { publicCapabilityPolicy } from "@/services/publicCapabilityPolicy";
import { t } from "@/i18n";
import { useHostBridge } from "@/services/bridgeContext";
import { BridgeRequestRetiredError } from "@/bridge/hostBridge";

const props = withDefaults(defineProps<{
  autoLoad?: boolean;
  /** Use the workspace's catalog owner so leaving this view cannot retire a sidebar refresh. */
  listCatalog?: () => Promise<readonly PluginSnapshot[]>;
  /** The workspace's common application-open path. */
  openApplication?: (pluginId: string, actionId: string) => Promise<boolean>;
}>(), { autoLoad: true });
const store = usePluginStore();
const service = usePluginService();
const listCatalog = props.listCatalog ?? service.list;
let disposed = false;
const ui = useUiStore();
const workspace = useWorkspaceStore();
const workspaceSession = useWorkspaceSessionStore();
const table = useTableStore();
const systemTimeZone = useSystemTimeZone();
const planPermissions = computed(() => permissionDeclarations(store.installPlan?.manifest.permissions ?? {}));
const plannedUpgradePluginId = ref<string | null>(null);
const cleanupPrivateSettings = ref(false);
const uninstallTarget = ref<{ pluginId: string; installationId: string | null | undefined; revision: number; projectKey: string } | null>(null);
const uninstalling = computed(() => uninstallTarget.value !== null);
const auditEvents = ref<readonly PluginAuditSummaryEvent[]>([]);
const pendingCleanup = ref<readonly PluginAuditEvent[]>([]);
// Audit summary pagination state. The generation counter retires late
// replies: switching plugin or workspace context must never accept a
// response issued for the previous scope.
const auditNextCursor = ref<string | null>(null);
const auditLoading = ref(false);
const auditError = ref("");
let auditGeneration = 0;
// True only when at least one loaded summary carries a bounded preview or
// an old value the projection cannot show completely; normal pages stay
// unannotated.
const auditMetadataLimited = computed(() => auditEvents.value.some(event => event.metadataLimited));
// Mirrors the bridge's own admission gate: with the workspace session
// contract active, scoped audit reads are only admissible while a workspace
// is open and not draining. beginClose flips only the phase, so the
// transition itself — not just state/epoch changes — must hold new reads.
const auditSessionAdmitsReads = () => !workspaceSession.enabled
  || (!workspaceSession.isTransitioning && workspaceSession.hasOpenWorkspace);
function resetAuditPage(): void {
  ++auditGeneration;
  auditEvents.value = [];
  auditNextCursor.value = null;
  auditLoading.value = false;
  auditError.value = "";
}
async function loadAuditPage(pluginId: string, cursor: string | null): Promise<void> {
  const generation = ++auditGeneration;
  // Every entry path shares the bridge's admission gate: a draining or
  // closing session never starts a scoped audit read. The scope watch
  // reopens the first page once the session is readable again.
  if (!auditSessionAdmitsReads()) return;
  auditLoading.value = true;
  auditError.value = "";
  try {
    const page = await service.auditPage(pluginId, cursor);
    if (generation !== auditGeneration) return;
    // A malformed success payload surfaces as a local load failure instead
    // of crashing the audit list; the contract page always carries an array.
    if (!page || !Array.isArray(page.events)
      || (page.nextCursor !== null && typeof page.nextCursor !== "string"))
      throw new Error("审计记录加载失败");
    auditEvents.value = cursor === null ? page.events : [...auditEvents.value, ...page.events];
    auditNextCursor.value = page.nextCursor;
  } catch (error) {
    if (generation !== auditGeneration) return;
    // A locally retired scoped read is not a user-visible failure: the
    // draining workspace retired the request and the scope watch below
    // reopens the first page as soon as the session is readable again.
    if (error instanceof BridgeRequestRetiredError) return;
    auditError.value = error instanceof Error ? error.message : "审计记录加载失败";
  } finally {
    if (generation === auditGeneration) auditLoading.value = false;
  }
}
function loadMoreAudit(): void {
  if (auditLoading.value || auditNextCursor.value === null || !plugin.value) return;
  void loadAuditPage(plugin.value.pluginId, auditNextCursor.value);
}
function retryAuditLoad(): void {
  if (!plugin.value) return;
  void loadAuditPage(plugin.value.pluginId, auditEvents.value.length ? auditNextCursor.value : null);
}
const remoteReleaseSource = ref("");
const bridge = useHostBridge();
const pluginPreservationBusy = ref(false);
const pluginPreservationStatus = ref("");
let pluginPreservationRequestId: string | null = null;
let pluginPreservationGeneration = 0;
function cancelPluginPreservation(): void {
  ++pluginPreservationGeneration;
  const target = pluginPreservationRequestId;
  pluginPreservationRequestId = null;
  pluginPreservationBusy.value = false;
  if (target === null || (workspaceSession.enabled && (!workspaceSession.hasOpenWorkspace || workspaceSession.isTransitioning))) return;
  try { bridge.notify("pluginPreservation.cancelRequested", { targetRequestId: target }); }
  catch { /* The Host workspace lease and deadline also retire the export. */ }
}
async function exportPlugin(): Promise<void> {
  const snapshot = store.selectedPlugin;
  if (!snapshot?.installationId) return;
  cancelPluginPreservation();
  const generation = pluginPreservationGeneration;
  pluginPreservationBusy.value = true;
  pluginPreservationStatus.value = "";
  let requestId: string | null = null;
  try {
    const handle = bridge.requestWithHandle("pluginPreservation.exportRequested", {
      pluginId: snapshot.pluginId, installationId: snapshot.installationId, installationRevision: snapshot.revision,
    });
    requestId = handle.requestId;
    pluginPreservationRequestId = requestId;
    const result = await handle.promise;
    if (generation === pluginPreservationGeneration) pluginPreservationStatus.value = result.cancelled
      ? "已取消，原包与设置未改变。"
      : result.missingPackages > 0
        ? `已保存数据：${result.outputDisplayName}；${result.missingPackages} 项原包无法完整保全，详情见材料中的说明。`
        : `已保存原包、设置与审计：${result.outputDisplayName}`;
  } catch (error) {
    if (generation === pluginPreservationGeneration) pluginPreservationStatus.value = error instanceof Error ? error.message : "保全失败，原数据未改变";
  } finally {
    if (pluginPreservationRequestId === requestId) pluginPreservationRequestId = null;
    if (generation === pluginPreservationGeneration) pluginPreservationBusy.value = false;
  }
}
// Catalog refreshes replace snapshot objects while an export can still be in the Host.
watch([
  () => store.selectedPlugin?.pluginId,
  () => store.selectedPlugin?.installationId,
  () => store.selectedPlugin?.revision,
  () => store.projectKey,
  () => workspaceSession.sessionEpoch,
  () => workspaceSession.sessionState,
], () => {
  cancelPluginPreservation();
  pluginPreservationStatus.value = "";
}, { flush: "sync" });
// Audit pages reopen only on scope identity changes (stable primitive
// sources); catalog refreshes keep the already loaded pages, and the
// generation guard retires any in-flight reply from the previous scope. A
// draining or closing session (beginClose flips only the phase) clears the
// old scope's records immediately and holds new reads; the same watch
// reopens the first page once the session is readable again.
watch([
  () => store.selectedPlugin?.pluginId ?? "",
  () => store.projectKey,
  () => workspaceSession.sessionEpoch,
  () => workspaceSession.sessionState,
  () => workspaceSession.isTransitioning,
], () => {
  resetAuditPage();
  if (store.selectedPlugin) void loadAuditPage(store.selectedPlugin.pluginId, null);
}, { flush: "sync" });
const plugin = computed(() => store.selectedPlugin);
function cancelUninstall(): void {
  uninstallTarget.value = null;
  cleanupPrivateSettings.value = false;
}
function beginUninstall(): void {
  cancelUninstall();
  if (plugin.value) uninstallTarget.value = { pluginId: plugin.value.pluginId,
    installationId: plugin.value.installationId, revision: plugin.value.revision, projectKey: plugin.value.projectKey };
}
async function confirmUninstall(): Promise<void> {
  const target = uninstallTarget.value;
  const current = plugin.value;
  const cleanup = cleanupPrivateSettings.value;
  cancelUninstall();
  if (!target || !current || current.pluginId !== target.pluginId
    || current.installationId !== target.installationId || current.revision !== target.revision || current.projectKey !== target.projectKey) return;
  await safely(() => service.uninstall(current, cleanup));
}
watch(() => [plugin.value?.pluginId, plugin.value?.installationId, plugin.value?.revision, store.projectKey], cancelUninstall, { flush: "sync" });
const theme = computed(() => projectPluginTheme({
  effectiveTheme: ui.effectiveTheme,
  palette: ui.palette,
  locale: ui.locale,
  density: ui.density,
}));

function displayName(snapshot: PluginSnapshot): string {
  return localize(snapshot.manifest.displayName, snapshot.pluginId);
}
function localize(values: Readonly<Record<string, string>>, fallback: string): string {
  return values[ui.locale] ?? values["zh-CN"] ?? values["en-US"] ?? Object.values(values)[0] ?? fallback;
}
function statusLabel(value: PluginSnapshot["status"]): string {
  return ({ enabled: "运行正常", disabled: "整体禁用", error: "整体阻断" })[value];
}
function riskLabel(value: PluginRisk): string {
  return t(`plugin.risk.${value}`);
}
function formatAuditTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString(ui.locale, { timeZone: systemTimeZone.value });
}
function permissions(snapshot: PluginSnapshot): string[] {
  return permissionDeclarations(snapshot.manifest.permissions);
}
// #482 AC4: an upgrade plan shows the permission DELTA against the currently
// installed snapshot, not just the new full declaration.
const upgradePermissionDelta = computed<{ added: string[]; removed: string[] } | null>(() => {
  const pluginId = plannedUpgradePluginId.value;
  const plan = store.installPlan;
  if (!pluginId || !plan) return null;
  const existing = store.plugins.find(item => item.pluginId === pluginId);
  if (!existing) return null;
  const before = new Set(permissionDeclarations(existing.manifest.permissions));
  const after = new Set(permissionDeclarations(plan.manifest.permissions));
  return {
    added: [...after].filter(item => !before.has(item)),
    removed: [...before].filter(item => !after.has(item)),
  };
});
function blockerLabel(reason: string): string {
  return reason === "plugin_worker_retired"
    ? "旧 Worker 插件已停止支持；请先保存原包与设置，再迁移到新版插件。" : reason;
}
function blockingReasons(snapshot: PluginSnapshot): readonly string[] {
  const reasons = snapshot.blockingReasons?.length ? snapshot.blockingReasons
    : snapshot.disabledReason ? [snapshot.disabledReason] : [];
  return reasons.map(blockerLabel);
}
function canRunAction(snapshot: PluginSnapshot, action: PluginAction): boolean {
  return !store.busy && snapshot.status === "enabled"
    && !blockingReasons(snapshot).length && action.invocation === "manual";
}
function compatibility(value: Readonly<Record<string, unknown>>): string {
  return Object.entries(value).map(([key, item]) => `${key}: ${String(item)}`).join(" · ") || "未声明";
}
function commandContext() {
  return createPluginCommandContext({
    projectKey: store.projectKey,
    collection: workspace.currentTable,
    selectedKeys: [],
    querySnapshot: table.pages[0]?.querySnapshot ?? null,
    locale: ui.locale,
    theme: theme.value.mode,
    density: ui.density,
    user: store.currentUser,
    hostVersion: store.hostVersion,
  });
}
async function safely(task: () => Promise<unknown>): Promise<void> {
  try { await task(); } catch { /* store owns the user-visible error */ }
}
async function inspectInstall(sourceToken: "host-picker:package" | "host-picker:folder"): Promise<void> {
  await safely(async () => {
    const plan = await service.inspectInstall(sourceToken);
    plannedUpgradePluginId.value = plan.targetInstallationId ? plan.manifest.pluginId : null;
  });
}
async function inspectRemoteRelease(): Promise<void> {
  const source = remoteReleaseSource.value.trim();
  if (!source) return;
  await safely(async () => {
    // The repository field carries whatever the user pasted (owner/repo, a
    // github.com / codeberg.org release or asset URL, or a mirror-wrapped
    // GitHub URL); the host resolves and validates it.
    const plan = await service.inspectGitHubInstall(source);
    plannedUpgradePluginId.value = plan.targetInstallationId ? plan.manifest.pluginId : null;
  });
}
async function commitPlan(): Promise<void> {
  const plan = store.installPlan;
  if (!plan) return;
  await safely(async () => {
    const existing = plan.targetInstallationId
      ? store.plugins.find((item) => item.pluginId === plan.manifest.pluginId)
      : null;
    if (plan.targetInstallationId && (!existing || existing.installationId !== plan.targetInstallationId
      || existing.revision !== plan.targetRevision)) {
      await cancelPlan();
      throw new Error("升级目标已改变，请重新检查安装计划");
    }
    if (existing) {
      if (!publicCapabilityPolicy.pluginUpgrade) return;
      await service.upgrade(existing, plan);
    }
    else {
      const installed = await service.commitInstall(plan);
      // The commit consumes the plan even if the follow-up convenience
      // enable fails. Clear it before issuing a second RPC so the UI cannot
      // offer a duplicate commit for an installation that already succeeded.
      plannedUpgradePluginId.value = null;
      // The install button is the user's explicit permission approval. Keep
      // the registry's safe disabled-by-default primitive, but complete the
      // product action by enabling the newly approved installation.
      const userDisabledOnly = installed.status === "disabled"
        && installed.disabledReason === "disabled_by_user"
        && !(installed.blockingReasons?.length);
      if (userDisabledOnly) await service.setEnabled(installed, true);
      return;
    }
    plannedUpgradePluginId.value = null;
  });
}
async function cancelPlan(): Promise<void> {
  const plan = store.installPlan;
  plannedUpgradePluginId.value = null;
  if (plan) await safely(() => service.cancelInstall(plan.planId));
}
async function inspectUpgrade(current: PluginSnapshot): Promise<void> {
  await safely(async () => {
    const sourceToken = current.sourceType === "local-folder"
      ? "host-picker:folder"
      : "host-picker:package";
    const plan = await service.inspectInstall(sourceToken);
    if (plan.manifest.pluginId !== current.pluginId || !plan.targetInstallationId
      || plan.targetInstallationId !== current.installationId || plan.targetRevision !== current.revision) {
      await service.cancelInstall(plan.planId);
      throw new Error("所选来源不是当前插件的新版本");
    }
    plannedUpgradePluginId.value = current.pluginId;
  });
}
watch(() => [store.plugins, store.installPlan], () => {
  const plan = store.installPlan;
  if (!plan?.targetInstallationId) return;
  const current = store.plugins.find(item => item.pluginId === plan.manifest.pluginId);
  if (!current || current.installationId !== plan.targetInstallationId || current.revision !== plan.targetRevision)
    void cancelPlan();
}, { deep: true });
async function openAction(pluginId: string, actionId: string): Promise<void> {
  const plugin = store.plugins.find(item => item.pluginId === pluginId);
  const action = plugin?.manifest.actions.find(item => item.actionId === actionId);
  if (!plugin || !action || !canRunAction(plugin, action)) return;
  // Applications join the shell's funnel so a pre-warmed surface is promoted once, on its own token.
  if (action.presentation === "application" && props.openApplication) {
    await safely(() => props.openApplication!(pluginId, actionId));
    return;
  }
  await safely(() => service.describeAction(pluginId, actionId, commandContext()));
}
function selectPlugin(pluginId: string): void {
  // Each row click reopens that plugin's first page exactly once: a changed
  // selection is owned by the scope watch; a repeated click of the same
  // plugin reloads explicitly, so neither path double-fires.
  const previous = store.selectedPlugin?.pluginId ?? null;
  store.selectPlugin(pluginId);
  if (previous === pluginId) {
    resetAuditPage();
    void loadAuditPage(pluginId, null);
  }
}
async function retryCleanup(event: PluginAuditEvent): Promise<void> {
  await safely(async () => {
    await service.retryCleanup(event);
    pendingCleanup.value = await service.listPendingCleanup();
  });
}

onMounted(() => {
  // In the workspace the parent already owns the bridge subscriptions, including recovery.
  if (!props.listCatalog) service.init();

  // A pre-existing selection's first audit page starts immediately and
  // independently: a failed or superseded catalog/cleanup refresh must not
  // gate it behind "暂无审计记录". The unified admission, generation and
  // scope-watch guards still own every later transition, and a user's
  // accumulated pages are never re-opened by late bootstrap replies.
  const preselected = store.selectedPlugin?.pluginId ?? null;
  if (props.autoLoad && preselected !== null)
    void loadAuditPage(preselected, null);
  if (props.autoLoad) void safely(async () => {
    const generation = store.projectContextGeneration;
    await listCatalog();
    if (disposed || generation !== store.projectContextGeneration) return;
    pendingCleanup.value = await service.listPendingCleanup();
  });
});
onBeforeUnmount(() => {
  disposed = true;
  cancelPluginPreservation();
  service.dispose();
});
</script>

<template>
  <div class="plugin-center">
    <header class="center-header">
      <div>
        <h1>插件中心</h1>
        <p>{{ t("pluginCenter.subtitle") }}</p>
      </div>
      <div class="install-source">
        <input
          v-model="remoteReleaseSource"
          aria-label="远程插件 Release 来源"
          autocomplete="off"
          placeholder="owner/repo 或 Release 地址（GitHub / Codeberg）"
          maxlength="1024"
          spellcheck="false"
          @keyup.enter="inspectRemoteRelease"
        />
        <button
          class="quiet-button"
          type="button"
          data-testid="plugin-install-github"
          :disabled="!store.projectContextReady || store.busy || !remoteReleaseSource.trim()"
          title="Release metadata 直连 GitHub / Codeberg 官方 API，不跟随重定向；GitHub 资产按粘贴镜像或设置中的下载通道下载，Codeberg 直连；安装与升级仍需确认"
          @click="inspectRemoteRelease"
        >
          <NIcon :size="15"><GitBranch /></NIcon> 检查远程插件
        </button>
        <button class="install-button" type="button" data-testid="plugin-install-package" :disabled="!store.projectContextReady || store.busy" @click="inspectInstall('host-picker:package')">
          <NIcon :size="15"><Upload /></NIcon> 选择插件包 (.vtplugin)
        </button>
        <button class="quiet-button" type="button" data-testid="plugin-install-folder" :disabled="!store.projectContextReady || store.busy" @click="inspectInstall('host-picker:folder')">
          <NIcon :size="15"><PackageOpen /></NIcon> 选择开发目录
        </button>
        <details class="install-hint" data-testid="plugin-install-private-hint">
          <summary>私有仓库授权说明</summary>
          <p>
          私有 GitHub 仓库：先在窗口菜单（Alt+Space）→「授权 GitHub 私有插件仓库」中用细粒度令牌（Contents: Read-only）授权该仓库，再输入 owner/repo 或 Release 地址；私有仓库直连 GitHub 官方 API，不经过镜像或下载代理。检查返回 404 时也请先完成授权。</p>
        </details>
      </div>
    </header>



    <div v-if="store.lastError" class="global-error" role="alert"><ShieldAlert :size="15" />{{ store.lastError }}</div>

    <section v-if="pendingCleanup.length" class="cleanup-queue" aria-label="待清理托管资源">
      <strong>可重试的插件资源清理</strong>
      <div v-for="event in pendingCleanup" :key="event.pluginId"><code>{{ event.pluginId }}</code><span>{{ String(event.details.cleanupError ?? '本地插件资源暂时不可用') }}</span><button type="button" @click="retryCleanup(event)">立即重试</button></div>
    </section>

    <section v-if="store.installPlan" class="install-plan" data-testid="plugin-install-plan">
      <div class="plan-title">
        <span>{{ store.installPlan.blockingReasons?.length ? t("pluginCenter.plan.blocked") : t("pluginCenter.plan.ready") }}</span>
        <strong>{{ localize(store.installPlan.manifest.displayName, store.installPlan.manifest.pluginId) }} <code>{{ store.installPlan.manifest.version }}</code></strong>
      </div>
      <div class="plan-body">
        <div><small>{{ t("pluginCenter.plan.packageHash") }}</small><code>{{ store.installPlan.packageHash }}</code></div>
        <ul class="permission-overview">
          <li v-for="(scope, index) in permissionOverview(store.installPlan.manifest.permissions)" :key="index">{{ scope }}</li>
        </ul>
        <details v-if="planPermissions.length" :key="store.installPlan.planId" class="plan-permissions">
          <summary>{{ t("pluginCenter.plan.permissions") }} · {{ planPermissions.length }} 项声明</summary>
          <ul><li v-for="item in planPermissions" :key="item">{{ item }}</li></ul>
        </details>
        <div v-else><small>{{ t("pluginCenter.plan.permissions") }}</small><p>无额外权限</p></div>
        <div v-if="upgradePermissionDelta">
          <small>{{ t("pluginCenter.plan.permissionChanges") }}</small>
          <p v-if="!upgradePermissionDelta.added.length && !upgradePermissionDelta.removed.length">本次升级权限无变化。</p>
          <details v-else :key="store.installPlan.planId">
            <summary>查看变更（新增 {{ upgradePermissionDelta.added.length }} 项，移除 {{ upgradePermissionDelta.removed.length }} 项）</summary>
            <ul data-testid="plugin-upgrade-permission-delta">
            <li v-for="item in upgradePermissionDelta.added" :key="`+${item}`">+ {{ item }}</li>
            <li v-for="item in upgradePermissionDelta.removed" :key="`-${item}`">- {{ item }}</li>
            </ul>
          </details>
        </div>
        <div><small>{{ t("pluginCenter.plan.compatibility") }}</small><p>{{ compatibility(store.installPlan.manifest.compatibility) }}</p></div>
        <div><small>{{ t("pluginCenter.plan.actions") }}</small><p>{{ store.installPlan.manifest.actions.map((action) => `${localize(action.displayName, action.actionId)}:${riskLabel(action.risk)}`).join(' · ') || '无动作' }}</p></div>
        <div v-if="store.installPlan.blockingReasons?.length" role="alert" data-testid="plugin-install-blocked">
          此插件需要迁移后才能安装：{{ store.installPlan.blockingReasons.map(blockerLabel).join(' · ') }}
        </div>
        <div><small>{{ t("pluginCenter.plan.workspaceRevision") }}</small><p>{{ t("pluginCenter.plan.revisionHint", { revision: store.installPlan.projectRevision }) }}</p></div>
      </div>
      <div class="plan-actions">
        <button data-testid="plugin-install-cancel" type="button" class="quiet-button" @click="cancelPlan">取消</button>
        <span
          v-if="plannedUpgradePluginId && !publicCapabilityPolicy.pluginUpgrade"
          data-testid="plugin-upgrade-internal-only"
        >升级提交暂未公开</span>
        <button
          v-else
          data-testid="plugin-install-commit"
          type="button"
          class="primary-button"
          :disabled="!store.projectContextReady || store.busy || !!store.installPlan.blockingReasons?.length"
          @click="commitPlan"
        >{{ plannedUpgradePluginId ? '确认升级' : '信任并安装' }}</button>
      </div>
    </section>

    <div class="center-grid">
      <aside class="catalog" aria-label="已安装插件">
        <div class="catalog-caption"><span>{{ t("pluginCenter.catalog.installed") }}</span><b>{{ store.plugins.length }}</b>
          <button type="button" class="quiet-button" data-testid="plugin-refresh" :disabled="store.busy" @click="safely(listCatalog)">刷新列表</button>
        </div>
        <button
          v-for="item in store.plugins"
          :key="item.pluginId"
          type="button"
          class="plugin-row"
          :class="{ active: item.pluginId === plugin?.pluginId }"
          :aria-current="item.pluginId === plugin?.pluginId ? 'page' : undefined"
          @click="selectPlugin(item.pluginId)"
        >
          <span class="package-glyph"><Box :size="16" /></span>
          <span class="plugin-row-copy"><strong>{{ displayName(item) }}</strong><code>{{ item.pluginId }} · v{{ item.version }}</code></span>
          <i :data-health="item.status"></i>
        </button>
        <div v-if="!store.plugins.length" class="empty-catalog"><PackageOpen :size="24" /><strong>{{ t("pluginCenter.catalog.empty") }}</strong><span>先检查 `.vtplugin` 包或本地文件夹。</span></div>
      </aside>

      <main v-if="plugin" class="plugin-detail">
        <div class="identity-line">
          <div><span class="section-code">{{ plugin.pluginId }}</span><h2>{{ displayName(plugin) }}</h2></div>
          <button data-testid="plugin-toggle" class="toggle-button" :class="{ enabled: plugin.status === 'enabled' }" type="button" :disabled="store.busy" @click="safely(() => service.setEnabled(plugin!, plugin!.status !== 'enabled'))">
            <Power :size="14" />{{ plugin.status === 'enabled' ? '停用插件' : '启用插件' }}
          </button>
        </div>

        <div class="status-strip" :data-health="plugin.status">
          <div><span>{{ t("pluginCenter.status.state") }}</span><strong>{{ statusLabel(plugin.status) }}</strong></div>
          <div><span>{{ t("pluginCenter.status.version") }}</span><strong>{{ plugin.version }}</strong></div>
          <div><span>{{ t("pluginCenter.status.source") }}</span><strong>{{ plugin.sourceType === 'local-folder' ? '本地文件夹' : '离线包' }}</strong></div>
          <div><span>{{ t("pluginCenter.status.revision") }}</span><strong>#{{ plugin.revision }}</strong></div>
        </div>

        <div v-if="plugin.sourceChanged" data-testid="plugin-source-changed" class="global-error" role="status">
          <Upload :size="15" />本地开发文件夹已变化。请检查新的权限与本地执行计划后显式重新加载。
        </div>

        <section class="plugin-preservation">
          <button data-testid="plugin-preservation-export" type="button" class="quiet-button" :disabled="pluginPreservationBusy || !plugin.installationId" @click="exportPlugin">保存插件原包与设置</button>
          <button v-if="pluginPreservationBusy" type="button" class="quiet-button" @click="cancelPluginPreservation">取消保全</button>
          <p role="status">{{ pluginPreservationStatus }}</p>
        </section>
        <section v-if="blockingReasons(plugin).length" class="blockers">
          <header><ShieldAlert :size="15" /><strong>插件整体不可用</strong><span>{{ blockingReasons(plugin).length }} 个阻断原因</span></header>
          <ul><li v-for="reason in blockingReasons(plugin)" :key="reason">{{ reason }}</li></ul>
        </section>

        <section class="detail-section package-facts">
          <details :key="plugin.pluginId" class="package-disclosure">
            <summary>查看权限与插件包信息</summary>
            <dl>
              <div><dt>权限范围</dt><dd>
                <ul class="permission-overview">
                  <li v-for="scope in permissionOverview(plugin.manifest.permissions)" :key="scope">{{ scope }}</li>
                </ul>
                <details v-if="permissions(plugin).length">
                  <summary>完整权限声明</summary>
                  <span v-for="permission in permissions(plugin)" :key="permission" class="permission-chip">{{ permission }}</span>
                </details>
              </dd></div>
              <div><dt>包哈希</dt><dd><code>{{ plugin.packageHash }}</code></dd></div>
            </dl>
          </details>
        </section>

        <section class="detail-section audit-log">
          <header><h3>任务摘要与审计</h3></header>
          <div v-if="store.activeTask?.pluginId === plugin.pluginId" class="task-summary"><strong>{{ store.activeTask.actionId }}</strong><span>{{ store.activeTask.state }}</span><code>{{ store.activeTask.runId }}</code></div>
          <article v-for="event in auditEvents" :key="event.eventId" :data-audit-event-id="event.eventId">
            <time>{{ event.startedAt === null ? "时间未知" : formatAuditTimestamp(event.startedAt) }}</time><strong>{{ event.eventType }}</strong><span :data-outcome="event.outcome">{{ event.outcome }}</span><code>{{ event.runId ?? event.packageHash }}</code><small v-if="event.durationMs !== null">{{ event.durationMs }} ms</small>
          </article>
          <p v-if="!auditEvents.length && !auditLoading && !auditError" class="empty-line">暂无审计记录。</p>
          <p v-if="auditError" class="audit-state audit-error" role="alert">{{ auditError }}<button data-testid="plugin-audit-retry" type="button" :disabled="auditLoading" @click="retryAuditLoad">重试</button></p>
          <p v-else-if="auditLoading" class="audit-state">正在加载审计记录…</p>
          <p v-else-if="auditNextCursor !== null" class="audit-state"><button data-testid="plugin-audit-more" type="button" :disabled="auditLoading" @click="loadMoreAudit">加载更多</button></p>
          <p v-else-if="auditEvents.length" class="audit-state">已加载全部审计记录。</p>
          <p v-if="auditMetadataLimited" class="audit-state audit-limited" data-testid="plugin-audit-limited">部分信息已简化</p>
        </section>

        <section class="detail-section">
          <header><h3>插件动作</h3></header>
          <article v-for="action in plugin.manifest.actions" :key="action.actionId" class="action-row">
            <div><strong>{{ localize(action.displayName, action.actionId) }}</strong><code>{{ action.actionId }}</code></div>
            <span class="risk-chip" :data-risk="action.risk">{{ riskLabel(action.risk) }}</span>
            <p>{{ localize(action.description, action.mode) }}</p>
            <button class="run-button" type="button" :disabled="!canRunAction(plugin, action)" @click="openAction(plugin.pluginId, action.actionId)"><Play :size="13" />{{ action.presentation === "application" ? "打开应用" : "运行动作" }}</button>
          </article>
          <p v-if="!plugin.manifest.actions.length" class="empty-line">此插件不注册桌面动作。</p>
        </section>

        <footer class="lifecycle-actions">
          <button data-testid="plugin-upgrade" type="button" class="quiet-button" title="选择新版本并先检查变更计划" @click="inspectUpgrade(plugin)"><Upload :size="13" />{{ plugin.sourceType === 'local-folder' ? (plugin.sourceChanged ? '检查文件夹变更' : '检查并重新加载文件夹') : '检查离线升级' }}</button>
          <button v-if="publicCapabilityPolicy.pluginRollback" data-testid="plugin-rollback" type="button" class="quiet-button" @click="safely(() => service.rollback(plugin!))"><RotateCcw :size="13" />回滚上一版本</button>
          <button v-if="publicCapabilityPolicy.pluginUninstall && !uninstalling" data-testid="plugin-uninstall" type="button" class="danger-text-button" @click="beginUninstall"><Trash2 :size="13" />卸载</button>
          <div v-else-if="publicCapabilityPolicy.pluginUninstall" class="uninstall-confirm"><span>将清理插件本地资源。</span><label><input v-model="cleanupPrivateSettings" data-testid="plugin-uninstall-private-settings" type="checkbox" />清理私有设置</label><button type="button" data-testid="plugin-uninstall-cancel" @click="cancelUninstall">取消</button><button data-testid="plugin-uninstall-confirm" type="button" @click="confirmUninstall">确认卸载</button></div>
        </footer>
      </main>

      <main v-else class="no-selection"><Box :size="32" /><h2>{{ t("pluginCenter.detail.empty") }}</h2></main>
    </div>

  </div>
</template>

<style scoped>
.plugin-center { position: relative; display: flex; height: 100%; flex-direction: column; overflow: hidden; color: var(--vt-fg); background: var(--vt-bg-subtle); }
.center-header { display: flex; gap: 16px; flex-wrap: wrap; max-height: 38vh; overflow: auto; min-height: 86px; align-items: center; justify-content: space-between; padding: 14px 22px; border-bottom: 1px solid var(--vt-border); background: var(--vt-bg); }
.section-code { color: var(--vt-fg-muted); font: 550 10px/1.3 ui-monospace, SFMono-Regular, Consolas, monospace; }
.catalog-caption span, .install-plan small { color: var(--vt-fg-muted); font-size: 10px; font-weight: 600; }
.center-header h1 { margin: 0 0 1px; font-size: 20px; letter-spacing: -.02em; }
.center-header p { margin: 0; color: var(--vt-fg-muted); font-size: 12px; }
.install-source { display: grid; flex: 1 1 450px; max-width: 610px; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; }
.install-source input { grid-column: 1; min-width: 0; box-sizing: border-box; }
.install-source button { min-height: 32px; justify-content: center; }
.install-source .install-button { grid-row: 2; }
.install-source button[data-testid="plugin-install-folder"] { grid-row: 2; }
@media (max-width: 640px) {
  .install-source { grid-template-columns: 1fr 1fr; }
  .install-source input, .install-source button[data-testid="plugin-install-github"] { grid-column: 1 / -1; }
  .install-source .install-button, .install-source button[data-testid="plugin-install-folder"] { grid-row: 3; }
}
.install-source input { width: 100%; height: 32px; padding: 0 9px; color: var(--vt-fg); border: 1px solid var(--vt-border); border-radius: 4px; background: var(--vt-bg); }
.install-source .install-hint { grid-column: 1 / -1; text-align: right; font-size: 12px; color: var(--vt-fg-muted); }
.install-hint summary, .plan-permissions summary { cursor: pointer; }
.install-hint p { max-width: 72ch; margin: 4px 0 0 auto; }
.install-button, .primary-button { display: inline-flex; min-height: 32px; align-items: center; gap: 6px; padding: 0 12px; color: #fff; border: 0; border-radius: 4px; background: var(--vt-color-primary-600); cursor: pointer; }
.install-button:disabled, .primary-button:disabled { opacity: .5; cursor: default; }
.global-error { display: flex; gap: 7px; padding: 7px 22px; color: var(--vt-color-danger); border-bottom: 1px solid color-mix(in srgb, var(--vt-color-danger) 22%, var(--vt-border)); background: color-mix(in srgb, var(--vt-color-danger) 7%, var(--vt-bg)); }
.cleanup-queue { display: grid; gap: 6px; padding: 9px 22px; color: var(--vt-color-warning); border-bottom: 1px solid color-mix(in srgb, var(--vt-color-warning) 35%, var(--vt-border)); background: color-mix(in srgb, var(--vt-color-warning) 7%, var(--vt-bg)); }.cleanup-queue > div { display: grid; grid-template-columns: 220px 1fr auto; gap: 10px; align-items: center; }.cleanup-queue button { min-height: 27px; border: 1px solid var(--vt-border); border-radius: 4px; background: var(--vt-bg); }
.install-plan {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  flex: 0 1 auto;
  min-height: 0;
  max-height: 62%;
  overflow-wrap: anywhere;
  background: var(--vt-bg);
  border-bottom: 1px solid var(--vt-border);
}
.plan-title, .plan-actions { padding: 8px 22px; }
.plan-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; }
.plan-title > span { color: var(--vt-fg-muted); font-size: 12px; }
.plan-body {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr));
  align-items: start;
  gap: 10px 24px;
  overflow: auto;
  padding: 12px 22px;
  border-block: 1px solid var(--vt-border);
  background: var(--vt-bg-subtle);
}
.plan-body details summary, .package-facts summary { cursor: pointer; }
.package-disclosure > summary { padding: 10px 12px; font-weight: 550; }
.package-facts details { min-width: 0; overflow-wrap: anywhere; }
.permission-chip { display: block; margin-top: 5px; }
.plan-body > * { min-width: 0; }
.plan-body small { display: block; }
.plan-body p, .plan-body ul { margin: 4px 0 0; }
.plan-body ul { padding-inline-start: 20px; }
.permission-overview { grid-column: 1 / -1; margin: 0; padding-inline-start: 20px; line-height: 1.6; overflow-wrap: anywhere; }
.permission-overview:empty { display: none; }
.plan-permissions { grid-column: 1 / -1; }
.plan-permissions summary { color: var(--vt-fg); font-weight: 600; }
.plan-body [role="alert"] { color: var(--vt-color-danger); }
.plan-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.center-grid { display: grid; grid-template-columns: clamp(150px, 22vw, 252px) minmax(0, 1fr); flex: 1 1 auto; min-height: 0; }
.catalog { overflow: auto; border-right: 1px solid var(--vt-border); background: var(--vt-bg); }
.catalog-caption { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; min-height: 37px; padding: 0 13px; border-bottom: 1px solid var(--vt-border); }.catalog-caption b { color: var(--vt-fg-muted); font-size: 11px; font-weight: 600; }
.plugin-row { display: grid; grid-template-columns: 30px 1fr 8px; gap: 8px; width: 100%; align-items: center; padding: 10px 11px; color: var(--vt-fg); text-align: left; border: 0; border-bottom: 1px solid var(--vt-border); background: transparent; cursor: pointer; }.plugin-row:hover { background: var(--vt-bg-subtle); }.plugin-row.active { background: var(--vt-color-primary-50); box-shadow: inset 3px 0 var(--vt-color-primary-500); }.package-glyph { display: grid; width: 28px; height: 28px; place-items: center; color: var(--vt-color-primary-500); border: 1px solid var(--vt-border); border-radius: 5px; background: var(--vt-bg); }.plugin-row-copy { display: grid; min-width: 0; }.plugin-row-copy code { overflow: hidden; color: var(--vt-fg-muted); font-size: 9px; text-overflow: ellipsis; }.plugin-row > i { width: 7px; height: 7px; border-radius: 50%; background: var(--vt-color-success); }.plugin-row > i[data-health="disabled"] { background: var(--vt-color-warning); }.plugin-row > i[data-health="error"] { background: var(--vt-color-danger); }
.empty-catalog, .no-selection { display: grid; place-items: center; align-content: center; gap: 7px; height: 220px; padding: 20px; color: var(--vt-fg-muted); text-align: center; }.empty-catalog span { font-size: 11px; }
.plugin-detail { overflow: auto; padding: 18px 22px 30px; }.identity-line { display: flex; align-items: flex-start; justify-content: space-between; }.identity-line h2 { margin: 4px 0 12px; font-size: 21px; }.toggle-button { display: inline-flex; align-items: center; gap: 6px; height: 31px; padding: 0 10px; color: var(--vt-color-danger); border: 1px solid currentColor; border-radius: 4px; background: transparent; cursor: pointer; }.toggle-button.enabled { color: var(--vt-color-success); }
.status-strip { display: grid; grid-template-columns: repeat(4, 1fr); border: 1px solid var(--vt-border); border-left: 3px solid var(--vt-color-success); background: var(--vt-bg); }.status-strip[data-health="error"] { border-left-color: var(--vt-color-danger); }.status-strip[data-health="disabled"] { border-left-color: var(--vt-color-warning); }.status-strip div { display: grid; gap: 2px; padding: 8px 11px; border-right: 1px solid var(--vt-border); }.status-strip span { color: var(--vt-fg-muted); font-size: 10px; font-weight: 600; }.status-strip strong { font-size: 12px; }
.blockers { margin-top: 12px; color: var(--vt-color-danger); border: 1px solid color-mix(in srgb, var(--vt-color-danger) 30%, var(--vt-border)); background: color-mix(in srgb, var(--vt-color-danger) 5%, var(--vt-bg)); }
.plugin-preservation { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; margin-top: 12px; }
.plugin-preservation > p { flex: 1 1 160px; min-width: 0; margin: 0; color: var(--vt-fg-muted); font-size: var(--vt-font-caption); }.blockers header { display: flex; gap: 7px; align-items: center; padding: 8px 10px; border-bottom: 1px solid color-mix(in srgb, var(--vt-color-danger) 18%, var(--vt-border)); }.blockers header span { margin-left: auto; font-size: 10px; }.blockers ul { display: grid; gap: 4px; margin: 8px 10px 9px; padding-left: 19px; }
.detail-section { margin-top: 14px; border: 1px solid var(--vt-border); background: var(--vt-bg); }.detail-section > header { display: flex; align-items: baseline; gap: 10px; padding: 9px 11px; border-bottom: 1px solid var(--vt-border); }.detail-section h3 { margin: 0; font-size: 13px; }.package-facts dl { margin: 0; }.package-facts dl > div { display: grid; grid-template-columns: 115px minmax(0, 1fr); padding: 8px 11px; border-bottom: 1px solid var(--vt-border); }.package-facts dt { color: var(--vt-fg-muted); }.package-facts dd { display: flex; min-width: 0; flex-wrap: wrap; gap: 5px; margin: 0; }.package-facts dd code { overflow: hidden; max-width: 100%; text-overflow: ellipsis; white-space: nowrap; }.permission-chip, .risk-chip { max-width: 100%; padding: 2px 6px; overflow-wrap: anywhere; color: var(--vt-fg-secondary); border: 1px solid var(--vt-border); border-radius: 999px; font: 550 10px ui-monospace, monospace; background: var(--vt-bg-subtle); }
.audit-log article, .task-summary { display: grid; grid-template-columns: 145px 1fr 100px minmax(180px, 1fr) auto; gap: 10px; align-items: center; padding: 7px 11px; border-bottom: 1px solid var(--vt-border); }.audit-log time, .audit-log code, .audit-log small { color: var(--vt-fg-muted); font-size: 9px; }.audit-log span[data-outcome="failed"], .audit-log span[data-outcome="pending-cleanup"] { color: var(--vt-color-danger); }.task-summary { background: var(--vt-bg-subtle); }
.audit-state { display: flex; align-items: center; justify-content: center; gap: 8px; margin: 0; padding: 10px; color: var(--vt-fg-muted); font-size: 11px; }.audit-error { color: var(--vt-color-danger); }.audit-limited { padding-top: 0; }.audit-state button { min-height: 26px; padding: 0 9px; color: var(--vt-fg); border: 1px solid var(--vt-border); border-radius: 4px; background: var(--vt-bg); cursor: pointer; }.audit-state button:disabled { opacity: .45; cursor: default; }
.action-row { display: grid; grid-template-columns: minmax(140px, .7fr) 60px 1fr auto; gap: 10px; align-items: center; min-height: 50px; padding: 7px 10px; border-bottom: 1px solid var(--vt-border); }.action-row > div { display: grid; }.action-row p { margin: 0; color: var(--vt-fg-muted); }.risk-chip[data-risk="write"] { color: var(--vt-color-warning); }.risk-chip[data-risk="destructive"] { color: var(--vt-color-danger); }.run-button, .quiet-button, .danger-text-button { display: inline-flex; min-height: 29px; align-items: center; justify-content: center; gap: 5px; padding: 0 9px; color: var(--vt-fg); border: 1px solid var(--vt-border); border-radius: 4px; background: var(--vt-bg); cursor: pointer; }.run-button:disabled, .quiet-button:disabled { opacity: .45; cursor: default; }.empty-line { margin: 0; padding: 13px; color: var(--vt-fg-muted); }
.lifecycle-actions { display: flex; gap: 7px; margin-top: 14px; }.danger-text-button { margin-left: auto; color: var(--vt-color-danger); border-color: color-mix(in srgb, var(--vt-color-danger) 30%, var(--vt-border)); }.uninstall-confirm { display: flex; gap: 6px; align-items: center; margin-left: auto; color: var(--vt-color-danger); }.uninstall-confirm button { min-height: 27px; border: 1px solid var(--vt-border); background: var(--vt-bg); }
.action-overlay { position: absolute; z-index: 50; inset: 0; display: grid; place-items: stretch end; background: rgba(10, 15, 22, .38); backdrop-filter: blur(2px); }.action-overlay > :deep(*) { height: 100%; }.action-overlay :deep(.surface-shell) { width: min(920px, calc(100% - 60px)); margin: 30px; }
@media (max-width: 900px) { .center-header { height: auto; align-items: flex-start; gap: 12px; }.install-source { max-width: 440px; }.install-source input { width: 100%; }.center-grid { grid-template-columns: 210px minmax(0, 1fr); }.status-strip { grid-template-columns: repeat(2, 1fr); }.action-row { grid-template-columns: 1fr auto auto; }.action-row p { grid-column: 1 / -1; } }
</style>
