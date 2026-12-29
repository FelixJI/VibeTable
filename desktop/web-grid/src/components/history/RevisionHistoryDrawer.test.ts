import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { NDatePicker, NDrawer, NSelect } from "naive-ui";
import RevisionHistoryDrawer from "./RevisionHistoryDrawer.vue";
import { useRevisionHistoryStore } from "@/stores/revisionHistoryStore";
import { parseWorkspaceV2Reply } from "@/contracts/workspaceV2Bridge";
import type { HistoryPage, RestorePreview } from "@/contracts";

const mounted: VueWrapper[] = [];

function mountDrawer() {
  const wrapper = mount(RevisionHistoryDrawer, {
    props: { fieldOptions: [{ label: "状态", value: "status" }] },
    attachTo: document.body,
    global: { stubs: { teleport: true } },
  });
  mounted.push(wrapper);
  return wrapper;
}

const page: HistoryPage = {
  collection: "orders",
  scope: "table",
  changeSets: [{
    rootRevisionId: "r2",
    changeSetId: "change-1",
    activityId: "activity-1",
    revisionIds: ["r2", "r3"],
    affectedRecords: 2,
    action: "update",
    timestamp: "2026-07-22T08:00:00Z",
    actor: { userId: "u1", displayName: "林舟" },
    scalarChanges: [],
    relationChanges: [],
    recordChanges: [{
      revisionId: "r2",
      itemId: "42",
      recordLabel: "客户 A",
      action: "update",
      scalarChanges: [{ field: "status", before: "new", after: "done" }],
      relationChanges: [],
    }, {
      revisionId: "r3",
      itemId: "43",
      recordLabel: "客户 B",
      action: "update",
      scalarChanges: [{ field: "owner", before: "A", after: "B" }],
      relationChanges: [],
    }],
  }],
  total: 2,
  hasMore: true,
  capabilityHash: "cap",
  schemaRevision: "schema",
};

describe("RevisionHistoryDrawer", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    setActivePinia(createPinia());
  });
  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
  });

  it("combines audit filters, resets pagination and clears the whole selection", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "table" });
    store.receivePage(page);
    const wrapper = mountDrawer();
    await flushPromises();
    const select = (id: string) => wrapper.findAllComponents(NSelect).find(item => item.attributes("data-testid") === id)!;
    select("history-action-filter").vm.$emit("update:value", ["update"]);
    select("history-field-filter").vm.$emit("update:value", "status");
    const range = [Date.UTC(2026, 5, 1), Date.UTC(2026, 5, 7)];
    wrapper.getComponent(NDatePicker).vm.$emit("update:value", range);
    await wrapper.get('[data-testid="history-actor-filter"] input').setValue("user-2");
    const record = wrapper.get('[data-testid="history-record-filter"] input');
    await record.setValue("row-3");
    await record.trigger("keyup.enter");
    expect(store.query).toMatchObject({
      actions: ["update"], field: "status", dateFrom: "2026-06-01T00:00:00.000Z",
      dateTo: "2026-06-07T00:00:00.000Z", actorId: "user-2", recordId: "row-3",
    });
    expect(wrapper.emitted("reload")).toHaveLength(4);
    const clear = wrapper.findAll("button").find(item => item.attributes("aria-label")?.includes("清除"))!;
    await clear.trigger("click");
    expect(store.isFiltered).toBe(false);
    expect(wrapper.emitted("reload")).toHaveLength(5);
  });

  it("renders a dense Activity group with per-record adjacent diffs", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "table" });
    store.receivePage(page);
    const wrapper = mountDrawer();
    await flushPromises();

    expect(wrapper.get('[data-testid="history-scope-label"]').text()).toContain("整表审计");
    expect(wrapper.text()).toContain("2 条记录");
    expect(wrapper.text()).toContain("林舟");
    expect(wrapper.text()).toContain("客户 A");
    expect(wrapper.text()).toContain("new");
    expect(wrapper.text()).toContain("done");
  });

  it("summarizes changed fields by their current names and conceals missing field identifiers", async () => {
    const change = page.changeSets[0]!;
    const record = change.recordChanges![0]!;
    const store = useRevisionHistoryStore();
    store.open({ scope: "table" });
    store.receivePage({ ...page, changeSets: [{ ...change, recordChanges: [{
      ...record, scalarChanges: [...record.scalarChanges, { field: "f_retired123", before: "A", after: "B" }],
    }] }] });
    const wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.get(".changed-fields").text()).toBe("状态、历史字段（名称不可用）");
    expect(wrapper.text()).not.toContain("f_retired123");
  });

  it("uses a responsive compact drawer width and keeps activity metadata together", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "table" });
    store.receivePage(page);
    const wrapper = mountDrawer();
    await flushPromises();

    expect(wrapper.getComponent(NDrawer).props("width"))
      .toBe("min(calc(100vw - 24px), clamp(360px, 34vw, 420px))");
    const meta = wrapper.get('[data-testid="history-entry-meta-r2"]');
    expect(meta.text()).toContain("林舟");
    expect(meta.text()).toContain("2 条记录");
  });

  it("keeps keyboard focus in the masked history drawer until Escape requests close", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "table" });
    store.receivePage(page);
    const wrapper = mount(RevisionHistoryDrawer, {
      props: { fieldOptions: [] },
      attachTo: document.body,
      global: { stubs: { transition: false, teleport: true } },
    });
    mounted.push(wrapper);
    await flushPromises();
    expect(wrapper.get(".revision-history-drawer").element.contains(document.activeElement)).toBe(true);
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", code: "Escape", bubbles: true, cancelable: true,
    }));
    await flushPromises();
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("closes when the user clicks outside the table audit drawer", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "table" });
    store.receivePage(page);
    const wrapper = mountDrawer();
    const drawer = wrapper.getComponent(NDrawer);

    expect(drawer.props("showMask")).toBe(true);
    expect(drawer.props("maskClosable")).toBe(true);
    drawer.vm.$emit("update:show", false);
    await wrapper.vm.$nextTick();
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("refreshes visible audit times after the system time zone changes", async () => {
    const previousTimeZone = process.env.TZ;
    process.env.TZ = "Asia/Shanghai";
    try {
      const store = useRevisionHistoryStore();
      store.open({ scope: "table" });
      store.updateQuery({
        dateFrom: "2026-07-22T07:30:00.000Z",
        dateTo: "2026-07-22T08:30:00.000Z",
      });
      store.receivePage(page);
      const wrapper = mountDrawer();
      await flushPromises();

      const meta = wrapper.get('[data-testid="history-entry-meta-r2"]');
      expect(meta.text()).not.toContain("01:00:00");

      process.env.TZ = "America/Los_Angeles";
      window.dispatchEvent(new Event("timezonechange"));
      await wrapper.vm.$nextTick();

      expect(meta.text()).toContain("01:00:00");
      expect(store.query.dateFrom).toBe("2026-07-22T07:30:00.000Z");
      expect(store.query.dateTo).toBe("2026-07-22T08:30:00.000Z");
      expect(wrapper.emitted("reload")).toBeUndefined();
    } finally {
      process.env.TZ = previousTimeZone;
    }
  });

  it("groups narrow-drawer metadata and keeps every filter in the responsive grid", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "table" });
    store.receivePage(page);
    const wrapper = mountDrawer();
    await flushPromises();

    expect(wrapper.findAll(".filter-grid > *").length).toBe(5);
    expect(
      wrapper.get('[data-testid="history-entry-meta-r2"]').findAll(".meta-item"),
    ).toHaveLength(2);
  });

  it("updates the unified server search on Enter and emits reload", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "table" });
    store.receivePage(page);
    const wrapper = mountDrawer();
    const input = wrapper.get('[data-testid="history-search"] input');
    await input.setValue("客户 A");
    await input.trigger("keyup", { key: "Enter" });
    expect(store.query.search).toBe("客户 A");
    expect(wrapper.emitted("reload")).toHaveLength(1);
  });

  it("emits an exact single-record restore target", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "table" });
    store.receivePage(page);
    const wrapper = mountDrawer();
    await wrapper.get('[data-testid="history-preview-r2"]').trigger("click");
    expect(wrapper.emitted("preview")?.[0]).toEqual([{ itemId: "42", revisionId: "r2", field: null }]);
  });

  it("does not disclose an unavailable relation target", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "row", itemId: "42" });
    store.receivePage({
      ...page,
      scope: "row",
      itemId: "42",
      changeSets: [{
        ...page.changeSets[0]!,
        affectedRecords: 1,
        recordChanges: [{
          revisionId: "r2",
          itemId: "42",
          recordLabel: "客户 A",
          action: "update",
          scalarChanges: [],
          relationChanges: [{
            field: "owner",
            kind: "m2o",
            relatedCollection: "users",
            relatedItemId: null,
            displayValue: null,
            beforeItemId: "visible-user",
            afterItemId: "secret-user-id",
            beforeDisplayValue: "原负责人",
            afterDisplayValue: null,
            targetAvailable: false,
          }],
        }],
      }],
      total: 1,
      hasMore: false,
    });
    const wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.text()).toContain("不可用");
    expect(wrapper.text()).not.toContain("secret-user-id");
  });

  it("marks the backend-identified pre-delete revision as the archived default", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "archived" });
    const older = {
      ...page.changeSets[0]!,
      rootRevisionId: "r1",
      activityId: "activity-older",
      timestamp: "2026-07-21T08:00:00Z",
      recordChanges: [{
        ...page.changeSets[0]!.recordChanges![0]!,
        revisionId: "r1",
      }],
    };
    store.receivePage({
      ...page,
      scope: "archived",
      changeSets: [page.changeSets[0]!, older],
      archivedDefaultRevisionIds: { "42": "r1" },
      hasMore: false,
    });
    const wrapper = mountDrawer();
    await flushPromises();

    expect(wrapper.find('[data-testid="history-default-r2"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="history-default-r1"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("删除前版本");
    expect(wrapper.text()).not.toContain("默认 · 删除前版本");
  });

  it("shows empty, unavailable, and retryable error states", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "table" });
    store.receivePage({ ...page, changeSets: [], total: 0, hasMore: false });
    const wrapper = mountDrawer();
    expect(wrapper.find('[data-testid="history-empty"]').exists()).toBe(true);

    store.failLoad("未开启修订", "history_not_allowed");
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="history-unavailable"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("未开启修订");

    store.failLoad("网络异常", "transport_error");
    await wrapper.vm.$nextTick();
    expect(wrapper.find('[data-testid="history-error"]').exists()).toBe(true);
  });

  it("keeps a restore preview blocked when the host reports a missing relationship target", async () => {
    const store = useRevisionHistoryStore();
    const scope = { scope: "cell", itemId: "42", field: "customer" } as const;
    store.open(scope);
    store.beginPreview({ itemId: "42", revisionId: "r1", field: "customer" });
    const reply = parseWorkspaceV2Reply({
      wire: { scope: "workspace", workspaceId: "11111111-1111-4111-8111-111111111111",
        sessionEpoch: 7, operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", sequence: 12 },
      ok: true, method: "history.previewRestore", error: null,
      result: {
        ...scope, collection: "orders", targetRevision: "r1", currentHash: "current",
        schemaRevision: "schema", scalarChanges: [], relationChanges: [{
          field: "customer", kind: "m2o", relatedCollection: "customers", relatedItemId: "b",
          displayValue: null, beforeItemId: "a", afterItemId: "b", beforeDisplayValue: "当前客户",
          afterDisplayValue: "已删除客户", targetAvailable: false,
        }],
        diagnostics: [{ field: "customer", classification: "relation_unsafe", severity: "error",
          code: "target_missing", message: "目标记录已经删除" }],
        token: "preview-token", expiresAt: "2099-01-01T00:00:00Z", canApply: false, restorableFields: [],
      },
    });
    if (!reply.ok || reply.method !== "history.previewRestore") throw new Error("预期得到历史恢复预览");
    store.receivePreview(reply.result);
    const wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.get(".diff-row.relation .before").text()).toBe("当前客户");
    expect(wrapper.get(".diff-row.relation .after").text()).not.toContain("已删除客户");
    expect(wrapper.get(".diagnostics").text()).toContain("目标记录已经删除");
    expect(wrapper.get('[data-testid="restore-confirm"]').attributes("disabled")).toBeDefined();
    expect(wrapper.emitted("apply")).toBeUndefined();
  });

  it.each([
    ["restore_conflict", "数据已在预览后发生变化"],
    ["restore_token_expired", "恢复预览已过期"],
    ["restore_no_fields", "没有可安全写回的字段"],
  ])("keeps apply disabled and shows an actionable reason after %s", async (reason, message) => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "cell", itemId: "42", field: "status" });
    store.beginPreview({ itemId: "42", revisionId: "r1", field: "status" });
    store.failRestore("backend diagnostic", reason);
    const wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.get('[data-testid="restore-error"]').text()).toContain(message);
    expect(wrapper.get('[data-testid="restore-confirm"]').attributes("disabled")).toBeDefined();
  });

  it("shows current-to-target preview and requires explicit confirmation", async () => {
    const store = useRevisionHistoryStore();
    store.open({ scope: "cell", itemId: "42", field: "status" });
    store.beginPreview({ itemId: "42", revisionId: "r1", field: "status" });
    const preview: RestorePreview = {
      collection: "orders",
      itemId: "42",
      scope: "cell",
      field: "status",
      targetRevision: "r1",
      currentHash: "hash",
      schemaRevision: "schema",
      scalarChanges: [{ field: "status", before: "done", after: "new" }],
      relationChanges: [],
      diagnostics: [{
        field: "updated_at",
        classification: "readonly_system",
        severity: "warning",
        code: "system_field",
        message: "系统字段不会写回",
      }],
      canApply: true,
      restorableFields: ["status"],
      token: "token",
      expiresAt: "2026-07-22T09:00:00Z",
    };
    store.receivePreview(preview);
    const wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.get('[data-testid="restore-preview"]').text()).toContain("done");
    expect(wrapper.get('[data-testid="restore-preview"]').text()).toContain("系统字段不能写回");
    await wrapper.get('[data-testid="restore-confirm"]').trigger("click");
    expect(wrapper.emitted("apply")).toHaveLength(1);
  });
});
