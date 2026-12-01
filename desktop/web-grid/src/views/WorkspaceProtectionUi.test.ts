import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { DOMWrapper, mount } from "@vue/test-utils";
import { NInputNumber, NRadioGroup, NSelect } from "naive-ui";
import SettingsView from "./SettingsView.vue";
import WorkspaceCenter from "@/components/workspace/WorkspaceCenter.vue";
import WorkspaceProtectionSettings from "@/components/settings/WorkspaceProtectionSettings.vue";
import { canUseSnapshotExport } from "@/components/settings/snapshotExportGuard";
import ConflictCenterView from "@/views/ConflictCenterView.vue";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import type { WorkspaceSessionV2 } from "@/contracts/workspaceV2";
import {
  useWorkspaceProtectionStore,
  type SnapshotTimelineItem,
} from "@/stores/workspaceProtectionStore";

function readySnapshot(
  overrides: Partial<SnapshotTimelineItem> = {},
): SnapshotTimelineItem {
  return {
    snapshotId: "77777777-7777-4777-8777-777777777777",
    createdAt: "2026-07-28T10:00:00Z",
    state: "ready",
    trigger: "manual",
    integrity: "verified",
    syncState: "replicated",
    pinned: true,
    retentionReasons: ["manual"],
    logicalSize: 4096,
    physicalSize: 2048,
    note: null,
    catalogRevision: 4,
    ...overrides,
  };
}

function openedSession(
  workspaceId = "11111111-1111-4111-8111-111111111111",
  sessionEpoch = 7,
): WorkspaceSessionV2 {
  return {
    contractVersion: "2.0",
    workspaceId,
    sessionEpoch,
    state: "openedWritable",
    openMode: "writable",
    writable: true,
    provisional: false,
    phase: "idle",
    errorCode: null,
  };
}

function applyOpenedSession(
  workspaceId = "11111111-1111-4111-8111-111111111111",
  sessionEpoch = 7,
): ReturnType<typeof useWorkspaceSessionStore> {
  const session = useWorkspaceSessionStore();
  session.configureCapabilities(["workspace.session.v2"]);
  expect(session.applySession(openedSession(workspaceId, sessionEpoch))).toBe(true);
  return session;
}

describe("workspace protection UI capability gates", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("fails the snapshot export guard closed outside its opening workspace lease", () => {
    const opened = {
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionEpoch: 7,
    };

    expect(canUseSnapshotExport({ ...opened, busy: false, transitioning: false }, opened)).toBe(true);
    expect(canUseSnapshotExport({ ...opened, busy: true, transitioning: false }, opened)).toBe(false);
    expect(canUseSnapshotExport({ ...opened, busy: false, transitioning: true }, opened)).toBe(false);
    expect(canUseSnapshotExport({
      workspaceId: null,
      sessionEpoch: 0,
      busy: false,
      transitioning: false,
    })).toBe(false);
    expect(canUseSnapshotExport({ ...opened, sessionEpoch: 8, busy: false, transitioning: false },
      opened)).toBe(false);
    expect(canUseSnapshotExport({
      workspaceId: "22222222-2222-4222-8222-222222222222",
      sessionEpoch: 7,
      busy: false,
      transitioning: false,
    }, opened)).toBe(false);
  });

  it("shows Workspace Center cards with health, replica, and location context", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    session.setWorkspaces([{
      contractVersion: "2.0",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      displayName: "季度规划",
      selectedRoot: "D:\\Workspaces\\Quarter",
      activityRoot: null,
      storageKind: "network",
      coordinationStrength: "advisory",
      lastOpenedAt: "2026-07-28T08:00:00Z",
      lastKnownHealth: "degraded",
      lastSnapshotAt: "2026-07-28T07:30:00Z",
      lastSyncAt: "2026-07-28T07:40:00Z",
      pendingSync: true,
    }]);
    const wrapper = mount(WorkspaceCenter);

    expect(wrapper.text()).toContain("季度规划");
    expect(wrapper.text()).toContain("待写入目录副本");
    expect(wrapper.text()).toContain("建议性协调");
    expect(wrapper.find(
      '[data-testid="workspace-relink-11111111-1111-4111-8111-111111111111"]',
    ).exists()).toBe(false);
    await wrapper.get('button[aria-label="打开工作区 季度规划"]').trigger("click");
    expect(wrapper.emitted("open")?.[0]?.[0]).toMatchObject({ displayName: "季度规划" });
  });

  it("collects storage and encryption choices before emitting create", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const wrapper = mount(WorkspaceCenter, { attachTo: document.body });

    await wrapper.get('[data-testid="workspace-create"]').trigger("click");
    expect(document.body.textContent).toContain("固定公开口令：password");
    expect(document.body.textContent).toContain("程序管理的默认位置");
    expect(document.body.textContent).toContain("不使用程序安装目录");
    expect(document.body.textContent).toContain("程序管理的默认位置使用直接模式");
    expect(document.body.querySelector<HTMLInputElement>(
      'input[value="mirrored"]',
    )?.disabled).toBe(true);
    const input = document.body.querySelector<HTMLInputElement>(".workspace-flow-modal input");
    expect(input).not.toBeNull();
    input!.value = "设计档案";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    await wrapper.vm.$nextTick();
    const confirm = document.body.querySelector<HTMLButtonElement>('[data-testid="workspace-flow-confirm"]');
    confirm!.click();
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("action")?.[0]?.[0]).toMatchObject({
      method: "workspace.create",
      params: {
        displayName: "设计档案",
        locationPolicy: "managedDefault",
        selectedRootGrant: null,
        storageMode: "direct",
        encryptionMode: "convenient",
        userMarkedSync: false,
      },
    });
    wrapper.unmount();
  });

  it("constrains the workspace flow to the viewport and scrolls long content", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const wrapper = mount(WorkspaceCenter, { attachTo: document.body });

    await wrapper.get('[data-testid="workspace-create"]').trigger("click");
    await wrapper.vm.$nextTick();

    const modal = document.body.querySelector<HTMLElement>(".workspace-flow-modal");
    const content = modal?.querySelector<HTMLElement>(".n-card-content");
    try {
      expect(modal?.style.maxHeight).toBe("calc(100dvh - 32px)");
      expect(content?.style.minHeight).toBe("0px");
      expect(content?.style.overflowY).toBe("auto");
    } finally {
      wrapper.unmount();
    }
  });

  it("offers an explicit other-location picker for workspace creation", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const wrapper = mount(WorkspaceCenter, { attachTo: document.body });

    await wrapper.get('[data-testid="workspace-create"]').trigger("click");
    const name = document.body.querySelector<HTMLInputElement>(".workspace-flow-modal input");
    name!.value = "自选位置";
    name!.dispatchEvent(new Event("input", { bubbles: true }));
    document.body.querySelector<HTMLInputElement>(
      '[data-testid="workspace-location-policy"] input[value="other"]',
    )!.click();
    await wrapper.vm.$nextTick();
    expect(document.body.querySelector(".workspace-flow-modal")?.textContent).toContain(
      "SMB、云同步目录和可移动盘等位置使用镜像模式",
    );
    document.body.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-flow-confirm"]',
    )!.click();
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "workspace.create",
      params: {
        displayName: "自选位置",
        locationPolicy: "other",
        selectedRootGrant: "host-picker://workspace-root",
        storageMode: "direct",
        encryptionMode: "convenient",
        userMarkedSync: false,
      },
    });
    wrapper.unmount();
  });

  it("marks an other location as sync-managed only after explicit consent", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities([
      "workspace.session.v2",
      "workspace.storage.mirrored-create.v2",
    ]);
    const wrapper = mount(WorkspaceCenter, { attachTo: document.body });

    await wrapper.get('[data-testid="workspace-create"]').trigger("click");
    const name = document.body.querySelector<HTMLInputElement>(
      '.workspace-flow-modal input[type="text"]',
    )!;
    name.value = "同步目录";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    document.body.querySelector<HTMLInputElement>(
      '[data-testid="workspace-location-policy"] input[value="other"]',
    )!.click();
    await wrapper.vm.$nextTick();
    expect(document.body.textContent).toContain("将此目录标记为同步目录");
    document.body.querySelector<HTMLElement>(
      '[data-testid="workspace-user-marked-sync"]',
    )!.click();
    await wrapper.vm.$nextTick();
    document.body.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-flow-confirm"]',
    )!.click();
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("action")?.[0]?.[0]).toMatchObject({
      method: "workspace.create",
      params: {
        locationPolicy: "other",
        storageMode: "mirrored",
        userMarkedSync: true,
      },
    });
    wrapper.unmount();
  });

  it("clears manual sync consent after returning through managed default", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const wrapper = mount(WorkspaceCenter, { attachTo: document.body });

    await wrapper.get('[data-testid="workspace-create"]').trigger("click");
    const name = document.body.querySelector<HTMLInputElement>(
      '.workspace-flow-modal input[type="text"]',
    )!;
    name.value = "重新选择";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    const location = document.body.querySelector(
      '[data-testid="workspace-location-policy"]',
    )!;
    location.querySelector<HTMLInputElement>('input[value="other"]')!.click();
    await wrapper.vm.$nextTick();
    document.body.querySelector<HTMLElement>(
      '[data-testid="workspace-user-marked-sync"]',
    )!.click();
    location.querySelector<HTMLInputElement>(
      'input[value="managedDefault"]',
    )!.click();
    await wrapper.vm.$nextTick();
    location.querySelector<HTMLInputElement>('input[value="other"]')!.click();
    await wrapper.vm.$nextTick();
    document.body.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-flow-confirm"]',
    )!.click();
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("action")?.[0]?.[0]).toMatchObject({
      method: "workspace.create",
      params: {
        locationPolicy: "other",
        userMarkedSync: false,
      },
    });
    wrapper.unmount();
  });

  it("forces direct mode when creation returns to the managed default", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities([
      "workspace.session.v2",
      "workspace.storage.mirrored-create.v2",
    ]);
    const wrapper = mount(WorkspaceCenter, { attachTo: document.body });

    await wrapper.get('[data-testid="workspace-create"]').trigger("click");
    const locationGroup = document.body.querySelector(
      '[data-testid="workspace-location-policy"]',
    )!;
    const other = locationGroup.querySelector<HTMLInputElement>('input[value="other"]')!;
    const managed = locationGroup.querySelector<HTMLInputElement>(
      'input[value="managedDefault"]',
    )!;
    const storageInput = (value: "direct" | "mirrored") =>
      document.body.querySelector<HTMLInputElement>(`input[value="${value}"]`)!;

    expect(storageInput("mirrored").disabled).toBe(true);
    expect(document.body.textContent).toContain("程序管理的默认位置使用直接模式");
    other.click();
    await wrapper.vm.$nextTick();
    expect(storageInput("mirrored").disabled).toBe(false);
    storageInput("mirrored").click();
    await wrapper.vm.$nextTick();
    expect(storageInput("mirrored").checked).toBe(true);

    managed.click();
    await wrapper.vm.$nextTick();
    expect(storageInput("mirrored").disabled).toBe(true);
    expect(storageInput("direct").checked).toBe(true);

    const name = document.body.querySelector<HTMLInputElement>(
      '.workspace-flow-modal input[type="text"]',
    )!;
    name.value = "受管直连";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    await wrapper.vm.$nextTick();
    const confirm = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-flow-confirm"]',
    )!;
    expect(confirm.disabled).toBe(false);
    confirm.click();
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("action")?.[0]?.[0]).toMatchObject({
      method: "workspace.create",
      params: {
        locationPolicy: "managedDefault",
        selectedRootGrant: null,
        storageMode: "direct",
        userMarkedSync: false,
      },
    });
    wrapper.unmount();
  });

  it("registers a connected workspace using the host-selected directory", async () => {
    useWorkspaceSessionStore().configureCapabilities(["workspace.session.v2"]);
    const wrapper = mount(WorkspaceCenter, { attachTo: document.body });
    try {
      const trigger = wrapper.get('[data-testid="workspace-connect"]');
      await trigger.trigger("click");
      document.querySelector<HTMLButtonElement>('[data-testid="workspace-flow-confirm"]')!.click();
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted("action")).toEqual([[
        { method: "workspace.register", params: { selectedRootGrant: "host-picker://workspace-root" } },
      ]]);
      expect(document.activeElement).toBe(trigger.element);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(["workspace center", "snapshot timeline"] as const)(
    "discards a cancelled encrypted package inspection from %s", async surface => {
      useWorkspaceSessionStore().configureCapabilities(["workspace.session.v2", "snapshot.package.v2"]);
      const protection = useWorkspaceProtectionStore();
      const isCenter = surface === "workspace center";
      const wrapper = isCenter
        ? mount(WorkspaceCenter, { attachTo: document.body })
        : mount(WorkspaceProtectionSettings, { props: { mode: "versions" }, attachTo: document.body });
      const triggerId = isCenter ? "workspace-import-package" : "snapshot-import";
      const prefix = isCenter ? "workspace" : "snapshot";
      try {
        const trigger = wrapper.get(`[data-testid="${triggerId}"]`);
        await trigger.trigger("click");
        protection.setSnapshotPackagePlan({
          planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", trusted: false,
          workspaceId: "11111111-1111-4111-8111-111111111111",
          sourceSnapshotId: "22222222-2222-4222-8222-222222222222",
          snapshotCount: 2, encrypted: true, verified: false, expiresAt: "2099-01-01T00:00:00Z",
        });
        await wrapper.vm.$nextTick();
        const input = document.querySelector<HTMLInputElement>(`[data-testid="${prefix}-import-credential"] input`)!;
        const apply = document.querySelector<HTMLButtonElement>(`[data-testid="${prefix}-import-apply"]`)!;
        expect(apply.disabled).toBe(true);
        await new DOMWrapper(input).setValue("local-test-password");
        expect(apply.disabled).toBe(false);
        const cancel = Array.from(apply.parentElement!.querySelectorAll("button")).find(item => item.textContent.includes("取消"))!;
        cancel.click();
        await wrapper.vm.$nextTick();
        expect(protection.snapshotPackagePlan).toBeNull();
        expect(wrapper.emitted("action")).toHaveLength(1);
        expect(document.activeElement).toBe(trigger.element);
      } finally {
        wrapper.unmount();
      }
    },
  );

  it("imports a recovery package from Workspace Center with no open workspace", async () => {
    const session = useWorkspaceSessionStore();
    const protection = useWorkspaceProtectionStore();
    session.configureCapabilities([
      "workspace.session.v2",
      "snapshot.package.v2",
    ]);
    const wrapper = mount(WorkspaceCenter, { attachTo: document.body });

    await wrapper.get('[data-testid="workspace-import-package-empty"]').trigger("click");
    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "snapshot.inspectPackage",
      params: {
        pathGrant: "host-picker://snapshot-import",
        credential: null,
      },
    });
    protection.setSnapshotPackagePlan({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      trusted: false,
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sourceSnapshotId: "22222222-2222-4222-8222-222222222222",
      snapshotCount: 3,
      encrypted: false,
      verified: true,
      expiresAt: "2026-07-28T10:10:00Z",
    });
    await wrapper.vm.$nextTick();
    document.body.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-import-apply"]',
    )!.click();
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("action")?.[1]?.[0]).toEqual({
      method: "snapshot.import",
      params: {
        planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        credential: null,
        targetMode: "newWorkspace",
        targetWorkspaceId: null,
      },
    });
    wrapper.unmount();
  });

  it("uses planDelete then applyDelete with typed-name confirmation", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    session.setWorkspaces([{
      contractVersion: "2.0",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      displayName: "季度规划",
      selectedRoot: "D:\\Workspaces\\Quarter",
      activityRoot: null,
      storageKind: "fixed",
      coordinationStrength: "strong",
      lastOpenedAt: null,
      lastKnownHealth: "healthy",
      lastSnapshotAt: null,
      lastSyncAt: null,
      pendingSync: false,
    }]);
    const wrapper = mount(WorkspaceCenter, { attachTo: document.body });

    await wrapper.get(
      '[data-testid="workspace-delete-11111111-1111-4111-8111-111111111111"]',
    ).trigger("click");
    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "workspace.planDelete",
      params: { workspaceId: "11111111-1111-4111-8111-111111111111" },
    });

    session.setDeletePlan({
      workspaceId: "11111111-1111-4111-8111-111111111111",
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      displayName: "季度规划",
      requiresTypedName: true,
    });
    await wrapper.vm.$nextTick();
    const input = document.body.querySelector<HTMLInputElement>(
      '.workspace-flow-modal input[type="text"]',
    )!;
    input.value = "季度规划";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await wrapper.vm.$nextTick();
    document.body.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-delete-apply"]',
    )!.click();
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("action")?.[1]?.[0]).toEqual({
      method: "workspace.applyDelete",
      params: {
        planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        confirmation: "季度规划",
      },
    });
    wrapper.unmount();
  });

  it("inspects the snapshot selected by keyboard and pins that exact catalog revision", async () => {
    const protection = useWorkspaceProtectionStore();
    const items = [
      readySnapshot({ note: "初始" }),
      readySnapshot({ snapshotId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", integrity: "repairing", logicalSize: 2 ** 30 }),
      readySnapshot({ snapshotId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", integrity: "corrupt", logicalSize: 2 ** 20, pinned: false, catalogRevision: 18 }),
    ];
    protection.setSnapshots(items);
    const wrapper = mount(WorkspaceProtectionSettings, { props: { mode: "versions" }, attachTo: document.body });
    try {
      const rows = wrapper.findAll('[data-snapshot-index]');
      await rows[0]!.trigger("click");
      await rows[0]!.trigger("keydown", { key: "ArrowDown" });
      expect(document.activeElement).toBe(rows[1]!.element);
      await rows[1]!.trigger("keydown", { key: "End" });
      expect(rows[2]!.attributes("aria-selected")).toBe("true");
      expect(wrapper.emitted("action")?.at(-1)?.[0]).toEqual({ method: "snapshot.inspect", params: { snapshotId: items[2]!.snapshotId } });
      await wrapper.get(".detail-title button").trigger("click");
      expect(wrapper.emitted("action")?.at(-1)?.[0]).toEqual({
        method: "snapshot.update", params: { snapshotId: items[2]!.snapshotId, action: "pin", expectedCatalogRevision: 18 },
      });
      await rows[2]!.trigger("keydown", { key: "ArrowUp" });
      await rows[1]!.trigger("keydown", { key: "Home" });
      expect(document.activeElement).toBe(rows[0]!.element);
    } finally {
      wrapper.unmount();
    }
  });

  it("moves conflict selection by keyboard and inspects the clicked conflict", async () => {
    const protection = useWorkspaceProtectionStore();
    const ids = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"];
    protection.setConflictSets(ids.map(conflictId => ({ conflictId, state: "pending", createdAt: "2026-07-28T09:00:00Z", itemCount: 1 })));
    const wrapper = mount(ConflictCenterView, { attachTo: document.body });
    try {
      const rows = wrapper.findAll('[role="option"]');
      await rows[0]!.trigger("keydown", { key: "End" });
      expect(document.activeElement).toBe(rows[1]!.element);
      expect(rows[1]!.attributes("aria-selected")).toBe("true");
      await rows[1]!.trigger("keydown", { key: "ArrowUp" });
      await rows[0]!.trigger("keydown", { key: "ArrowDown" });
      await rows[1]!.trigger("keydown", { key: "Home" });
      await rows[0]!.trigger("click");
      expect(wrapper.emitted("action")?.at(-1)?.[0]).toEqual({ method: "conflict.inspect", params: { conflictId: ids[0] } });
    } finally {
      wrapper.unmount();
    }
  });

  it("renders the snapshot timeline as the only versions surface", async () => {
    const session = useWorkspaceSessionStore();
    const protection = useWorkspaceProtectionStore();
    session.configureCapabilities([
      "workspace.session.v2",
      "snapshot.timeline.v2",
      "snapshot.package.v2",
    ]);
    protection.setSnapshots([{
      snapshotId: "77777777-7777-4777-8777-777777777777",
      createdAt: "2026-07-28T08:00:00Z",
      state: "ready",
      trigger: "manual",
      integrity: "verified",
      syncState: "replicated",
      pinned: true,
      retentionReasons: ["manual"],
      logicalSize: 4096,
      physicalSize: 2048,
      note: "发布前",
      catalogRevision: 1,
    }]);
    const wrapper = mount(SettingsView);

    await wrapper.get('[data-testid="settings-nav-versions"]').trigger("click");
    expect(wrapper.find('[data-testid="snapshot-settings"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("发布前");
    await wrapper.get('[data-testid="snapshot-create"]').trigger("click");
    expect(wrapper.emitted("workspaceV2Action")?.[0]?.[0]).toMatchObject({
      method: "snapshot.request",
    });
  });

  it("keeps restore open for preview and applies only the returned plan id", async () => {
    const protection = useWorkspaceProtectionStore();
    protection.setSnapshots([{
      snapshotId: "77777777-7777-4777-8777-777777777777",
      createdAt: "2026-07-28T08:00:00Z",
      state: "ready",
      trigger: "manual",
      integrity: "verified",
      syncState: "replicated",
      pinned: true,
      retentionReasons: ["manual"],
      logicalSize: 4096,
      physicalSize: 2048,
      note: null,
      catalogRevision: 4,
    }]);
    protection.selectSnapshot("77777777-7777-4777-8777-777777777777");
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" },
      attachTo: document.body,
    });

    await wrapper.get('[data-testid="snapshot-restore-open"]').trigger("click");
    const advance = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="snapshot-restore-preview"]',
    )!;
    advance.click();
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("action")?.[0]?.[0]).toMatchObject({
      method: "snapshot.previewRestore",
      params: { targetMode: "currentWorkspace" },
    });

    protection.setRestorePlan({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      protectionRequired: true,
      changes: ["table:projects"],
    });
    await wrapper.vm.$nextTick();
    advance.click();
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("action")?.[1]?.[0]).toEqual({
      method: "snapshot.applyRestore",
      params: { planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", confirmed: true },
    });
    wrapper.unmount();
  });

  it("waits for the active snapshot operation before previewing a restore", async () => {
    const protection = useWorkspaceProtectionStore();
    protection.setSnapshots([readySnapshot()]);
    protection.selectSnapshot("77777777-7777-4777-8777-777777777777");
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" },
      attachTo: document.body,
    });

    try {
      await wrapper.get('[data-testid="snapshot-restore-open"]').trigger("click");
      const busyLease = protection.beginOperation("snapshot.inspect");
      expect(busyLease).not.toBeNull();
      await wrapper.vm.$nextTick();

      const advance = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="snapshot-restore-preview"]',
      )!;
      expect(advance.disabled).toBe(true);
      advance.click();
      expect(wrapper.emitted("action")).toBeUndefined();

      expect(protection.finishOperation(busyLease!)).toBe(true);
      await wrapper.vm.$nextTick();
      expect(advance.disabled).toBe(false);
      advance.click();
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted("action")).toEqual([[{
        method: "snapshot.previewRestore",
        params: {
          snapshotId: "77777777-7777-4777-8777-777777777777",
          targetMode: "currentWorkspace",
        },
      }]]);
    } finally {
      wrapper.unmount();
    }
  });

  it("opens a selected snapshot through the dedicated new-workspace broker", async () => {
    useWorkspaceSessionStore().configureCapabilities([
      "workspace.session.v2",
      "snapshot.timeline.v2",
      "snapshot.open-as-new.v2",
    ]);
    const protection = useWorkspaceProtectionStore();
    protection.setSnapshots([{
      snapshotId: "77777777-7777-4777-8777-777777777777",
      createdAt: "2026-07-28T08:00:00Z",
      state: "ready",
      trigger: "manual",
      integrity: "verified",
      syncState: "localOnly",
      pinned: true,
      retentionReasons: ["manual"],
      logicalSize: 4096,
      physicalSize: 2048,
      note: null,
      catalogRevision: 4,
    }]);
    protection.selectSnapshot("77777777-7777-4777-8777-777777777777");
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" },
    });

    await wrapper.get('[data-testid="snapshot-open-as-new"]').trigger("click");
    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "snapshot.openAsNewWorkspace",
      params: { snapshotId: "77777777-7777-4777-8777-777777777777" },
    });
  });

  it("inspects a snapshot package before importing it as a new workspace", async () => {
    useWorkspaceSessionStore().configureCapabilities([
      "workspace.session.v2",
      "snapshot.package.v2",
    ]);
    const protection = useWorkspaceProtectionStore();
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" },
      attachTo: document.body,
    });
    await wrapper.get('[data-testid="snapshot-import"]').trigger("click");
    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "snapshot.inspectPackage",
      params: {
        pathGrant: "host-picker://snapshot-import",
        credential: null,
      },
    });

    protection.setSnapshotPackagePlan({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      trusted: true,
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sourceSnapshotId: "22222222-2222-4222-8222-222222222222",
      snapshotCount: 2,
      encrypted: false,
      verified: true,
      expiresAt: "2026-07-28T10:10:00Z",
    });
    await wrapper.vm.$nextTick();
    document.body.querySelector<HTMLButtonElement>(
      '[data-testid="snapshot-import-apply"]',
    )!.click();
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("action")?.[1]?.[0]).toEqual({
      method: "snapshot.import",
      params: {
        planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        credential: null,
        targetMode: "newWorkspace",
        targetWorkspaceId: null,
      },
    });
    wrapper.unmount();
  });

  it.each([false, true])("keeps import focus in visible dialog content after inspection finishes (busy=%s)", async (busy) => {
    useWorkspaceSessionStore().configureCapabilities([
      "workspace.session.v2", "snapshot.package.v2",
    ]);
    const protection = useWorkspaceProtectionStore();
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" }, attachTo: document.body,
      global: { stubs: { transition: false } },
    });
    try {
      const lease = busy ? protection.beginOperation("snapshot.inspectPackage") : null;
      protection.setSnapshotPackagePlan({
        planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        trusted: true,
        workspaceId: "11111111-1111-4111-8111-111111111111",
        sourceSnapshotId: "22222222-2222-4222-8222-222222222222",
        snapshotCount: 2, encrypted: false, verified: true,
        expiresAt: "2026-07-28T10:10:00Z",
      });
      await wrapper.vm.$nextTick();
      if (lease) protection.finishOperation(lease);
      await wrapper.vm.$nextTick();
      const modal = document.querySelector('.snapshot-restore-modal[role="dialog"]')!;
      expect(modal.contains(document.activeElement)).toBe(true);
      expect(document.activeElement?.closest('[aria-hidden="true"]')).toBeNull();
    } finally {
      wrapper.unmount();
    }
  });
  it("renders snapshot package failures through a stable product selector", async () => {
    useWorkspaceSessionStore().configureCapabilities([
      "workspace.session.v2",
      "snapshot.package.v2",
    ]);
    const protection = useWorkspaceProtectionStore();
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" },
    });

    const lease = protection.beginOperation("snapshot.inspectPackage");
    expect(lease).not.toBeNull();
    protection.finishOperation(
      lease!,
      "The Sidecar rejected the snapshot package operation.",
    );
    await wrapper.vm.$nextTick();

    expect(wrapper.get('[data-testid="snapshot-operation-error"]').text()).toContain(
      "The Sidecar rejected the snapshot package operation.",
    );
  });

  it.each(["settings", "center"] as const)("requires credentials for encrypted imports from %s", async (surface) => {
    useWorkspaceSessionStore().configureCapabilities([
      "workspace.session.v2",
      "snapshot.package.v2",
    ]);
    const protection = useWorkspaceProtectionStore();
    const prefix = surface === "settings" ? "snapshot" : "workspace";
    const wrapper = surface === "settings" ? mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" },
      attachTo: document.body,
    }) : mount(WorkspaceCenter, { attachTo: document.body });
    protection.setSnapshotPackagePlan({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      trusted: false,
      workspaceId: "",
      sourceSnapshotId: null,
      snapshotCount: 0,
      encrypted: true,
      verified: false,
      expiresAt: "2026-07-28T10:10:00Z",
    });
    await wrapper.vm.$nextTick();

    const apply = document.body.querySelector<HTMLButtonElement>(
      `[data-testid="${prefix}-import-apply"]`,
    )!;
    expect(apply.disabled).toBe(true);
    expect(document.body.querySelector(".snapshot-restore-modal .plan-summary, .workspace-flow-modal .import-summary")).toBeNull();
    expect(document.body.textContent).not.toContain("包含 0 个快照");
    const credential = document.body.querySelector<HTMLInputElement>(
      `[data-testid="${prefix}-import-credential"] input`,
    )!;
    credential.value = "correct horse battery staple";
    credential.dispatchEvent(new Event("input", { bubbles: true }));
    await wrapper.vm.$nextTick();
    expect(apply.disabled).toBe(false);
    apply.click();
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "snapshot.import",
      params: {
        planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        credential: "correct horse battery staple",
        targetMode: "newWorkspace",
        targetWorkspaceId: null,
      },
    });
    wrapper.unmount();
  });

  it("exports recovery packages to AGE recipients without exposing a passphrase", async () => {
    applyOpenedSession();
    const protection = useWorkspaceProtectionStore();
    protection.setSnapshots([readySnapshot()]);
    protection.selectSnapshot("77777777-7777-4777-8777-777777777777");
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" },
      attachTo: document.body,
    });
    await wrapper.get('[data-testid="snapshot-export-open"]').trigger("click");
    const radios = [...document.body.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    radios[1]!.click();
    await wrapper.vm.$nextTick();
    const recipient = document.body.querySelector<HTMLTextAreaElement>(
      '[data-testid="snapshot-export-recipient"] textarea',
    )!;
    recipient.value = "age1example";
    recipient.dispatchEvent(new Event("input", { bubbles: true }));
    document.body.querySelector<HTMLButtonElement>('[data-testid="snapshot-export-apply"]')!.click();
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "snapshot.export",
      params: {
        snapshotId: "77777777-7777-4777-8777-777777777777",
        pathGrant: "host-picker://snapshot-export",
        encryption: "age",
        recipients: ["age1example"],
        credential: null,
      },
    });
    wrapper.unmount();
  });

  it("does not open snapshot export while another snapshot operation owns the lease", async () => {
    applyOpenedSession();
    const protection = useWorkspaceProtectionStore();
    protection.setSnapshots([readySnapshot()]);
    protection.selectSnapshot("77777777-7777-4777-8777-777777777777");
    expect(protection.beginOperation("snapshot.inspect")).not.toBeNull();
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" },
      attachTo: document.body,
    });

    try {
      const open = wrapper.get('[data-testid="snapshot-export-open"]');
      expect(open.attributes("disabled")).toBeDefined();
      await open.trigger("click");
      expect(document.body.querySelector('[data-testid="snapshot-export-apply"]')).toBeNull();
      expect(wrapper.emitted("action")).toBeUndefined();
    } finally {
      wrapper.unmount();
    }
  });

  it("keeps an open snapshot export modal when its operation lease becomes unavailable", async () => {
    const session = applyOpenedSession();
    const protection = useWorkspaceProtectionStore();
    protection.setSnapshots([readySnapshot()]);
    protection.selectSnapshot("77777777-7777-4777-8777-777777777777");
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" },
      attachTo: document.body,
    });

    try {
      await wrapper.get('[data-testid="snapshot-export-open"]').trigger("click");
      const busyLease = protection.beginOperation("snapshot.inspect");
      expect(busyLease).not.toBeNull();
      await wrapper.vm.$nextTick();
      let apply = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="snapshot-export-apply"]',
      )!;
      expect(apply.disabled).toBe(true);
      expect(wrapper.emitted("action")).toBeUndefined();
      expect(document.body.querySelector('[data-testid="snapshot-export-apply"]')).not.toBeNull();

      expect(protection.finishOperation(busyLease!)).toBe(true);
      expect(session.beginSwitch("22222222-2222-4222-8222-222222222222")).toBe(true);
      await wrapper.vm.$nextTick();
      apply = document.body.querySelector<HTMLButtonElement>(
        '[data-testid="snapshot-export-apply"]',
      )!;
      expect(apply.disabled).toBe(true);
      expect(wrapper.emitted("action")).toBeUndefined();
      expect(document.body.querySelector('[data-testid="snapshot-export-apply"]')).not.toBeNull();
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    {
      transition: "the same workspace advances its epoch",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionEpoch: 8,
    },
    {
      transition: "a different workspace reuses the epoch",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      sessionEpoch: 7,
    },
  ])("closes snapshot export when $transition", async ({ workspaceId, sessionEpoch }) => {
    const session = applyOpenedSession();
    const protection = useWorkspaceProtectionStore();
    protection.setSnapshots([readySnapshot()]);
    protection.selectSnapshot("77777777-7777-4777-8777-777777777777");
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" },
      attachTo: document.body,
    });

    try {
      await wrapper.get('[data-testid="snapshot-export-open"]').trigger("click");
      const modal = document.body.querySelector<HTMLElement>(
        '[data-testid="snapshot-export-modal"]',
      );
      expect(modal).not.toBeNull();
      expect(new DOMWrapper(modal!).isVisible()).toBe(true);

      expect(session.applySession(openedSession(workspaceId, sessionEpoch))).toBe(true);
      await wrapper.vm.$nextTick();

      expect(new DOMWrapper(modal!).isVisible()).toBe(false);
      expect(wrapper.emitted("action")).toBeUndefined();
    } finally {
      wrapper.unmount();
    }
  });

  it("previews and applies a read-only single-file extraction through a host grant", async () => {
    const protection = useWorkspaceProtectionStore();
    protection.setDocuments([{
      contractVersion: "2.0",
      documentId: "22222222-2222-4222-8222-222222222222",
      relativePath: "归档/季度规划.docx",
      displayName: "季度规划.docx",
      extension: "docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sizeBytes: 4096,
      status: "active",
      effectiveRevisionId: "33333333-3333-4333-8333-333333333333",
      effectiveRevisionCreatedAt: "2026-08-12T09:00:00Z",
      formalVersion: 3,
    }]);
    protection.setSnapshots([{
      snapshotId: "77777777-7777-4777-8777-777777777777",
      createdAt: "2026-07-28T10:00:00Z",
      state: "ready",
      trigger: "manual",
      integrity: "verified",
      syncState: "localOnly",
      pinned: false,
      retentionReasons: [],
      logicalSize: 4096,
      physicalSize: 2048,
      note: null,
      catalogRevision: 4,
    }]);
    protection.selectSnapshot("77777777-7777-4777-8777-777777777777");
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "versions" },
      attachTo: document.body,
    });

    await wrapper.get('[data-testid="snapshot-extract-open"]').trigger("click");
    document.body.querySelector<HTMLButtonElement>(
      '[data-testid="snapshot-extract-advance"]',
    )!.click();
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "snapshot.previewExtract",
      params: {
        snapshotId: "77777777-7777-4777-8777-777777777777",
        documentId: "22222222-2222-4222-8222-222222222222",
      },
    });

    protection.setExtractPlan({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      displayName: "季度规划.docx",
      size: 1024,
      expiresAt: "2026-07-28T10:10:00Z",
    });
    await wrapper.vm.$nextTick();
    document.body.querySelector<HTMLButtonElement>(
      '[data-testid="snapshot-extract-advance"]',
    )!.click();
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("action")?.[1]?.[0]).toEqual({
      method: "snapshot.applyExtract",
      params: {
        planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        pathGrant: "host-picker://snapshot-extract",
      },
    });
    wrapper.unmount();
  });

  it("shows repository verification evidence on the storage card", async () => {
    useWorkspaceSessionStore().configureCapabilities([
      "workspace.session.v2",
      "snapshot.timeline.v2",
    ]);
    const protection = useWorkspaceProtectionStore();
    protection.setStorage({
      location: "D:\\Workspaces\\Quarter",
      activityRoot: "D:\\Workspaces\\Quarter",
      mode: "direct",
      provider: "fixed",
      health: "healthy",
      logicalSize: 4096,
      physicalSize: 2048,
      reclaimableSize: 512,
      encryption: "convenient",
      keyVersion: 1,
      pendingSync: false,
      replicaVerified: true,
    });
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "storage" },
    });
    expect(wrapper.text()).toContain("固定公开口令：password");
    await wrapper.get('[data-testid="repository-verify"]').trigger("click");
    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "repository.verify",
      params: {},
    });
    protection.setRepositoryVerification({
      state: "verified",
      snapshotCount: 3,
      objectCount: 12,
      corruptSnapshotIds: [],
    });
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("仓库完整");
  });

  it("previews protected key rotation and applies only the host restart plan", async () => {
    useWorkspaceSessionStore().configureCapabilities([
      "workspace.session.v2",
      "snapshot.timeline.v2",
      "repository.settings.v2",
      "repository.key-rotation.v2",
    ]);
    const protection = useWorkspaceProtectionStore();
    protection.setStorage({
      location: "D:\\Workspaces\\Quarter",
      activityRoot: "D:\\Workspaces\\Quarter",
      mode: "direct",
      provider: "fixed",
      health: "healthy",
      logicalSize: 4096,
      physicalSize: 2048,
      reclaimableSize: 512,
      encryption: "protected",
      keyVersion: 3,
      pendingSync: false,
      replicaVerified: true,
    });
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "storage" },
      attachTo: document.body,
    });

    await wrapper.get('[data-testid="repository-key-rotation-preview"]').trigger("click");
    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "repository.previewKeyRotation",
      params: {},
    });

    protection.setKeyRotationPlan({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      expiresAt: "2026-07-28T10:10:00Z",
      protectionRequired: true,
    });
    await wrapper.vm.$nextTick();
    document.body.querySelector<HTMLButtonElement>(
      '[data-testid="repository-key-rotation-apply"]',
    )!.click();
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("action")?.[1]?.[0]).toEqual({
      method: "repository.applyKeyRotation",
      params: {
        planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        confirmed: true,
        targetMode: "protected",
      },
    });
    wrapper.unmount();
  });

  it.each(["convenient", "protected"] as const)("switches key mode from %s through the confirmed host plan", async encryption => {
    useWorkspaceSessionStore().configureCapabilities([
      "workspace.session.v2", "repository.settings.v2", "repository.key-rotation.v2",
    ]);
    const protection = useWorkspaceProtectionStore();
    protection.setStorage({
      location: "D:\\Workspaces\\Quarter", activityRoot: "D:\\Workspaces\\Quarter",
      mode: "direct", provider: "fixed", health: "healthy",
      logicalSize: 4096, physicalSize: 2048, reclaimableSize: 512,
      encryption, keyVersion: 1, pendingSync: false, replicaVerified: true,
    });
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "storage" }, attachTo: document.body,
    });
    await wrapper.get('[data-testid="repository-key-mode-preview"]').trigger("click");
    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "repository.previewKeyRotation", params: {},
    });
    protection.setKeyRotationPlan({ planId: "plan-mode", expiresAt: "2026-10-26T10:00:00Z", protectionRequired: true });
    await wrapper.vm.$nextTick();
    const modal = document.body.querySelector<HTMLButtonElement>('[data-testid="repository-key-rotation-apply"]')!;
    if (encryption === "protected") expect(document.body.textContent).toContain("不能抵抗有意访问");
    modal.click();
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("action")?.[1]?.[0]).toEqual({
      method: "repository.applyKeyRotation",
      params: { planId: "plan-mode", confirmed: true, targetMode: encryption === "convenient" ? "protected" : "convenient" },
    });
    wrapper.unmount();
  });

  it("relocates fixed direct storage through a typed-name durable plan", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities([
      "workspace.session.v2",
      "workspace.storage.relocate.v2",
      "repository.settings.v2",
    ]);
    session.setWorkspaces([{
      contractVersion: "2.0",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      displayName: "季度规划",
      selectedRoot: "D:\\Workspaces\\Quarter",
      activityRoot: null,
      storageKind: "fixed",
      coordinationStrength: "strong",
      lastOpenedAt: "2026-07-28T08:00:00Z",
      lastKnownHealth: "healthy",
      lastSnapshotAt: "2026-07-28T07:30:00Z",
      lastSyncAt: null,
      pendingSync: false,
    }]);
    session.applySession({
      contractVersion: "2.0",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionEpoch: 7,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    });
    const protection = useWorkspaceProtectionStore();
    protection.setStorage({
      location: "D:\\Workspaces\\Quarter",
      activityRoot: "D:\\Workspaces\\Quarter",
      mode: "direct",
      provider: "fixed",
      health: "healthy",
      logicalSize: 4096,
      physicalSize: 2048,
      reclaimableSize: 0,
      encryption: "convenient",
      keyVersion: 1,
      pendingSync: false,
      replicaVerified: true,
    });
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "storage" },
      attachTo: document.body,
    });

    expect(wrapper.find('[data-testid="workspace-storage-sync"]').exists()).toBe(false);

    await wrapper.get('[data-testid="workspace-storage-relocate-preview"]').trigger("click");
    expect(wrapper.emitted("action")?.[0]?.[0]).toEqual({
      method: "workspace.storage.preview",
      params: {
        workspaceId: "11111111-1111-4111-8111-111111111111",
        action: "relocate",
        targetMode: "direct",
        selectedRootGrant: "host-picker://workspace-root",
      },
    });

    protection.setStoragePlan({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      action: "relocate",
      source: {
        selectedRoot: "D:\\Workspaces\\Quarter",
        activityRoot: null,
        mode: "direct",
      },
      target: {
        selectedRoot: "E:\\Workspaces\\Quarter",
        activityRoot: null,
        mode: "direct",
      },
      bytesToCopy: 4096,
      requiresClosedSession: true,
      warnings: ["The verified source copy is retained after relocation."],
      expiresAt: "2026-07-28T10:10:00Z",
      verificationReceiptId: null,
    });
    await wrapper.vm.$nextTick();
    const input = document.body.querySelector<HTMLInputElement>(
      '[data-testid="workspace-storage-confirmation"] input',
    )!;
    input.value = "季度规划";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await wrapper.vm.$nextTick();
    document.body.querySelector<HTMLButtonElement>(
      '[data-testid="workspace-storage-relocate-apply"]',
    )!.click();
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("action")?.[1]?.[0]).toEqual({
      method: "workspace.storage.apply",
      params: {
        planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        confirmation: "季度规划",
      },
    });
    wrapper.unmount();
  });

  it("exposes verified topology/cache actions while keeping replica synchronization internal", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities([
      "workspace.session.v2",
      "workspace.storage.topology.v2",
      "workspace.storage.release-cache.v2",
      "repository.settings.v2",
    ]);
    session.setWorkspaces([{
      contractVersion: "2.0",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      displayName: "季度规划",
      selectedRoot: "E:\\Replica\\Quarter",
      activityRoot: "C:\\VibeTable\\Activity\\Quarter",
      storageKind: "fixed",
      coordinationStrength: "strong",
      lastOpenedAt: "2026-07-28T08:00:00Z",
      lastKnownHealth: "healthy",
      lastSnapshotAt: "2026-07-28T07:30:00Z",
      lastSyncAt: "2026-07-28T07:35:00Z",
      pendingSync: false,
    }]);
    session.applySession({
      contractVersion: "2.0",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionEpoch: 7,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    });
    const protection = useWorkspaceProtectionStore();
    protection.setStorage({
      location: "E:\\Replica\\Quarter",
      activityRoot: "C:\\VibeTable\\Activity\\Quarter",
      mode: "mirrored",
      provider: "fixed",
      health: "healthy",
      logicalSize: 4096,
      physicalSize: 2048,
      reclaimableSize: 0,
      encryption: "protected",
      keyVersion: 2,
      pendingSync: false,
      replicaVerified: true,
    });
    const wrapper = mount(WorkspaceProtectionSettings, {
      props: { mode: "storage" },
      attachTo: document.body,
    });

    expect(wrapper.find('[data-testid="workspace-storage-sync"]').exists()).toBe(false);

    await wrapper.get('[data-testid="workspace-storage-convert-preview"]').trigger("click");
    await wrapper.get('[data-testid="workspace-storage-release-cache-preview"]').trigger("click");
    expect(wrapper.emitted("action")?.map((event) => event[0])).toEqual([
      {
        method: "workspace.storage.preview",
        params: {
          workspaceId: "11111111-1111-4111-8111-111111111111",
          action: "convertTopology",
          targetMode: "direct",
          selectedRootGrant: "host-picker://workspace-root",
        },
      },
      {
        method: "workspace.storage.preview",
        params: {
          workspaceId: "11111111-1111-4111-8111-111111111111",
          action: "releaseActivityCache",
          targetMode: null,
          selectedRootGrant: null,
        },
      },
    ]);
    wrapper.unmount();
  });

  it("applies retention and conflict plans by planId", async () => {
    const protection = useWorkspaceProtectionStore();
    protection.setRetentionPlan({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      reclaimableBytes: 2048,
      blockedReasons: [],
    });
    const settings = mount(WorkspaceProtectionSettings, { props: { mode: "storage" } });
    expect(settings.get('[data-testid="retention-plan-preview"]').attributes("disabled")).toBeDefined();
    expect(settings.get('[data-testid="retention-plan-apply"]').attributes("disabled")).toBeDefined();
    expect(settings.get('[data-testid="retention-save"]').attributes("disabled")).toBeDefined();

    protection.setRetention({
      contractVersion: "2.0",
      policyRevision: 7,
      snapshotDays: 60,
      snapshotCount: 80,
      snapshotBuckets: ["hourly", "daily", "weekly", "monthly"],
      fileRevisionDays: 45,
      fileRevisionCount: 150,
      fileRevisionBuckets: ["daily", "weekly", "monthly"],
      trashMonths: 3,
      repositoryLimitBytes: null,
    });
    await settings.vm.$nextTick();
    expect(settings.text()).toContain("保存");
    expect(settings.text()).not.toContain("common.save");
    expect(settings.get('[data-testid="retention-plan-preview"]').attributes("disabled")).toBeUndefined();
    expect(settings.get('[data-testid="retention-plan-apply"]').attributes("disabled")).toBeUndefined();
    expect(settings.get('[data-testid="retention-save"]').attributes("disabled")).toBeDefined();
    const limitInput = settings.get('[data-testid="retention-repository-limit"] input');
    await limitInput.setValue("2.5");
    await limitInput.trigger("change");
    await limitInput.trigger("blur");
    await settings.vm.$nextTick();
    await settings.get('[data-testid="retention-save"]').trigger("click");
    expect(settings.emitted("action")?.[0]?.[0]).toEqual({
      method: "retention.update",
      params: {
        expectedRevision: 7,
        snapshotDays: 60,
        snapshotCount: 80,
        snapshotBuckets: ["hourly", "daily", "weekly", "monthly"],
        fileRevisionDays: 45,
        fileRevisionCount: 150,
        fileRevisionBuckets: ["daily", "weekly", "monthly"],
        repositoryLimitBytes: 2.5 * 1024 ** 3,
      },
    });
    await settings.get('[data-testid="retention-plan-apply"]').trigger("click");
    expect(settings.emitted("action")?.[1]?.[0]).toEqual({
      method: "retention.apply",
      params: { planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });

    const conflictId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const tableItemId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const fileItemId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const settingsItemId = "workspace-settings";
    protection.setConflictSets([{
      conflictId,
      state: "pending",
      createdAt: "2026-07-28T09:00:00Z",
      itemCount: 3,
    }]);
    protection.setConflicts([
      {
        conflictId,
        itemId: tableItemId,
        path: "Projects",
        kind: "table",
        state: "pending",
        localSummary: "Local table",
        replicaSummary: "Replica table",
        baseSummary: "Base table",
        dependencies: ["relation:Customers", "automation:Notify", "plugin:Calendar"],
        selected: "local",
      },
      {
        conflictId,
        itemId: fileItemId,
        path: "files/brief.docx",
        kind: "file",
        state: "pending",
        localSummary: "Local file",
        replicaSummary: "Replica file",
        baseSummary: "Base file",
        dependencies: [],
        selected: null,
      },
      {
        conflictId,
        itemId: settingsItemId,
        path: "workspace settings",
        kind: "settings",
        state: "pending",
        localSummary: "Local settings",
        replicaSummary: "Replica settings",
        baseSummary: "Base settings",
        dependencies: [],
        selected: "replica",
      },
    ]);
    const conflicts = mount(ConflictCenterView);
    expect(conflicts.get('[data-testid="conflict-preview"]').attributes("disabled"))
      .toBeDefined();
    protection.chooseConflict(conflictId, fileItemId, "replica");
    await conflicts.vm.$nextTick();
    await conflicts.get('[data-testid="conflict-preview"]').trigger("click");
    expect(conflicts.emitted("action")?.[0]?.[0]).toMatchObject({
      method: "conflict.preview",
      params: {
        conflictId,
        choices: [
          { itemId: tableItemId, kind: "table", side: "local" },
          { itemId: fileItemId, kind: "file", side: "replica" },
          { itemId: settingsItemId, kind: "settings", side: "replica" },
        ],
      },
    });
    protection.setConflictPlan("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", {
      planId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      diagnostics: [],
      valid: true,
    });
    await conflicts.vm.$nextTick();
    await conflicts.get('[data-testid="conflict-apply"]').trigger("click");
    expect(conflicts.emitted("action")?.[1]?.[0]).toEqual({
      method: "conflict.apply",
      params: { planId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
    });
  });

  it.each([
    { state: "opening", phase: "starting" },
    { state: "openedWritable", phase: "draining" },
    { state: "closed", phase: "idle" },
  ] as const)("waits for an admitted session before retention hydration ($state/$phase)", async ({ state, phase }) => {
    const session = applyOpenedSession();
    session.configureCapabilities([
      "workspace.session.v2", "retention.policy.v2", "repository.settings.v2",
    ]);
    session.applySession({ ...openedSession(), state, phase });
    const settings = mount(WorkspaceProtectionSettings, { props: { mode: "storage" } });

    expect(settings.emitted("action")).toBeUndefined();
    session.applySession(openedSession());
    await settings.vm.$nextTick();
    expect(settings.emitted("action")?.map((event) => event[0])).toEqual([
      { method: "retention.get", params: {} },
    ]);
    settings.unmount();
  });

  it("requests retention only from authority and stays disabled before hydration", () => {
    const session = applyOpenedSession();
    session.configureCapabilities([
      "workspace.session.v2",
      "retention.policy.v2",
      "repository.settings.v2",
    ]);
    const protection = useWorkspaceProtectionStore();
    const settings = mount(WorkspaceProtectionSettings, {
      props: { mode: "storage" },
    });

    expect(protection.retention).toBeNull();
    expect(protection.retentionHydrated).toBe(false);
    expect(settings.emitted("action")?.map((event) => event[0])).toEqual([
      { method: "retention.get", params: {} },
    ]);
    expect(settings.get('[data-testid="retention-save"]').attributes("disabled"))
      .toBeDefined();
  });

  it("requests retention when policy capability arrives after settings mount", async () => {
    const session = applyOpenedSession();
    const protection = useWorkspaceProtectionStore();
    const settings = mount(WorkspaceProtectionSettings, {
      props: { mode: "storage" },
    });

    expect(settings.emitted("action")).toBeUndefined();
    session.configureCapabilities([
      "workspace.session.v2",
      "retention.policy.v2",
      "repository.settings.v2",
    ]);
    await settings.vm.$nextTick();

    expect(settings.emitted("action")?.map((event) => event[0])).toEqual([
      { method: "retention.get", params: {} },
    ]);
    const lease = protection.beginOperation("retention.get");
    expect(lease).not.toBeNull();
    protection.setRetention({
      contractVersion: "2.0",
      policyRevision: 1,
      snapshotDays: 30,
      snapshotCount: 30,
      snapshotBuckets: ["daily"],
      fileRevisionDays: 30,
      fileRevisionCount: 100,
      fileRevisionBuckets: ["daily"],
      trashMonths: 3,
      repositoryLimitBytes: null,
    });
    protection.finishOperation(lease!);
    await settings.vm.$nextTick();

    expect(settings.emitted("action")?.map((event) => event[0])).toEqual([
      { method: "retention.get", params: {} },
      { method: "retention.status", params: {} },
    ]);
  });

  it("submits custom snapshot buckets and file-history limits together with the policy revision", async () => {
    const protection = useWorkspaceProtectionStore();
    protection.setRetention({
      contractVersion: "2.0", policyRevision: 4, snapshotDays: 90, snapshotCount: 30,
      snapshotBuckets: ["smart"], fileRevisionDays: 30, fileRevisionCount: 100,
      fileRevisionBuckets: ["weekly"], trashMonths: 3, repositoryLimitBytes: null,
    });
    const settings = mount(WorkspaceProtectionSettings, { props: { mode: "storage" } });
    try {
      const label = (text: string) => settings.findAll(".retention-grid label")
        .find(item => item.text().startsWith(text))!;
      label("快照保留方式").getComponent(NSelect).vm.$emit("update:value", "custom");
      await settings.vm.$nextTick();
      expect(settings.find('[data-testid="smart-retention-rules"]').exists()).toBe(false);
      label("快照时间分桶").getComponent(NSelect).vm.$emit("update:value", ["daily", "monthly"]);
      label("快照最长保留天数").getComponent(NInputNumber).vm.$emit("update:value", 365);
      label("至少保留快照数").getComponent(NInputNumber).vm.$emit("update:value", 50);
      label("文件修订天数").getComponent(NInputNumber).vm.$emit("update:value", 60);
      label("文件修订数量").getComponent(NInputNumber).vm.$emit("update:value", 80);
      await settings.vm.$nextTick();
      await settings.get('[data-testid="retention-save"]').trigger("click");
      expect(settings.emitted("action")?.at(-1)?.[0]).toEqual({
        method: "retention.update", params: { expectedRevision: 4, snapshotDays: 365, snapshotCount: 50,
          snapshotBuckets: ["daily", "monthly"], fileRevisionDays: 60, fileRevisionCount: 80,
          fileRevisionBuckets: ["weekly"], repositoryLimitBytes: null },
      });
    } finally {
      settings.unmount();
    }
  });

  it("shows the existing policy on remount and restores defaults through the save flow", async () => {
    const protection = useWorkspaceProtectionStore();
    protection.setRetention({
      contractVersion: "2.0",
      policyRevision: 4,
      snapshotDays: 45,
      snapshotCount: 70,
      snapshotBuckets: ["daily"],
      fileRevisionDays: 60,
      fileRevisionCount: 200,
      fileRevisionBuckets: ["weekly"],
      trashMonths: 3,
      repositoryLimitBytes: null,
    });
    // 保留策略在宿主侧可能早已水化；重新打开设置时草稿必须显示原有策略，
    // 而不是回落到空默认值（旧行为会把保存按钮误标为可用）。
    const settings = mount(WorkspaceProtectionSettings, {
      props: { mode: "storage" },
    });
    await settings.vm.$nextTick();

    const numberInputs = () => settings.findAll(".retention-grid input")
      .map((input) => (input.element as HTMLInputElement).value);
    expect(numberInputs()[0]).toBe("45");
    expect(numberInputs()[1]).toBe("70");
    // 草稿与原有策略一致：保存不可用。
    expect(settings.get('[data-testid="retention-save"]').attributes("disabled"))
      .toBeDefined();

    // 恢复默认只改草稿，仍走既有保存流程确认。
    await settings.get('[data-testid="retention-reset-defaults"]').trigger("click");
    await settings.vm.$nextTick();
    expect(numberInputs()[0]).toBe("730");
    expect(numberInputs()[1]).toBe("50");
    expect(settings.get('[data-testid="retention-save"]').attributes("disabled"))
      .toBeUndefined();
    await settings.get('[data-testid="retention-save"]').trigger("click");
    expect(settings.emitted("action")?.[0]?.[0]).toEqual({
      method: "retention.update",
      params: {
        expectedRevision: 4,
        snapshotDays: 730,
        snapshotCount: 50,
        snapshotBuckets: ["smart"],
        fileRevisionDays: 30,
        fileRevisionCount: 100,
        fileRevisionBuckets: ["daily", "weekly", "monthly"],
        repositoryLimitBytes: null,
      },
    });
  });

  it("explains durable quota pauses and integrity failures", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities([
      "workspace.session.v2",
      "retention.policy.v2",
      "repository.settings.v2",
    ]);
    const protection = useWorkspaceProtectionStore();
    protection.setRetentionStatus({
      repositoryUsageBytes: 3 * 1024 ** 3,
      repositoryLimitBytes: 2 * 1024 ** 3,
      automaticSnapshotsPaused: true,
      warningCode: "snapshot.repository_limit_reached",
      integrityStatus: "corrupt",
      integrityFailure: "repository.object_corrupt",
      lastIncrementalCheckAt: "2026-07-28T09:00:00Z",
      lastFullCheckAt: "2026-07-01T09:00:00Z",
      maintenanceFailure: null,
      maintenanceFailureStage: null,
      lastMaintenanceFailureAt: null,
    });

    const settings = mount(WorkspaceProtectionSettings, {
      props: { mode: "storage" },
    });
    expect(settings.get('[data-testid="retention-automatic-paused"]').text())
      .toContain("3.0 GB");
    expect(settings.get('[data-testid="retention-integrity-corrupt"]').text())
      .toContain("清理和覆盖性同步已停止");
  });

  it("offers keep-both only for file conflicts and previews it as a strict choice", async () => {
    const protection = useWorkspaceProtectionStore();
    const conflictId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const itemId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    protection.setConflictSets([{
      conflictId,
      state: "pending",
      createdAt: "2026-07-28T09:00:00Z",
      itemCount: 1,
    }]);
    protection.setConflicts([{
      conflictId,
      itemId,
      path: "files/quarterly-plan.docx",
      kind: "file",
      state: "pending",
      localSummary: "Local revision",
      replicaSummary: "Replica revision",
      baseSummary: "Shared base",
      dependencies: [],
      selected: "both",
    }]);
    const conflicts = mount(ConflictCenterView);
    expect(conflicts.text()).toContain("两者都保留");
    expect(conflicts.text()).toContain("新的文档身份和无冲突路径");
    await conflicts.get('[data-testid="conflict-preview"]').trigger("click");
    expect(conflicts.emitted("action")?.[0]?.[0]).toEqual({
      method: "conflict.preview",
      params: {
        conflictId,
        choices: [{ itemId, kind: "file", side: "both" }],
      },
    });
  });

  it("invalidates a valid conflict plan when the user re-chooses a side", async () => {
    const protection = useWorkspaceProtectionStore();
    const conflictId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const itemId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    protection.setConflictSets([{
      conflictId,
      state: "pending",
      createdAt: "2026-07-28T09:00:00Z",
      itemCount: 1,
    }]);
    protection.setConflicts([{
      conflictId,
      itemId,
      path: "Projects",
      kind: "table",
      state: "pending",
      localSummary: "Local table",
      replicaSummary: "Replica table",
      baseSummary: "Base table",
      dependencies: [],
      selected: "local",
    }]);
    protection.setConflictPlan(conflictId, {
      planId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      diagnostics: [],
      valid: true,
    });
    const conflicts = mount(ConflictCenterView);
    expect(conflicts.get('[data-testid="conflict-apply"]').attributes("disabled"))
      .toBeUndefined();

    conflicts.getComponent(NRadioGroup).vm.$emit("update:value", "replica");
    await conflicts.vm.$nextTick();
    expect(protection.conflictPlans[conflictId]).toBeUndefined();
    expect(conflicts.get('[data-testid="conflict-apply"]').attributes("disabled"))
      .toBeDefined();
  });
});
