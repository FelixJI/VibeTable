import { beforeEach, describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import ImportManagementView from "./ImportManagementView.vue";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import type { ImportHistoryEntry, SourceImportEntry } from "@/contracts/importManagement";

function entry(overrides: Partial<ImportHistoryEntry> = {}): ImportHistoryEntry {
  return {
    taskId: "task-1",
    collection: "orders",
    sourceType: "csv",
    sourceName: "orders.csv",
    state: "succeeded",
    commitState: "committed",
    createdCount: 3,
    updatedCount: 1,
    startedAt: "2026-10-01T08:00:00Z",
    finishedAt: "2026-10-01T08:00:05Z",
    sessionEpoch: 1,
    errorCode: null,
    ...overrides,
  };
}

function sourceMigration(overrides: Partial<SourceImportEntry> = {}): SourceImportEntry {
  return {
    jobId: "job-1",
    provider: "feishu",
    containerId: "space-1",
    sourceName: "云端空间",
    state: "succeeded",
    stage: "settled",
    created: 403,
    total: 403,
    notSubmitted: 0,
    unknownRecords: 0,
    unknownBatch: null,
    targets: [{ sourceTableId: "src_orders", tableId: "tbl_orders", name: "Orders", collection: "t_orders9f2a" }],
    batches: [{
      jobId: "job-1", batchId: "b-records", stage: "records", tableId: "tbl_orders",
      created: 403, relationWrites: 0, attachmentWrites: 0,
    }],
    diagnostics: [],
    startedAt: "2026-10-01T08:00:00Z",
    finishedAt: "2026-10-01T08:06:00Z",
    sessionEpoch: 1,
    readWindow: null,
    snapshotFieldCount: 0,
    skippedFieldCount: 0,
    notices: [],
    ...overrides,
  };
}

function mountView(props: Partial<InstanceType<typeof ImportManagementView>["$props"]> = {}) {
  return mount(ImportManagementView, {
    props: {
      loading: false,
      error: null,
      loaded: true,
      items: [],
      activeTaskId: null,
      taskCancellable: false,
      cancellingTaskId: null,
      pendingSourceName: null,
      canStart: true,
      ...props,
    },
  });
}

describe("ImportManagementView", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    useWorkspaceStore().setOpened(
      [{ collection: "orders" }, { collection: "invoices" }],
      { orders: "订单", invoices: "发票" },
    );
  });

  it("keeps local picker and .base wizard intents distinct", async () => {
    const wrapper = mountView({ canStartBaseImport: true });
    await wrapper.get('[data-testid="import-source-csv"]').trigger("click");
    await wrapper.get('[data-testid="import-source-xlsx"]').trigger("click");
    expect(wrapper.emitted("newImport")).toHaveLength(2);
    await wrapper.get('[data-testid="import-source-feishuBase"]').trigger("click");
    expect(wrapper.emitted("newBaseImport")).toEqual([["feishuBase"]]);
    expect(wrapper.emitted("newImport")).toHaveLength(2);
    // The retired online cloud cards are gone from the catalog.
    expect(wrapper.find('[data-testid="import-source-feishu"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="import-source-wps"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="import-source-feishuBase"]').text()).toContain(".base");
  });

  it("allows create-only .base import without an existing target table", async () => {
    const wrapper = mountView({ canStart: false, canStartBaseImport: true });
    expect((wrapper.get('[data-testid="import-source-csv"]').element as HTMLButtonElement).disabled).toBe(true);
    await wrapper.get('[data-testid="import-source-feishuBase"]').trigger("click");
    expect(wrapper.emitted("newBaseImport")).toEqual([["feishuBase"]]);
    await wrapper.setProps({ canStartBaseImport: false });
    expect((wrapper.get('[data-testid="import-source-feishuBase"]').element as HTMLButtonElement).disabled).toBe(true);
    expect(wrapper.emitted("newBaseImport")).toHaveLength(1);
  });
  it("disables starting a new import while a data task is busy", () => {
    const wrapper = mountView({ canStart: false });
    expect((wrapper.get('[data-testid="import-source-csv"]').element as HTMLButtonElement).disabled).toBe(true);
  });

  it("offers a distinct create action for an empty or populated workspace", async () => {
    const wrapper = mountView({ pendingSourceName: "contracts.csv", canCreateTable: true });
    expect(wrapper.findAll('[data-testid="import-target-option"]')).toHaveLength(2);
    await wrapper.get('[data-testid="import-target-new"]').trigger("click");
    expect(wrapper.emitted("createTable")).toHaveLength(1);
    expect(wrapper.emitted("chooseTarget")).toBeUndefined();
    useWorkspaceStore().setOpened([], {});
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="import-target-option"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="import-target-new"]').text()).toContain("新建数据表");
    expect(wrapper.get('[data-testid="import-target"]').text()).toContain("文本");
  });

  it("shows the target picker for a granted source and emits the chosen target", async () => {
    const wrapper = mountView({ pendingSourceName: "orders.xlsx" });

    expect(wrapper.get('[data-testid="import-target"]').text()).toContain("orders.xlsx");
    const options = wrapper.findAll('[data-testid="import-target-option"]');
    expect(options).toHaveLength(2);
    expect(options[0]!.attributes("data-collection")).toBe("orders");

    await options[1]!.trigger("click");
    expect(wrapper.emitted("chooseTarget")).toEqual([["invoices"]]);

    await wrapper.get('[data-testid="import-cancel-source"]').trigger("click");
    expect(wrapper.emitted("cancelSource")).toHaveLength(1);
  });

  it("renders an empty state before any history exists", () => {
    const wrapper = mountView({ loaded: false, items: [] });
    expect(wrapper.get('[data-testid="import-management"]').text()).toContain("还没有导入记录");
    expect(wrapper.find('[data-testid="source-import-history"]').exists()).toBe(false);
  });

  it("focuses on the target once the first file has been chosen", () => {
    const wrapper = mountView({ pendingSourceName: "合同台账 2026.csv", items: [], canCreateTable: true });
    expect(wrapper.get('[data-testid="import-target"]').text()).toContain("合同台账 2026.csv");
    expect(wrapper.text()).not.toContain("还没有导入记录");
  });

  it("shows a load error instead of pretending the history is empty", () => {
    const wrapper = mountView({ loaded: false, error: "rpc unavailable" });
    expect(wrapper.get('[data-testid="import-history-error"]').text()).toContain("rpc unavailable");
    expect(wrapper.text()).not.toContain("还没有导入记录");
  });

  it("never renders unknown commit counts as zero and explains the outcome", async () => {
    const wrapper = mountView({
      items: [
        entry({ taskId: "unknown-1", state: "interrupted", commitState: "unknown", createdCount: null, updatedCount: null }),
        entry({ taskId: "known-1", createdCount: 5, updatedCount: 2 }),
      ],
    });

    const rows = wrapper.findAll('[data-testid="import-history-row"]');
    expect(rows).toHaveLength(2);
    const unknownRow = rows[0]!;
    expect(unknownRow.attributes("data-commit-state")).toBe("unknown");
    expect(unknownRow.text()).toContain("结果待核实");

    await wrapper.get('[data-testid="import-history-detail-unknown-1"]').trigger("click");
    expect(unknownRow.text()).toContain("Worker");
    expect(unknownRow.text()).toContain("已中断");
    // Unknown counts are never displayed as numbers.
    expect(wrapper.find('[data-testid="import-entry-unknown"]').exists()).toBe(true);
    expect(unknownRow.find("[data-testid='import-entry-counts']").exists()).toBe(false);

    await wrapper.get('[data-testid="import-history-detail-known-1"]').trigger("click");
    expect(wrapper.get('[data-testid="import-entry-counts"]').text()).toContain("新增 5 行");
    expect(wrapper.get('[data-testid="import-entry-counts"]').text()).toContain("更新 2 行");
  });

  it("offers cancellation only for current-session queued/running entries", async () => {
    const wrapper = mountView({
      items: [
        entry({ taskId: "running-1", state: "running" }),
        entry({ taskId: "done-1", state: "succeeded" }),
        entry({ taskId: "stopped-1", state: "interrupted", commitState: "unknown" }),
      ],
    });

    const runningRow = wrapper.get('[data-task-id="running-1"]');
    expect(runningRow.find('[data-testid="import-history-cancel"]').exists()).toBe(true);
    expect(wrapper.get('[data-task-id="done-1"]').find('[data-testid="import-history-cancel"]').exists()).toBe(false);
    expect(wrapper.get('[data-task-id="stopped-1"]').find('[data-testid="import-history-cancel"]').exists()).toBe(false);

    await runningRow.get('[data-testid="import-history-cancel"]').trigger("click");
    expect(wrapper.emitted("cancelTask")).toEqual([["running-1"]]);
  });

  it("emits the target jump intent with the physical collection", async () => {
    const wrapper = mountView({ items: [entry()] });

    await wrapper.get('[data-testid="import-history-target-task-1"]').trigger("click");
    expect(wrapper.emitted("openTarget")).toEqual([["orders"]]);
  });

  it("emits refresh and renders the running local task with cancel", async () => {
    const wrapper = mountView({ activeTaskId: "local-1", taskCancellable: true });

    const card = wrapper.get('[data-testid="import-active-task"]');
    expect(card.text()).toContain("local-1");
    await card.get('[data-testid="import-cancel-active-task"]').trigger("click");
    expect(wrapper.emitted("cancelTask")).toEqual([["local-1"]]);

    await wrapper.get('[data-testid="import-history-refresh"]').trigger("click");
    expect(wrapper.emitted("refresh")).toHaveLength(1);
  });

  it("renders source migrations on the management page and re-emits their intents", async () => {
    const wrapper = mountView({
      sourceEntries: [
        sourceMigration({ jobId: "job-done" }),
        sourceMigration({
          jobId: "job-live", state: "running", stage: "records",
          created: 100, notSubmitted: 303, finishedAt: null,
        }),
      ],
    });

    const section = wrapper.get('[data-testid="source-import-history"]');
    const rows = wrapper.findAll('[data-testid="source-import-row"]');
    expect(rows).toHaveLength(2);

    // Source target navigation uses the logical tableId from the Go receipt;
    // the physical collection remains metadata for the committed target.
    await wrapper.get('[data-testid="source-import-detail-job-done"]').trigger("click");
    await wrapper.get('[data-table-id="tbl_orders"]').trigger("click");
    expect(wrapper.emitted("openSourceTarget")).toEqual([["tbl_orders"]]);

    // Source job cancellation reuses the existing controlled cancel intent.
    await wrapper.get('[data-job-id="job-live"]').get('[data-testid="source-import-cancel"]').trigger("click");
    expect(wrapper.emitted("cancelTask")).toEqual([["job-live"]]);

    // Local file history and migration history stay separate sections.
    expect(wrapper.find('[data-testid="import-history-list"]').exists()).toBe(false);
    expect(section.text()).toContain("迁移历史");
  });
});
