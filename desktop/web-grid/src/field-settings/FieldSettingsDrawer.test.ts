import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type DOMWrapper, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import FieldSettingsDrawer from "./FieldSettingsDrawer.vue";
import { useFieldSettingsStore } from "./store";
import { useFieldSettingsService } from "./service";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useTableStore } from "@/stores/tableStore";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import type { HostBridge } from "@/bridge/hostBridge";
import { formatDashboardDate } from "@/dashboard/format";
import { getLocale } from "@/i18n";
import FormulaFieldEditor from "./formula/FormulaFieldEditor.vue";
import LookupFieldEditor from "./lookup/LookupFieldEditor.vue";
import { NDynamicTags, NInput, NInputNumber, NSelect, NSwitch } from "naive-ui";
import type {
  CapabilityV2,
  FieldChangePlanV2,
  FieldDefinitionV2,
  FieldMigrationStatusV2,
  FieldSettingsDescribeResultV2,
  JsonValueV2,
  LogicalTypeV2,
  SchemaSnapshot,
} from "@/contracts";

const mounted: VueWrapper[] = [];
const capabilityFixturePath = resolve(
  import.meta.dirname,
  "../../../../contracts/schema-v2/fixtures/capability.json",
);

function definition(type: LogicalTypeV2 = "number"): FieldDefinitionV2 {
  const field = {
    contract: "vibetable.schema.v2",
    identity: { fieldId: "fld_amount", physicalName: "f_amount", providerFieldId: "pb_amount" },
    displayName: "金额",
    help: "用于测试",
    logicalType: type,
    lifecycle: { state: "active", retiredAt: null },
    value: {
      required: false,
      default: { enabled: false, value: null, source: "recommended", defaultsVersion: 1 },
      presence: { mode: "companion", providerFieldId: "pb_presence", physicalName: "__vt_has_f_amount" },
    },
    constraints: {
      unique: { enabled: false, blankPolicy: "ignoreMissing" },
      range: { min: null, max: null }, length: { min: null, max: null },
      pattern: { enabled: false, value: "" }, domains: { only: ["example.com"], except: ["blocked.example"] },
      selection: { min: 0, max: null },
    },
    storage: { kind: "pocketbase-number", options: { onlyInt: false, maxSize: 2048, convertURLs: true, presentable: false } },
    display: {
      kind: type === "formula" || type === "lookup" || type === "autoDate" ? "readonly" : type,
      preset: "plain", displayScale: 2, scaleMode: "max", trimTrailingZeros: true,
      useGrouping: true, currency: "CNY", percentStorage: "ratio", unit: null,
      precision: "minute", timezone: "UTC", mode: "default", trueLabel: "是", falseLabel: "否",
    },
  } as Record<string, unknown>;
  if (type === "select" || type === "multiSelect") field.select = { options: [{ optionId: "opt_a", label: "选项 A", color: "#0ea5e9", order: 0, state: "active" }] };
  if (type === "relation") field.relation = { targetTableId: "tbl_customers", cardinality: "many", deletePolicy: "cascade", displayFieldId: "fld_name" };
  if (type === "file") field.file = { maxFiles: 3, maxBytesPerFile: 4096, allowedMimeTypes: ["image/png"], thumbs: ["small"] };
  if (type === "json") field.json = { rootType: "object", maxSize: 8192, schema: {} };
  if (type === "autoDate") field.autoDate = { role: "createdAt" };
  if (type === "formula") field.formula = { language: "cel-v1", source: "record.price * 2", resultType: "number" };
  if (type === "lookup") field.lookup = {
    path: [{ relationFieldId: "fld_customer" }], targetFieldId: "fld_name",
  };
  return field as unknown as FieldDefinitionV2;
}

function capability(type: LogicalTypeV2): CapabilityV2 {
  const field = definition(type);
  return {
    ...(JSON.parse(readFileSync(capabilityFixturePath, "utf8")) as CapabilityV2),
    logicalType: type,
    generalSettings: ["displayName", "required", "default"], advancedSettings: ["unique"], dangerSettings: ["retire", "purge"],
    recommended: {
      defaultsVersion: 1, value: field.value, constraints: field.constraints, storage: field.storage,
      display: field.display, ...(field.file ? { file: field.file } : {}), ...(field.json ? { json: field.json } : {}),
    },
    supportsRequired: true, supportsDefault: true, supportsUnique: true, needsPresence: false,
    displayPresets: ["plain", "currency"], conversionTargets: ["text", "number", "select"],
    conversionRules: ["strict"], compileStrategy: "native", userCreatable: true,
  };
}

function described(type: LogicalTypeV2 = "number", caps: readonly CapabilityV2[] = [capability(type)]): FieldSettingsDescribeResultV2 {
  const field = definition(type);
  return {
    contract: "vibetable.schema.v2", tableId: "tbl_orders", fieldId: field.identity.fieldId,
    schemaRevision: "schema_7", dataRevision: 12, definition: field,
    capabilities: caps, recommendedDefaultsVersion: 1,
  };
}

function plan(): FieldChangePlanV2 {
  const before = definition();
  return {
    contract: "vibetable.schema.v2", planId: "plan_1", planHash: "hash_1", expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    intent: {
      action: "purge", tableId: "tbl_orders", fieldId: before.identity.fieldId,
      expectedSchemaRevision: "schema_7", expectedDataRevision: 12, draft: null,
      actor: { id: "user_1", kind: "user" }, conversionRule: "", confirmation: "PURGE", backupReceipt: "vbr1_receipt",
    },
    before, after: null, classes: ["danger", "migration"], expectedSchemaRevision: "schema_7", expectedDataRevision: 12,
    impact: { records: 12, missing: 2, ambiguous: 1, failures: [], dependencies: [{ kind: "lookup", id: "lk_1", name: "客户名称" }] },
    steps: [{ kind: "archive", details: {} }], warnings: [{ code: "backup.required", path: "", message: "需要备份", details: {} }], errors: [],
    confirmations: ["PURGE", "DEPENDENCIES"], createsMigration: true, canApply: true,
  };
}

function migration(): FieldMigrationStatusV2 {
  return {
    contract: "vibetable.schema.v2", jobId: "job_1", planId: "plan_1", phase: "copying",
    processed: 4, total: 8, canCancel: true, error: null, updatedAt: "2026-07-28T12:00:00Z",
  };
}

function lookupSchemaSnapshot(
  collection: string,
  columns: ReadonlyArray<Record<string, unknown>>,
): SchemaSnapshot {
  return {
    collection,
    primaryKey: "id",
    columns: columns.map(column => ({
      editable: true, nullable: true, ...column,
    })),
    normalizedRelations: [], schemaRevision: "schema_7", permissionRevision: "schema_7",
    capabilityHash: "cap", lookupRevision: "lk_1",
  } as unknown as SchemaSnapshot;
}

function mountDrawer(): VueWrapper {
  const wrapper = mount(FieldSettingsDrawer, {
    attachTo: document.body,
    // 保留 Naive UI 的真实控件，仅替换 Teleport，避免把抽屉内容移出测试树。
    global: { stubs: { teleport: true } },
  });
  mounted.push(wrapper);
  return wrapper;
}

function buttonWithText(wrapper: VueWrapper, text: string): DOMWrapper<Element> {
  const candidate = wrapper.findAll("button").find(item => item.text().includes(text));
  if (!candidate) throw new Error(`找不到按钮：${text}`);
  return candidate;
}

async function openTab(wrapper: VueWrapper, text: string): Promise<void> {
  const names: Record<string, string> = { "高级": "advanced", "回收站": "recycle" };
  const candidate = wrapper.find(`[data-name="${names[text] ?? text}"]`);
  if (!candidate.exists()) throw new Error(`找不到标签：${text}`);
  await candidate.trigger("click");
  await flushPromises();
}

describe("FieldSettingsDrawer", () => {
  it("将受保护附件的数量、字节与格式限制一并保留到预览草稿", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("file"));
    const wrapper = mountDrawer();
    await openTab(wrapper, "高级");
    const section = wrapper.findAll(".settings-section").find(item => item.text().includes("附件限制"))!;
    const labels = section.findAll("label");
    labels.find(item => item.text().includes("最多文件数"))!.getComponent(NInputNumber).vm.$emit("update:value", 2);
    labels.find(item => item.text().includes("单文件最大字节"))!.getComponent(NInputNumber).vm.$emit("update:value", 2048);
    labels.find(item => item.text().includes("允许的文件类型"))!.getComponent(NSelect).vm.$emit("update:value", ["image/jpeg"]);
    labels.find(item => item.text().includes("缩略图规格"))!.getComponent(NDynamicTags).vm.$emit("update:value", ["160x160"]);
    expect(section.findComponent(NSwitch).exists()).toBe(false);
    await flushPromises();
    expect(store.draft?.file).toEqual({
      maxFiles: 2, maxBytesPerFile: 2048, allowedMimeTypes: ["image/jpeg"], thumbs: ["160x160"],
    });
    expect(store.result?.definition?.file?.maxFiles).toBe(3);
  });

  it("金额字段的数值边界、精度和显示单位一起进入变更预览", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number"));
    const wrapper = mountDrawer();
    await openTab(wrapper, "高级");
    const label = (text: string) => wrapper.findAll("label").find(
      item => item.text().startsWith(text),
    )!;
    label("最小值").getComponent(NInputNumber).vm.$emit("update:value", 0);
    label("最大值").getComponent(NInputNumber).vm.$emit("update:value", 1000);
    label("单位").getComponent(NInput).vm.$emit("update:value", "万元");
    wrapper.findAll(".switch-row").find(item => item.text().includes("去除末尾零"))!
      .getComponent(NSwitch).vm.$emit("update:value", false);
    await flushPromises();
    expect(store.draft).toMatchObject({
      constraints: { range: { min: 0, max: 1000 } },
      display: { unit: "万元", trimTrailingZeros: false },
    });
    expect(store.canPlan).toBe(true);
  });

  it("为文本编号配置唯一、长度和正则并保留原定义", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("text"));
    const wrapper = mountDrawer();
    await openTab(wrapper, "高级");
    const section = wrapper.findAll(".settings-section").find(item => item.text().includes("正则表达式"))!;
    section.getComponent(NSwitch).vm.$emit("update:value", true);
    const label = (text: string) => section.findAll("label").find(item => item.text().startsWith(text))!;
    label("最短长度").getComponent(NInputNumber).vm.$emit("update:value", 4);
    label("最长长度").getComponent(NInputNumber).vm.$emit("update:value", 12);
    label("正则表达式").getComponent(NInput).vm.$emit("update:value", "^[A-Z][0-9]+$");
    await flushPromises();
    expect(store.draft?.constraints).toMatchObject({
      unique: { enabled: true }, length: { min: 4, max: 12 },
      pattern: { enabled: true, value: "^[A-Z][0-9]+$" },
    });
    expect(store.result?.definition?.constraints.pattern.enabled).toBe(false);
  });

  it("坐标默认值分别保存经纬度，并保留高级显示精度", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("geoPoint"));
    const wrapper = mountDrawer();
    await flushPromises();
    await wrapper.get('[data-testid="field-default-enabled"]').trigger("click");
    const pointInput = (placeholder: string) => wrapper.findAllComponents(NInputNumber)
      .find(item => item.props("placeholder") === placeholder)!;
    pointInput("纬度").vm.$emit("update:value", 31.23);
    pointInput("经度").vm.$emit("update:value", 121.47);
    await openTab(wrapper, "高级");
    wrapper.findAll("label").find(item => item.text().includes("坐标显示小数位"))!
      .getComponent(NInputNumber).vm.$emit("update:value", 4);
    await flushPromises();
    expect(store.draft?.value.default).toMatchObject({ enabled: true, value: { lat: 31.23, lon: 121.47 } });
    expect(store.draft?.display.displayScale).toBe(4);
  });

  it("日期默认值从动态的今天切换回固定日期", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("date"));
    const wrapper = mountDrawer();
    await wrapper.get('[data-testid="field-default-enabled"]').trigger("click");
    await flushPromises();
    const editor = wrapper.get(".default-editor");
    editor.getComponent(NSelect).vm.$emit("update:value", "today");
    await flushPromises();
    expect(store.draft?.value.default.value).toEqual({ kind: "today" });
    expect(editor.find('input[type="date"]').exists()).toBe(false);
    editor.getComponent(NSelect).vm.$emit("update:value", "fixed");
    await flushPromises();
    await editor.get('input[type="date"]').setValue("2026-12-01");
    expect(store.draft?.value.default.value).toBe("2026-12-01");
  });

  it("更正非法 JSON Schema 后恢复预览，并保留此前的合法草稿", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("json"));
    const wrapper = mountDrawer();
    await openTab(wrapper, "高级");
    const label = wrapper.findAll("label").find(item => item.text().includes("JSON Schema"))!;
    const input = label.get("textarea");
    const original = store.draft?.json?.schema;
    await input.setValue("[]");
    expect(wrapper.text()).toContain("JSON Schema 必须是对象");
    expect(store.draft?.json?.schema).toEqual(original);
    const schema = { type: "object", properties: { city: { type: "string" } } };
    await input.setValue(JSON.stringify(schema));
    expect(wrapper.text()).not.toContain("JSON Schema 必须是对象");
    expect(store.draft?.json?.schema).toEqual(schema);
    expect(store.dirty).toBe(true);
  });

  it("allows editing prefix/width on an existing auto number while start stays fixed", async () => {
    const store = useFieldSettingsStore();
    const result = described("number");
    const current = definition("number");
    const numberField: FieldDefinitionV2 = {
      ...current, logicalType: "autoNumber", autoNumber: { prefix: "HT-", start: 1, width: 6 },
      display: { ...current.display, kind: "readonly" },
      storage: { ...current.storage, kind: "pocketbase-text" },
      value: { ...current.value, presence: { mode: "native" } },
    };
    store.beginOpen();
    store.load({ ...result, definition: numberField, capabilities: [capability("autoNumber")] });
    const wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.find('[data-testid="common-display-preview"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="auto-number-settings"]').text()).toContain("只读");
    // 只有起始值（序列）固定；前缀/宽度可改，通过迁移计划重格式化既有编号。
    expect(wrapper.get('[data-testid="auto-number-start"] input').attributes("disabled")).toBeDefined();
    expect(wrapper.get('[data-testid="auto-number-prefix"] input').attributes("disabled")).toBeUndefined();
    expect(wrapper.get('[data-testid="auto-number-width"] input').attributes("disabled")).toBeUndefined();
    // 已有字段修改 prefix/width 后仍可预览（canPlan 保持 true）。
    expect(store.canPlan).toBe(false);
    await wrapper.get('[data-testid="auto-number-prefix"] input').setValue("IN-");
    wrapper.findAllComponents(NInputNumber).find(item => item.attributes("data-testid") === "auto-number-width")!
      .vm.$emit("update:value", 8);
    wrapper.findAllComponents(NSwitch).find(item => item.attributes("data-testid") === "auto-number-date")!
      .vm.$emit("update:value", true);
    wrapper.findAllComponents(NSelect).find(item => item.attributes("data-testid") === "auto-number-token-1")!
      .vm.$emit("update:value", "number");
    await flushPromises();
    expect(store.draft?.autoNumber).toMatchObject({ prefix: "IN-", width: 8, dateFormat: "yyyyMMdd", order: ["prefix", "number", "date"] });
    expect(store.dirty).toBe(true);
    expect(store.canPlan).toBe(true);
    const previousScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
    const planned = plan();
    store.plan = { ...planned, after: numberField,
      intent: { ...planned.intent, action: "update" },
      steps: [{ kind: "autoNumberReformat", details: { order: "id asc", count: 12, atomic: true, conflictCheck: true } }],
    };
    await flushPromises();
    expect(wrapper.get('[data-testid="auto-number-backfill-preview"]').text()).toContain("重格式化 12 条记录");
    expect(wrapper.get('[data-testid="auto-number-sample"]').text()).toContain("IN-");
    for (const records of [0, 3]) {
      store.plan = { ...planned, before: null, after: numberField,
        intent: { ...planned.intent, action: "create" }, impact: { ...planned.impact, records },
        steps: [{ kind: "autoNumberBackfill", details: { order: "id asc", count: records,
          samples: records ? [{ recordId: "record-a", value: "IN-00000001" }] : [] } }],
      };
      await flushPromises();
      const preview = wrapper.get('[data-testid="auto-number-backfill-preview"]').text();
      expect(preview).toContain(`回填 ${records} 条记录`);
      expect(preview.includes("record-a → IN-00000001")).toBe(records > 0);
    }
    if (previousScroll) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", previousScroll);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  beforeEach(() => {
    document.body.innerHTML = "";
    setActivePinia(createPinia());
  });
  afterEach(() => {
    mounted.splice(0).forEach(wrapper => wrapper.unmount());
    document.body.innerHTML = "";
  });

  it.each(["collections", "schema"])("automatically reloads the open Lookup catalog after %s changes", async change => {
    const workspace = useWorkspaceStore();
    workspace.setOpened([{ collection: "tbl_orders" }], { tbl_orders: "订单" });
    const pending: ((value: unknown) => void)[] = [];
    const source = lookupSchemaSnapshot("tbl_orders", [
      { name: "f_amount", fieldId: "fld_amount", title: "金额", kind: "scalar", dataType: "decimal" },
    ]);
    const result = described("lookup");
    const request = vi.fn((method: string) => {
      if (method === "schema.getTable") return new Promise(resolve => { pending.push(resolve); });
      if (method === "schema.describe") return Promise.resolve({
        contract: "vibetable.schema-describe.v1", collection: "tbl_orders", requestGeneration: 0,
        schema: source, capabilities: { lookupMaxDepth: 8 },
      });
      throw new Error(`Unexpected request: ${method}`);
    });
    setHostBridgeForTesting({ request } as unknown as HostBridge);
    const service = useFieldSettingsService();
    const wrapper = mount(FieldSettingsDrawer, {
      attachTo: document.body,
      props: { onLoadLookupCatalog: () => void service.loadLookupCatalog() },
      global: { stubs: { teleport: true } },
    });
    mounted.push(wrapper);
    const store = useFieldSettingsStore();
    const snapshot = {
      contract: "vibetable.schema.v2", tableId: "tbl_orders", displayName: "订单", kind: "base",
      schemaRevision: "schema_7", dataRevision: 0,
      archivePolicy: { mode: "none", fieldId: null, archivedValue: null }, fields: [], capabilities: [],
    };
    const invalidate = () => {
      if (change === "collections") workspace.setCollections([
        { collection: "tbl_orders" }, { collection: "tbl_new" },
      ], { tbl_orders: "新订单", tbl_new: "新表" });
      else useTableStore().revision = {
        databaseSessionId: "session", schemaRevision: "new-schema", dataRevision: 1,
      };
    };
    try {
      store.beginOpen();
      store.load({ ...result, definition: { ...definition("lookup"), lookup: { path: [], targetFieldId: "fld_amount", aggregation: "values" } } });
      await flushPromises();
      expect(pending).toHaveLength(1);
      invalidate();
      await flushPromises();
      expect(pending).toHaveLength(2);
      expect(store.lookupCatalogLoading).toBe(true);
      pending[0]!(snapshot);
      await flushPromises();
      expect(store.lookupCatalogLoading).toBe(true);
      expect(store.lookupSchemas).toEqual([]);
      pending[1]!(snapshot);
      await flushPromises();
      expect(store.lookupCatalogLoading).toBe(false);
      expect(store.lookupCatalogError).toBeNull();
      expect(store.lookupSchemas.map(item => item.collection)).toEqual(["tbl_orders"]);
      expect(request.mock.calls.filter(([method]) => method === "schema.describe")).toHaveLength(1);
      expect(wrapper.find('[data-testid="number-display-scale"] input').exists()).toBe(true);
      wrapper.findAllComponents(NSelect)
        .find(item => item.attributes("data-testid") === "number-display-preset")!
        .vm.$emit("update:value", "currency");
      await flushPromises();
      expect(store.draft?.display.preset).toBe("currency");
      expect(wrapper.find('[data-testid="number-display-scale"] input').exists()).toBe(true);
      expect(store.lookupSchemas.map(item => item.collection)).toEqual(["tbl_orders"]);
      expect(pending).toHaveLength(2);
      if (change === "collections") expect(store.relationTables).toEqual([
        { tableId: "tbl_orders", displayName: "新订单" }, { tableId: "tbl_new", displayName: "新表" },
      ]);
      store.close();
      workspace.setCollections([{ collection: "tbl_orders" }], { tbl_orders: "订单" });
      await flushPromises();
      store.beginOpen();
      store.load(described("number"));
      workspace.setCollections([{ collection: "tbl_orders" }], { tbl_orders: "订单" });
      await flushPromises();
      expect(pending).toHaveLength(2);
    } finally {
      service.dispose();
      setHostBridgeForTesting(null);
    }
  });

  it("展示加载和中文失败状态", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    const wrapper = mountDrawer();
    expect(wrapper.find(".loading-card").exists()).toBe(true);

    const failure = Object.assign(new Error("revision 已过期"), { code: "field.conflict.stale_revision" });
    store.fail(failure);
    await flushPromises();
    expect(wrapper.get('[data-testid="field-settings-error"]').text()).toContain("表结构在预览后已发生变化");
    expect(wrapper.text()).not.toContain("revision 已过期");
  });

  it("允许编辑已有双向关联的另一端并保留不可变目标", async () => {
    const store = useFieldSettingsStore();
    const describedPair = described("relation");
    store.beginOpen();
    store.load({
      ...describedPair, definition: {
        ...describedPair.definition!, relation: {
          ...describedPair.definition!.relation!, deletePolicy: "restrict",
          pairId: "pair_1", reciprocalFieldId: "fld_orders",
        },
      },
    });
    store.loadRelationPair({
      reciprocalDisplayName: "订单", reciprocalCardinality: "many", sourceDisplayFieldId: "fld_number",
    });
    const wrapper = mountDrawer();
    await flushPromises();
    expect(store.dirty).toBe(false);
    await wrapper.get('[data-testid="relation-reciprocal-name"]').find("input").setValue("客户订单");
    const select = (id: string) => wrapper.findAllComponents(NSelect)
      .find(item => item.attributes("data-testid") === id)!;
    expect(select("relation-target-table").props("disabled")).toBe(true);
    select("relation-reciprocal-cardinality").vm.$emit("update:value", "one");
    select("relation-source-display-field").vm.$emit("update:value", "fld_title");
    select("relation-source-cardinality").vm.$emit("update:value", "one");
    select("relation-target-display-field").vm.$emit("update:value", "fld_alias");
    select("relation-delete-policy").vm.$emit("update:value", "setNull");
    await flushPromises();
    expect(store.relationPair).toEqual({
      reciprocalDisplayName: "客户订单", reciprocalCardinality: "one", sourceDisplayFieldId: "fld_title",
    });
    expect(store.draft?.relation).toMatchObject({
      targetTableId: "tbl_customers", pairId: "pair_1", reciprocalFieldId: "fld_orders",
      cardinality: "one", displayFieldId: "fld_alias", deletePolicy: "setNull",
    });
    expect(store.canPlan).toBe(true);
    expect(select("relation-delete-policy").props("options")).toEqual([
      { label: "置空", value: "setNull" }, { label: "阻止删除", value: "restrict" },
    ]);
    await openTab(wrapper, "高级");
    expect(wrapper.text()).not.toContain("目标删除时级联删除本表记录");
  });

  it("展示冻结计划的两端名称、基数、显示字段和共享删除策略", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("relation"));
    for (const [kind, collection, fieldId, title] of [
      ["source", "tbl_orders", "fld_number", "订单编号"],
      ["target", "tbl_customers", "fld_name", "客户名称"],
    ] as const) {
      store.setRelationSchema(kind, {
        collection, primaryKey: "id", primaryDisplayFieldId: fieldId,
        columns: [{ name: `f_${fieldId}`, fieldId, title, kind: "scalar", dataType: "text", editable: true, nullable: false }],
        normalizedRelations: [], schemaRevision: "schema_7", permissionRevision: "schema_7",
        capabilityHash: "cap", lookupRevision: "lookup",
      });
    }
    const before: FieldDefinitionV2 = {
      ...definition("relation"), displayName: "客户",
      relation: { ...definition("relation").relation!, deletePolicy: "setNull", pairId: "pair_1", reciprocalFieldId: "fld_orders" },
    };
    const reciprocalBefore: FieldDefinitionV2 = {
      ...before, displayName: "订单",
      relation: { ...before.relation!, targetTableId: "tbl_orders", displayFieldId: "fld_number" },
    };
    const frozen = plan();
    store.setPlan({
      ...frozen, intent: { ...frozen.intent, action: "update", relationPairPatch: { sourceCardinality: "one" } },
      before, after: { ...before, displayName: "所属客户", relation: { ...before.relation!, cardinality: "one", deletePolicy: "restrict" } },
      confirmations: ["relationPair"],
      relatedChanges: [{
        tableId: "tbl_customers", fieldId: "fld_orders", expectedSchemaRevision: "schema_7",
        before: reciprocalBefore,
        after: { ...reciprocalBefore, displayName: "客户订单", relation: { ...reciprocalBefore.relation!, deletePolicy: "restrict" } },
      }],
    });
    const wrapper = mountDrawer();
    await flushPromises();
    const source = wrapper.get('[data-testid="field-plan-source-change"]').text();
    const reciprocal = wrapper.get('[data-testid="field-plan-reciprocal-change"]').text();
    expect(source).toContain("变更前：客户 · 多条");
    expect(source).toContain("变更后：所属客户 · 单条");
    expect(source).toContain("显示字段：客户名称");
    expect(source).toContain("共享删除策略：阻止删除");
    expect(reciprocal).toContain("变更后：客户订单 · 多条");
    expect(reciprocal).toContain("显示字段：订单编号");
    expect(source + reciprocal).not.toMatch(/fld_|tbl_|pair_1/);
    expect(wrapper.text()).toContain("同时应用预览中的两端关联设置与共享删除策略");
    expect(wrapper.text()).not.toContain("同时停用或删除");
  });

  it("通过真实控件更新字段名、默认值，并按能力切换类型", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number", [capability("number"), capability("text")]));
    const wrapper = mountDrawer();

    await wrapper.get('[data-testid="field-display-name"]').find("input").setValue("应收金额");
    await wrapper.get('[data-testid="field-default-enabled"]').trigger("click");
    await wrapper.get('[data-testid="field-default-number"]').find("input").setValue("0");
    expect(store.draft?.displayName).toBe("应收金额");
    expect(store.draft?.value.default).toMatchObject({ enabled: true, value: 0, source: "user" });

    store.changeType("text");
    expect(store.draft?.logicalType).toBe("text");
    expect(store.action).toBe("convert");
    expect(store.conversionRule).toBe("");
  });

  it.each([
    "text", "editor", "number", "bool", "date", "dateTime", "time", "autoDate", "email", "url",
    "select", "multiSelect", "relation", "file", "geoPoint", "json", "formula", "lookup",
  ] as const)("挂载 %s 的专属设置分支", async (type) => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described(type));
    if (type !== "formula" && type !== "lookup") {
      const defaultValues: Partial<Record<LogicalTypeV2, JsonValueV2>> = {
        bool: false,
        number: 0,
        select: "opt_a",
        date: "2026-08-12",
        dateTime: "2026-08-12T12:00:00Z",
        time: "12:00:00",
        geoPoint: { lat: 31.23, lon: 121.47 },
        json: { enabled: true },
      };
      store.patchDraft({
        value: {
          ...store.draft!.value,
          default: {
            ...store.draft!.value.default,
            enabled: true,
            value: defaultValues[type] ?? "示例值",
          },
        },
      });
    }
    const wrapper = mountDrawer();
    await flushPromises();

    expect(wrapper.find(".identity-card").exists()).toBe(true);
    expect(wrapper.findAll(".settings-section").length).toBeGreaterThan(0);

    if (type === "select" || type === "multiSelect") {
      expect(wrapper.find(".option-row input:not([type='color'])").attributes("value")).toBe("选项 A");
    }
    if (type === "relation") expect(wrapper.html()).toContain("tbl_customers");
    if (type === "autoDate") {
      // 已有字段：角色固定，呈现中文标签而非内部 token。
      expect((wrapper.get('[data-testid="auto-date-role"]').find("input").element as HTMLInputElement).value)
        .toBe("创建时间");
    }
    if (type === "formula") {
      expect(wrapper.get('[data-testid="formula-editor-entry"]').text())
        .toContain("公式工作台");
      expect(wrapper.find('[data-testid="formula-source"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="field-default-enabled"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("恢复当前类型推荐值");
      wrapper.findComponent(FormulaFieldEditor).vm.$emit("commit", {
        language: "cel-v1",
        source: "record.price * 3",
        resultType: "number",
      });
      await wrapper.vm.$nextTick();
      expect(store.draft?.formula?.source).toBe("record.price * 3");
    }
    if (type === "lookup") {
      expect(wrapper.get('[data-testid="lookup-editor-entry"]').text())
        .toContain("查找引用编辑器");
      expect(wrapper.find('[data-testid="lookup-relation-step-0"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="field-default-enabled"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("恢复当前类型推荐值");
      wrapper.findComponent(LookupFieldEditor).vm.$emit("commit", {
        path: [{ relationFieldId: "fld_account" }],
        targetFieldId: "fld_balance",
      });
      await wrapper.vm.$nextTick();
      expect(store.draft?.lookup).toMatchObject({
        path: [{ relationFieldId: "fld_account" }],
        targetFieldId: "fld_balance",
      });
    }

    await openTab(wrapper, "高级");
    expect(wrapper.text()).toContain("数据源字段标识（只读）");
  });

  it("编辑选择项后关闭需确认丢弃，非脏状态直接关闭", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("select"));
    const wrapper = mountDrawer();

    await buttonWithText(wrapper, "添加").trigger("click");
    expect(store.draft?.select?.options).toHaveLength(2);
    await wrapper.get('button[aria-label="停用选项"]').trigger("click");
    expect(store.draft?.select?.options[0]?.state).toBe("retired");
    await wrapper.get('[data-testid="field-plan-button"]').trigger("click");
    await buttonWithText(wrapper, "关闭").trigger("click");
    expect(wrapper.emitted("plan")).toHaveLength(1);
    // 脏状态：先弹出确认对话框，不直接关闭，也不用原生 confirm。
    expect(wrapper.emitted("close")).toBeUndefined();
    const confirmCard = wrapper.get('[data-testid="field-close-confirm"]');
    expect(confirmCard.text()).toContain("未保存");
    await wrapper.get('[data-testid="field-close-confirm-keep"]').trigger("click");
    expect(wrapper.find('[data-testid="field-close-confirm"]').exists()).toBe(false);
    expect(wrapper.emitted("close")).toBeUndefined();
    await buttonWithText(wrapper, "关闭").trigger("click");
    await wrapper.get('[data-testid="field-close-confirm-discard"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);

    // 非脏状态：关闭直接生效，无确认对话框。
    store.beginOpen();
    store.load(described("select"));
    await flushPromises();
    await wrapper.get('[data-testid="field-close-button"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(2);
    expect(wrapper.find('[data-testid="field-close-confirm"]').exists()).toBe(false);
  });

  it("常驻展示名称限制与当前类型值限制摘要（合法空白草稿也可见）", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number"));
    const wrapper = mountDrawer();
    await flushPromises();

    // 常驻提示不依赖草稿问题：合法/空白草稿也展示限制说明。
    const hint = wrapper.get('[data-testid="field-display-name-hint"]');
    expect(hint.text()).toContain("128");
    expect(hint.text()).toContain("同表字段名称不可重复");
    expect(wrapper.get('[data-testid="field-display-name"]').find("input").attributes("maxlength"))
      .toContain("128");

    // 权威限制常驻可见：数字类型展示 binary64 值域口径，不虚构“无限”。
    expect(wrapper.get('[data-testid="field-constraint-summary"]').text())
      .toContain("binary64 数值");

    store.patchDraft({
      constraints: { ...store.draft!.constraints, range: { min: 0, max: 100 } },
      storage: { ...store.draft!.storage, options: { ...store.draft!.storage.options, onlyInt: true } },
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="field-constraint-summary"]').text())
      .toContain("仅整数");
    expect(wrapper.get('[data-testid="field-constraint-summary"]').text())
      .toContain("0 ≤ 值 ≤ 100");
  });

  it("显示文本和富文本存储默认上限而不是无限制", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("text"));
    const wrapper = mountDrawer();
    expect(wrapper.get('[data-testid="field-constraint-summary"]').text()).toContain("默认最长 5000 字符");
    store.beginOpen();
    store.load(described("editor"));
    store.patchDraft({ storage: { ...store.draft!.storage, options: { ...store.draft!.storage.options, maxSize: 0 } } });
    await flushPromises();
    expect(wrapper.get('[data-testid="field-constraint-summary"]').text()).toContain("5242880 字节");
  });

  it("服务诊断以中文说明替代原始编码和英文消息", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number"));
    const wrapper = mountDrawer();

    store.fail(Object.assign(
      new Error("another active field in this table already uses this name"),
      { code: "field.display_name.duplicate" },
    ));
    await flushPromises();
    const alert = wrapper.get('[data-testid="field-settings-error"]').text();
    expect(alert).not.toContain("field.display_name.duplicate");
    expect(alert).not.toContain("another active field in this table already uses this name");
    expect(wrapper.get('[data-testid="field-settings-error-hint"]').text())
      .toContain("同表已存在同名");

    // 冻结计划内的错误项与 autoDate 历史警告同样附中文说明。
    const base = plan();
    store.setPlan({
      ...base,
      canApply: false,
      warnings: [{
        code: "field.auto_date.history_unavailable", path: "draft.autoDate",
        message: "existing records have no historical timestamps to backfill",
        details: {},
      }],
      errors: [{
        code: "field.constraint.existing_data_invalid", path: "draft.constraints",
        message: "existing records do not satisfy the requested field settings",
        details: { failed: 2, scanned: 6 },
      }],
    });
    await flushPromises();
    const planText = wrapper.get('[data-testid="field-change-plan"]').text();
    expect(planText).toContain("已有数据不满足新约束");
    expect(planText).toContain("不会回填已有记录的历史时间");
    expect(planText).toContain("最后修改时间从下一次修改该记录起");
    expect(planText).not.toContain("existing records");
  });

  it("输入期重名提示就近展示并阻断预览，结论过期后自动清除", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number"));
    const wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.find('[data-testid="field-display-name-duplicate"]').exists()).toBe(false);

    store.patchDraft({ displayName: "重复名" });
    store.beginDisplayNameCheck("重复名");
    store.finishDisplayNameCheck("重复名", "重复名");
    await flushPromises();
    const hint = wrapper.get('[data-testid="field-display-name-duplicate"]').text();
    expect(hint).toContain("名称重复");
    expect(hint).toContain("重复名");
    expect(wrapper.get('[data-testid="field-plan-button"]').attributes("disabled")).toBeDefined();

    // 名称再次变化后，旧结论不再阻断。
    store.patchDraft({ displayName: "不重复名" });
    store.finishDisplayNameCheck("重复名", "重复名");
    await flushPromises();
    expect(wrapper.find('[data-testid="field-display-name-duplicate"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="field-plan-button"]').attributes("disabled")).toBeUndefined();
  });

  it("冻结计划过期时刻转本地时区并解释预览语义", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described());
    store.setPlan(plan());
    const wrapper = mountDrawer();
    await flushPromises();

    const expected = formatDashboardDate(store.plan!.expiresAt, getLocale(), "date-time");
    const expiry = wrapper.get('[data-testid="field-plan-expiry"]').text();
    expect(expiry).toContain(expected);
    expect(expiry).toContain("本地时区");
    expect(expiry).not.toContain(store.plan!.expiresAt);
    const hint = wrapper.get('[data-testid="field-plan-expiry-hint"]').text();
    expect(hint).toContain("重新");
    expect(hint).toContain("预览");
    expect(hint).toContain("草稿和数据会保留");
    // 可应用状态标签相对多行头部垂直居中。
    const status = wrapper.get('[data-testid="field-plan-status"]');
    expect(status.text()).toContain("可应用");
    expect(status.classes()).toContain("plan-apply-status");
    store.setPlan({ ...plan(), expiresAt: new Date(Date.now() - 1).toISOString() });
    await flushPromises();
    expect(status.text()).toContain("已过期");
    expect(wrapper.get('[data-testid="field-apply-button"]').attributes("disabled")).toBeDefined();
  });

  it("脏状态关闭确认可见并把焦点放到安全选项上", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number"));
    const wrapper = mountDrawer();
    await flushPromises();

    store.patchDraft({ displayName: "未保存修改" });
    // 监听 focus 调用：jsdom 下 stub 掉 Teleport 后 vueuc FocusTrap 会把焦点回吸到哨兵，
    // 直接断言 activeElement 不真实；产品行为是“确认卡片出现时对安全选项发起聚焦”。
    const focused: HTMLElement[] = [];
    const focusSpy = vi.spyOn(HTMLElement.prototype, "focus")
      .mockImplementation(function (this: HTMLElement) { focused.push(this); });
    try {
      await wrapper.get('[data-testid="field-close-button"]').trigger("click");
      const confirmCard = wrapper.get('[data-testid="field-close-confirm"]');
      expect(confirmCard.isVisible()).toBe(true);
      await flushPromises();
      const keepButton = wrapper.get('[data-testid="field-close-confirm-keep"]').element as HTMLElement;
      expect(focused).toContain(keepButton);
      await wrapper.get('[data-testid="field-close-confirm-keep"]').trigger("click");
      expect(wrapper.find('[data-testid="field-close-confirm"]').exists()).toBe(false);
      expect(wrapper.emitted("close")).toBeUndefined();
    } finally {
      focusSpy.mockRestore();
    }
  });

  it("新建 autoDate 可选择创建/最后修改时间，既有字段角色只读", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load({
      ...described("autoDate"), definition: null,
      capabilities: [capability("autoDate"), capability("number")],
    });
    const wrapper = mountDrawer();
    await flushPromises();

    // 创建态：能力声明 autoDate 可创建，草稿默认 createdAt 并可切换角色。
    expect(store.draft?.logicalType).toBe("autoDate");
    expect(store.draft?.autoDate).toEqual({ role: "createdAt" });
    const roleSelect = wrapper.findAllComponents(NSelect)
      .find(item => item.attributes("data-testid") === "auto-date-role")!;
    const roleLabels = (roleSelect.props("options") as { label: string }[])
      .map(option => option.label).join(";");
    expect(roleLabels).toContain("创建时间");
    expect(roleLabels).toContain("最后修改时间");
    roleSelect.vm.$emit("update:value", "updatedAt");
    await flushPromises();
    expect(store.draft?.autoDate).toEqual({ role: "updatedAt" });
    expect(wrapper.text()).toContain("按 UTC 存储，按显示时区呈现");
    expect(wrapper.text()).toContain("只读");
    // 历史时间语义：不推测补填，创建时间可能为空，最后修改时间从下一次修改起。
    const note = wrapper.get('[data-testid="auto-date-history-note"]').text();
    expect(note).toContain("不会推测补填历史时间");
    expect(note).toContain("创建时间对旧记录可能为空");
    expect(note).toContain("最后修改时间从下一次修改该记录起");
    expect(wrapper.get('[data-testid="field-constraint-summary"]').text())
      .toContain("历史时间不回填");
  });

  it("autoNumberReformat 计划确认展示人类可读文案而非内部 token", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    const current = definition("number");
    const numberField: FieldDefinitionV2 = {
      ...current, logicalType: "autoNumber",
      autoNumber: { prefix: "HT-", start: 1, width: 6, dateFormat: "yyyyMMdd", order: ["prefix", "date", "number"] },
      display: { ...current.display, kind: "readonly" },
      storage: { ...current.storage, kind: "pocketbase-text" },
      value: { ...current.value, presence: { mode: "native" } },
    };
    store.load({ ...described("number"), definition: numberField, capabilities: [capability("autoNumber")] });
    const wrapper = mountDrawer();
    await flushPromises();

    const previousScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
    const planned = plan();
    store.setPlan({
      ...planned,
      confirmations: ["autoNumberReformat"],
      intent: { ...planned.intent, action: "update" },
    });
    await flushPromises();
    const planCard = wrapper.get('[data-testid="field-change-plan"]');
    expect(planCard.text()).toContain("按新规则重排已有记录编号（保留序号）");
    expect(planCard.text()).not.toContain("我已确认：autoNumberReformat");
    if (previousScroll) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", previousScroll);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  it("约束摘要同时展示已声明的两端边界", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("select", [capability("select"), capability("text")]));
    const wrapper = mountDrawer();
    await flushPromises();

    store.patchDraft({
      constraints: { ...store.draft!.constraints, selection: { min: 1, max: 3 } },
    });
    await flushPromises();
    const summary = wrapper.get('[data-testid="field-constraint-summary"]').text();
    expect(summary).toContain("至少选 1");
    expect(summary).toContain("最多选 3");

    store.patchDraft({
      constraints: { ...store.draft!.constraints, length: { min: 2, max: 8 } },
    });
    await flushPromises();
    // select 类型不展示文本长度；切回 text 后两端同时展示。
    store.changeType("text");
    store.patchDraft({
      constraints: { ...store.draft!.constraints, length: { min: 2, max: 8 } },
    });
    await flushPromises();
    const textSummary = wrapper.get('[data-testid="field-constraint-summary"]').text();
    expect(textSummary).toContain("最短 2 字符");
    expect(textSummary).toContain("最长 8 字符");
  });

  it("抽屉头部关闭按钮与 ESC/遮罩走同一条受控关闭链路", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number"));
    const wrapper = mountDrawer();
    await flushPromises();

    const drawer = wrapper.findComponent({ name: "Drawer" });
    expect(drawer.exists()).toBe(true);
    // NDrawerContent 的关闭按钮通过 doUpdateShow(false) 请求关闭。
    drawer.vm.$emit("update:show", false);
    await flushPromises();
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("日期时间范围由本地选择器输入，冻结值采用 UTC 时刻", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("dateTime"));
    const wrapper = mountDrawer();
    await openTab(wrapper, "高级");
    const [minimum, maximum] = wrapper.findAll('input[type="datetime-local"]');
    const selected = "2026-12-01T08:45:12";
    await minimum!.setValue(selected);
    expect(store.draft?.constraints.range.min).toBe(new Date(selected).toISOString());
    await maximum!.setValue("2026-12-03T11:00");
    await minimum!.setValue("");
    expect(store.draft?.constraints.range.min).toBeNull();
    expect(store.draft?.constraints.range.max).toBe(new Date("2026-12-03T11:00").toISOString());
  });

  it("打开新增字段时保持草稿干净并直接关闭", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load({ ...described("date"), definition: null, fieldId: "" }, "date");
    const wrapper = mountDrawer();
    expect(store.dirty).toBe(false);
    expect(store.canPlan).toBe(false);
    expect(wrapper.find('[data-testid="field-draft-issues"]').exists()).toBe(false);
    await wrapper.get('[data-testid="field-close-button"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });

  it("草稿问题在抽屉内可见并阻断预览", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number"));
    const wrapper = mountDrawer();
    await flushPromises();

    await wrapper.get('[data-testid="field-display-name"]').find("input").setValue("   ");
    await flushPromises();
    expect(wrapper.get('[data-testid="field-draft-issues"]').text())
      .toContain("显示名称不能为空");
    expect(wrapper.get('[data-testid="field-plan-button"]').attributes("disabled")).toBeDefined();
  });

  it("删除已存在选项前要求替换或清空规则，取消时不改变草稿", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("select"));
    store.patchDraft({
      select: {
        options: [
          ...(store.draft?.select?.options ?? []),
          { optionId: "opt_b", label: "选项 B", color: "#22c55e", order: 1, state: "active" },
        ],
      },
    });
    const wrapper = mountDrawer();
    const deleteButton = wrapper.get('button[aria-label="永久删除选项"]');

    expect(deleteButton.attributes("disabled")).toBeDefined();
    expect(store.draft?.select?.options).toHaveLength(2);
    store.setConversionRule("selectOption:opt_a:replace:opt_b");
    await wrapper.vm.$nextTick();
    await wrapper.get('button[aria-label="永久删除选项"]').trigger("click");
    expect(store.draft?.select?.options).toHaveLength(1);
    expect(store.draft?.select?.options[0]?.optionId).toBe("opt_b");
    expect(store.conversionRule).toBe("selectOption:opt_a:replace:opt_b");
  });

  it("渲染冻结计划、确认后允许应用，并覆盖迁移与回收站交互", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described());
    store.setPlan(plan());
    store.setRecycled([{ ...definition("text"), displayName: "已停用标题", lifecycle: { state: "retired", retiredAt: "2026-07-28T10:00:00Z" } }]);
    const wrapper = mountDrawer();

    expect(wrapper.get('[data-testid="field-change-plan"]').text()).toContain("purge");
    expect(wrapper.get('[data-testid="field-apply-button"]').attributes("disabled")).toBeDefined();
    const confirmations = wrapper.findAll('[role="checkbox"]');
    await confirmations.at(-2)!.trigger("click");
    await confirmations.at(-1)!.trigger("click");
    expect(store.confirmations).toEqual(["PURGE", "DEPENDENCIES"]);
    expect(wrapper.get('[data-testid="field-apply-button"]').attributes("disabled")).toBeUndefined();
    await wrapper.get('[data-testid="field-apply-button"]').trigger("click");
    store.setMigration(migration());
    await flushPromises();
    await buttonWithText(wrapper, "取消迁移").trigger("click");
    await openTab(wrapper, "回收站");
    await buttonWithText(wrapper, "刷新").trigger("click");
    await buttonWithText(wrapper, "恢复").trigger("click");

    expect(wrapper.emitted("apply")).toHaveLength(1);
    expect(wrapper.emitted("cancelMigration")).toHaveLength(1);
    expect(wrapper.emitted("loadRecycleBin")).toHaveLength(2);
    expect(wrapper.emitted("restore")?.[0]).toEqual(["fld_amount"]);
  });

  it("被阻止的计划渲染不兼容样本并保持保存禁用", () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described());
    const base = plan();
    const blocked: FieldChangePlanV2 = {
      ...base,
      canApply: false,
      impact: {
        ...base.impact,
        failures: [
          { recordId: "rec_15", reason: "field.value.invalid at value: value must be an integer" },
          { recordId: "rec_23", reason: "field.value.invalid at value: value must be an integer" },
        ],
      },
      errors: [{
        code: "field.constraint.existing_data_invalid", path: "draft.constraints",
        message: "existing records do not satisfy the requested field settings",
        details: { failed: 2, scanned: 6 },
      }],
    };
    store.setPlan(blocked);
    const wrapper = mountDrawer();

    const card = wrapper.get('[data-testid="field-change-plan"]');
    expect(card.text()).toContain("已阻止");
    expect(card.text()).toContain("不兼容样本");
    expect(card.text()).toContain("rec_15 · field.value.invalid at value: value must be an integer");
    expect(card.text()).toContain("rec_23 · field.value.invalid at value: value must be an integer");
    expect(wrapper.get('[data-testid="field-apply-button"]').attributes("disabled")).toBeDefined();
  });

  it("用单人场景解释字段元数据，并在计划生成后滚动到预览", async () => {
    const scrollIntoView = vi.fn();
    vi.stubGlobal("HTMLElement", HTMLElement);
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described());
    const wrapper = mountDrawer();

    expect(wrapper.text()).not.toContain("协作者");
    expect(wrapper.get("textarea").attributes("placeholder")).toContain("字段用途");
    await openTab(wrapper, "高级");
    expect(wrapper.text()).toContain("数据源字段标识（只读）");
    expect(wrapper.text()).toContain("普通使用无需修改");

    store.setPlan(plan());
    await flushPromises();
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "nearest" });
    expect(wrapper.get('[data-testid="field-apply-button"]').text()).toContain("保存字段变更");
  });

  it("危险操作在发出计划请求前冻结对应动作", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described());
    const wrapper = mountDrawer();

    await openTab(wrapper, "高级");
    await buttonWithText(wrapper, "停用字段").trigger("click");
    expect(store.action).toBe("retire");
    await buttonWithText(wrapper, "永久清除").trigger("click");
    expect(store.action).toBe("purge");
    expect(wrapper.emitted("plan")).toHaveLength(2);
  });

  it("公式从关系目录插入目标字段后把两个稳定标识交给校验", async () => {
    const store = useFieldSettingsStore();
    const result = described("formula");
    store.beginOpen();
    store.load({ ...result, definition: {
      ...result.definition!, formula: { ...result.definition!.formula!, source: "" },
    } });
    const source = lookupSchemaSnapshot("tbl_orders", [
      { name: "price", title: "单价", fieldId: "fld_price", kind: "scalar", dataType: "decimal" },
      { name: "customer", title: "客户", fieldId: "fld_customer", kind: "relation", relationId: "order_customer" },
    ]);
    const target = lookupSchemaSnapshot("tbl_customers", [
      { name: "credit", title: "信用额度", fieldId: "fld_credit", kind: "scalar", dataType: "decimal" },
    ]);
    store.setFormulaCatalog({ ...source, normalizedRelations: [{
      relationId: "order_customer", sourceCollection: "tbl_orders", relatedCollection: "tbl_customers",
      fieldRef: "customer", kind: "m2o", unique: false, nullable: true, onDelete: "nullify",
      selfRelation: false, managed: true, state: "valid", diagnostics: [],
    }] }, { fld_customer: target });
    const wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.getComponent(FormulaFieldEditor).props("relations")).toMatchObject([{ fieldId: "fld_customer" }]);
    await wrapper.get('[data-testid="formula-editor-entry"]').trigger("click");
    await flushPromises();
    const set = async (testId: string, value: string) => {
      wrapper.findAllComponents(NSelect).find(item => item.attributes("data-testid") === testId)!
        .vm.$emit("update:value", value);
      await flushPromises();
    };
    await set("formula-direct-relation", "fld_customer");
    await set("formula-direct-target", "fld_credit");
    await buttonWithText(wrapper, "插入引用").trigger("click");
    await vi.waitFor(() => {
      expect(wrapper.emitted("validateFormula")?.at(-1)?.[0]).toMatchObject({
        authorDocument: {
          displaySource: "{客户}.{信用额度}",
          tokens: [expect.objectContaining({ relationFieldId: "fld_customer", targetFieldId: "fld_credit" })],
        },
      });
    });
  });

  it("lookup 目标选项从真实 schema 派生精确类型（路径列 dataType / 条件 FieldDefinitionV2）", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("lookup"));
    store.setLookupSchemas([lookupSchemaSnapshot("tbl_customers", [
      { name: "f_name", fieldId: "fld_name", title: "名称", kind: "scalar", dataType: "text" },
      // 数值公式列复用 schema dataType：呈现为 number，可被数值聚合使用。
      { name: "f_balance", fieldId: "fld_balance", title: "余额", kind: "formula", dataType: "decimal" },
    ])]);
    let wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.findComponent(LookupFieldEditor).props("targetFieldOptions")).toEqual([
      { label: "名称", value: "fld_name", logicalType: "text" },
      { label: "余额", value: "fld_balance", logicalType: "number" },
    ]);
    mounted.splice(mounted.indexOf(wrapper), 1);
    wrapper.unmount();
    document.body.innerHTML = "";

    // 条件模式：类型取来源表 FieldDefinitionV2 的 logicalType。
    store.lookupConditionSchema = lookupSchemaSnapshot("tbl_orders", [
      { name: "f_amount", fieldId: "fld_amount", title: "金额", kind: "scalar", dataType: "decimal" },
      { name: "f_note", fieldId: "fld_note", title: "备注", kind: "scalar", dataType: "text" },
    ]);
    store.lookupConditionFields = [
      definition("number"),
      { ...definition("text"), displayName: "备注", identity: { ...definition("text").identity, fieldId: "fld_note" } },
    ];
    wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.findComponent(LookupFieldEditor).props("targetFieldOptions")).toEqual([
      { label: "金额", value: "fld_amount", logicalType: "number" },
      { label: "备注", value: "fld_note", logicalType: "text" },
    ]);
  });

  it("高级币种入口复用受限下拉并保留已有合法自定义币种", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    const current = described("number");
    store.load({ ...current, definition: {
      ...current.definition!, display: { ...current.definition!.display, preset: "currency", currency: "cHf" },
    } });
    const wrapper = mountDrawer();
    await flushPromises();
    await openTab(wrapper, "高级");
    const currency = wrapper.findAllComponents(NSelect)
      .find(item => item.attributes("data-testid") === "advanced-display-currency");
    expect(currency).toBeDefined();
    expect(currency!.props("options")).toContainEqual({ label: "cHf", value: "cHf" });
    expect(currency!.props("tag")).not.toBe(true);
    currency!.vm.$emit("update:value", "USD");
    await flushPromises();
    expect(store.draft?.display.currency).toBe("USD");
  });

  it("数字显示预设/位数/尾零/币种写入草稿并实时预览（AC1/AC2）", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number"));
    const wrapper = mountDrawer();
    await flushPromises();
    const select = (id: string) => wrapper.findAllComponents(NSelect)
      .find(item => item.attributes("data-testid") === id)!;
    const previews = () => wrapper.findAll('[data-testid="number-display-preview"] code')
      .map(item => item.text());

    // 预设选项来自能力声明；未知预设原样透出，已知预设给中文标签。
    expect(select("number-display-preset").props("options")).toEqual([
      { label: "plain", value: "plain" }, { label: "货币", value: "currency" },
    ]);
    // 默认（max + trim）预览：1234.56789 -> 1,234.57；12 -> 12。
    expect(previews()).toEqual(["1,234.57", "12"]);

    // 切换“固定”规范化尾零规则，并预览尾零保留。
    select("number-display-scale-mode").vm.$emit("update:value", "fixed");
    await flushPromises();
    expect(store.draft?.display.scaleMode).toBe("fixed");
    expect(store.draft?.display.trimTrailingZeros).toBe(false);
    expect(previews()).toEqual(["1,234.57", "12.00"]);

    // 货币预设附带币种并预览币符。
    select("number-display-preset").vm.$emit("update:value", "currency");
    await flushPromises();
    expect(store.draft?.display.preset).toBe("currency");
    expect(store.draft?.display.currency).toBe("CNY");
    expect(previews()).toEqual(["¥1,234.57", "¥12.00"]);

    // 整数显示只改呈现，不动存储 onlyInt。
    select("number-display-preset").vm.$emit("update:value", "integer");
    await flushPromises();
    expect(store.draft?.display.displayScale).toBe(0);
    expect(store.draft?.storage.options.onlyInt).toBe(false);
    expect(previews()).toEqual(["1,235", "12"]);

    // 百分比预设解释两种存储语义并预览同一显示。
    select("number-display-preset").vm.$emit("update:value", "percent");
    await flushPromises();
    expect(store.draft?.display.percentStorage).toBe("ratio");
    expect(wrapper.get('[data-testid="number-display-preview"]').text()).toContain("存储 0.125 显示 12.5%");
    select("number-display-percent-storage").vm.$emit("update:value", "percent");
    await flushPromises();
    expect(store.draft?.display.percentStorage).toBe("percent");
    expect(wrapper.get('[data-testid="number-display-preview"]').text()).toContain("存储 12.5 显示 12.5%");

    // 单位预设附着单位字符串；先把小数位调回 2 再验证附着规则。
    select("number-display-preset").vm.$emit("update:value", "unit");
    await flushPromises();
    wrapper.findAllComponents(NInputNumber)
      .find(item => item.attributes("data-testid") === "number-display-scale")!
      .vm.$emit("update:value", 2);
    await flushPromises();
    wrapper.get('[data-testid="number-display-unit"]').find("input").setValue("kg");
    await flushPromises();
    expect(store.draft?.display.unit).toBe("kg");
    expect(previews()[0]).toBe("1,234.57kg");

    // 关闭千分位后预览不再有分隔符。
    wrapper.findAllComponents(NSwitch)
      .find(item => item.attributes("data-testid") === "number-display-grouping")!
      .vm.$emit("update:value", false);
    await flushPromises();
    expect(store.draft?.display.useGrouping).toBe(false);
    expect(previews()[0]).toBe("1234.57kg");
    expect(store.dirty).toBe(true);
  });

  it("切回数字/整数显示预设会清掉残留单位，且不改存储 onlyInt", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number"));
    const wrapper = mountDrawer();
    await flushPromises();
    const select = (id: string) => wrapper.findAllComponents(NSelect)
      .find(item => item.attributes("data-testid") === id)!;
    select("number-display-preset").vm.$emit("update:value", "unit");
    await flushPromises();
    wrapper.get('[data-testid="number-display-unit"]').find("input").setValue("kg");
    await flushPromises();
    expect(store.draft?.display.unit).toBe("kg");
    // 切回“数字”：残留单位被清除，预览不再附着 kg（控件隐藏但值不残留）。
    select("number-display-preset").vm.$emit("update:value", "number");
    await flushPromises();
    expect(store.draft?.display.unit).toBeNull();
    expect(wrapper.findAll('[data-testid="number-display-preview"] code')[0].text())
      .toBe("1,234.57");
    // 整数显示同样清单位，且不触碰存储 onlyInt。
    select("number-display-preset").vm.$emit("update:value", "unit");
    await flushPromises();
    wrapper.get('[data-testid="number-display-unit"]').find("input").setValue("kg");
    await flushPromises();
    select("number-display-preset").vm.$emit("update:value", "integer");
    await flushPromises();
    expect(store.draft?.display.unit).toBeNull();
    expect(store.draft?.display.displayScale).toBe(0);
    expect(store.draft?.storage.options.onlyInt).toBe(false);
  });

  it("进度只写显示参数，评分显式开启整数范围，电话号码保持文本", async () => {
    const store = useFieldSettingsStore(); store.beginOpen();
    const numeric = { ...capability("number"), displayPresets: ["number", "progress", "rating"] };
    const text = { ...capability("text"), displayPresets: ["phone"] };
    store.load(described("number", [numeric, text]));
    const wrapper = mountDrawer(); await flushPromises();
    const preset = () => wrapper.findAllComponents(NSelect).find(item => item.attributes("data-testid") === "number-display-preset")!;
    preset().vm.$emit("update:value", "progress"); await flushPromises();
    expect(store.draft?.display.preset).toBe("progress"); expect(store.draft?.display.progressTarget).toBe(1);
    expect(store.draft?.constraints.range).toEqual({ min: null, max: null }); expect(store.draft?.storage.options.onlyInt).toBe(false);
    preset().vm.$emit("update:value", "rating"); await flushPromises();
    expect(store.draft?.storage.options.onlyInt).toBe(true); expect(store.draft?.constraints.range).toEqual({ min: 0, max: 5 });
    expect(store.draft?.display.progressTarget).toBeUndefined();
    wrapper.findAllComponents(NInputNumber).find(item => item.attributes("data-testid") === "rating-max")!.vm.$emit("update:value", 10);
    await flushPromises(); expect(store.draft?.constraints.range.max).toBe(10); expect(store.draft?.display.ratingMax).toBe(10);
    wrapper.findAllComponents(NSelect).find(item => item.attributes("data-testid") === "field-logical-type")!.vm.$emit("update:value", "phone");
    await flushPromises(); expect(store.draft?.logicalType).toBe("text"); expect(store.draft?.display.preset).toBe("phone");
    expect(wrapper.get('[data-testid="common-display-preview"]').text()).toContain("+86 010-0012 ext.03");
    wrapper.findAllComponents(NSelect).find(item => item.attributes("data-testid") === "field-logical-type")!.vm.$emit("update:value", "text");
    await flushPromises(); expect(store.draft?.logicalType).toBe("text"); expect(store.draft?.display.preset).toBe("plain");
  });

  it("小数位控件限 0..15 并稳定钳制非法输入（AC1）", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number"));
    const wrapper = mountDrawer();
    await flushPromises();
    const scaleInput = wrapper.findAllComponents(NInputNumber)
      .find(item => item.attributes("data-testid") === "number-display-scale")!;
    expect(scaleInput.props("min")).toBe(0);
    expect(scaleInput.props("max")).toBe(15);
    scaleInput.vm.$emit("update:value", 17);
    await flushPromises();
    expect(store.draft?.display.displayScale).toBe(15);
    scaleInput.vm.$emit("update:value", null);
    await flushPromises();
    expect(store.draft?.display.displayScale).toBe(0);
  });

  it("尾零规则由位数模式唯一决定，不再提供独立开关", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("number"));
    const wrapper = mountDrawer();
    await flushPromises();
    // 只读说明，不提供无效开关；wire 字段在切换模式时规范化。
    expect(wrapper.find('[data-testid="number-display-trim"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="number-display-trailing-zeros-hint"]').text())
      .toContain("最多模式按最多位数显示并自动去掉尾零");
    const select = (id: string) => wrapper.findAllComponents(NSelect)
      .find(item => item.attributes("data-testid") === id)!;
    select("number-display-scale-mode").vm.$emit("update:value", "fixed");
    await flushPromises();
    expect(store.draft?.display.trimTrailingZeros).toBe(false);
    expect(wrapper.get('[data-testid="number-display-trailing-zeros-hint"]').text())
      .toContain("固定模式始终保留指定位尾零");
    select("number-display-scale-mode").vm.$emit("update:value", "max");
    await flushPromises();
    expect(store.draft?.display.trimTrailingZeros).toBe(true);
  });

  it("数值公式没有显示预设时展示默认数字选项，保留原草稿", async () => {
    const store = useFieldSettingsStore();
    const current = described("formula", [{ ...capability("formula"), displayPresets: [] }]);
    store.beginOpen();
    store.load({ ...current, definition: {
      ...current.definition!, display: { ...current.definition!.display, preset: "" },
    } });
    const wrapper = mountDrawer();
    await flushPromises();
    const preset = wrapper.findAllComponents(NSelect)
      .find(item => item.attributes("data-testid") === "number-display-preset")!;
    expect(preset.props("value")).toBe("number");
    expect(preset.props("options")).toContainEqual({ value: "number", label: "数字" });
    expect(store.draft?.display.preset).toBe("");
  });

  it.each(["formula", "lookup"] as const)("新建 %s 时高级页说明配置入口", async type => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load({ ...described(type), definition: null, fieldId: "" }, type);
    const wrapper = mountDrawer();
    await openTab(wrapper, "高级");
    expect(wrapper.text()).toContain("暂无高级设置");
    expect(wrapper.text()).toContain("常规");
  });

  it("Formula 数值列表按已提交或Go验证的元素类型开放数字设置", async () => {
    const store = useFieldSettingsStore();
    const current = described("formula");
    store.beginOpen();
    store.load({ ...current, definition: { ...current.definition!, formula: {
      language: "cel-v2", source: "UNIQUE([1.0, 2.0, 1.0])", resultType: "json", resultElementType: "number",
    } } });
    const wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.find('[data-testid="number-display-preset"]').exists()).toBe(true);
    store.beginOpen();
    store.load({ ...current, definition: { ...current.definition!, formula: {
      language: "cel-v2", source: "UNIQUE([true, false])", resultType: "json", resultElementType: "bool",
    } } });
    await flushPromises();
    expect(wrapper.find('[data-testid="number-display-preset"]').exists()).toBe(false);
    store.setFormulaValidation("UNIQUE([1.0, 2.0])", {
      canonicalSource: "UNIQUE([1.0, 2.0])", resultType: "json", resultElementType: "number",
      dependencies: [], relationAggregatePaths: [],
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="number-display-preset"]').exists()).toBe(true);
  });

  it("数字显示按权威结果类型对 Formula 开放，文本结果不开放（AC4）", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    store.load(described("formula"));
    let wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.find('[data-testid="number-display-preset"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("结果数字显示");
    // 货币预设同样作用于公式结果展示。
    wrapper.findAllComponents(NSelect)
      .find(item => item.attributes("data-testid") === "number-display-preset")!
      .vm.$emit("update:value", "currency");
    await flushPromises();
    expect(store.draft?.display.preset).toBe("currency");
    expect(wrapper.findAll('[data-testid="number-display-preview"] code')[0].text())
      .toBe("¥1,234.57");
    mounted.splice(mounted.indexOf(wrapper), 1);
    wrapper.unmount();
    document.body.innerHTML = "";

    // 文本结果的公式不开放数字显示入口。
    const textFormula = described("formula");
    const definitionWithTextResult = {
      ...textFormula.definition!,
      formula: { ...textFormula.definition!.formula!, resultType: "text" as const },
    } as FieldDefinitionV2;
    store.beginOpen();
    store.load({ ...textFormula, definition: definitionWithTextResult });
    wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.find('[data-testid="number-display-preset"]').exists()).toBe(false);
  });

  it("数字显示按权威输出类型对 Lookup 开放：SUM 汇总与数值目标（AC4）", async () => {
    const store = useFieldSettingsStore();
    store.beginOpen();
    const lookupDescribed = described("lookup");
    store.load(lookupDescribed);
    store.setLookupSchemas([lookupSchemaSnapshot("tbl_customers", [
      { name: "f_name", fieldId: "fld_name", title: "名称", kind: "scalar", dataType: "text" },
      { name: "f_balance", fieldId: "fld_balance", title: "余额", kind: "scalar", dataType: "decimal" },
    ])]);
    let wrapper = mountDrawer();
    await flushPromises();
    // 文本目标且无聚合：不开放。
    expect(wrapper.find('[data-testid="number-display-preset"]').exists()).toBe(false);
    // 数值目标：数值列表元素适用数字显示。
    store.patchDraft({
      lookup: { ...store.draft!.lookup!, targetFieldId: "fld_balance" },
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="number-display-preset"]').exists()).toBe(true);
    // 文本目标 + SUM 数值聚合：结果为 decimal，开放。
    store.patchDraft({
      lookup: {
        ...store.draft!.lookup!,
        targetFieldId: "fld_name",
        aggregation: "sum",
      },
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="number-display-preset"]').exists()).toBe(true);
    expect(wrapper.text()).toContain("结果数字显示");
    mounted.splice(mounted.indexOf(wrapper), 1);
    wrapper.unmount();
    document.body.innerHTML = "";

    // 文本聚合（如 values 保持文本元素）不开放。
    store.patchDraft({
      lookup: {
        ...store.draft!.lookup!,
        aggregation: "values",
        targetFieldId: "fld_name",
      },
    });
    wrapper = mountDrawer();
    await flushPromises();
    expect(wrapper.find('[data-testid="number-display-preset"]').exists()).toBe(false);
  });
});
