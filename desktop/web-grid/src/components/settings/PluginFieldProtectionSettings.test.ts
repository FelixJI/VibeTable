import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeOperationError, type HostBridge } from "@/bridge/hostBridge";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import PluginFieldProtectionSettings from "./PluginFieldProtectionSettings.vue";

describe("plugin field protection across workspace switches", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it("rereads plugin field protection after a stale mapping and discards the previous workspace response", async () => {
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(["workspace.session.v2"]);
    const opened = { contractVersion: "2.0" as const, workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionEpoch: 7, state: "openedWritable" as const, openMode: "writable" as const,
      writable: true, provisional: false, phase: "idle" as const, errorCode: null };
    session.setWorkspaces([opened.workspaceId, "22222222-2222-4222-8222-222222222222"].map(workspaceId => ({
      contractVersion: "2.0", workspaceId, displayName: workspaceId, selectedRoot: "D:\\Workspaces\\Example",
      activityRoot: null, storageKind: "fixed", coordinationStrength: "strong", lastOpenedAt: null, lastKnownHealth: "healthy",
      lastSnapshotAt: null, lastSyncAt: null, pendingSync: false,
    })));
    session.applySession(opened);
    const firstProject = "local:11111111111141118111111111111111";
    const nextProject = "local:22222222222242228222222222222222";
    const pluginId = "com.example.fields";
    const field = { entity: "orders", field: "code", tableId: "orders-id", fieldId: "code-id",
      tableName: "订单", fieldName: "单号", fieldType: "text", state: "unprotected", owner: null,
      ownerStale: false, diagnostic: "", eligible: true };
    const details = (projectKey: string, tableName: string) => ({
      contract: "vibetable.plugin-field-protection.v1", projectKey, pluginId, declared: true,
      installation: { installationId: "install-1", revision: 2, status: "enabled", version: "1.0.0", pluginApi: "3.x" },
      suggested: [{ ...field, tableName }], protected: [], foreign: [], blockingReasons: [],
      events: 0, eventsRemaining: 512, maxProtectedFields: 2880, maxEvents: 512,
    });
    let settleOld: ((value: ReturnType<typeof details>) => void) | undefined;
    let reads = 0;
    const request = vi.fn(async (method: string, params: { projectKey: string }) => {
      if (method === "plugin.protection.list") return [{ pluginId, installed: true, protectedCount: 0 }];
      if (method === "plugin.protection.enable") throw new BridgeOperationError({
        code: "field_protection.binding_stale", message: "stale",
      });
      if (method !== "plugin.protection.describe") throw new Error(method);
      if (params.projectKey === firstProject && ++reads > 1)
        return new Promise<ReturnType<typeof details>>(resolve => { settleOld = resolve; });
      return details(params.projectKey, params.projectKey === nextProject ? "新工作区字段" : "原工作区字段");
    });
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const wrapper = mount(PluginFieldProtectionSettings, { props: { initialPluginId: null } });
    try {
      await flushPromises();
      expect(wrapper.text()).toContain("原工作区字段");
      await wrapper.get('input[type="checkbox"]').setValue(true);
      await wrapper.get('[data-testid="field-protection-enable"]').trigger("click");
      await flushPromises();
      expect(wrapper.get('[data-testid="field-protection-error"]').text()).toContain("字段映射已");
      await wrapper.get('[data-testid="field-protection-refresh"]').trigger("click");
      session.applySession({ ...opened, workspaceId: "22222222-2222-4222-8222-222222222222", sessionEpoch: 8,
        state: "openedReadOnly", openMode: "readOnly", writable: false });
      await flushPromises();
      expect(wrapper.text()).toContain("新工作区字段");
      settleOld!(details(firstProject, "过期工作区字段"));
      await flushPromises();
      expect(wrapper.text()).not.toContain("过期工作区字段");
      expect(wrapper.text()).toContain("当前工作区为只读");
      expect(wrapper.get('[data-testid="field-protection-enable"]').attributes("disabled")).toBeDefined();
    } finally {
      wrapper.unmount();
      setHostBridgeForTesting(null);
    }
  });
});
