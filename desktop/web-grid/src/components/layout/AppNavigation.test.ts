import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import AppNavigation from "./AppNavigation.vue";
import { useUiStore } from "@/stores/uiStore";

describe("AppNavigation", () => {
  beforeEach(() => {
    localStorage.clear();
    setActivePinia(createPinia());
  });

  it("emits direct navigation intent without retired layout-builder views", async () => {
    const wrapper = mount(AppNavigation);
    await wrapper.get('[data-testid="nav-tables"]').trigger("click");
    await wrapper.get('[data-testid="nav-files"]').trigger("click");
    await wrapper.get('[data-testid="nav-plugins"]').trigger("click");
    await wrapper.get('[data-testid="nav-settings"]').trigger("click");
    expect(wrapper.emitted("navigate")?.map((args) => args[0])).toEqual([
      "tables", "files", "plugins", "settings",
    ]);
    // #485: the fixed dashboard/interfaces entries retired with the visual
    // layout builder; application entries come from installed plugins only.
    expect(wrapper.find('[data-testid="nav-dashboard"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="nav-interfaces"]').exists()).toBe(false);
  });

  it("keeps import management out of the top-level navigation", () => {
    // 导入整体调制到数据表内（DataSourceViewBar），不再是独立一级入口。
    const wrapper = mount(AppNavigation);
    expect(wrapper.find('[data-testid="import-management-open"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="nav-imports"]').exists()).toBe(false);
  });

  it("emits administration and help actions without pretending they are routes", async () => {
    const wrapper = mount(AppNavigation);
    await wrapper.get('[data-testid="nav-admin"]').trigger("click");
    await wrapper.get('[data-testid="nav-help"]').trigger("click");
    expect(wrapper.emitted("openAdmin")).toHaveLength(1);
    expect(wrapper.emitted("openHelp")).toHaveLength(1);
  });

  it("gives every icon-only control an accessible label", () => {
    const wrapper = mount(AppNavigation);
    for (const button of wrapper.findAll("button")) {
      expect(button.attributes("aria-label")).toBeTruthy();
    }
  });

  describe("plugin app tooltips", () => {
    const erp = { key: "com.example.erp/app", label: "企业资源计划和订单管理应用" };
    const crm = { key: "com.example.crm/app", label: "客户关系管理应用" };
    const mountNavigation = () => mount(AppNavigation, {
      attachTo: document.body,
      props: { pluginApps: [erp, crm], activePluginAppKey: crm.key, pluginOpenCompletion: 0 },
    });
    let wrapper: ReturnType<typeof mountNavigation>;
    const button = (key: string) => wrapper.get(`[data-testid="nav-plugin-app-${key}"]`);
    const hasTooltip = (label: string) =>
      Array.from(document.body.querySelectorAll(".n-tooltip")).some((tooltip) =>
        tooltip.textContent?.includes(label) && getComputedStyle(tooltip).display !== "none",
      );

    beforeEach(() => {
      vi.useFakeTimers();
      wrapper = mountNavigation();
    });
    afterEach(() => {
      wrapper.unmount();
      vi.useRealTimers();
    });

    it.each([
      { state: "visible", hoverMs: 450, visible: true },
      { state: "pending", hoverMs: 100, visible: false },
    ])("dismisses a $state tooltip when the entry opens", async ({ hoverMs, visible }) => {
      const entry = button(erp.key);
      await entry.trigger("mouseenter");
      await vi.advanceTimersByTimeAsync(hoverMs);
      expect(hasTooltip(erp.label)).toBe(visible);

      await entry.trigger("click");
      expect(wrapper.emitted("openPluginApp")).toEqual([[erp.key]]);
      expect(entry.attributes("aria-current")).toBe("page");
      // The pointer stays over the same entry while the host activates the app.
      await vi.advanceTimersByTimeAsync(450);
      expect(hasTooltip(erp.label)).toBe(false);
      await wrapper.setProps({ activePluginAppKey: erp.key, pluginOpenCompletion: 1 });
      await vi.advanceTimersByTimeAsync(450);
      expect(hasTooltip(erp.label)).toBe(false);

      await entry.trigger("mouseleave");
      await button(crm.key).trigger("mouseenter");
      await vi.advanceTimersByTimeAsync(450);
      expect(hasTooltip(crm.label)).toBe(true);
      await button(crm.key).trigger("mouseleave");
      await entry.trigger("mouseenter");
      await vi.advanceTimersByTimeAsync(100);
      expect(hasTooltip(erp.label)).toBe(false);
      await vi.advanceTimersByTimeAsync(350);
      expect(hasTooltip(erp.label)).toBe(true);

      // Switching workspaces can remove a hovered entry without a mouseleave.
      await wrapper.setProps({ pluginApps: [] });
      await wrapper.setProps({ pluginApps: [erp] });
      await vi.advanceTimersByTimeAsync(450);
      expect(hasTooltip(erp.label)).toBe(false);
    });

    it("does not replay a retired entry's delay on a new entry with the same key", async () => {
      await button(erp.key).trigger("mouseenter");
      await vi.advanceTimersByTimeAsync(120);
      await button(erp.key).trigger("click");
      await vi.advanceTimersByTimeAsync(60);
      await wrapper.setProps({ pluginApps: [] });
      await vi.advanceTimersByTimeAsync(30);
      await wrapper.setProps({ pluginApps: [erp] });
      await button(erp.key).trigger("mouseenter");
      await vi.advanceTimersByTimeAsync(30);
      await button(erp.key).trigger("mouseleave");
      await vi.advanceTimersByTimeAsync(900);
      expect(hasTooltip(erp.label)).toBe(false);
    });
  });

  it("highlights a clicked plugin app entry immediately and hands over to the live key", async () => {
    const ui = useUiStore();
    const wrapper = mount(AppNavigation, {
      props: {
        pluginApps: [
          { key: "com.example.erp/app", label: "ERP 应用" },
          { key: "com.example.crm/app", label: "CRM 应用" },
        ],
        activePluginAppKey: null,
      },
    });
    const erp = wrapper.get('[data-testid="nav-plugin-app-com.example.erp/app"]');
    await erp.trigger("click");
    // 点击即高亮：不等待宿主 describeAction 往返。
    expect(erp.classes()).toContain("nav-button--active");
    expect(erp.attributes("aria-current")).toBe("page");
    expect(wrapper.findAll('[aria-current="page"]')).toHaveLength(1);
    expect(wrapper.emitted("openPluginApp")?.[0]).toEqual(["com.example.erp/app"]);

    // 真实激活键到达后由真实状态接管。
    await wrapper.setProps({ activePluginAppKey: "com.example.crm/app" });
    expect(wrapper.get('[data-testid="nav-plugin-app-com.example.crm/app"]').classes())
      .toContain("nav-button--active");
    expect(wrapper.get('[data-testid="nav-plugin-app-com.example.erp/app"]').classes())
      .not.toContain("nav-button--active");

    // 任意平台导航都会清除乐观态（父组件随 ui.activePluginApp 置空传入的键）。
    ui.navigate("tables");
    await wrapper.setProps({ activePluginAppKey: null });
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[data-testid="nav-plugin-app-com.example.crm/app"]').classes())
      .not.toContain("nav-button--active");
  });

  it("keeps the click target highlighted over the still-active app during the switch window", async () => {
    const ui = useUiStore();
    const wrapper = mount(AppNavigation, {
      props: {
        pluginApps: [
          { key: "com.example.erp/app", label: "ERP 应用" },
          { key: "com.example.crm/app", label: "CRM 应用" },
        ],
        // 插件 A 仍占用视口，用户点击 B：异步授权往返期间高亮必须跟随 B。
        activePluginAppKey: "com.example.erp/app",
      },
    });
    const erp = wrapper.get('[data-testid="nav-plugin-app-com.example.erp/app"]');
    const crm = wrapper.get('[data-testid="nav-plugin-app-com.example.crm/app"]');
    expect(erp.classes()).toContain("nav-button--active");

    await crm.trigger("click");
    expect(wrapper.emitted("openPluginApp")?.[0]).toEqual(["com.example.crm/app"]);
    expect(crm.classes()).toContain("nav-button--active");
    expect(erp.classes()).not.toContain("nav-button--active");

    // 切换成功（真实键 A→B）后清除乐观态，仍由真实键高亮 B。
    await wrapper.setProps({ activePluginAppKey: "com.example.crm/app" });
    expect(crm.classes()).toContain("nav-button--active");
    expect(erp.classes()).not.toContain("nav-button--active");

    // 平台导航离开：乐观态清除，随真实键清空后不再高亮。
    await wrapper.get('[data-testid="nav-tables"]').trigger("click");
    ui.navigate("tables");
    await wrapper.setProps({ activePluginAppKey: null });
    await wrapper.vm.$nextTick();
    expect(crm.classes()).not.toContain("nav-button--active");
    expect(erp.classes()).not.toContain("nav-button--active");
  });
});
