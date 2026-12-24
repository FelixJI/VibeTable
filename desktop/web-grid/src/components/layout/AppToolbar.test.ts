import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { NDropdown } from "naive-ui";
import AppToolbar from "./AppToolbar.vue";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { t } from "@/i18n";

describe("AppToolbar", () => {
  beforeEach(() => setActivePinia(createPinia()));
  it("shows the measured file phase without inventing a percentage", () => {
    const wrapper = mount(AppToolbar, { props: {
      dataIoBusy: true, dataIoProgress: "解析来源文件：100 行",
    } });
    expect(wrapper.get('[role="status"]').text()).toBe("解析来源文件：100 行");
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(false);
  });

  it("keeps More open after button activation while the pointer leaves for an action", async () => {
    vi.useFakeTimers();
    useWorkspaceStore().selectTable("orders");
    const wrapper = mount(AppToolbar, { attachTo: document.body });
    try {
      const trigger = wrapper.get('[data-testid="toolbar-more"]');
      await trigger.trigger("click");
      // This interaction only needs synchronous timers, followed by a Vue render flush.
      vi.advanceTimersByTime(0);
      await wrapper.vm.$nextTick();
      const refreshOption = () => [...document.querySelectorAll<HTMLElement>(".n-dropdown-option-body")]
        .find(option => option.textContent?.includes("刷新"));
      expect(refreshOption()).toBeTruthy();
      await trigger.trigger("mouseleave");
      vi.advanceTimersByTime(500);
      await wrapper.vm.$nextTick();
      expect(refreshOption()).toBeTruthy();
      refreshOption()!.click();
      await wrapper.vm.$nextTick();
      expect(wrapper.emitted("refresh")).toHaveLength(1);
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it("does not render the former connect, refresh, row-count, or theme controls", () => {
    const wrapper = mount(AppToolbar);
    expect(wrapper.find('[data-testid="toolbar-connect"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="toolbar-refresh"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="toolbar-row-count"]').exists()).toBe(false);
    expect(wrapper.find('[aria-label="主题"]').exists()).toBe(false);
  });

  it("shows a restrained empty title when no table is selected", () => {
    const wrapper = mount(AppToolbar);
    expect(wrapper.get('[data-testid="toolbar-table-title"]').text()).toBe("选择一张数据表");
  });

  it("shows the table label without duplicating the sidebar's local last-modified line", async () => {
    const workspace = useWorkspaceStore();
    workspace.setOpened([
      { collection: "vt_t_01abc", metadata: {} },
    ], { vt_t_01abc: "客户清单" });
    workspace.selectTable("vt_t_01abc");
    const wrapper = mount(AppToolbar);
    expect(wrapper.get('[data-testid="toolbar-table-title"]').text()).toBe("客户清单");
    // 本机修改时间由侧栏每表展示；工具栏不重复，也不展示物理 id。
    expect(wrapper.text()).not.toContain("vt_t_01abc");
    expect(wrapper.find('[data-testid="toolbar-table-description"]').exists()).toBe(false);
  });

  it("provides a compact accessible table switcher with every table on narrow layouts", () => {
    const workspace = useWorkspaceStore();
    workspace.setOpened([
      { collection: "orders" },
      { collection: "users", metadata: {} },
    ], { orders: "订单", users: "客户清单" });
    workspace.selectTable("orders");
    const wrapper = mount(AppToolbar);

    const trigger = wrapper.get('[data-testid="compact-table-switcher"]');
    expect(trigger.attributes("aria-label")).toBe("切换数据表，当前为订单");
    expect(trigger.attributes("aria-haspopup")).toBe("menu");

    const dropdown = wrapper.findAllComponents(NDropdown).find((candidate) => {
      const options = candidate.props("options") as Array<{ key: string }>;
      return options.some((option) => option.key === "users");
    });
    expect(dropdown).toBeTruthy();
    expect(dropdown!.props("options")).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "orders", label: "订单" }),
      expect.objectContaining({ key: "users", label: "客户清单" }),
    ]));

    const select = dropdown!.props("onSelect") as (key: string) => void;
    select("users");
    expect(wrapper.emitted("selectTable")).toEqual([["users"]]);
  });

  it("exposes refresh and help through More", () => {
    const workspace = useWorkspaceStore();
    workspace.selectTable("orders");
    const wrapper = mount(AppToolbar);
    const dropdown = wrapper.findAllComponents(NDropdown).find((candidate) =>
      (candidate.props("options") as Array<{ key: string }>).some((option) => option.key === "refresh"),
    );
    expect(dropdown).toBeTruthy();
    const select = dropdown!.props("onSelect") as (key: string) => void;
    select("refresh");
    select("help");
    expect(wrapper.emitted("refresh")).toHaveLength(1);
    expect(wrapper.emitted("openHelp")).toHaveLength(1);
  });

  it("keeps secondary data actions collected in More for narrow layouts", () => {
    const wrapper = mount(AppToolbar);
    const dropdown = wrapper.findAllComponents(NDropdown).find((candidate) =>
      (candidate.props("options") as Array<{ key: string }>).some(
        (option) => option.key === "refresh",
      ),
    );
    const keys = (dropdown!.props("options") as Array<{ key: string }>)
      .map((option) => option.key);

    expect(keys).toEqual([
      "cancel-data-task",
      "refresh",
      "help",
    ]);
  });

  it("keeps import management out of the toolbar More menu", () => {
    // 导入入口已全部调制到数据表内（视图栏），顶栏不再保留导入项。
    const wrapper = mount(AppToolbar);
    expect(wrapper.text()).not.toContain("导入管理");
    expect(wrapper.text()).not.toContain("导入数据");
  });

  it("lets users cancel an active data task", () => {
    const workspace = useWorkspaceStore();
    workspace.selectTable("orders");
    const wrapper = mount(AppToolbar, { props: { dataIoBusy: true } });
    const dropdown = wrapper.findAllComponents(NDropdown).find((candidate) =>
      (candidate.props("options") as Array<{ key: string }>).some(
        (option) => option.key === "cancel-data-task",
      ),
    );
    const options = dropdown!.props("options") as Array<{ key: string; disabled: boolean }>;

    expect(options.find((option) => option.key === "cancel-data-task")?.disabled).toBe(false);
  });

  it("provides an accessible tooltip trigger for More", () => {
    const wrapper = mount(AppToolbar);
    expect(wrapper.get('[data-testid="toolbar-more"]').attributes("aria-label")).toBe("更多操作");
  });

  it("wires the icon-based insert-row action and disables it without a table", async () => {
    const wrapper = mount(AppToolbar);
    expect(wrapper.get('[data-testid="toolbar-insert-row"]').attributes("disabled")).toBeDefined();

    const workspace = useWorkspaceStore();
    workspace.selectTable("orders");
    await wrapper.vm.$nextTick();
    const button = wrapper.get('[data-testid="toolbar-insert-row"]');
    expect(button.attributes("aria-label")).toBe("插入新行");
    await button.trigger("click");
    expect(wrapper.emitted("insertRow")).toHaveLength(1);
  });

  it("keeps insert disabled until the selected table mutation revision is ready", () => {
    const workspace = useWorkspaceStore();
    workspace.selectTable("orders");
    const wrapper = mount(AppToolbar, { props: { insertRowDisabled: true } });
    expect(wrapper.get('[data-testid="toolbar-insert-row"]').attributes("disabled")).toBeDefined();
  });

  it("opens the current history scope and exposes deleted records separately", async () => {
    const workspace = useWorkspaceStore();
    workspace.selectTable("orders");
    const wrapper = mount(AppToolbar, { props: { historyScopeLabel: "记录 42 · status" } });

    await wrapper.get('[data-testid="toolbar-history"]').trigger("click");
    expect(wrapper.emitted("openHistory")).toHaveLength(1);

    const dropdown = wrapper.findAllComponents(NDropdown).find((candidate) =>
      (candidate.props("options") as Array<{ key: string }>).some((option) => option.key === "archived"),
    );
    expect(dropdown).toBeTruthy();
    const select = dropdown!.props("onSelect") as (key: string) => void;
    select("archived");
    expect(wrapper.emitted("openArchivedHistory")).toHaveLength(1);
  });

  it("disables only the current-scope history action for a multi-cell selection", () => {
    const workspace = useWorkspaceStore();
    workspace.selectTable("orders");
    const wrapper = mount(AppToolbar, { props: { historyDisabled: true } });
    expect(wrapper.get('[data-testid="toolbar-history"]').attributes("disabled")).toBeDefined();
    expect(wrapper.get('[data-testid="toolbar-history-menu"]').attributes("disabled")).toBeUndefined();
  });

  it("renders host-controlled plugin placement actions and emits only their closed key", async () => {
    const workspace = useWorkspaceStore();
    workspace.selectTable("orders");
    const wrapper = mount(AppToolbar, { props: { pluginActions: [{
      key: "com.example.reader/read",
      label: "读取概览",
      risk: "read",
      disabled: false,
    }] } });

    await wrapper.get('[data-testid="plugin-toolbar-com.example.reader/read"]').trigger("click");

    expect(wrapper.emitted("pluginAction")?.[0]).toEqual(["com.example.reader/read"]);
  });

  it("opens record documents only with a current table and an explicit true from the host", async () => {
    const workspace = useWorkspaceStore();
    workspace.selectTable("orders");
    const wrapper = mount(AppToolbar);
    const entry = () => wrapper.get('[data-testid="toolbar-record-documents"]');
    expect(entry().attributes("disabled")).toBeDefined();

    await wrapper.setProps({ recordDocumentsEnabled: true });
    expect(entry().attributes("disabled")).toBeUndefined();
    expect(entry().attributes("aria-label")).toBe("关联文档");
    expect(entry().attributes("aria-describedby")).toBeUndefined();
    expect(entry().text()).toBe("关联文档");

    await entry().trigger("click");
    expect(wrapper.emitted("openRecordDocuments")).toEqual([[]]);
    expect(wrapper.emitted("openContent")).toBeUndefined();

    const content = wrapper.get('[data-testid="toolbar-content-record"]');
    expect(content.attributes("aria-label")).toBe("打开内容记录");
    await content.trigger("click");
    expect(wrapper.emitted("openContent")).toEqual([[]]);
    expect(wrapper.emitted("openRecordDocuments")).toHaveLength(1);

    await wrapper.setProps({ recordDocumentsEnabled: false });
    expect(entry().attributes("disabled")).toBeDefined();
    await entry().trigger("click");
    expect(wrapper.emitted("openRecordDocuments")).toHaveLength(1);
  });

  it("keeps a hover hint on the outer wrapper while record documents stay disabled", async () => {
    vi.useFakeTimers();
    const wrapper = mount(AppToolbar, { attachTo: document.body, props: { recordDocumentsEnabled: true } });
    try {
      const entry = wrapper.get('[data-testid="toolbar-record-documents"]');
      expect(entry.attributes("disabled")).toBeDefined();
      expect(entry.attributes("aria-label")).toBe("关联文档");
      expect(entry.attributes("aria-describedby")).toBe("toolbar-record-documents-hint");
      expect(wrapper.get("#toolbar-record-documents-hint").text()).toBe(t("recordLinks.selectOne"));

      entry.element.parentElement!.dispatchEvent(new MouseEvent("mouseenter"));
      vi.advanceTimersByTime(500);
      await wrapper.vm.$nextTick();
      expect(document.querySelector<HTMLElement>(".n-tooltip")?.textContent?.trim()).toBe(t("recordLinks.selectOne"));

      expect(wrapper.get('[data-testid="toolbar-content-record"]').attributes("disabled")).toBeDefined();
      expect(wrapper.emitted("openRecordDocuments")).toBeUndefined();
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });
});
