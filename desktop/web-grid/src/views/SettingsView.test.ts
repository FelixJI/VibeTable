import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import SettingsView from "./SettingsView.vue";
import { useWorkCalendarStore } from "@/stores/workCalendarStore";
import { formatDateKey } from "@/calendar/workCalendar";
import { useUiStore } from "@/stores/uiStore";
import WorkCalendarMonth from "@/components/calendar/WorkCalendarMonth.vue";
import MonthNavigator from "@/components/calendar/MonthNavigator.vue";
import { NRadioGroup, NSelect, NSwitch } from "naive-ui";
import type { HostBridge } from "@/bridge/hostBridge";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import changelog from "@/generated/changelog.json";

describe("SettingsView", () => {
  const backupRequest = vi.fn();
  const subscribe = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
    useWorkspaceStore().phase = "opened";
    useWorkspaceSessionStore().activeWorkspaceId = "calendar-workspace";
    useWorkspaceSessionStore().sessionState = "openedWritable";
    useWorkspaceSessionStore().writable = true;
    backupRequest.mockReset();
    subscribe.mockReset().mockReturnValue(() => {});
    let appPreferences = {
      minimizeToTrayOnClose: false,
      startWithWindows: false,      portableMode: false,
      updateProxy: "direct",
      customUpdateProxyUrl: "",
    };
    backupRequest.mockImplementation(async (type: string, payload: unknown) => {
      if (type === "settings.readWorkCalendar") return { overrides: [], revision: "" };
      if (type === "settings.commitWorkCalendar") return { ...(payload as object), status: "applied", changeSetId: "change-1", emittedEvents: [], revision: "confirmed" };
      if (type === "appPreferences.get") return appPreferences;
      if (type === "appPreferences.update") {
        appPreferences = { ...appPreferences, ...(payload as object) };
        return appPreferences;
      }
      if (type === "diagnostics.get") {
        return {
          bundleVersion: "1.0",
          generatedAt: "2026-08-12T00:00:00Z",
          operatingSystem: "Windows 11",
          programVersion: "0.1.0",
          dotnetVersion: "10.0.0",
          pocketBaseVersion: "0.40.1",
          memoryBytes: 64 * 1024 * 1024,
          dataDirectory: "C:\DataRoot",
          logsDirectory: "C:\DataRoot\logs",
          workspaceDiagnostics: { state: "available", errorCode: null },
          components: [{ component: "sidecar", state: "ready" }],
          jobs: { queued: 0, running: 0, succeeded: 1, failed: 0, cancelled: 0 },
          index: { state: "ready", generation: 2, processed: 3, total: 3, errorCode: null },
          pendingMutationRevision: 0,
          recentErrorCounts: [],
          logs: [],
        };
      }
      if (type === "update.check") {
        return {
          currentVersion: "0.1.0",
          latestVersion: "0.3.0",
          updateAvailable: true,
          canInstall: true,
          installUnavailableReason: null,
          downloadBytes: 12 * 1024 * 1024,
          releaseUrl: "https://github.com/FelixJI/VibeTable/releases/tag/v0.3.0",
          notesTruncated: false,
          releases: [
            {
              version: "0.3.0",
              title: "v0.3.0",
              body: "## 0.3.0\n\n### Features\n\n- **update:** 新增安全自我更新 (abc1234)",
              publishedAt: "2026-08-01T00:00:00Z",
              releaseUrl: "https://github.com/FelixJI/VibeTable/releases/tag/v0.3.0",
            },
            {
              version: "0.2.0",
              title: "0.2 稳定性更新",
              body: "### Bug Fixes\n\n- **ui:** 改进工作区恢复 (def5678)\n- **ui:** 改进工作区恢复 (def5678)",
              publishedAt: "2026-07-01T00:00:00Z",
              releaseUrl: "https://github.com/FelixJI/VibeTable/releases/tag/v0.2.0",
            },
          ],
        };
      }
      return { status: "restarting" };
    });
    setHostBridgeForTesting({
      request: backupRequest,
      requestWithHandle: (type: string, payload: unknown) => ({
        requestId: "install-1", sent: true, promise: backupRequest(type, payload),
      }),
      on: subscribe,
    } as unknown as HostBridge);
  });

  afterEach(() => setHostBridgeForTesting(null));

  it("organizes discoverable settings and includes plugin field protection", () => {
    const wrapper = mount(SettingsView);
    expect(wrapper.findAll(".settings-nav button")).toHaveLength(7);
    expect(wrapper.get('[data-testid="settings-nav-fieldProtection"]').text()).toBe("插件字段保护");
    expect(wrapper.text()).toContain("界面语言");
    expect(wrapper.text()).toContain("启动时进入");
    expect(wrapper.text()).toContain("上次使用的工作区");
    expect(wrapper.text()).toContain("启动页面");
  });

  it("consumes the requested section deep link and settles it", async () => {
    const ui = useUiStore();
    const wrapper = mount(SettingsView);
    expect(wrapper.get('[data-testid="settings-nav-general"]').classes()).toContain("active");

    // 首页“查看恢复时间线”携帯的导航意图：直达“版本与恢复”分区。
    ui.openSettings("versions");
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[data-testid="settings-nav-versions"]').classes()).toContain("active");
    expect(wrapper.get('[data-testid="settings-nav-general"]').classes()).not.toContain("active");
    // 意图消费后清除，不再影响后续手动分区切换。
    expect(ui.requestedSettingsSection).toBeNull();
    await wrapper.get('[data-testid="settings-nav-general"]').trigger("click");
    expect(wrapper.get('[data-testid="settings-nav-general"]').classes()).toContain("active");
    expect(wrapper.get('[data-testid="settings-nav-versions"]').classes()).not.toContain("active");
  });

  it("selects exact current mappings and releases retained old mappings from host settings", async () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const projectKey = "local:11111111111141118111111111111111";
    const pluginId = "com.example.project";
    const session = useWorkspaceSessionStore();
    session.activeWorkspaceId = workspaceId;
    session.workspaces = [{
      contractVersion: "2.0", workspaceId, displayName: "合成工作区", selectedRoot: "C:\\synthetic",
      activityRoot: null, storageKind: "fixed", coordinationStrength: "strong", lastOpenedAt: null,
      lastKnownHealth: "healthy", lastSnapshotAt: null, lastSyncAt: null, pendingSync: false,
    }];
    const current = {
      entity: "orders", field: "code", tableId: "tbl_current", fieldId: "fld_current",
      tableName: "当前单头", fieldName: "单号", fieldType: "text",
      state: "unprotected", owner: null, ownerStale: false, diagnostic: "", eligible: true,
    };
    const old = { ...current, tableId: "tbl_old", fieldId: "fld_old", tableName: "早期单头", pluginId, installationId: "saved-installation" };
    const detail = {
      contract: "vibetable.plugin-field-protection.v1", projectKey, pluginId,
      installation: { installationId: "saved-installation", revision: 3, status: "enabled", version: "1.0.0", pluginApi: "3.x" },
      declared: true, suggested: [current], protected: [old], foreign: [], blockingReasons: [],
      events: 1, eventsRemaining: 511, maxProtectedFields: 2880, maxEvents: 512,
    };
    backupRequest.mockImplementation(async (type: string) => {
      if (type === "plugin.protection.list") return [
        { pluginId: "com.example.earlier", installed: false, protectedCount: 1 },
        { pluginId, installed: true, protectedCount: 1 },
      ];
      if (type === "plugin.protection.describe") return detail;
      if (type === "plugin.protection.enable") return { ...detail, protected: [old, { ...old, tableId: current.tableId, fieldId: current.fieldId }], suggested: [{ ...current, state: "protected" }] };
      if (type === "plugin.protection.release") return { ...detail, protected: [] };
      return {};
    });
    const wrapper = mount(SettingsView);
    useUiStore().openSettings("fieldProtection", pluginId);
    await flushPromises();

    expect(backupRequest).toHaveBeenCalledWith("plugin.protection.describe", { projectKey, pluginId });
    expect(wrapper.get('[data-testid="field-protection-stored"]').text()).toContain("保护仍在旧映射上");
    expect(backupRequest.mock.calls.map(([method]) => method)).not.toContain("plugin.protection.enable");
    await wrapper.get('[data-testid="plugin-field-protection-settings"] input[type="checkbox"]').setValue(true);
    await wrapper.get('[data-testid="field-protection-enable"]').trigger("click");
    await flushPromises();
    expect(backupRequest).toHaveBeenCalledWith("plugin.protection.enable", {
      projectKey, pluginId, installationId: "saved-installation", installationRevision: 3,
      fields: [{ entity: "orders", field: "code", tableId: "tbl_current", fieldId: "fld_current" }],
    });
    await wrapper.get('[data-testid="field-protection-stored"] input[type="checkbox"]').setValue(true);
    await wrapper.get('[data-testid="field-protection-release"]').trigger("click");
    await flushPromises();
    expect(backupRequest).toHaveBeenCalledWith("plugin.protection.release", {
      projectKey, pluginId, fields: [{ tableId: "tbl_old", fieldId: "fld_old" }],
    });
  });

  it("persists the device-level Workspace Center startup preference", async () => {
    const wrapper = mount(SettingsView);
    const startup = wrapper.findAllComponents(NSelect)
      .find((select) =>
        select.attributes("data-testid") === "workspace-startup-policy-select");
    expect(startup).toBeDefined();

    startup!.vm.$emit("update:value", "workspaceCenter");
    await wrapper.vm.$nextTick();

    const ui = useUiStore();
    expect(ui.workspaceStartupPolicy).toBe("workspaceCenter");
    expect(localStorage.getItem("vt:workspace-startup-policy")).toBe("workspaceCenter");
  });

  it("loads and updates native tray and Windows startup preferences", async () => {
    const wrapper = mount(SettingsView);
    await flushPromises();

    expect(backupRequest).toHaveBeenCalledWith("appPreferences.get", {});
    expect(wrapper.text()).toContain("关闭时最小化到托盘");
    expect(wrapper.text()).toContain("开机自启动");

    const minimize = wrapper.findAllComponents(NSwitch)
      .find((item) => item.attributes("data-testid") === "minimize-to-tray-switch");
    const startup = wrapper.findAllComponents(NSwitch)
      .find((item) => item.attributes("data-testid") === "start-with-windows-switch");
    expect(minimize).toBeDefined();
    expect(startup).toBeDefined();

    minimize!.vm.$emit("update:value", true);
    await flushPromises();
    expect(backupRequest).toHaveBeenCalledWith(
      "appPreferences.update",
      { minimizeToTrayOnClose: true },
    );
    expect(minimize!.props("value")).toBe(true);

    startup!.vm.$emit("update:value", true);
    await flushPromises();
    expect(backupRequest).toHaveBeenCalledWith(
      "appPreferences.update",
      { startWithWindows: true },
    );
    expect(startup!.props("value")).toBe(true);
  });

  it("shows the assembly version and generated changelog in About", async () => {
    const wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-about"]').trigger("click");
    await flushPromises();

    expect(backupRequest).toHaveBeenCalledWith("diagnostics.get", {});
    expect(wrapper.text()).toContain("v0.1.0");
    // 本地更新记录用生成器提供的顶层 version 标注当前版本，不依赖诊断成功。
    const version = (changelog as { version?: string }).version;
    const badge = wrapper.find('[data-testid="changelog-version"]');
    if (version) {
      expect(badge.exists()).toBe(true);
      expect(badge.text()).toBe(`v${version}`);
    } else {
      expect(badge.exists()).toBe(false);
    }
    const changelogPanel = wrapper.get('[data-testid="about-changelog"]');
    if (changelog.entries.length === 0) {
      expect(changelogPanel.get(".changelog-empty").text())
        .toBe("此版本暂无用户可见变更。");
    } else {
      expect(changelogPanel.findAll(".changelog-subject"))
        .toHaveLength(changelog.entries.length);
    }
    expect(changelog.entries)
      .not.toContainEqual(expect.objectContaining({
        subject: expect.stringMatching(/^(merge|合并)(:|\s)/i),
      }));
  });

  it("surfaces partial workspace diagnostics failures without claiming full availability", async () => {
    const baseDiagnostics = {
      bundleVersion: "1.0",
      generatedAt: "2026-08-12T00:00:00Z",
      operatingSystem: "Windows 11",
      programVersion: "0.1.0",
      dotnetVersion: "10.0.0",
      pocketBaseVersion: "0.40.1",
      memoryBytes: 64 * 1024 * 1024,
      dataDirectory: "C:\DataRoot",
      logsDirectory: "C:\DataRoot\logs",
      components: [{ component: "sidecar", state: "ready" }],
      jobs: { queued: 0, running: 0, succeeded: 1, failed: 0, cancelled: 0 },
      index: { state: "ready", generation: 2, processed: 3, total: 3, errorCode: null },
      pendingMutationRevision: 0,
      recentErrorCounts: [],
      logs: [],
    };
    let workspaceDiagnostics: unknown = {
      state: "failed",
      errorCode: "workspace.diagnostics.host_error",
    };
    backupRequest.mockImplementation(async (type: string) => {
      if (type === "appPreferences.get") {
        return {
          minimizeToTrayOnClose: false,
          startWithWindows: false,          portableMode: false,
          updateProxy: "direct",
          customUpdateProxyUrl: "",
        };
      }
      if (type === "diagnostics.get") {
        return { ...baseDiagnostics, workspaceDiagnostics };
      }
      return { status: "restarting" };
    });

    const wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-about"]').trigger("click");
    await flushPromises();

    expect(wrapper.get('[data-testid="workspace-diagnostics-failed"]').text())
      .toContain("workspace.diagnostics.host_error");
    expect(wrapper.find('[data-testid="workspace-diagnostics-unavailable"]').exists())
      .toBe(false);

    workspaceDiagnostics = { state: "unavailable", errorCode: null };
    await wrapper.get(".diagnostics-heading button").trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-testid="workspace-diagnostics-unavailable"]').text())
      .toContain("暂无工作区诊断数据");
    expect(wrapper.find('[data-testid="workspace-diagnostics-failed"]').exists())
      .toBe(false);

    workspaceDiagnostics = { state: "available", errorCode: null };
    await wrapper.get(".diagnostics-heading button").trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="workspace-diagnostics-failed"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="workspace-diagnostics-unavailable"]').exists()).toBe(false);
    expect(wrapper.text()).toContain("Windows 11");
  });

  it("selects a GitHub proxy and shows release notes between two versions", async () => {
    const wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-about"]').trigger("click");
    await flushPromises();

    const proxy = wrapper.findAllComponents(NSelect)
      .find((select) => select.attributes("data-testid") === "update-proxy-select");
    expect(proxy).toBeDefined();
    expect((proxy!.props("options") ?? []).map((option) => option.value)).toEqual([
      "auto",
      "direct",
      "ghProxyCom",
      "ghFastTop",
      "ghproxyNet",
      "custom",
    ]);
    proxy!.vm.$emit("update:value", "ghFastTop");
    await flushPromises();
    expect(backupRequest).toHaveBeenCalledWith(
      "appPreferences.update",
      { updateProxy: "ghFastTop" },
    );
    proxy!.vm.$emit("update:value", "ghProxyCom");
    await flushPromises();
    expect(backupRequest).toHaveBeenCalledWith(
      "appPreferences.update",
      { updateProxy: "ghProxyCom" },
    );

    await wrapper.get('[data-testid="check-update-button"]').trigger("click");
    await flushPromises();

    expect(backupRequest).toHaveBeenCalledWith("update.check", {});
    const notes = wrapper.get('[data-testid="between-version-release-notes"]');
    const notesText = notes.text();
    expect(notesText).toContain("v0.3.0");
    expect(notesText).toContain("新增安全自我更新");
    expect(notesText).toContain("v0.2.0");
    expect(notesText).toContain("改进工作区恢复");
    // Markdown 正文按结构渲染：分区标题成行，不再出现原始 md 标记。
    expect(notesText).toContain("Features");
    expect(notesText).toContain("Bug Fixes");
    expect(notesText).not.toContain("## ");
    expect(notesText).not.toContain("**");
    expect(notesText).not.toContain("- ");
    // 同一版本内重复的条目只保留一次；跨版本历史内容不被吞并。
    expect(notesText.match(/改进工作区恢复/g)).toHaveLength(1);
    expect(notesText.match(/新增安全自我更新/g)).toHaveLength(1);
    // 正文块保持左对齐：只有版本标题行挂 space-between 头部类，正文根
    // 元素不能被同一选择器命中（曾把每段日志水平居中）。
    const headers = notes.findAll(".release-note-header");
    expect(headers[0]!.get("strong").text()).toBe("v0.3.0");
    const noteBodies = notes.findAll(".release-note-body");
    expect(noteBodies.length).toBeGreaterThan(0);
    for (const body of noteBodies) {
      expect(body.classes()).not.toContain("release-note-header");
    }
    expect(wrapper.get('[data-testid="release-update-card"]').text())
      .toContain("同一通道下载发布包和 SHA-256 文件");
    expect(wrapper.get('[data-testid="release-update-card"]').text())
      .toContain("GitHub API 中的摘要交叉校验");

    await wrapper.get('[data-testid="install-update-button"]').trigger("click");
    await flushPromises();
    expect(backupRequest).toHaveBeenCalledWith("update.install", {});
  });

  it("blocks checking and installing a previous candidate until the proxy save settles", async () => {
    let wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-about"]').trigger("click");
    await flushPromises();
    await wrapper.get('[data-testid="check-update-button"]').trigger("click");
    await flushPromises();
    let finishSave!: () => void;
    backupRequest.mockReturnValueOnce(new Promise<void>((resolve) => { finishSave = resolve; }));
    const proxy = wrapper.findAllComponents(NSelect)
      .find((select) => select.attributes("data-testid") === "update-proxy-select")!;
    proxy.vm.$emit("update:value", "ghProxyCom");
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[data-testid="check-update-button"]').attributes("disabled")).toBeDefined();
    expect(wrapper.get('[data-testid="install-update-button"]').attributes("disabled")).toBeDefined();

    wrapper.unmount();
    wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-about"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-testid="install-update-button"]').attributes("disabled")).toBeDefined();
    await wrapper.get('[data-testid="install-update-button"]').trigger("click");
    expect(backupRequest).not.toHaveBeenCalledWith("update.install", {});
    finishSave();
    await flushPromises();
    expect(wrapper.find('[data-testid="install-update-button"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="check-update-button"]').attributes("disabled")).toBeUndefined();
  });

  it("restores the active download on returning to settings and clears failed progress on retry", async () => {
    let wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-about"]').trigger("click");
    await flushPromises();
    await wrapper.get('[data-testid="check-update-button"]').trigger("click");
    await flushPromises();
    const unsubscribe = vi.fn();
    subscribe.mockReturnValue(unsubscribe);
    let failInstall!: (error: Error) => void;
    backupRequest.mockReturnValueOnce(new Promise((_, reject) => { failInstall = reject; }));
    await wrapper.get('[data-testid="install-update-button"]').trigger("click");
    const progress = wrapper.get("progress");
    expect(progress.attributes("value")).toBeUndefined();
    const [event, notify] = subscribe.mock.lastCall!;
    expect(event).toBe("update.downloadProgress");
    notify({ requestId: "stale", downloadedBytes: 8, totalBytes: 10 });
    await wrapper.vm.$nextTick();
    expect(progress.attributes("value")).toBeUndefined();
    notify({ requestId: "install-1", downloadedBytes: 4, totalBytes: 10 });
    await wrapper.vm.$nextTick();
    expect(progress.attributes("value")).toBe("4");
    expect(wrapper.text()).toContain("40%");
    wrapper.unmount();
    notify({ requestId: "install-1", downloadedBytes: 7, totalBytes: 10 });
    wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-about"]').trigger("click");
    expect(wrapper.get("progress").attributes("value")).toBe("7");
    expect(wrapper.get('[data-testid="install-update-button"]').attributes("disabled")).toBeDefined();
    expect(backupRequest.mock.calls.filter(([type]) => type === "update.install")).toHaveLength(1);
    notify({ requestId: "install-1", downloadedBytes: 10, totalBytes: 10 });
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("正在校验");
    failInstall(new Error("下载校验失败"));
    await flushPromises();
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(wrapper.find("progress").exists()).toBe(false);
    expect(wrapper.text()).toContain("下载校验失败");

    let finishRetry!: () => void;
    backupRequest.mockReturnValueOnce(new Promise<void>((resolve) => { finishRetry = resolve; }));
    await wrapper.get('[data-testid="install-update-button"]').trigger("click");
    expect(wrapper.get("progress").attributes("value")).toBeUndefined();
    finishRetry();
    await flushPromises();
    expect(wrapper.find("progress").exists()).toBe(false);
    expect(wrapper.text()).toContain("正在重启");
  });

  it("aligns the interface density control with the other general settings", () => {
    const wrapper = mount(SettingsView);
    const densityRow = wrapper
      .findAll(".setting-row")
      .find((row) => row.text().includes("界面密度"));
    expect(densityRow, "density setting row should render").toBeTruthy();
    // The radio group must opt into the fixed-width column AND the radio row
    // layout (flex-direction: row), otherwise `.setting-row > div` forces the
    // buttons into a vertical stack.
    const group = densityRow!.find(".setting-control--radio");
    expect(group.exists()).toBe(true);
    expect(group.classes()).toContain("n-radio-group");
  });

  it("manages manual holidays and adjusted workdays from the shared calendar", async () => {
    const wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-calendar"]').trigger("click");
    const today = formatDateKey(new Date());
    await wrapper.get(`[data-date="${today}"]`).trigger("click");
    const holiday = wrapper.get<HTMLInputElement>('.calendar-rule-options input[value="holiday"]');
    await holiday.setValue(true);
    await wrapper.get('[data-testid="calendar-save"]').trigger("click");
    await flushPromises();
    expect(useWorkCalendarStore().day(today).kind).toBe("holiday");
    expect(wrapper.get(`[data-date="${today}"]`).text()).toContain("休");
  });

  it("routes shortcuts through real emits", async () => {
    const wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-interaction"]').trigger("click");
    await wrapper.get(".setting-action").trigger("click");
    expect(wrapper.emitted("openHelp")).toHaveLength(1);

  });

  it("offers persistent source and compatible style controls for daily quotes", async () => {
    const wrapper = mount(SettingsView);
    const selects = wrapper.findAllComponents(NSelect);
    const source = selects.find((select) =>
      (select.props("options") as Array<{ value: string }>).some((option) => option.value === "jinrishici"),
    );
    if (!source) throw new Error("quote source select not found");
    source.vm.$emit("update:value", "jinrishici");
    await wrapper.vm.$nextTick();

    const ui = useUiStore();
    expect(ui.dailyQuoteSource).toBe("jinrishici");
    expect(ui.dailyQuoteStyle).toBe("poetry");
    expect(wrapper.get('[data-testid="quote-network-disclosure"]').text())
      .toContain("第三方");
    const style = wrapper.findAllComponents(NSelect).find((select) => {
      const options = select.props("options") as Array<{ value: string }>;
      return options.length === 1 && options[0]?.value === "poetry";
    });
    if (!style) throw new Error("quote style select not found");
    expect(style.props("disabled")).toBe(true);
  });

  it("jumps to a picked month via the month navigator", async () => {
    const wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-calendar"]').trigger("click");
    // MonthNavigator 渲染在工具栏
    const navigator = wrapper.findComponent(MonthNavigator);
    expect(navigator.exists(), "MonthNavigator should render in toolbar").toBe(true);
    // 模拟用户在面板选了 2025-12
    await navigator.vm.$emit("update:monthKey", "2025-12");
    // WorkCalendarMonth 的 monthKey prop 已更新
    expect(wrapper.findComponent(WorkCalendarMonth).props("monthKey")).toBe("2025-12");
  });

  it("jumps back to the current month via the Today button", async () => {
    const wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-calendar"]').trigger("click");
    // 先切到一个非当月
    const navigator = wrapper.findComponent(MonthNavigator);
    await navigator.vm.$emit("update:monthKey", "2025-01");
    expect(wrapper.findComponent(WorkCalendarMonth).props("monthKey")).toBe("2025-01");
    // 点今日按钮（用 data-testid 定位，与文件中既有约定一致）
    const todayBtn = wrapper.get('[data-testid="calendar-today"]');
    await todayBtn.trigger("click");
    const currentMonthKey = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}`;
    expect(wrapper.findComponent(WorkCalendarMonth).props("monthKey")).toBe(currentMonthKey);
  });

  it("renders the overrides count in the calendar toolbar", async () => {
    const wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-calendar"]').trigger("click");
    const store = useWorkCalendarStore();
    // store.setOverride 签名为 (date, kind, name)——位置参数，非对象
    await flushPromises();
    store.setOverride(formatDateKey(new Date()), "holiday", "测试假日");
    await store.save();
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("1 个特殊日期");
  });

  it("toggles portable mode and announces the restart-required migration", async () => {
    const wrapper = mount(SettingsView);
    await flushPromises();

    const portableSwitch = wrapper.findAllComponents(NSwitch)
      .find((item) => item.attributes("data-testid") === "portable-mode-switch");
    expect(portableSwitch).toBeDefined();
    expect(wrapper.find('[data-testid="portable-mode-restart-pending"]').exists())
      .toBe(false);

    portableSwitch!.vm.$emit("update:value", true);
    await flushPromises();

    expect(backupRequest).toHaveBeenCalledWith(
      "appPreferences.update",
      { portableMode: true },
    );
    expect(portableSwitch!.props("value")).toBe(true);
    expect(wrapper.get('[data-testid="portable-mode-restart-pending"]').text())
      .toContain("下次启动");
  });

  it("expands, filters, and copies sanitized diagnostics logs", async () => {
    const logLine = (timestamp: string, level: string, event: string, errorCode: string | null) => ({
      timestamp, level, module: "sidecar", event, errorCode,
      requestId: null, operationId: null, workspaceId: null,
      sessionEpoch: null, jobId: null, durationMs: null,
    });
    const diagnostics = {
      bundleVersion: "1.0",
      generatedAt: "2026-08-12T00:00:00Z",
      operatingSystem: "Windows 11",
      programVersion: "0.1.0",
      dotnetVersion: "10.0.0",
      pocketBaseVersion: "0.40.1",
      memoryBytes: 64 * 1024 * 1024,
      dataDirectory: "C:\DataRoot",
      logsDirectory: "C:\DataRoot\logs",
      workspaceDiagnostics: { state: "available", errorCode: null },
      components: [{ component: "sidecar", state: "ready" }],
      jobs: { queued: 0, running: 0, succeeded: 1, failed: 0, cancelled: 0 },
      index: { state: "ready", generation: 2, processed: 3, total: 3, errorCode: null },
      pendingMutationRevision: 0,
      recentErrorCounts: [{ errorCode: "sidecar.start_failed", count: 3 }],
      logs: [
        logLine("2026-08-12T00:00:03Z", "info", "request.completed", null),
        logLine("2026-08-12T00:00:02Z", "error", "sidecrash", "sidecar.start_failed"),
        logLine("2026-08-12T00:00:01Z", "info", "request.started", null),
      ],
    };
    backupRequest.mockImplementation(async (type: string) => {
      if (type === "appPreferences.get") {
        return {
          minimizeToTrayOnClose: false,
          startWithWindows: false,
          portableMode: false,
          updateProxy: "direct",
          customUpdateProxyUrl: "",
        };
      }
      if (type === "diagnostics.get") return diagnostics;
      return { status: "restarting" };
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });

    const wrapper = mount(SettingsView);
    await wrapper.get('[data-testid="settings-nav-about"]').trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("C:\DataRoot\logs");
    expect(wrapper.get('[data-testid="diagnostics-error-counts"]').text())
      .toContain("sidecar.start_failed");

    await wrapper.get('[data-testid="diagnostics-logs-toggle"]').trigger("click");
    // Errors-only is the default filter.
    const entries = wrapper.findAll(".diagnostics-log-entry");
    expect(entries).toHaveLength(1);
    expect(entries[0].text()).toContain("sidecrash");

    const filter = wrapper.findComponent(NRadioGroup);
    filter.vm.$emit("update:value", "all");
    await flushPromises();
    expect(wrapper.findAll(".diagnostics-log-entry")).toHaveLength(3);

    await wrapper.get('[data-testid="diagnostics-logs-copy"]').trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0][0] as string;
    expect(copied).toContain("ERROR sidecar sidecrash (sidecar.start_failed)");
    expect(copied).toContain("INFO sidecar request.completed");
    vi.unstubAllGlobals();
  });
});
