<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import {
  NAlert,
  NButton,
  NCheckbox,
  NDrawer,
  NDrawerContent,
  NDynamicTags,
  NEmpty,
  NInput,
  NInputNumber,
  NProgress,
  NSelect,
  NSpace,
  NSwitch,
  NTabPane,
  NTabs,
  NTag,
} from "naive-ui";
import { ArchiveRestore, Info, Plus, RefreshCw, Trash2 } from "@lucide/vue";
import type {
  ColumnSchema,
  FieldDefinitionV2,
  FieldDraftV2,
  JsonValueV2,
  LogicalTypeV2,
  SelectOptionV2,
} from "@/contracts";
import RelationInspectionPanel from "@/relation-inspection/RelationInspectionPanel.vue";
import FormulaFieldEditor from "./formula/FormulaFieldEditor.vue";
import LookupFieldEditor from "./lookup/LookupFieldEditor.vue";
import type { LookupConditionFieldOption } from "./lookup/lookupCondition";
import { useFieldSettingsStore } from "./store";
import {
  AUTO_NUMBER_TOKENS,
  autoNumberSample as buildAutoNumberSample,
  type AutoNumberDraftSpec,
  type AutoNumberToken,
  FIELD_DISPLAY_NAME_MAX_LENGTH,
  fieldServiceErrorHint,
} from "./model";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useTableStore } from "@/stores/tableStore";
import { formatNumberDisplay } from "@/number/numberDisplay";
import { formatFieldDisplay } from "@/grid/commonFieldDisplay";
import { formatDashboardDate } from "@/dashboard/format";
import { dateTimeLocalToRfc3339, rfc3339ToDateTimeLocal } from "./lookup/lookupCondition";
import { getLocale, t } from "@/i18n";

const emit = defineEmits<{
  close: [];
  plan: [];
  apply: [];
  cancelMigration: [];
  loadRecycleBin: [];
  restore: [fieldId: string];
  loadRelationCatalog: [];
  selectRelationTarget: [tableId: string];
  loadLookupCatalog: [];
  selectLookupSource: [tableId: string];
  previewLookupDraft: [draft: NonNullable<FieldDraftV2["lookup"]> | null];
  resolveLookupPath: [path: readonly { readonly relationFieldId: string }[]];
  loadFormulaCatalog: [];
  selectFormulaSource: [tableId: string];
  validateFormula: [request: import("./formula/formulaDraftRequest").FormulaDraftValidateRequest];
}>();

const store = useFieldSettingsStore();
const workspace = useWorkspaceStore();
const table = useTableStore();
const rootTab = ref("settings");
const settingsTab = ref("general");
const jsonDefaultText = ref("null");
const jsonSchemaText = ref("{}");
const jsonEditorError = ref("");
const planCard = ref<HTMLElement | null>(null);
const closeConfirm = ref(false);
const closeConfirmCard = ref<HTMLElement | null>(null);
// 确认卡片可见后立即聚焦安全选项“继续编辑”（卡片内首个按钮）：
// 聚焦会把卡片滚入视口，保证用户在长表单底部关闭时也能看到确认提示。
watch(closeConfirm, async (visible) => {
  if (!visible) return;
  await nextTick();
  closeConfirmCard.value?.querySelector<HTMLElement>("button")?.focus();
});
watch(() => store.open, (open) => {
  if (open) {
    rootTab.value = store.result?.definition?.lifecycle.state === "retired"
      ? "recycle"
      : "settings";
    settingsTab.value = "general";
  } else {
    closeConfirm.value = false;
  }
});
watch(
  () => [store.open, store.draft?.logicalType, store.result, workspace.phase,
    workspace.collections, table.schemaRevision] as const,
  ([open, logicalType, result, phase, collections, schemaRevision], previous) => {
    if (open && logicalType === "relation"
      && (previous?.[0] !== open || previous?.[1] !== logicalType || previous?.[2] !== result)) {
      emit("loadRelationCatalog");
    }
    if (open && logicalType === "lookup"
      && (previous?.[0] !== open || previous?.[1] !== logicalType || previous?.[2] !== result
        || phase === "opened" && (previous?.[3] !== phase || previous?.[4] !== collections
          || previous?.[5] !== schemaRevision))) {
      emit("loadLookupCatalog");
    }
    if (open && logicalType === "formula"
      && (previous?.[0] !== open || previous?.[1] !== logicalType)) {
      emit("loadFormulaCatalog");
    }
  },
);
watch(() => store.draft, () => { closeConfirm.value = false; }, { flush: "sync" });
watch(rootTab, (value) => {
  if (value === "recycle") emit("loadRecycleBin");
});
watch(() => store.plan?.planId, async (planId, previousPlanId) => {
  if (!planId || planId === previousPlanId) return;
  await nextTick();
  planCard.value?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
});
watch(
  () => [
    store.draft?.logicalType,
    store.draft?.value.default.value,
    store.draft?.json?.schema,
  ],
  () => {
    if (store.draft?.logicalType !== "json") return;
    jsonDefaultText.value = JSON.stringify(
      store.draft.value.default.value,
      null,
      2,
    ) ?? "null";
    jsonSchemaText.value = JSON.stringify(store.draft.json?.schema ?? {}, null, 2);
    jsonEditorError.value = "";
  },
  { immediate: true },
);

const typeOptions = computed(() => {
  const currentType = store.result?.definition?.logicalType;
  const allowed = currentType
    ? new Set([currentType, ...(store.sourceCapability?.conversionTargets ?? [])])
    : null;
  const capabilities = store.capabilities.filter((item) => item.userCreatable && (!allowed || allowed.has(item.logicalType)));
  const choice = capabilities.find(item => item.logicalType === "select" || item.logicalType === "multiSelect");
  return [...capabilities.filter(item => !["select", "multiSelect"].includes(item.logicalType))
    .map((item) => ({ label: typeLabel(item.logicalType), value: String(item.logicalType) })),
    ...(choice ? [{ label: "选项", value: "choice" }] : []),
    ...capabilities.flatMap((item) => item.displayPresets.filter(preset => ["phone", "progress", "rating"].includes(preset))
      .map(preset => ({ label: { phone: "电话号码", progress: "进度", rating: "评分" }[preset] ?? preset, value: preset })))];
});
const attachmentTypes = ([
  ["PDF 文档", "application/pdf"], ["Word 文档", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["Excel 工作簿", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["JPEG 图片", "image/jpeg"], ["PNG 图片", "image/png"], ["WebP 图片", "image/webp"],
  ["文本", "text/plain"], ["CSV 表格", "text/csv"], ["ZIP 压缩包", "application/zip"],
  ["MP3 音频", "audio/mpeg"], ["MP4 视频", "video/mp4"],
] as const).map(([label, value]) => ({ label, value }));
const conversionRuleOptions = computed(() => (store.capability?.conversionRules ?? [])
  .map((value) => ({ label: value, value })));
const selectOptions = computed(() => store.draft?.select?.options.map((option) => ({
  label: option.label,
  value: option.optionId,
})).filter((option) => option.value && store.draft?.select?.options
  .find((candidate) => candidate.optionId === option.value)?.state === "active") ?? []);
const isComputedField = computed(() =>
  store.draft?.logicalType === "formula" || store.draft?.logicalType === "lookup");
const progress = computed(() => {
  const status = store.migration;
  if (!status?.total) return 0;
  return Math.min(100, Math.round((status.processed / status.total) * 100));
});
const relationTableOptions = computed(() => store.relationTables.map(table => ({
  label: table.displayName,
  value: table.tableId,
})));
const relationSourceFieldOptions = computed(() => (store.relationSourceSchema?.columns ?? [])
  .filter(column => column.fieldId && column.kind !== "system" && column.kind !== "relation")
  .map(column => ({ label: column.title, value: column.fieldId! })));
const relationTargetFieldOptions = computed(() => (store.relationTargetSchema?.columns ?? [])
  .filter(column => column.fieldId && column.kind !== "system" && column.kind !== "relation")
  .map(column => ({ label: column.title, value: column.fieldId! })));
const lookupRelationOptions = computed(() => store.lookupSchemas.map(schema => schema.columns
  .filter(column => column.kind === "relation" && column.fieldId && column.relationId)
  .flatMap(column => {
    const relation = schema.normalizedRelations.find(item => item.relationId === column.relationId);
    if (!relation?.relatedCollection) return [];
    return [{
      label: column.title,
      value: column.fieldId!,
      many: relation.kind !== "m2o",
    }];
  })));
const lookupTargetFieldOptions = computed(() => {
  const schema = store.lookupConditionSchema ?? store.lookupSchemas.at(-1);
  const conditionTypes = new Map(store.lookupConditionFields.map(
    field => [field.identity.fieldId, field.logicalType] as const,
  ));
  return (schema?.columns ?? [])
    .filter(column => column.fieldId && column.kind !== "system" && column.kind !== "relation"
      && (!store.lookupConditionSchema || store.lookupConditionFields.some(field =>
        field.identity.fieldId === column.fieldId && !["formula", "lookup", "relation"].includes(field.logicalType))))
    .map(column => ({
      label: column.title,
      value: column.fieldId!,
      // 汇总适用性需要精确类型：条件模式取来源表 FieldDefinitionV2 的 logicalType，
      // 路径模式由真实 schema 列 dataType 派生（数值公式列已呈现为 number）。
      logicalType: store.lookupConditionSchema
        ? conditionTypes.get(column.fieldId!) ?? ""
        : columnLogicalType(column.dataType),
    }));
});

/** 真实 schema 列 dataType → 精确逻辑类型；仅 number 驱动数值聚合可用性。 */
function columnLogicalType(dataType: ColumnSchema["dataType"]): string {
  if (dataType === "integer" || dataType === "decimal") return "number";
  if (dataType === "boolean") return "bool";
  if (dataType === "date") return "date";
  if (dataType === "datetime") return "dateTime";
  if (dataType === "time") return "time";
  if (dataType === "json") return "json";
  return "text";
}
const lookupSourceTables = computed(() => store.relationTables.map(item => ({ label: item.displayName, value: item.tableId })));
function lookupConditionOptions(fields: readonly FieldDefinitionV2[], schema: typeof store.lookupConditionSchema): LookupConditionFieldOption[] {
  return fields.filter(field => field.lifecycle.state === "active").map(field => ({
    label: field.displayName, value: field.identity.fieldId, logicalType: field.logicalType,
    filterOperators: schema?.columns.find(column => column.fieldId === field.identity.fieldId)?.filterOperators ?? [],
    selectOptions: field.select?.options.filter(option => option.state === "active"),
  }));
}
const lookupCurrentOptions = computed(() => lookupConditionOptions(store.lookupCurrentFields, store.lookupSchemas[0] ?? null));
const lookupConditionFields = computed(() => lookupConditionOptions(store.lookupConditionFields, store.lookupConditionSchema));
const formulaTables = computed(() => store.relationTables.map(table => ({
  tableId: table.tableId, label: table.displayName,
})));
const formulaCollectionSource = computed(() => {
  const schema = store.formulaCollectionSchema;
  return schema ? {
    tableId: schema.collection,
    fields: schema.columns.filter(column => column.fieldId && column.kind !== "system" && column.kind !== "relation")
      .map(column => ({ label: column.title, fieldId: column.fieldId!, dataType: column.dataType })),
  } : null;
});
const formulaLocalFields = computed(() => (store.formulaSourceSchema?.columns ?? [])
  .filter(column => column.fieldId
    && column.fieldId !== store.result?.fieldId
    && column.kind !== "system"
    && column.kind !== "relation")
  .map(column => ({
    label: column.title,
    fieldId: column.fieldId!,
    canonicalName: column.name,
    dataType: column.dataType,
  })));
const formulaRelations = computed(() => (store.formulaSourceSchema?.columns ?? [])
  .filter(column => column.fieldId && column.kind === "relation" && column.relationId)
  .flatMap(column => {
    const descriptor = store.formulaSourceSchema?.normalizedRelations.find(
      item => item.relationId === column.relationId,
    );
    const target = store.formulaTargetSchemas[column.fieldId!];
    if (!descriptor?.relatedCollection || !target) return [];
    return [{
      label: column.title,
      fieldId: column.fieldId!,
      canonicalName: column.name,
      many: descriptor.kind !== "m2o",
      targetFields: target.columns
        .filter(item => item.fieldId && item.kind !== "system" && item.kind !== "relation")
        .map(item => ({
          label: item.title,
          fieldId: item.fieldId!,
          canonicalName: item.name,
          dataType: item.dataType,
        })),
    }];
  }));

function patch(patchValue: Partial<FieldDraftV2>): void {
  store.patchDraft(patchValue);
}

/** 服务诊断的中文友好说明；未收录编码回退原始 code/message。 */
const errorHint = computed(() => fieldServiceErrorHint(store.errorCode));

/** 输入期重名提示：只呈现与当前草稿名称一致的核对结果。 */
const duplicateNameHint = computed(() => {
  if (!store.displayNameDuplicate) return "";
  const conflict = store.displayNameCheck.conflictWith;
  return conflict
    ? `名称重复：同表已有名为“${conflict}”的字段，请修改后再预览`
    : "名称重复：同表已有同名字段，请修改后再预览";
});

/** 冻结计划过期时刻：转为用户本地时区展示，不直接输出 ISO 字符串。 */
const planExpired = ref(false);
watch(() => store.plan?.expiresAt, (expiresAt, _, onCleanup) => {
  planExpired.value = false;
  if (!expiresAt) return;
  const remaining = Date.parse(expiresAt) - Date.now();
  if (!(remaining > 0)) {
    planExpired.value = true;
    return;
  }
  const timer = setTimeout(() => { planExpired.value = true; }, remaining);
  onCleanup(() => clearTimeout(timer));
}, { immediate: true });
const planExpiresAtLocal = computed(() => store.plan
  ? formatDashboardDate(store.plan.expiresAt, getLocale(), "date-time")
  : "");

/** 脏状态关闭确认：真实未保存值必须由用户显式放弃，不用浏览器原生 confirm。 */
function requestClose(): void {
  if (store.dirty) {
    closeConfirm.value = true;
    return;
  }
  emit("close");
}

function discardAndClose(): void {
  closeConfirm.value = false;
  emit("close");
}

function keepEditing(): void {
  closeConfirm.value = false;
}

function patchValue(patchValue: Partial<FieldDraftV2["value"]>): void {
  if (!store.draft) return;
  patch({ value: { ...store.draft.value, ...patchValue } });
}

function patchDefault(defaultPatch: Partial<FieldDraftV2["value"]["default"]>): void {
  if (!store.draft) return;
  patchValue({ default: { ...store.draft.value.default, ...defaultPatch, source: "user" } });
}

function patchConstraint<K extends keyof FieldDraftV2["constraints"]>(
  key: K,
  value: FieldDraftV2["constraints"][K],
): void {
  if (!store.draft) return;
  patch({ constraints: { ...store.draft.constraints, [key]: value } });
}

function patchDisplay(patchValue: Partial<FieldDraftV2["display"]>): void {
  if (!store.draft) return;
  patch({ display: { ...store.draft.display, ...patchValue } });
}

/** 数字显示预设与能力声明的 displayPresets 保持一致；缺省时回退完整预设集。 */
const displayPresetOptions = computed(() => {
  const presets = store.capability?.displayPresets?.length
    ? store.capability.displayPresets
    : ["number", "integer", "currency", "percent", "unit"];
  const labels: Record<string, string> = {
    number: "数字", integer: "整数显示", currency: "货币", percent: "百分比", unit: "单位",
    progress: "进度", rating: "评分",
  };
  return presets.map((value) => ({ label: labels[value] ?? value, value }));
});

// 缺省和 plain 使用普通数字格式，仅补齐选中项，不改写草稿。
const numericPreset = computed(() => {
  const preset = store.draft?.display.preset;
  if (preset && preset !== "plain") return preset;
  return displayPresetOptions.value.some(option => option.value === "number") ? "number" : preset;
});

const currencyOptions = computed(() => {
  const codes = ["CNY", "USD", "EUR", "JPY", "GBP", "HKD"];
  const current = store.draft?.display.currency;
  if (current?.length === 3 && /^[A-Za-z]{3}$/.test(current) && !codes.includes(current)) codes.push(current);
  return codes.map((code) => ({ label: code, value: code }));
});

/** 小数位与权威 Schema 一致限制在 0..15，非法输入稳定归零。 */
function clampDisplayScale(value: number | null): number {
  if (value === null || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(15, Math.trunc(value)));
}

/**
 * 预设只写显示语义：整数显示不改 onlyInt 存储；货币/百分比/单位只附着
 * 呈现层信息，切换预设不会缩放或重写任何已存值。
 */
function applyDisplayPreset(preset: string): void {
  if (!store.draft) return;
  const { progressStart: _start, progressTarget: _target, ratingMax: _rating, ...current } = store.draft.display;
  patch({ display: current });
  switch (preset) {
    case "progress":
      patchDisplay({ preset: "progress", percentStorage: "ratio", progressStart: 0, progressTarget: 1, unit: null });
      break;
    case "rating":
      applyRatingMaximum(5);
      break;
    case "integer":
      // 整数显示只改呈现；同时清掉残留单位，不触碰存储 onlyInt。
      patchDisplay({ preset: "integer", displayScale: 0, unit: null });
      break;
    case "currency":
      patchDisplay({
        preset: "currency",
        currency: current?.currency || "CNY",
        displayScale: current?.displayScale ?? 2,
        scaleMode: "fixed",
        trimTrailingZeros: false,
      });
      break;
    case "percent":
      // 新百分比预设采用已说明的默认：小数存储 ratio。
      patchDisplay({ preset: "percent", percentStorage: current?.percentStorage ?? "ratio" });
      break;
    case "unit":
      patchDisplay({ preset: "unit", unit: current?.unit ?? "" });
      break;
    default:
      // unit 是独立合法的 DisplaySpec 字段；切回“数字”时显式清除残留，
      // 避免隐藏的单位输入框留下 kg 继续附着在显示值上。
      patchDisplay({ preset: "number", unit: null });
  }
}

function applyRatingMaximum(value: number | null): void {
  if (!store.draft) return;
  const maximum = value ?? 5;
  patch({ display: { ...store.draft.display, preset: "rating", ratingMax: maximum, unit: null },
    storage: { ...store.draft.storage, options: { ...store.draft.storage.options, onlyInt: true } },
    constraints: { ...store.draft.constraints, range: { min: 0, max: maximum } } });
}

const commonPreview = computed(() => {
  const draft = store.draft;
  if (!draft) return "";
  const dataType = draft.logicalType === "bool" ? "boolean" : draft.logicalType === "dateTime" || draft.logicalType === "autoDate" ? "datetime" : draft.logicalType === "time" ? "time" : draft.logicalType === "date" ? "date" : "text";
  const value = draft.logicalType === "geoPoint" ? { lat: 31.2304, lon: 121.4737 } : dataType === "boolean" ? true : dataType === "date" ? "2026-03-08" : dataType === "datetime" ? "2026-03-08T07:00:00Z" : dataType === "time" ? "09:30:15.125" : draft.logicalType === "select" || draft.logicalType === "multiSelect" ? draft.select?.options[0]?.optionId ?? "" : draft.display.preset === "phone" ? "+86 010-0012 ext.03" : "示例文本";
  return formatFieldDisplay(value, { dataType, display: draft.display,
    enumOptions: draft.select?.options.filter((option): option is SelectOptionV2 => Boolean(option.optionId)) }, getLocale());
});

/** 切换到“固定”时规范化尾零规则；固定始终保留尾零，最多自动去零。 */
function applyScaleMode(mode: string): void {
  if (mode === "fixed") patchDisplay({ scaleMode: "fixed", trimTrailingZeros: false });
  else patchDisplay({ scaleMode: "max", trimTrailingZeros: true });
}

/** 尾零规则由位数模式唯一决定，不再提供独立开关（wire 字段保留兼容）。 */
const trailingZeroHint = computed(() => store.draft?.display.scaleMode === "fixed"
  ? "固定模式始终保留指定位尾零（12 → 12.00）"
  : "最多模式按最多位数显示并自动去掉尾零（12 → 12）");

/**
 * 数值聚合与 Go 权威 LookupAggregationNumeric 一致：计数与汇总都产出
 * decimal 结果；values/distinct 保持目标字段元素类型。
 */
const NUMERIC_LOOKUP_AGGREGATIONS: ReadonlySet<string> = new Set([
  "countRecords", "countNonEmpty", "countDistinct", "sum", "average", "min", "max",
]);

/**
 * 显示设置适用性由权威结果类型决定，绝不按运行时值猜测：
 * - number 字段本身；
 * - formula：已提交定义或当前 Go 验证的数值结果/数值列表元素类型；
 * - lookup：数值聚合，或目标字段声明为 number（数值列表元素）。
 */
const numericDisplayApplicable = computed(() => {
  const draft = store.draft;
  if (!draft) return false;
  if (draft.logicalType === "number") return true;
  if (draft.logicalType === "formula") {
    const definition = store.result?.definition?.formula;
    const validation = store.formulaValidation;
    return definition?.resultType === "number" || validation?.resultType === "number"
      || (definition?.resultType === "json" && definition.resultElementType === "number")
      || (validation?.resultType === "json" && validation.resultElementType === "number");
  }
  if (draft.logicalType === "lookup") {
    const aggregation = draft.lookup?.aggregation ?? null;
    if (aggregation !== null && NUMERIC_LOOKUP_AGGREGATIONS.has(aggregation)) return true;
    const targetFieldId = draft.lookup?.targetFieldId ?? "";
    const option = lookupTargetFieldOptions.value.find((item) => item.value === targetFieldId);
    return option?.logicalType === "number";
  }
  return false;
});

const numericDisplayHint = computed(() => {
  const type = store.draft?.logicalType;
  if (type === "formula") return "按公式的权威结果类型开放；结果不是数字时不套用数字格式";
  if (type === "lookup") return "按 Lookup 的权威输出类型开放；汇总/数值列表元素适用，文本结果不套用";
  return "只改变呈现，不改写原始值";
});

const numberPreviewLarge = computed(() => {
  if (!numericDisplayApplicable.value || !store.draft) return "";
  return formatNumberDisplay(store.draft.display.preset === "rating" ? 0 : store.draft.display.preset === "progress" ? 0.125 : 1234.56789, store.draft.display, getLocale()) ?? "";
});

const numberPreviewSmall = computed(() => {
  if (!numericDisplayApplicable.value || !store.draft) return "";
  return formatNumberDisplay(store.draft.display.preset === "rating" ? store.draft.display.ratingMax ?? 5 : store.draft.display.preset === "progress" ? 1.5 : 12, store.draft.display, getLocale()) ?? "";
});

const displayPreviewHint = computed(() => {
  const display = store.draft?.display;
  if (!display) return "";
  if (display.preset === "progress") return "起点/目标仅控制条宽，百分比始终显示真实 ratio；编辑按原值保存，不重复乘除 100";
  if (display.preset === "rating") return "评分显式启用整数与 0–上限约束，旧值不兼容时零写入拒绝；0 与空值分开";
  if (display.preset === "percent") {
    return display.percentStorage === "percent"
      ? "存储 12.5 显示 12.5%；输入按原值保存，不自动乘除 100，也不带百分号输入"
      : "存储 0.125 显示 12.5%；输入按原值保存，不自动乘除 100，也不带百分号输入";
  }
  if (display.preset === "integer") {
    return "整数显示只改呈现，不改变字段的整数存储约束（仅限整数仍由存储选项控制）";
  }
  if (display.preset === "currency") {
    return `币种 ${display.currency || "CNY"} 仅用于显示，不影响原值与导出`;
  }
  if (display.preset === "unit") {
    return display.unit ? `单位“${display.unit}”直接附在显示值后，不影响原值` : "填写单位后直接附在显示值后";
  }
  return "修改显示选项不会改写已存值；小数位变化不影响公式与筛选结果";
});

function patchStorage(
  patchValue: Partial<FieldDraftV2["storage"]["options"]>,
): void {
  if (!store.draft) return;
  patch({
    storage: {
      ...store.draft.storage,
      options: { ...store.draft.storage.options, ...patchValue },
    },
  });
}

function patchRelation(
  patchValue: Partial<NonNullable<FieldDraftV2["relation"]>>,
): void {
  if (!store.draft?.relation) return;
  patch({ relation: { ...store.draft.relation, ...patchValue } });
}

function confirmationLabel(value: string): string {
  if (value === "relationPair") return store.plan?.intent.action === "update"
    ? "同时应用预览中的两端关联设置与共享删除策略"
    : "同时停用或删除另一张表中的反向关联字段";
  if (value === "cascade") return "目标记录删除时级联删除当前表记录";
  if (value === "backupReceipt") return "永久清除已有可验证备份";
  if (value === "fieldName") return "输入的字段名称与待清除字段一致";
  if (value === "autoNumberReformat") return "按新规则重排已有记录编号（保留序号）";
  return value;
}

function relationPlanSummary(field: FieldDefinitionV2 | null): string {
  if (!field?.relation) return "无关联字段";
  const relation = field.relation;
  const schema = [store.relationSourceSchema, store.relationTargetSchema]
    .find(item => item?.collection === relation.targetTableId);
  const displayField = schema?.columns.find(item => item.fieldId === relation.displayFieldId);
  const policy = { setNull: "置空", restrict: "阻止删除", cascade: "级联删除" }[relation.deletePolicy];
  return `${field.displayName} · ${relation.cardinality === "one" ? "单条" : "多条"}`
    + ` · 显示字段：${displayField?.title || "字段名称不可用"} · 共享删除策略：${policy}`;
}

function patchFile(
  patchValue: Partial<NonNullable<FieldDraftV2["file"]>>,
): void {
  if (!store.draft?.file) return;
  patch({ file: { ...store.draft.file, ...patchValue } });
}

function patchJson(
  patchValue: Partial<NonNullable<FieldDraftV2["json"]>>,
): void {
  if (!store.draft?.json) return;
  patch({ json: { ...store.draft.json, ...patchValue } });
}

function temporalDefaultKind(): string {
  const value = store.draft?.value.default.value;
  if (value && typeof value === "object" && "kind" in value) {
    return String((value as { readonly kind?: unknown }).kind ?? "fixed");
  }
  return "fixed";
}

function setTemporalDefaultKind(kind: string): void {
  if (kind === "fixed") {
    patchDefault({ value: "" });
    return;
  }
  patchDefault({ value: { kind } });
}

function patchGeoDefault(key: "lat" | "lon", value: number | null): void {
  const current = store.draft?.value.default.value;
  const point = current && typeof current === "object"
    ? current as { readonly lat?: unknown; readonly lon?: unknown }
    : {};
  patchDefault({
    value: {
      lat: key === "lat" ? (value ?? 0) : Number(point.lat ?? 0),
      lon: key === "lon" ? (value ?? 0) : Number(point.lon ?? 0),
    },
  });
}

const temporalInputType = computed(() => store.draft?.logicalType === "dateTime" ? "datetime-local" : store.draft?.logicalType);
function temporalInputValue(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  return temporalInputType.value === "datetime-local" ? rfc3339ToDateTimeLocal(value) : value;
}
function readTemporalInput(event: Event): string | null {
  const text = (event.target as HTMLInputElement).value;
  if (!text) return null;
  if (temporalInputType.value === "datetime-local") return dateTimeLocalToRfc3339(text);
  return temporalInputType.value === "time" && text.length === 5 ? text + ":00" : text;
}

function geoDefault(key: "lat" | "lon"): number {
  const current = store.draft?.value.default.value;
  if (!current || typeof current !== "object") return 0;
  return Number((current as Readonly<Record<string, unknown>>)[key] ?? 0);
}

function numericRange(key: "min" | "max"): number | null {
  const value = store.draft?.constraints.range[key];
  return typeof value === "number" ? value : null;
}

function patchJSONText(kind: "default" | "schema", text: string): void {
  if (kind === "default") jsonDefaultText.value = text;
  else jsonSchemaText.value = text;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isJsonValue(parsed)) throw new Error("值必须是有限 JSON 值");
    if (kind === "schema") {
      if (!isJsonObject(parsed)) {
        throw new Error("JSON Schema 必须是对象");
      }
      patchJson({ schema: parsed });
    } else {
      patchDefault({ value: parsed });
    }
    jsonEditorError.value = "";
  } catch (error) {
    jsonEditorError.value = error instanceof Error ? error.message : String(error);
  }
}

function isJsonValue(value: unknown): value is JsonValueV2 {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== "object") return false;
  return Object.values(value).every(isJsonValue);
}

function isJsonObject(
  value: JsonValueV2,
): value is Readonly<Record<string, JsonValueV2>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function changeType(value: string): void {
  if (value === "choice") {
    if (!store.draft?.select) store.changeType(store.capabilities.some(item => item.logicalType === "select"
      && (!store.isExisting || store.sourceCapability?.conversionTargets.includes("select"))) ? "select" : "multiSelect");
    return;
  }
  const presetType = value === "phone" ? "text" : value === "progress" || value === "rating" ? "number" : null;
  const logicalType = presetType ?? value as LogicalTypeV2;
  if (store.draft?.logicalType !== logicalType) store.changeType(logicalType);
  if (value === "phone") patchDisplay({ preset: "phone" });
  if (value === "progress" || value === "rating") applyDisplayPreset(value);
  if (value === "text" && store.draft?.display.preset === "phone") patchDisplay({ preset: "plain" });
  if (value === "number" && ["progress", "rating"].includes(store.draft?.display.preset ?? "")) applyDisplayPreset("number");
}

function addSelectOption(): void {
  if (!store.draft) return;
  const options = [...(store.draft.select?.options ?? [])];
  options.push({
    optionId: "",
    label: `选项 ${options.length + 1}`,
    color: "#64748b",
    order: options.length,
    state: "active",
  });
  patch({ select: { options } });
}

function updateSelectOption(index: number, value: Partial<SelectOptionV2>): void {
  if (!store.draft?.select) return;
  const options = store.draft.select.options.map((item, position) =>
    position === index ? { ...item, ...value } : item);
  patch({ select: { options } });
}

function removeSelectOption(index: number): void {
  if (!store.draft?.select) return;
  const option = store.draft.select.options[index];
  if (!option) return;
  if (!option.optionId) {
    patch({ select: { options: store.draft.select.options.filter((_, i) => i !== index) } });
    return;
  }
  updateSelectOption(index, { state: "retired" });
}

function optionDeletionRules(option: SelectOptionV2): { label: string; value: string }[] {
  const rules = [{
    label: "清空使用该选项的单元格",
    value: `selectOption:${option.optionId}:clear`,
  }];
  for (const replacement of store.draft?.select?.options ?? []) {
    if (
      replacement.optionId
      && replacement.optionId !== option.optionId
      && replacement.state === "active"
    ) {
      rules.push({
        label: `替换为“${replacement.label}”`,
        value: `selectOption:${option.optionId}:replace:${replacement.optionId}`,
      });
    }
  }
  return rules;
}

function deleteSelectOption(index: number): void {
  if (!store.draft?.select) return;
  const option = store.draft.select.options[index];
  if (
    !option?.optionId
    || !store.conversionRule.startsWith(`selectOption:${option.optionId}:`)
  ) return;
  patch({
    select: {
      options: store.draft.select.options.filter((_, position) => position !== index),
    },
  });
}

const autoNumberPlanStep = computed(() => store.plan?.steps.find(item =>
  item.kind === "autoNumberBackfill" || item.kind === "autoNumberReformat"));
const autoNumberPreview = computed(() => {
  const samples = autoNumberPlanStep.value?.details.samples;
  return Array.isArray(samples) ? samples.flatMap(item => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return [];
    return typeof item.recordId === "string" && typeof item.value === "string" ? [{ recordId: item.recordId, value: item.value }] : [];
  }) : [];
});

function patchAutoNumber(patchValue: Partial<NonNullable<FieldDraftV2["autoNumber"]>>): void {
  if (store.draft?.autoNumber) patch({ autoNumber: { ...store.draft.autoNumber, ...patchValue } });
}

/** 自动编号草稿；dateFormat/order 已进入正式 generated AutoNumberSpec 契约。 */
const autoNumberDraft = computed(
  () => store.draft?.autoNumber as AutoNumberDraftSpec | undefined,
);
const AUTO_NUMBER_TOKEN_LABELS: Record<AutoNumberToken, string> = {
  prefix: "前缀", date: "日期", number: "序号",
};
const autoNumberTokens = AUTO_NUMBER_TOKENS.map(value => ({ value, label: AUTO_NUMBER_TOKEN_LABELS[value] }));
function moveNumberToken(index: number, token: AutoNumberToken): void {
  const order = [...autoNumberOrder.value];
  const previous = order.indexOf(token);
  if (previous < 0 || previous === index) return;
  order[previous] = order[index]!;
  order[index] = token;
  patchAutoNumberSpec({ order });
}
const autoNumberOrder = computed<readonly AutoNumberToken[]>(
  () => autoNumberDraft.value?.order ?? AUTO_NUMBER_TOKENS,
);
const autoNumberDateEnabled = computed(() => autoNumberDraft.value?.dateFormat != null);
function patchAutoNumberSpec(
  patchValue: Partial<NonNullable<FieldDraftV2["autoNumber"]>>,
): void {
  if (!autoNumberDraft.value) return;
  patchAutoNumber({ ...patchValue });
}

/** 按前缀、日期段与补零序号生成首个编号样例，仅用于呈现配置效果。 */
const autoNumberSample = computed(() => {
  const spec = autoNumberDraft.value;
  return spec ? buildAutoNumberSample(spec) : "";
});

/**
 * 当前草稿的值限制摘要：仅呈现草稿/能力已声明的约束，不虚构限制。
 * 常驻显示，帮助用户在选定类型时即可看到实际生效的边界。
 */
const constraintSummary = computed<string[]>(() => {
  const draft = store.draft;
  if (!draft) return [];
  const summary: string[] = [];
  if (isTextual(draft.logicalType)) {
    const { min, max } = draft.constraints.length;
    if (typeof min === "number" && min > 0) summary.push(`最短 ${min} 字符`);
    if (typeof max === "number" && max > 0) summary.push(`最长 ${max} 字符`);
    else if (draft.logicalType === "text") summary.push("默认最长 5000 字符");
    if (draft.constraints.pattern.enabled && draft.constraints.pattern.value) {
      summary.push("正则限制");
    }
  }
  if (draft.logicalType === "number") {
    summary.push("binary64 数值");
    if (draft.storage.options.onlyInt) summary.push("仅整数");
    const { min, max } = draft.constraints.range;
    if (typeof min === "number" && typeof max === "number") summary.push(`${min} ≤ 值 ≤ ${max}`);
    else if (typeof min === "number") summary.push(`值 ≥ ${min}`);
    else if (typeof max === "number") summary.push(`值 ≤ ${max}`);
  }
  if (["date", "dateTime", "time"].includes(draft.logicalType)) {
    const { min, max } = draft.constraints.range;
    if (typeof min === "string" && min) summary.push(`最早 ${min}`);
    if (typeof max === "string" && max) summary.push(`最晚 ${max}`);
  }
  if (draft.logicalType === "editor") {
    summary.push(`存储上限 ${draft.storage.options.maxSize > 0 ? draft.storage.options.maxSize : 5 * 1024 * 1024} 字节`);
  }
  if (draft.logicalType === "json" && draft.json) {
    summary.push(`最大 ${draft.json.maxSize} 字节`);
  }
  if (draft.logicalType === "file" && draft.file) {
    summary.push(`最多 ${draft.file.maxFiles} 个文件 · 单文件 ≤ ${draft.file.maxBytesPerFile} 字节`);
  }
  if (["select", "multiSelect"].includes(draft.logicalType)) {
    const options = draft.select?.options.filter(option => option.state === "active") ?? [];
    summary.push(`${options.length} 个选项`);
    const { min, max } = draft.constraints.selection;
    if (min > 0) summary.push(`至少选 ${min}`);
    if (typeof max === "number") summary.push(`最多选 ${max}`);
  }
  if (draft.logicalType === "autoNumber" && draft.autoNumber) {
    summary.push(`前缀 ≤ 64 字符 · 补零宽度 1–16 · 序列固定不回收`);
  }
  if (draft.logicalType === "autoDate") {
    summary.push("系统只读时间 · UTC 存储，按显示时区呈现 · 历史时间不回填");
  }
  return summary;
});

/** autoDate 角色的中文说明；仅新建时可选择，创建后固定。 */
const AUTO_DATE_ROLE_LABELS: Record<string, string> = {
  createdAt: "创建时间",
  updatedAt: "最后修改时间",
};
const autoDateRoleOptions = [
  { label: "创建时间（记录首次保存时写入）", value: "createdAt" },
  { label: "最后修改时间（每次保存时更新）", value: "updatedAt" },
];
const autoDateRoleLabel = computed(() =>
  AUTO_DATE_ROLE_LABELS[store.draft?.autoDate?.role ?? ""]
  ?? store.draft?.autoDate?.role ?? "");

function patchAutoDateRole(value: string): void {
  if (!store.draft?.autoDate) return;
  if (value !== "createdAt" && value !== "updatedAt") return;
  patch({ autoDate: { ...store.draft.autoDate, role: value } });
}

function typeLabel(type: LogicalTypeV2): string {
  const labels: Partial<Record<LogicalTypeV2, string>> = {
    text: "单行文本", editor: "富文本", number: "数字", bool: "复选框",
    date: "日期（年月日）", dateTime: "日期和时间", time: "时间（时分秒）", autoDate: "自动日期", autoNumber: "自动编号",
    email: "邮箱", url: "网址", select: "单选", multiSelect: "多选",
    relation: "关联", file: "附件", geoPoint: "地理坐标", json: "JSON",
    formula: "公式", lookup: "查找引用",
  };
  return labels[type] ?? type;
}

function isTextual(type: LogicalTypeV2): boolean {
  return ["text", "editor", "email", "url"].includes(type);
}
</script>

<template>
  <NDrawer
    :show="store.open"
    :width="'min(680px, calc(100vw - 24px))'"
    placement="right"
    @update:show="value => { if (!value) requestClose(); }"
  >
    <NDrawerContent
      class="field-settings-drawer"
      closable
      :native-scrollbar="false"
    >
      <template #header>
        <div class="drawer-heading">
          <div>
            <strong>{{ store.isExisting ? "字段设置" : "新增字段" }}</strong>
          </div>
        </div>
      </template>

      <NAlert
        v-if="store.error"
        type="error"
        :show-icon="false"
        class="top-alert"
        data-testid="field-settings-error"
      >
        <strong>字段变更失败</strong>
        <div data-testid="field-settings-error-hint">{{ errorHint ?? store.error }}</div>
      </NAlert>

      <NAlert
        v-if="store.dirty && store.draftIssues.length"
        type="warning"
        :show-icon="false"
        class="top-alert"
        data-testid="field-draft-issues"
      >
        <strong>请先修正以下问题再预览变更</strong>
        <div v-for="issue in store.draftIssues" :key="issue">· {{ issue }}</div>
      </NAlert>

      <section
        v-if="closeConfirm"
        ref="closeConfirmCard"
        class="close-confirm"
        data-testid="field-close-confirm"
        role="alertdialog"
        aria-label="确认关闭字段设置"
      >
        <div>
          <strong>有未保存的更改</strong>
          <small>关闭将丢弃当前草稿中未保存的修改；已保存的字段设置不受影响。</small>
        </div>
        <NSpace>
          <NButton size="small" data-testid="field-close-confirm-keep" @click="keepEditing">继续编辑</NButton>
          <NButton size="small" type="warning" secondary data-testid="field-close-confirm-discard" @click="discardAndClose">放弃更改并关闭</NButton>
        </NSpace>
      </section>

      <RelationInspectionPanel
        v-if="store.open && store.inspectionTarget && store.phase !== 'loading'
          && (!store.result || store.result.definition?.logicalType === 'relation')"
        :key="`${store.inspectionTarget.tableId}:${store.inspectionTarget.fieldId}`"
        :table-id="store.inspectionTarget.tableId"
        :field-id="store.inspectionTarget.fieldId"
      />
      <div v-if="store.phase === 'loading'" class="loading-card">
        <NProgress type="line" processing :percentage="38" :show-indicator="false" />
        <span>正在读取字段能力与推荐设置…</span>
      </div>

      <NTabs v-else v-model:value="rootTab" type="segment" animated>
        <NTabPane name="settings" tab="字段设置">
          <template v-if="store.draft">
            <section class="identity-card">
              <label>
                <span>显示名称</span>
                <NInput
                  :value="store.draft.displayName"
                  :maxlength="FIELD_DISPLAY_NAME_MAX_LENGTH"
                  show-count
                  placeholder="例如：订单金额"
                  data-testid="field-display-name"
                  @update:value="patch({ displayName: $event })"
                />
                <small v-if="duplicateNameHint" class="name-duplicate-hint" data-testid="field-display-name-duplicate">
                  {{ duplicateNameHint }}
                </small>
                <small data-testid="field-display-name-hint">
                  最多 {{ FIELD_DISPLAY_NAME_MAX_LENGTH }} 个字符，不能包含换行或控制字符；同表字段名称不可重复
                </small>
              </label>
              <label>
                <span>字段类型</span>
                <NSelect
                  :value="store.draft.select ? 'choice' : ['phone', 'progress', 'rating'].includes(store.draft.display.preset) ? store.draft.display.preset : store.draft.logicalType"
                  :options="typeOptions"
                  filterable
                  data-testid="field-logical-type"
                  @update:value="changeType($event as LogicalTypeV2)"
                />
                <NSelect v-if="store.draft.select" aria-label="选项数量" data-testid="field-choice-mode"
                  :value="store.draft.logicalType"
                  :options="[{ label: '单选', value: 'select' }, { label: '多选', value: 'multiSelect' }].filter(option =>
                    store.capabilities.some(cap => cap.logicalType === option.value && cap.userCreatable)
                    && (!store.isExisting || option.value === store.result?.definition?.logicalType
                      || store.sourceCapability?.conversionTargets.some(type => type === option.value)))"
                  @update:value="changeType"
                />
                <small v-if="constraintSummary.length" data-testid="field-constraint-summary">
                  当前值限制：{{ constraintSummary.join(" · ") }}
                </small>
                <small v-else data-testid="field-constraint-summary">当前类型未启用额外值限制</small>
              </label>
              <label class="wide">
                <span>说明</span>
                <NInput
                  :value="store.draft.help"
                  type="textarea"
                  maxlength="300"
                  :autosize="{ minRows: 2, maxRows: 4 }"
                  placeholder="记录字段用途、填写规则或示例"
                  @update:value="patch({ help: $event })"
                />
              </label>
            </section>
            <div v-if="!isComputedField" class="recommended-action">
              <NButton size="small" secondary @click="store.restoreRecommended">
                恢复当前类型推荐值
              </NButton>
              <small>只修改草稿；仍需预览并应用</small>
            </div>

            <NTabs v-model:value="settingsTab" type="line" animated>
              <NTabPane name="general" tab="常规">
                <section
                  v-if="!isComputedField && (store.capability?.supportsRequired || store.capability?.supportsDefault)"
                  class="settings-section"
                >
                  <div class="switch-row" v-if="store.capability?.supportsRequired">
                    <div><strong>必填</strong><small>现有数据不兼容时，计划会阻止应用</small></div>
                    <NSwitch
                      :value="store.draft.value.required"
                      @update:value="patchValue({ required: $event })"
                    />
                  </div>
                  <div class="switch-row" v-if="store.capability?.supportsDefault">
                    <div><strong>默认值</strong><small>仅影响之后未提供该字段的新记录</small></div>
                    <NSwitch
                      :value="store.draft.value.default.enabled"
                      data-testid="field-default-enabled"
                      @update:value="patchDefault({ enabled: $event })"
                    />
                  </div>
                  <div v-if="store.capability?.supportsDefault && store.draft.value.default.enabled" class="default-editor">
                    <NSwitch
                      v-if="store.draft.logicalType === 'bool'"
                      :value="Boolean(store.draft.value.default.value)"
                      data-testid="field-default-bool"
                      @update:value="patchDefault({ value: $event })"
                    />
                    <NInputNumber
                      v-else-if="store.draft.logicalType === 'number'"
                      :value="typeof store.draft.value.default.value === 'number'
                        ? store.draft.value.default.value : null"
                      clearable
                      data-testid="field-default-number"
                      @update:value="patchDefault({ value: $event })"
                    />
                    <NSelect
                      v-else-if="store.draft.logicalType === 'select'"
                      :value="store.draft.value.default.value as string | null"
                      :options="selectOptions"
                      clearable
                      @update:value="patchDefault({ value: $event })"
                    />
                    <div
                      v-else-if="['date', 'dateTime', 'time'].includes(store.draft.logicalType)"
                      class="two-column"
                    >
                      <NSelect
                        :value="temporalDefaultKind()"
                        :options="[
                          { label: '固定值', value: 'fixed' },
                          ...(store.draft.logicalType === 'date'
                            ? [{ label: '今天', value: 'today' }] : []),
                          ...(store.draft.logicalType === 'dateTime'
                            ? [{ label: '当前时刻', value: 'now' }] : []),
                          ...(store.draft.logicalType === 'time'
                            ? [{ label: '当前时间', value: 'currentTime' }] : []),
                        ]"
                        @update:value="setTemporalDefaultKind"
                      />
                      <input v-if="temporalDefaultKind() === 'fixed'" class="temporal-input"
                        :type="temporalInputType" :step="temporalInputType === 'date' ? 1 : 0.001"
                        :value="temporalInputValue(store.draft.value.default.value)"
                        @change="patchDefault({ value: readTemporalInput($event) })"
                      />
                    </div>
                    <div v-else-if="store.draft.logicalType === 'geoPoint'" class="two-column">
                      <NInputNumber
                        :value="geoDefault('lat')"
                        placeholder="纬度"
                        @update:value="patchGeoDefault('lat', $event)"
                      />
                      <NInputNumber
                        :value="geoDefault('lon')"
                        placeholder="经度"
                        @update:value="patchGeoDefault('lon', $event)"
                      />
                    </div>
                    <div v-else-if="store.draft.logicalType === 'json'">
                      <NInput
                        :value="jsonDefaultText"
                        type="textarea"
                        :autosize="{ minRows: 3, maxRows: 9 }"
                        data-testid="field-default-json"
                        @update:value="patchJSONText('default', $event)"
                      />
                      <NAlert v-if="jsonEditorError" type="error" :show-icon="false">
                        {{ jsonEditorError }}
                      </NAlert>
                    </div>
                    <NSelect
                      v-else-if="store.draft.logicalType === 'multiSelect'"
                      :value="Array.isArray(store.draft.value.default.value)
                        ? store.draft.value.default.value as string[] : []"
                      :options="selectOptions"
                      multiple
                      clearable
                      @update:value="patchDefault({ value: $event })"
                    />
                    <NInput
                      v-else
                      :value="typeof store.draft.value.default.value === 'string'
                        ? store.draft.value.default.value : ''"
                      clearable
                      data-testid="field-default-text"
                      @update:value="patchDefault({ value: $event })"
                    />
                  </div>
                  <small class="value-note" role="note">
                    <Info :size="15" aria-hidden="true" />
                    数字 0、布尔值 false 和空文本都算已填写。
                  </small>
                </section>

                <section v-if="store.draft.autoNumber" class="settings-section" data-testid="auto-number-settings">
                  <div class="section-title"><div><strong>业务自动编号</strong><small>由本地服务生成，只读；序列（起始值）创建后固定，删除记录不回收号码</small></div></div>
                  <div class="two-column">
                    <label><span>前缀</span><NInput data-testid="auto-number-prefix" :value="store.draft.autoNumber.prefix" @update:value="patchAutoNumber({ prefix: $event })" /></label>
                    <label><span>起始值（步长固定为 1）</span><NInputNumber data-testid="auto-number-start" :value="store.draft.autoNumber.start" :min="1" :max="Number.MAX_SAFE_INTEGER" :precision="0" :disabled="!!store.result?.definition" @update:value="patchAutoNumber({ start: $event ?? 1 })" /></label>
                    <label><span>最小补零宽度</span><NInputNumber data-testid="auto-number-width" :value="store.draft.autoNumber.width" :min="1" :max="16" :precision="0" @update:value="patchAutoNumber({ width: $event ?? 6 })" /></label>
                    <label v-for="(token, index) in autoNumberOrder" :key="index"><span>编号第 {{ index + 1 }} 段</span><NSelect
                      :data-testid="'auto-number-token-' + index" :value="token" :options="autoNumberTokens"
                      @update:value="value => moveNumberToken(index, value)"
                    /></label>
                    <label><span>创建日期（UTC，yyyyMMdd）</span><NSwitch
                      data-testid="auto-number-date"
                      :value="autoNumberDateEnabled"
                      @update:value="enabled => patchAutoNumberSpec({ dateFormat: enabled ? 'yyyyMMdd' : null })"
                    /></label>
                    <label v-for="index in [0, 1]" :key="index"><span>第 {{ index + 1 }} 个连接符</span>
                      <NInput :value="store.draft.autoNumber.separators?.[index] ?? ''" :maxlength="8" placeholder="留空直接拼接"
                        @update:value="value => {
                          const separators = [...(store.draft!.autoNumber!.separators ?? ['', ''])];
                          separators[index] = value;
                          patchAutoNumberSpec({ separators });
                        }" />
                    </label>
                    <label><span>首个编号预览</span><code class="auto-number-sample" data-testid="auto-number-sample">{{ autoNumberSample }}</code></label>
                  </div>
                  <small>空前缀和关闭的日期段会跳过。连接符依次插在实际显示的段之间。修改格式后已有编号保留原序号。</small>
                </section>

                <section v-if="numericDisplayApplicable" class="settings-section">
                  <div class="section-title"><div>
                    <strong>{{ store.draft.logicalType === 'number' ? '数字显示' : '结果数字显示' }}</strong>
                    <small>{{ numericDisplayHint }}；排序、筛选、导出与计算仍用原值</small>
                  </div></div>
                  <div class="two-column">
                    <label><span>预设</span><NSelect
                      data-testid="number-display-preset"
                      :value="numericPreset"
                      :options="displayPresetOptions"
                      @update:value="applyDisplayPreset"
                    /></label>
                    <label><span>小数位</span><NInputNumber
                      data-testid="number-display-scale"
                      :value="store.draft.display.displayScale"
                      :min="0" :max="15"
                      @update:value="patchDisplay({ displayScale: clampDisplayScale($event) })"
                    /></label>
                    <label><span>位数模式</span><NSelect
                      data-testid="number-display-scale-mode"
                      :value="store.draft.display.scaleMode"
                      :options="[
                        { label: '固定（保留指定位尾零）', value: 'fixed' },
                        { label: '最多（不超过指定位）', value: 'max' },
                      ]"
                      @update:value="applyScaleMode"
                    /></label>
                    <label v-if="store.draft.display.preset === 'currency'"><span>币种</span><NSelect
                      data-testid="number-display-currency"
                      :value="store.draft.display.currency"
                      :options="currencyOptions"
                      @update:value="patchDisplay({ currency: String($event) })"
                    /></label>
                    <label v-if="store.draft.display.preset === 'percent'"><span>百分号存储</span><NSelect
                      data-testid="number-display-percent-storage"
                      :value="store.draft.display.percentStorage"
                      :options="[
                        { label: '小数（0.125 显示 12.5%）', value: 'ratio' },
                        { label: '百分数（12.5 显示 12.5%）', value: 'percent' },
                      ]"
                      @update:value="patchDisplay({ percentStorage: String($event) as 'ratio' | 'percent' })"
                    /></label>
                    <label v-if="store.draft.display.preset === 'unit'"><span>单位</span><NInput
                      data-testid="number-display-unit"
                      :value="store.draft.display.unit ?? ''"
                      placeholder="如 kg、件"
                      @update:value="patchDisplay({ unit: $event || null })"
                    /></label>
                  </div>
                  <div class="switch-row">
                    <div><strong>千分位</strong></div>
                    <NSwitch data-testid="number-display-grouping" :value="store.draft.display.useGrouping" @update:value="patchDisplay({ useGrouping: $event })" />
                  </div>
                  <div class="switch-row">
                    <div><strong>尾零规则</strong><small data-testid="number-display-trailing-zeros-hint">{{ trailingZeroHint }}</small></div>
                  </div>
                  <div v-if="store.draft.display.preset === 'progress'" class="two-column">
                    <label><span>显示起点</span><NInputNumber data-testid="progress-start" :value="store.draft.display.progressStart ?? 0" @update:value="patchDisplay({ progressStart: $event ?? 0 })" /></label>
                    <label><span>显示目标</span><NInputNumber data-testid="progress-target" :value="store.draft.display.progressTarget ?? 1" @update:value="patchDisplay({ progressTarget: $event ?? 1 })" /></label>
                    <small>仅控制进度条，不限制值域；负值和超出目标的值保持原值百分比。</small>
                  </div>
                  <label v-if="store.draft.display.preset === 'rating'"><span>评分上限（整数 1–10）</span><NInputNumber data-testid="rating-max" :min="1" :max="10" :precision="0" :value="store.draft.display.ratingMax ?? 5" @update:value="applyRatingMaximum" /><small>显式启用整数及 0–上限值域；不兼容旧值会预检拒绝。</small></label>
                  <div class="display-preview" data-testid="number-display-preview">
                    <small>{{ store.draft.display.preset === "rating" ? "预览（零与评分上限）" : store.draft.display.preset === "progress" ? "预览（原值 0.125 与 1.5）" : "预览（示例 1234.56789 与 12）" }}</small>
                    <code>{{ numberPreviewLarge }}</code>
                    <code>{{ numberPreviewSmall }}</code>
                    <small class="preview-hint">{{ displayPreviewHint }}</small>
                  </div>
                </section>

                <section v-if="['select', 'multiSelect'].includes(store.draft.logicalType)" class="settings-section">
                  <div class="section-title">
                    <div><strong>选项</strong><small>选项身份由 Sidecar 分配，修改标签不会改写记录</small></div>
                    <NButton size="tiny" secondary @click="addSelectOption"><Plus :size="14" />添加</NButton>
                  </div>
                  <div v-for="(option, index) in store.draft.select?.options ?? []" :key="`${option.optionId}:${index}`" class="option-row">
                    <input
                      type="color"
                      :value="option.color || '#64748b'"
                      aria-label="选项颜色"
                      @input="updateSelectOption(index, { color: ($event.target as HTMLInputElement).value })"
                    />
                    <NInput
                      :value="option.label"
                      :disabled="option.state === 'retired'"
                      @update:value="updateSelectOption(index, { label: $event })"
                    />
                    <NTag v-if="option.state === 'retired'" size="small">已停用</NTag>
                    <NButton
                      quaternary
                      size="tiny"
                      aria-label="停用选项"
                      :disabled="option.state === 'retired'"
                      @click="removeSelectOption(index)"
                    >
                      <Trash2 :size="14" />
                    </NButton>
                    <template v-if="option.optionId && option.state === 'active'">
                      <NSelect
                        class="option-delete-rule"
                        size="small"
                        placeholder="删除时：替换或清空"
                        :value="store.conversionRule.startsWith(`selectOption:${option.optionId}:`) ? store.conversionRule : null"
                        :options="optionDeletionRules(option)"
                        @update:value="store.setConversionRule"
                      />
                      <NButton
                        quaternary
                        size="tiny"
                        type="error"
                        aria-label="永久删除选项"
                        :disabled="!store.conversionRule.startsWith(`selectOption:${option.optionId}:`)"
                        @click="deleteSelectOption(index)"
                      >
                        删除
                      </NButton>
                    </template>
                  </div>
                </section>

                <section v-if="store.draft.logicalType === 'relation' && store.draft.relation" class="settings-section">
                  <div class="section-title">
                    <div>
                      <strong>双向关联</strong>
                      <small>{{ store.isPairedRelation ? "两端设置一起预览并保存；目标表保持不变" : "选择表和显示字段；系统自动创建并维护另一端字段" }}</small>
                    </div>
                    <NTag v-if="store.draft.relation.pairId" size="small" type="success">已成对</NTag>
                  </div>
                  <NAlert v-if="store.relationCatalogError" type="error" :show-icon="false">
                    {{ store.relationCatalogError }}
                  </NAlert>
                  <div class="two-column">
                    <label><span>关联到</span><NSelect
                      data-testid="relation-target-table"
                      :value="store.draft.relation.targetTableId"
                      :options="relationTableOptions"
                      :loading="store.relationCatalogLoading"
                      :disabled="store.isExisting"
                      placeholder="选择数据表"
                      @update:value="emit('selectRelationTarget', String($event))"
                    /></label>
                    <label><span>本表可选择</span><NSelect
                      data-testid="relation-source-cardinality"
                      :value="store.draft.relation.cardinality"
                      :options="[{label:'单条',value:'one'},{label:'多条',value:'many'}]"
                      @update:value="patchRelation({ cardinality: $event as 'one' | 'many' })"
                    /></label>
                    <label><span>关联记录显示为</span><NSelect
                      data-testid="relation-target-display-field"
                      :value="store.draft.relation.displayFieldId"
                      :options="relationTargetFieldOptions"
                      placeholder="选择目标表显示字段"
                      @update:value="patchRelation({ displayFieldId: $event })"
                    /></label>
                    <label><span>{{ store.isPairedRelation ? "任一端记录删除时" : "目标删除时" }}</span><NSelect
                      data-testid="relation-delete-policy"
                      :value="store.draft.relation.deletePolicy"
                      :options="[
                        {label:'置空',value:'setNull'},{label:'阻止删除',value:'restrict'}]"
                      @update:value="patchRelation({ deletePolicy: $event as 'setNull' | 'restrict' | 'cascade' })"
                    /></label>
                    <template v-if="(store.action === 'create' || store.isPairedRelation) && store.relationPair">
                      <label><span>另一端字段名称</span><NInput
                        data-testid="relation-reciprocal-name"
                        :value="store.relationPair.reciprocalDisplayName"
                        placeholder="例如：订单"
                        @update:value="store.patchRelationPair({ reciprocalDisplayName: $event })"
                      /></label>
                      <label><span>另一端可选择</span><NSelect
                        data-testid="relation-reciprocal-cardinality"
                        :value="store.relationPair.reciprocalCardinality"
                        :options="[{label:'单条',value:'one'},{label:'多条',value:'many'}]"
                        @update:value="store.patchRelationPair({
                          reciprocalCardinality: $event as 'one' | 'many',
                        })"
                      /></label>
                      <label><span>本表记录显示为</span><NSelect
                        data-testid="relation-source-display-field"
                        :value="store.relationPair.sourceDisplayFieldId"
                        :options="relationSourceFieldOptions"
                        placeholder="选择本表显示字段"
                        @update:value="store.patchRelationPair({ sourceDisplayFieldId: $event })"
                      /></label>
                    </template>
                  </div>
                </section>

                <section v-if="!numericDisplayApplicable && !store.draft.autoNumber && !isComputedField" class="settings-section">
                  <div class="display-preview" data-testid="common-display-preview"><strong>显示预览</strong><code>{{ commonPreview }}</code><small>预览与网格、记录卡片共用显示规则；原值保持不变。</small></div>
                </section>
                <section v-if="store.draft.logicalType === 'text'" class="settings-section"><label><span>文本预设</span><NSelect data-testid="text-display-preset" :value="store.draft.display.preset || 'plain'" :options="[{label:'单行文本',value:'plain'},{label:'电话号码',value:'phone'}]" @update:value="patchDisplay({ preset: $event })" /></label></section>
                <section v-if="store.draft.logicalType === 'bool'" class="settings-section">
                  <div class="section-title"><div><strong>复选框显示</strong><small>未填写、false 和 true 保持三种状态</small></div></div>
                  <div class="two-column">
                    <label><span>显示方式</span><NSelect
                      data-testid="bool-display-mode" :value="store.draft.display.mode === 'default' ? 'checkbox' : store.draft.display.mode"
                      :options="[{label:'复选框',value:'checkbox'},{label:'开关',value:'switch'},{label:'文字',value:'text'}]"
                      @update:value="patchDisplay({ mode: $event })"
                    /></label>
                    <span />
                    <label><span>真值标签</span><NInput
                      data-testid="bool-true-label" :value="store.draft.display.trueLabel"
                      @update:value="patchDisplay({ trueLabel: $event })"
                    /></label>
                    <label><span>假值标签</span><NInput
                      data-testid="bool-false-label" :value="store.draft.display.falseLabel"
                      @update:value="patchDisplay({ falseLabel: $event })"
                    /></label>
                  </div>
                </section>

                <section v-if="['date', 'dateTime', 'time', 'autoDate'].includes(store.draft.logicalType)" class="settings-section">
                  <div class="section-title"><div><strong>时间显示</strong><small>精度和时区仅影响呈现</small></div></div>
                  <div class="two-column">
                    <label v-if="store.draft.logicalType !== 'time'"><span>日期格式</span><NSelect
                      data-testid="field-date-format"
                      :value="store.draft.display.mode === 'default' ? 'iso' : store.draft.display.mode"
                      :options="[{label:'2026-03-08',value:'iso'},{label:'2026/03/08',value:'slash'},{label:'当地长日期',value:'long'}]"
                      @update:value="patchDisplay({ mode: $event })"
                    /></label>
                    <label v-if="store.draft.logicalType !== 'date'"><span>显示精度</span><NSelect
                      data-testid="field-display-precision" :value="store.draft.display.precision"
                      :options="[
                        ...(store.draft.logicalType === 'time' ? [] : [{label:'日期',value:'day'}]),{label:'分钟',value:'minute'},
                        {label:'秒',value:'second'},{label:'毫秒',value:'millisecond'}]"
                      @update:value="patchDisplay({ precision: $event })"
                    /></label>
                    <label v-if="['dateTime', 'autoDate'].includes(store.draft.logicalType)"><span>显示时区</span><NSelect
                      data-testid="field-display-timezone" filterable tag
                      :value="store.draft.display.timezone"
                      :options="[{label:'系统时区',value:'system'},{label:'UTC',value:'UTC'}]"
                      @update:value="patchDisplay({ timezone: $event })"
                    /></label>
                  </div>
                </section>

                <section v-if="store.draft.logicalType === 'autoDate' && store.draft.autoDate" class="settings-section" data-testid="auto-date-settings">
                  <div class="section-title">
                    <div>
                      <strong>系统时间</strong>
                      <small>由系统在记录保存时自动写入，只读；按 UTC 存储，按显示时区呈现</small>
                    </div>
                  </div>
                  <label v-if="!store.isExisting">
                    <span>记录时间</span>
                    <NSelect
                      data-testid="auto-date-role"
                      :value="store.draft.autoDate.role"
                      :options="autoDateRoleOptions"
                      @update:value="patchAutoDateRole"
                    />
                    <small>选择该字段记录的时间角色；创建后固定，不能修改</small>
                  </label>
                  <label v-else>
                    <span>记录时间</span>
                    <NInput :value="autoDateRoleLabel" readonly data-testid="auto-date-role" />
                    <small>时间角色在创建时固定；值由系统维护，不能手动编辑</small>
                  </label>
                  <small data-testid="auto-date-history-note">
                    已有记录不会推测补填历史时间：创建时间对旧记录可能为空；
                    最后修改时间从下一次修改该记录起才有值
                  </small>
                </section>

                <section v-if="store.draft.formula" class="settings-section">
                  <div class="section-title">
                    <div>
                      <strong>计算字段</strong>
                      <small>在公式工作台中编辑并验证公式，确认后保存字段变更。</small>
                    </div>
                  </div>
                  <FormulaFieldEditor
                    :value="store.draft.formula"
                    :local-fields="formulaLocalFields"
                    :relations="formulaRelations"
                    :tables="formulaTables"
                    :source-table="formulaCollectionSource"
                    :source-table-loading="store.formulaCollectionLoading"
                    @load-table="emit('selectFormulaSource', $event)"
                    :result-type="store.result?.definition?.formula?.resultType"
                    :author-document="store.formulaAuthorDocument"
                    :functions="store.formulaFunctions"
                    :validation="store.formulaValidation"
                    :validated-source="store.formulaValidatedSource"
                    :validated-document-revision="store.formulaValidatedDocumentRevision"
                    :validating="store.formulaValidating || store.formulaCatalogLoading"
                    :error="store.formulaValidationError || store.formulaCatalogError"
                    :diagnostic="store.formulaDiagnostic"
                    :preview-value="store.formulaPreviewValue"
                    :preview-ready="store.formulaPreviewReady"
                    :previewing="store.formulaPreviewing"
                    :preview-error="store.formulaPreviewError"
                    :preview-note="store.formulaPreviewNote"
                    @commit="patch({ formula: $event })"
                    @validate="emit('validateFormula', $event)"
                  />
                </section>

                <section v-if="store.draft.lookup" class="settings-section">
                  <div class="section-title">
                    <div>
                      <strong>查找引用</strong>
                      <small>按条件筛选来源表或沿最多 {{ store.lookupMaxDepth }} 跳关系取值，可选原值/去重/计数/数值汇总</small>
                    </div>
                  </div>
                  <LookupFieldEditor
                    :key="`${store.result?.tableId}:${store.result?.fieldId}:${store.result?.schemaRevision}`"
                    :source-table-options="lookupSourceTables"
                    :current-field-options="lookupCurrentOptions"
                    :condition-field-options="lookupConditionFields"
                    :preview-loading="store.lookupPreview.loading"
                    :preview-value="store.lookupPreview.value"
                    :preview-ready="store.lookupPreview.ready"
                    :preview-error="store.lookupPreview.error"
                    @source-table-change="emit('selectLookupSource', $event)"
                    @draft-change="emit('previewLookupDraft', $event)"
                    :value="store.draft.lookup"
                    :relation-options="lookupRelationOptions"
                    :target-field-options="lookupTargetFieldOptions"
                    :max-depth="store.lookupMaxDepth"
                    :loading="store.lookupCatalogLoading"
                    :error="store.lookupCatalogError"
                    @commit="patch({ lookup: $event })"
                    @path-change="emit('resolveLookupPath', $event)"
                  />
                </section>
              </NTabPane>

              <NTabPane name="advanced" tab="高级">
                <NEmpty
                  v-if="isComputedField && !store.result?.definition && store.action !== 'convert'"
                  class="advanced-empty"
                  description="暂无高级设置"
                >
                  <template #extra><small>请在「常规」中配置计算方式和结果显示。</small></template>
                </NEmpty>
                <section v-if="store.result?.definition" class="settings-section">
                  <div class="section-title"><div><strong>只读身份诊断</strong><small>重命名、迁移和恢复不会改变产品字段身份</small></div></div>
                  <div class="two-column">
                    <label><span>fieldId</span><NInput :value="store.result.definition.identity.fieldId" readonly /></label>
                    <label><span>physicalName</span><NInput :value="store.result.definition.identity.physicalName" readonly /></label>
                    <label class="wide">
                      <span>数据源字段标识（只读）</span>
                      <NInput :value="store.result.definition.identity.providerFieldId" readonly />
                      <small>由存储引擎维护，用于诊断与迁移，普通使用无需修改。</small>
                    </label>
                  </div>
                </section>
                <section
                  v-if="!isComputedField && (store.capability?.supportsUnique || isTextual(store.draft.logicalType)
                    || ['number', 'date', 'dateTime', 'time', 'select', 'multiSelect', 'relation', 'geoPoint'].includes(store.draft.logicalType))"
                  class="settings-section"
                >
                  <div class="section-title"><div><strong>约束</strong><small>保存前会扫描现有数据</small></div></div>
                  <div v-if="store.capability?.supportsUnique" class="switch-row">
                    <div><strong>唯一</strong><small>产品空白值不参与唯一比较</small></div>
                    <NSwitch
                      :value="store.draft.constraints.unique.enabled"
                      @update:value="patchConstraint('unique', {
                        ...store.draft!.constraints.unique, enabled: $event,
                      })"
                    />
                  </div>
                  <div v-if="isTextual(store.draft.logicalType)" class="two-column">
                    <label><span>最短长度</span><NInputNumber
                      :value="store.draft.constraints.length.min"
                      :min="0" clearable
                      @update:value="patchConstraint('length', { ...store.draft!.constraints.length, min: $event })"
                    /></label>
                    <label><span>最长长度</span><NInputNumber
                      :value="store.draft.constraints.length.max"
                      :min="0" clearable
                      @update:value="patchConstraint('length', { ...store.draft!.constraints.length, max: $event })"
                    /></label>
                    <label class="wide"><span>正则表达式</span><NInput
                      :value="store.draft.constraints.pattern.value"
                      placeholder="留空表示不限制"
                      @update:value="patchConstraint('pattern', {
                        enabled: !!$event, value: $event,
                      })"
                    /></label>
                  </div>
                  <div v-if="store.draft.logicalType === 'number'" class="two-column">
                    <label><span>最小值</span><NInputNumber
                      :value="numericRange('min')" clearable
                      @update:value="patchConstraint('range', { ...store.draft!.constraints.range, min: $event })"
                    /></label>
                    <label><span>最大值</span><NInputNumber
                      :value="numericRange('max')" clearable
                      @update:value="patchConstraint('range', { ...store.draft!.constraints.range, max: $event })"
                    /></label>
                  </div>

                  <div v-if="store.draft.logicalType === 'number'" class="switch-row">
                    <div><strong>仅允许整数</strong><small>这是值约束，不会改变 binary64 存储</small></div>
                    <NSwitch
                      :value="store.draft.storage.options.onlyInt"
                      @update:value="patchStorage({ onlyInt: $event })"
                    />
                  </div>
                  <template v-if="store.draft.logicalType === 'number'">
                    <div class="two-column">
                      <label><span>小数位模式</span><NSelect
                        :value="store.draft.display.scaleMode"
                        :options="[{label:'最多',value:'max'},{label:'固定',value:'fixed'}]"
                        @update:value="patchDisplay({ scaleMode: $event })"
                      /></label>
                      <label><span>币种</span><NSelect
                        data-testid="advanced-display-currency"
                        :value="store.draft.display.currency"
                        :options="currencyOptions"
                        @update:value="patchDisplay({ currency: String($event) })"
                      /></label>
                      <label><span>百分比存储</span><NSelect
                        :value="store.draft.display.percentStorage"
                        :options="[{label:'比率',value:'ratio'},{label:'百分数',value:'percent'}]"
                        @update:value="patchDisplay({ percentStorage: $event })"
                      /></label>
                      <label><span>单位</span><NInput
                        :value="store.draft.display.unit ?? ''"
                        @update:value="patchDisplay({ unit: $event || null })"
                      /></label>
                    </div>
                    <div class="switch-row">
                      <div><strong>去除末尾零</strong></div>
                      <NSwitch
                        :value="store.draft.display.trimTrailingZeros"
                        @update:value="patchDisplay({ trimTrailingZeros: $event })"
                      />
                    </div>
                  </template>

                  <div
                    v-if="['date', 'dateTime', 'time'].includes(store.draft.logicalType)"
                    class="two-column"
                  >
                    <label><span>最早值</span><input class="temporal-input"
                      :type="temporalInputType" :step="temporalInputType === 'date' ? 1 : 0.001"
                      :value="temporalInputValue(store.draft.constraints.range.min)"
                      @change="patchConstraint('range', {
                        ...store.draft!.constraints.range, min: readTemporalInput($event),
                      })"
                    /></label>
                    <label><span>最晚值</span><input class="temporal-input"
                      :type="temporalInputType" :step="temporalInputType === 'date' ? 1 : 0.001"
                      :value="temporalInputValue(store.draft.constraints.range.max)"
                      @change="patchConstraint('range', {
                        ...store.draft!.constraints.range, max: readTemporalInput($event),
                      })"
                    /></label>
                  </div>

                  <div v-if="store.draft.logicalType === 'editor'" class="two-column">
                    <label><span>最大字节数</span><NInputNumber
                      :value="store.draft.storage.options.maxSize"
                      :min="1"
                      @update:value="patchStorage({ maxSize: $event ?? 1 })"
                    /></label>
                    <div class="switch-row compact">
                      <div><strong>转换 URL</strong></div>
                      <NSwitch
                        :value="store.draft.storage.options.convertURLs"
                        @update:value="patchStorage({ convertURLs: $event })"
                      />
                    </div>
                  </div>

                  <div v-if="['email', 'url'].includes(store.draft.logicalType)" class="two-column">
                    <label><span>仅允许域名</span><NDynamicTags
                      :value="[...store.draft.constraints.domains.only]"
                      @update:value="patchConstraint('domains', {
                        ...store.draft!.constraints.domains, only: $event,
                      })"
                    /></label>
                    <label><span>排除域名</span><NDynamicTags
                      :value="[...store.draft.constraints.domains.except]"
                      @update:value="patchConstraint('domains', {
                        ...store.draft!.constraints.domains, except: $event,
                      })"
                    /></label>
                  </div>

                  <div v-if="['select', 'multiSelect', 'relation'].includes(store.draft.logicalType)" class="two-column">
                    <label><span>最少选择</span><NInputNumber
                      :value="store.draft.constraints.selection.min"
                      :max="store.draft.logicalType === 'select' ? 1 : undefined" :min="0"
                      @update:value="patchConstraint('selection', {
                        ...store.draft!.constraints.selection, min: $event ?? 0,
                      })"
                    /></label>
                    <label><span>最多选择</span><NInputNumber
                      :value="store.draft.logicalType === 'select' ? 1 : store.draft.constraints.selection.max"
                      :disabled="store.draft.logicalType === 'select'" :min="1" clearable
                      @update:value="patchConstraint('selection', {
                        ...store.draft!.constraints.selection, max: $event,
                      })"
                    /></label>
                  </div>

                  <div v-if="store.draft.logicalType === 'geoPoint'" class="two-column">
                    <label><span>坐标显示小数位</span><NInputNumber
                      :value="store.draft.display.displayScale"
                      :min="0" :max="12"
                      @update:value="patchDisplay({ displayScale: $event ?? 6 })"
                    /></label>
                  </div>
                </section>

                <section v-if="store.draft.logicalType === 'file' && store.draft.file" class="settings-section">
                  <div class="section-title"><div><strong>附件限制</strong><small>永久清除会同时删除关联 blob</small></div></div>
                  <div class="two-column">
                    <label><span>最多文件数</span><NInputNumber
                      :value="store.draft.file.maxFiles" :min="1"
                      @update:value="patchFile({ maxFiles: $event ?? 1 })"
                    /></label>
                    <label><span>单文件最大字节</span><NInputNumber
                      :value="store.draft.file.maxBytesPerFile" :min="1"
                      @update:value="patchFile({ maxBytesPerFile: $event ?? 1 })"
                    /></label>
                    <label><span>允许的文件类型</span><NSelect multiple filterable tag clearable
                      placeholder="不限类型，可搜索或输入 MIME 类型"
                      :options="attachmentTypes"
                      :value="[...store.draft.file.allowedMimeTypes]"
                      @update:value="patchFile({ allowedMimeTypes: $event })"
                    /></label>
                    <label><span>缩略图规格</span><NDynamicTags
                      :value="[...store.draft.file.thumbs]"
                      @update:value="patchFile({ thumbs: $event })"
                    /></label>
                  </div>
                </section>

                <section v-if="store.draft.logicalType === 'json' && store.draft.json" class="settings-section">
                  <div class="section-title"><div><strong>JSON 结构</strong><small>默认值 null 与未启用默认值严格区分</small></div></div>
                  <div class="two-column">
                    <label><span>根类型</span><NSelect
                      :value="store.draft.json.rootType"
                      :options="['any','object','array','string','number','boolean','null'].map(value => ({label:value,value}))"
                      @update:value="patchJson({ rootType: $event as NonNullable<FieldDraftV2['json']>['rootType'] })"
                    /></label>
                    <label><span>最大字节数</span><NInputNumber
                      :value="store.draft.json.maxSize" :min="1"
                      @update:value="patchJson({ maxSize: $event ?? 1 })"
                    /></label>
                    <label><span>编辑模式</span><NSelect
                      :value="store.draft.display.mode"
                      :options="[{label:'代码',value:'code'},{label:'树形',value:'tree'}]"
                      @update:value="patchDisplay({ mode: $event })"
                    /></label>
                    <label><span>缩进</span><NSelect
                      :value="store.draft.display.indent ?? 2"
                      :options="[{label:'2 空格',value:2},{label:'4 空格',value:4}]"
                      @update:value="patchDisplay({ indent: $event })"
                    /></label>
                    <label class="wide"><span>JSON Schema</span><NInput
                      :value="jsonSchemaText"
                      type="textarea"
                      :autosize="{ minRows: 4, maxRows: 12 }"
                      @update:value="patchJSONText('schema', $event)"
                    /></label>
                  </div>
                  <NAlert v-if="jsonEditorError" type="error" :show-icon="false">
                    {{ jsonEditorError }}
                  </NAlert>
                </section>

                <section v-if="!isComputedField" class="settings-section">
                  <div class="switch-row">
                    <div><strong>在数据源后台突出显示</strong><small>仅影响 PocketBase 管理后台的字段展示，不改变 VibeTable 表格界面或数据。</small></div>
                    <NSwitch
                      :value="store.draft.storage.options.presentable"
                      @update:value="patchStorage({ presentable: $event })"
                    />
                  </div>
                </section>

                <section v-if="store.action === 'convert'" class="settings-section emphasis">
                  <div class="section-title"><div><strong>类型转换</strong><small>非空表将通过 shadow migration 执行</small></div></div>
                  <label><span>转换规则</span><NSelect
                    :value="store.conversionRule"
                    @update:value="store.setConversionRule"
                    :options="conversionRuleOptions"
                    placeholder="请选择明确的转换规则"
                  /></label>
                </section>

                <section class="danger-zone" v-if="store.isExisting">
                  <div><strong>危险区</strong><small>这些操作都必须先生成冻结计划</small></div>
              <div v-if="store.draft.relation && !store.isPairedRelation" class="switch-row">
                    <div>
                      <strong>目标删除时级联删除本表记录</strong>
                      <small>方向：目标表 → 当前表；计划会扫描影响记录和依赖</small>
                    </div>
                    <NSwitch
                      :value="store.draft.relation.deletePolicy === 'cascade'"
                      @update:value="patchRelation({
                        deletePolicy: $event ? 'cascade' : 'restrict',
                      })"
                    />
                  </div>
                  <NSpace>
                    <NButton secondary type="warning" @click="store.beginPlan('retire'); emit('plan')">
                      停用字段
                    </NButton>
                    <NButton secondary type="error" @click="store.beginPlan('purge'); emit('plan')">
                      永久清除
                    </NButton>
                  </NSpace>
                  <NInput
                    :value="store.backupReceipt"
                    placeholder="永久清除需要备份回执"
                    @update:value="store.setBackupReceipt"
                  />
                  <NInput
                    :value="store.confirmation"
                    placeholder="按计划要求输入文字确认"
                    @update:value="store.setConfirmation"
                  />
                </section>
              </NTabPane>
            </NTabs>

            <section v-if="store.plan" ref="planCard" class="plan-card" data-testid="field-change-plan">
              <div class="section-title">
                <div>
                  <strong>{{ store.plan.intent.action }} · {{ store.plan.classes.join(" / ") }}</strong>
                  <small data-testid="field-plan-expiry">请在 {{ planExpiresAtLocal }} 前保存（本地时区）</small>
                </div>
                <NTag
                  :type="planExpired ? 'warning' : store.plan.canApply ? 'success' : 'error'"
                  size="small"
                  class="plan-apply-status"
                  data-testid="field-plan-status"
                >
                  {{ planExpired ? "已过期，请重新预览" : store.plan.canApply ? "可应用" : "已阻止" }}
                </NTag>
              </div>
              <small class="plan-expiry-hint" data-testid="field-plan-expiry-hint">
                预览保留 5 分钟，过期后请重新预览。草稿和数据会保留。
              </small>
              <NAlert
                v-if="store.plan.before?.relation?.pairId && store.plan.intent.action !== 'update'"
                type="warning"
                :show-icon="false"
              >
                停用或永久清除此字段时，计划会同时处理另一端关联字段；任一端存在依赖都会阻止操作。
              </NAlert>
              <template v-if="store.plan.intent.relationPairPatch">
                <div data-testid="field-plan-source-change">
                  <strong>本端关联</strong>
                  <div>变更前：{{ relationPlanSummary(store.plan.before) }}</div>
                  <div>变更后：{{ relationPlanSummary(store.plan.after) }}</div>
                </div>
                <div
                  v-for="change in store.plan.relatedChanges"
                  :key="change.fieldId"
                  data-testid="field-plan-reciprocal-change"
                >
                  <strong>另一端关联</strong>
                  <div>变更前：{{ relationPlanSummary(change.before) }}</div>
                  <div>变更后：{{ relationPlanSummary(change.after) }}</div>
                </div>
              </template>
              <!-- 既有编号的重格式化与新建回填都通过同一迁移计划确认；
                   序列不变，仅格式更新。 -->
              <div v-if="store.plan.after?.autoNumber && autoNumberPlanStep" data-testid="auto-number-backfill-preview">
                <strong>按记录 ID 升序原子{{ store.plan.intent.action === "create" ? "回填" : "重格式化" }} {{ store.plan.impact.records }} 条记录</strong>
                <p>取消不会改变既有编号；不会按当前网格排序编号。</p>
                <div v-for="sample in autoNumberPreview" :key="sample.recordId">{{ sample.recordId }} → {{ sample.value }}</div>
              </div>
              <div class="impact-grid">
                <span><b>{{ store.plan.impact.records }}</b>记录</span>
                <span><b>{{ store.plan.impact.missing }}</b>空白</span>
                <span><b>{{ store.plan.impact.ambiguous }}</b>歧义</span>
                <span><b>{{ store.plan.impact.dependencies.length }}</b>依赖</span>
              </div>
              <NAlert
                v-if="store.plan.impact.failures.length !== 0"
                type="error"
                :show-icon="false"
              >
                <strong>不兼容样本</strong>
                <div v-for="sample in store.plan.impact.failures" :key="sample.recordId">
                  {{ sample.recordId }} · {{ sample.reason }}
                </div>
              </NAlert>
              <NAlert v-for="warning in store.plan.warnings" :key="warning.code + warning.path" type="warning" :show-icon="false">
                  {{ fieldServiceErrorHint(warning.code) ?? warning.message }}
              </NAlert>
              <NAlert v-for="item in store.plan.errors" :key="item.code + item.path" type="error" :show-icon="false">
                  {{ fieldServiceErrorHint(item.code) ?? item.message }}
              </NAlert>
              <NCheckbox
                v-for="item in store.plan.confirmations"
                :key="item"
                :checked="store.confirmations.includes(item)"
                @update:checked="checked => store.confirmations = checked
                  ? [...store.confirmations, item]
                  : store.confirmations.filter(value => value !== item)"
              >
                我已确认：{{ confirmationLabel(item) }}
              </NCheckbox>
            </section>

            <section v-if="store.migration || store.phase === 'migrating'" class="migration-card">
              <div class="section-title">
                <div><strong>{{ t("pluginMigration.label") }} · {{ store.migration?.phase ?? "planned" }}</strong></div>
                <NTag size="small">{{ store.migration?.processed ?? 0 }} / {{ store.migration?.total ?? 0 }}</NTag>
              </div>
              <NProgress type="line" :percentage="progress" :processing="store.phase === 'migrating'" />
              <NButton
                v-if="store.migration?.canCancel"
                secondary type="warning"
                @click="emit('cancelMigration')"
              >
                取消迁移
              </NButton>
            </section>
          </template>
        </NTabPane>

        <NTabPane name="recycle" tab="回收站">
          <div class="recycle-head">
            <div><strong>已停用字段</strong><small>恢复会保留原字段身份与数据</small></div>
            <NButton size="small" quaternary @click="emit('loadRecycleBin')"><RefreshCw :size="14" />刷新</NButton>
          </div>
          <NEmpty v-if="store.recycled.length === 0" description="回收站为空" />
          <article v-for="field in store.recycled" :key="field.identity.fieldId" class="recycle-item">
            <div><ArchiveRestore :size="16" /><span><strong>{{ field.displayName }}</strong><small>{{ typeLabel(field.logicalType) }}</small></span></div>
            <NButton size="small" secondary @click="emit('restore', field.identity.fieldId)">恢复</NButton>
          </article>
        </NTabPane>
      </NTabs>

      <template #footer>
        <div class="drawer-footer">
          <span v-if="store.dirty" class="dirty-dot">● 有未保存更改</span>
          <NSpace>
            <NButton data-testid="field-close-button" @click="requestClose">关闭</NButton>
            <NButton
              secondary
              :disabled="!store.canPlan"
              :loading="store.phase === 'planning'"
              data-testid="field-plan-button"
              @click="emit('plan')"
            >
              预览变更
            </NButton>
            <NButton
              type="primary"
              :disabled="planExpired || !store.canApply"
              :loading="store.phase === 'applying'"
              data-testid="field-apply-button"
              @click="emit('apply')"
            >
              保存字段变更
            </NButton>
          </NSpace>
        </div>
      </template>
    </NDrawerContent>
  </NDrawer>
</template>

<style scoped>
.drawer-heading,.section-title,.drawer-footer,.recycle-head,.switch-row {
  display:flex;align-items:center;justify-content:space-between;gap:16px;
}
.drawer-heading>div:not(.n-tag),.section-title>div:not(.n-tag):not(.n-switch),.recycle-head>div:not(.n-tag):not(.n-switch),.switch-row>div:not(.n-tag):not(.n-switch) {
  display:flex;flex-direction:column;gap:3px;
}
.drawer-heading strong{font-size:18px}
small{color:var(--vt-fg-muted);line-height:1.4}.top-alert{margin-bottom:14px}
.loading-card,.identity-card,.settings-section,.plan-card,.migration-card,.recycle-item {
  border:1px solid var(--vt-border);border-radius:14px;background:var(--vt-bg-elevated);
}
.loading-card{display:grid;gap:10px;padding:18px}.identity-card{padding:16px;display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:8px}
.recommended-action{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0 0 8px}.recommended-action small{color:var(--vt-fg-muted)}
label{display:flex;flex-direction:column;gap:7px;font-size:12px;font-weight:650}.wide{grid-column:1/-1}
.settings-section,.plan-card,.migration-card{padding:16px;margin:12px 0;display:grid;gap:14px}
.two-column{display:grid;grid-template-columns:1fr 1fr;gap:12px}.default-editor{padding:12px;border-radius:10px;background:var(--vt-bg-subtle)}
.temporal-input{box-sizing:border-box;width:100%;height:34px;padding:0 10px;background:var(--vt-bg);color:var(--vt-fg);border:1px solid var(--vt-border);border-radius:var(--vt-radius-md)}
.value-note{display:flex;align-items:center;gap:7px;padding:9px 12px;border-radius:8px;background:var(--vt-bg-subtle)}
.value-note svg{color:var(--vt-fg-accent);flex:none}
.advanced-empty{margin:16px 0;padding:32px 12px;border:1px dashed var(--vt-border);border-radius:12px;background:var(--vt-bg-subtle)}
.display-preview{display:grid;gap:4px;padding:10px 12px;border:1px dashed var(--vt-border);border-radius:10px;background:var(--vt-bg-subtle)}
.display-preview>code{font-size:15px}
.display-preview>.preview-hint{color:var(--vt-fg-muted)}
.option-row{display:grid;grid-template-columns:34px 1fr auto;gap:8px;align-items:center}.option-row input[type=color]{width:30px;height:30px;border:0;background:none}
.emphasis{border-color:color-mix(in srgb,var(--vt-fg-accent) 45%,var(--vt-border))}
.danger-zone{display:grid;gap:12px;margin-top:18px;padding:16px;border:1px solid color-mix(in srgb,#ef4444 40%,var(--vt-border));border-radius:14px;background:color-mix(in srgb,#ef4444 5%,var(--vt-bg-elevated))}
.danger-zone>div:first-child{display:flex;flex-direction:column;gap:3px}.impact-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.impact-grid span{display:flex;flex-direction:column;padding:10px;background:var(--vt-bg-subtle);border-radius:10px}.impact-grid b{font-size:18px}
.recycle-head{margin:14px 0}.recycle-item{display:flex;align-items:center;justify-content:space-between;padding:12px;margin-bottom:8px}
.recycle-item>div{display:flex;align-items:center;gap:10px}.recycle-item span{display:flex;flex-direction:column}
.drawer-footer{width:100%;font-size:12px;color:var(--vt-fg-muted)}.dirty-dot{color:#d97706}
.drawer-footer>:deep(.n-space){margin-left:auto}
.close-confirm{display:flex;align-items:center;justify-content:space-between;gap:14px;margin:12px 0;padding:14px;border:1px solid color-mix(in srgb,#d97706 45%,var(--vt-border));border-radius:14px;background:color-mix(in srgb,#d97706 7%,var(--vt-bg-elevated))}
.close-confirm>div{display:flex;flex-direction:column;gap:3px}
.name-duplicate-hint{color:#d97706}
/* 计划状态标签相对多行头部垂直居中，且不被 >div 列布局破自身的内部居中。 */
.plan-apply-status{align-self:center}
.auto-number-sample{font-family:Consolas,"SFMono-Regular",monospace;font-size:13px}
@media(max-width:720px){.identity-card,.two-column{grid-template-columns:1fr}.wide{grid-column:auto}.impact-grid{grid-template-columns:1fr 1fr}.drawer-footer{align-items:flex-start;flex-direction:column}}
</style>
