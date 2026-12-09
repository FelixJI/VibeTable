<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { NButton, NCheckbox, NIcon, NInput, NInputNumber, NPopover, NSelect } from "naive-ui";
import { ArrowDownUp, EyeOff, Filter, Layers3, Sigma } from "@lucide/vue";
import type {
  ColumnSchema,
  FilterExpression,
  GroupCondition,
  SummaryCondition,
  SortCondition,
  LookupDefinition,
  NormalizedRelationDescriptor,
  RelationTargetRef,
} from "@/contracts";
import FilterTreeEditor from "./FilterTreeEditor.vue";
import { cloneFilterExpressions } from "@/stores/viewQueryStore";
import { t } from "@/i18n";

const props = defineProps<{
  columns: readonly ColumnSchema[];
  sorts?: readonly SortCondition[];
  filters: readonly FilterExpression[];
  groups: readonly GroupCondition[];
  summaries: readonly SummaryCondition[];
  visibleFields: readonly string[];
  keyword?: string;
  frozenFields?: readonly string[];
  presentationError?: string;
  disabled?: boolean;
  density?: "compact" | "comfortable";
  relations?: readonly NormalizedRelationDescriptor[];
  lookups?: readonly LookupDefinition[];
  searchRelationTargets?: (relationId: string, query: string) => Promise<readonly RelationTargetRef[]>;
}>();
const emit = defineEmits<{ change: [value: {
  sorts?: SortCondition[];
  filters: FilterExpression[];
  groups: GroupCondition[];
  summaries: SummaryCondition[];
  visibleFields: string[];
}]; keywordChange: [keyword: string]; freeze: [field: string, frozen: boolean];
  densityChange: [density: "compact" | "comfortable"]; reloadPresentation: [] }>();

const draftFilters = ref<FilterExpression[]>([]);
const draftGroups = ref<GroupCondition[]>([]);
const draftSummaries = ref<SummaryCondition[]>([]);
const draftVisible = ref<string[]>([]);
const fieldSearch = ref("");
const visibilityOpen = ref(false);
const sortOpen = ref(false);
const draftSorts = ref<SortCondition[]>([]);
const sortOptions = computed(() => props.columns.map(column => ({ value: column.name, label: column.title })));
function openSorting(show: boolean): void {
  if (show) draftSorts.value = (props.sorts ?? []).map(sort => ({ ...sort }));
  sortOpen.value = show;
}
function addSort(): void {
  const option = sortOptions.value.find(item => !draftSorts.value.some(sort => sort.field === item.value));
  if (option && draftSorts.value.length < 16) draftSorts.value.push({ field: option.value, direction: "asc" });
}
function updateSort(index: number, patch: Partial<SortCondition>): void {
  draftSorts.value = draftSorts.value.map((sort, i) => index === i ? { ...sort, ...patch } : sort);
}
function applySorts(): void {
  commitPatch({ sorts: draftSorts.value.map(sort => ({ ...sort })) });
  sortOpen.value = false;
}
const relationsById = computed(() => new Map(
  (props.relations ?? []).map(relation => [relation.relationId, relation]),
));
const lookupsById = computed(() => new Map(
  (props.lookups ?? []).map(lookup => [lookup.lookupId, lookup]),
));
const groupColumns = computed(() => props.columns.filter((column) => {
  if (column.kind === "attachment" || column.dataType === "json") return false;
  if (column.kind === "relation") {
    return !!column.relationId && relationsById.value.get(column.relationId)?.kind === "m2o";
  }
  if (column.kind === "lookup") {
    return !!column.lookupId && lookupsById.value.get(column.lookupId)?.outputType !== "json";
  }
  return true;
}));
const groupOptions = computed(() => groupColumns.value.map((column) => ({ label: column.title, value: column.name })));
const numericOptions = computed(() => props.columns
  .filter((column) => column.dataType === "integer" || column.dataType === "decimal")
  .map((column) => ({ label: column.title, value: column.name })));
const hiddenCount = computed(() => Math.max(props.columns.length - props.visibleFields.length, 0));
const filteredFields = computed(() => {
  const keyword = fieldSearch.value.trim().toLocaleLowerCase();
  if (!keyword) return props.columns;
  return props.columns.filter(column => column.title.toLocaleLowerCase().includes(keyword));
});

watch(() => [props.filters, props.groups, props.summaries] as const, () => {
  draftFilters.value = cloneFilterExpressions(props.filters);
  draftGroups.value = [...props.groups];
  draftSummaries.value = [...props.summaries];
}, { immediate: true, deep: true });

// 冻结列等异步保存回显会把全部 props 换成同值新数组：可见草稿若随上面
// 一起重置，用户未应用的显示勾选会被回显静默吞掉；只有集合语义确变
// 才同步。源取副本使 in-place 变更也能拿到旧集合。
watch(() => [...props.visibleFields], (fields, previous) => {
  if (previous !== undefined) {
    const previousSet = new Set(previous);
    if (fields.length === previous.length && previousSet.size === fields.length
      && fields.every(field => previousSet.has(field))) return;
  }
  draftVisible.value = [...fields];
}, { immediate: true });

/**
 * 每个面板只提交自己的关注点：任一面板应用时，其他已生效状态
 * （尤其是显示字段/筛选/分组）必须原样回传，否则一个面板会把另一个
 * 面板中尚未应用的草稿一起提交，造成“应用筛选却隐藏了其他字段”。
 */
function commitPatch(patch: Partial<{
  sorts?: SortCondition[];
  filters: FilterExpression[];
  groups: GroupCondition[];
  summaries: SummaryCondition[];
  visibleFields: string[];
}>): void {
  emit("change", {
    filters: cloneFilterExpressions(props.filters),
    groups: [...props.groups].slice(0, 2),
    summaries: [...props.summaries].slice(0, 3),
    visibleFields: [...props.visibleFields],
    ...patch,
  });
}
function addGroup(): void {
  const field = groupOptions.value[0]?.value;
  if (!field || draftGroups.value.length >= 2) return;
  draftGroups.value = [...draftGroups.value, { field, direction: "asc", bucket: "value" }];
}
function updateGroup(index: number, patch: Partial<GroupCondition>): void {
  draftGroups.value = draftGroups.value.map((group, groupIndex) => groupIndex === index ? { ...group, ...patch } : group);
}
function addSummary(): void {
  const field = numericOptions.value[0]?.value;
  if (!field || draftSummaries.value.length >= 3) return;
  draftSummaries.value = [...draftSummaries.value, { field, function: "sum" }];
}
function updateSummary(index: number, patch: Partial<SummaryCondition>): void {
  draftSummaries.value = draftSummaries.value.map((summary, summaryIndex) => summaryIndex === index ? { ...summary, ...patch } : summary);
}
function toggleField(field: string, checked: boolean): void {
  draftVisible.value = checked
    ? [...new Set([...draftVisible.value, field])]
    : draftVisible.value.filter((item) => item !== field);
}
function showFields(fields: readonly string[]): void {
  draftVisible.value = [...new Set([...draftVisible.value, ...fields])];
}
function hideFields(fields: readonly string[]): void {
  const hidden = new Set(fields);
  draftVisible.value = draftVisible.value.filter(field => !hidden.has(field));
}
function isDateField(field: string): boolean {
  const dataType = props.columns.find((column) => column.name === field)?.dataType;
  return dataType === "date" || dataType === "datetime";
}
function isNumericField(field: string): boolean {
  const dataType = props.columns.find((column) => column.name === field)?.dataType;
  return dataType === "integer" || dataType === "decimal";
}
</script>

<template>
  <div class="view-controls" aria-label="视图查询工具" data-testid="view-query-controls" :inert="disabled" :aria-busy="disabled">
    <NInput :value="keyword ?? ''" size="small" clearable :maxlength="256"
      :placeholder="t('grid.presentation.search')" :aria-label="t('grid.presentation.search')"
      data-testid="view-keyword" class="view-keyword"
      @update:value="value => emit('keywordChange', value)" />
    <NSelect :value="density ?? 'comfortable'" size="small" class="view-density" data-testid="view-density"
      :aria-label="t('grid.presentation.density')"
      :options="[{ label: t('settings.density.compact'), value: 'compact' }, { label: t('settings.density.comfortable'), value: 'comfortable' }]"
      @update:value="value => emit('densityChange', value)" />
    <NPopover v-if="presentationError" trigger="click">
      <template #trigger><NButton size="tiny" type="warning" data-testid="grid-state-error">{{ t('grid.presentation.error') }}</NButton></template>
      <p>{{ presentationError }}</p>
      <NButton size="small" data-testid="grid-state-reload" @click="emit('reloadPresentation')">{{ t('grid.presentation.reload') }}</NButton>
    </NPopover>
    <NPopover trigger="click" placement="bottom-start" :show-arrow="false">
      <template #trigger>
        <NButton size="tiny" quaternary data-testid="view-filter-trigger">
          <template #icon><NIcon><Filter /></NIcon></template>
          筛选 <b v-if="filters.length">{{ filters.length }}</b>
        </NButton>
      </template>
      <div class="control-card control-card--wide">
        <header><strong>筛选记录</strong><span>最多 3 级、50 个条件</span></header>
        <FilterTreeEditor
          :nodes="draftFilters"
          :columns="columns"
          :relations="relations"
          :search-relation-targets="searchRelationTargets"
          @update="nodes => draftFilters = nodes"
          @commit="() => commitPatch({ filters: cloneFilterExpressions(draftFilters) })"
        />
        <footer><NButton size="small" type="primary" data-testid="view-filter-apply" @click="() => commitPatch({ filters: cloneFilterExpressions(draftFilters) })">应用</NButton></footer>
      </div>
    </NPopover>

    <NPopover trigger="click" placement="bottom-start" :show-arrow="false">
      <template #trigger>
        <NButton size="tiny" quaternary data-testid="view-group-trigger">
          <template #icon><NIcon><Layers3 /></NIcon></template>
          分组 <b v-if="groups.length">{{ groups.length }}</b>
        </NButton>
      </template>
      <div class="control-card">
        <header><strong>只读分组</strong><span>基于完整筛选结果，最多两级</span></header>
        <div v-for="(group, index) in draftGroups" :key="index" class="config-row">
          <NSelect :data-testid="`view-group-field-${index}`" size="small" :value="group.field" :options="groupOptions" @update:value="field => updateGroup(index, { field, bucket: 'value', numberInterval: null })" />
          <NSelect size="small" :value="group.direction ?? 'asc'" :options="[{ label: '升序', value: 'asc' }, { label: '降序', value: 'desc' }]" @update:value="direction => updateGroup(index, { direction })" />
          <NSelect v-if="isDateField(group.field)" size="small" :value="group.bucket ?? 'value'" :options="[{ label: '精确值', value: 'value' }, { label: '年', value: 'year' }, { label: '季度', value: 'quarter' }, { label: '月', value: 'month' }, { label: '周', value: 'week' }, { label: '日', value: 'day' }, { label: '小时', value: 'hour' }]" @update:value="bucket => updateGroup(index, { bucket })" />
          <NSelect v-else-if="isNumericField(group.field)" size="small" :value="group.bucket ?? 'value'" :options="[{ label: '精确值', value: 'value' }, { label: '数值区间', value: 'number' }]" @update:value="bucket => updateGroup(index, { bucket, numberInterval: bucket === 'number' ? (group.numberInterval ?? 10) : null })" />
          <NInputNumber v-if="group.bucket === 'number'" size="small" :value="group.numberInterval ?? 10" :min="0.000001" :show-button="false" aria-label="数值分组间隔" @update:value="numberInterval => updateGroup(index, { numberInterval })" />
          <NButton size="tiny" quaternary aria-label="删除分组" @click="draftGroups = draftGroups.filter((_, i) => i !== index)">×</NButton>
        </div>
        <NButton size="tiny" secondary :disabled="draftGroups.length >= 2 || !groupOptions.length" @click="addGroup">＋ 分组字段</NButton>
        <footer><NButton size="small" type="primary" data-testid="view-group-apply" @click="() => commitPatch({ groups: draftGroups.slice(0, 2) })">应用</NButton></footer>
      </div>
    </NPopover>

    <NPopover trigger="click" placement="bottom-start" :show-arrow="false">
      <template #trigger>
        <NButton size="tiny" quaternary data-testid="view-summary-trigger">
          <template #icon><NIcon><Sigma /></NIcon></template>
          汇总 <b v-if="summaries.length">{{ summaries.length }}</b>
        </NButton>
      </template>
      <div class="control-card">
        <header><strong>组内汇总</strong><span>数值字段，最多三个</span></header>
        <div v-for="(summary, index) in draftSummaries" :key="index" class="config-row config-row--summary">
          <NSelect size="small" :value="summary.field" :options="numericOptions" @update:value="field => updateSummary(index, { field })" />
          <NSelect size="small" :value="summary.function" :options="[{ label: '求和', value: 'sum' }, { label: '平均', value: 'avg' }, { label: '最小', value: 'min' }, { label: '最大', value: 'max' }]" @update:value="fn => updateSummary(index, { function: fn })" />
          <NButton size="tiny" quaternary aria-label="删除汇总" @click="draftSummaries = draftSummaries.filter((_, i) => i !== index)">×</NButton>
        </div>
        <NButton size="tiny" secondary :disabled="draftSummaries.length >= 3 || !numericOptions.length" @click="addSummary">＋ 汇总字段</NButton>
        <footer><NButton size="small" type="primary" data-testid="view-summary-apply" @click="() => commitPatch({ summaries: draftSummaries.slice(0, 3) })">应用</NButton></footer>
      </div>
    </NPopover>

    <NPopover :show="sortOpen" trigger="click" placement="bottom-start" :show-arrow="false" @update:show="openSorting">
      <template #trigger>
        <NButton size="tiny" quaternary data-testid="view-sort-trigger">
          <template #icon><NIcon><ArrowDownUp /></NIcon></template>
          排序 <b v-if="sorts?.length">{{ sorts.length }}</b>
        </NButton>
      </template>
      <div class="control-card">
        <header><strong>排序优先级</strong><span>从上到下依次比较</span></header>
        <div v-for="(sort, index) in draftSorts" :key="index" class="config-row config-row--summary">
          <NSelect size="small" :aria-label="'排序字段 ' + (index + 1)" :value="sort.field"
            :options="sortOptions.filter(option => !draftSorts.some((other, i) => i !== index && other.field === option.value))"
            @update:value="field => updateSort(index, { field })" />
          <NSelect size="small" aria-label="排序方向" :value="sort.direction ?? 'asc'"
            :options="[{ label: '升序', value: 'asc' }, { label: '降序', value: 'desc' }]"
            @update:value="direction => updateSort(index, { direction })" />
          <NButton size="tiny" quaternary aria-label="删除排序条件" @click="draftSorts.splice(index, 1)">×</NButton>
        </div>
        <div class="field-actions">
          <NButton size="tiny" secondary :disabled="draftSorts.length >= Math.min(16, sortOptions.length)" @click="addSort">＋ 排序字段</NButton>
          <NButton size="tiny" quaternary :disabled="!draftSorts.length" @click="draftSorts = []">恢复原有顺序</NButton>
        </div>
        <footer><NButton size="small" type="primary" data-testid="view-sort-apply" @click="applySorts">应用</NButton></footer>
      </div>
    </NPopover>
    <NPopover v-model:show="visibilityOpen" trigger="click" placement="bottom-start" :show-arrow="false">
      <template #trigger>
        <NButton size="tiny" quaternary data-testid="view-hidden-trigger">
          <template #icon><NIcon><EyeOff /></NIcon></template>
          隐藏 <b v-if="hiddenCount">{{ hiddenCount }}</b>
        </NButton>
      </template>
      <div class="control-card field-card">
        <header><strong>显示字段</strong><span>冻结后，左右滚动时仍能看到该列</span></header>
        <NInput v-model:value="fieldSearch" size="small" clearable placeholder="搜索字段" data-testid="view-hidden-search" />
        <div class="field-actions">
          <NButton size="tiny" secondary data-testid="view-hidden-show-filtered" @click="showFields(filteredFields.map(column => column.name))">批量显示</NButton>
          <NButton size="tiny" quaternary data-testid="view-hidden-hide-filtered" @click="hideFields(filteredFields.map(column => column.name))">批量隐藏</NButton>
          <NButton size="tiny" quaternary data-testid="view-hidden-show-all" @click="showFields(columns.map(column => column.name))">显示全部</NButton>
        </div>
        <div class="field-choice" v-for="column in filteredFields" :key="column.name">
          <NCheckbox :checked="draftVisible.includes(column.name)" @update:checked="checked => toggleField(column.name, checked)">{{ column.title }}</NCheckbox>
          <NCheckbox :checked="frozenFields?.includes(column.name) ?? false"
            :data-testid="`view-freeze-${column.name}`"
            @update:checked="checked => emit('freeze', column.name, checked)">{{ t('grid.presentation.freeze') }}</NCheckbox>
        </div>
        <footer><NButton size="small" type="primary" data-testid="view-hidden-apply" @click="commitPatch({ visibleFields: [...draftVisible] }); visibilityOpen = false">应用</NButton></footer>
      </div>
    </NPopover>
  </div>
</template>

<style scoped>
.view-controls { display: flex; min-height: 34px; align-items: center; gap: 2px; padding: 3px 10px; border-bottom: 1px solid var(--vt-border); background: var(--vt-bg); }
.view-keyword { width: 180px; flex: 0 0 180px; }
.view-density { width: auto; min-width: 95px; flex: 0 0 auto; }
.view-controls b { min-width: 17px; padding: 0 5px; border-radius: 999px; color: var(--vt-fg-accent-strong); background: var(--vt-color-primary-50); font-size: 10px; line-height: 17px; }
.control-card { display: grid; width: 390px; gap: 10px; padding: 3px; }
.control-card--wide { width: min(560px, calc(100vw - 36px)); }
.control-card header { display: flex; align-items: baseline; justify-content: space-between; gap: 14px; padding-bottom: 8px; border-bottom: 1px solid var(--vt-border); }
.control-card header span { color: var(--vt-fg-muted); font-size: var(--vt-font-caption); }
.control-card footer { display: flex; justify-content: flex-end; padding-top: 8px; border-top: 1px solid var(--vt-border); }
.config-row { display: grid; grid-template-columns: minmax(150px, 1fr) 92px minmax(100px, auto) 26px; gap: 6px; }
.config-row--summary { grid-template-columns: minmax(170px, 1fr) 110px 26px; }
.field-card { width: 280px; max-height: 420px; overflow: auto; }
.field-actions { display: flex; flex-wrap: wrap; gap: 4px; }
.field-choice { display: flex; justify-content: space-between; min-height: 30px; align-items: center; gap: 9px; padding: 0 6px; border-radius: var(--vt-radius-sm); }
.field-choice:hover { background: var(--vt-bg-subtle); }
@media (max-width: 720px) {
  .view-controls { overflow-x: auto; }
  .control-card { width: min(390px, calc(100vw - 36px)); }
}
</style>
