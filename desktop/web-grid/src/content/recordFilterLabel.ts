import type { ColumnSchema, FilterCondition, FilterExpression, SchemaSnapshot } from "@/contracts";
import { gridStateNumberText } from "@/contracts/gridStateJson";
import { t } from "@/i18n";
import type { useRelationLookupService } from "@/services/relationLookupService";
import type { RecordFileSource } from "./recordFileSource";

export type FilterLookup = Pick<ReturnType<typeof useRelationLookupService>, "describeCollection" | "searchTargets" | "onTargetChanged">;

interface RelationLabels {
  readonly columns: readonly ColumnSchema[];
  readonly values: ReadonlyMap<string, string>;
}

export type FilterLabels = ReadonlyMap<string, RelationLabels>;

function termsOf(filters: readonly FilterExpression[]): FilterCondition[] {
  return filters.flatMap(filter => "filters" in filter ? termsOf(filter.filters) : [filter]);
}

// Only fields explicitly used by this confirmed query participate. A dotted
// condition on JSON is a property path, not a request for another table.
export function relationFilters(source: RecordFileSource): FilterCondition[] {
  const fields = new Set(source.fields.filter(field => field.kind === "relation").map(field => field.name));
  return termsOf(source.scope.filters).filter(term =>
    fields.has(term.field.split(".")[0]!) && (term.field.includes(".") || term.value != null));
}

// One source schema, one schema per distinct related table, and only the
// explicit IDs in a relation criterion. Never enumerate the matching rows.
export async function readFilterLabels(
  source: RecordFileSource, terms: readonly FilterCondition[], lookup: FilterLookup, current: () => boolean,
  trackTarget?: (table: string) => void,
): Promise<FilterLabels> {
  const labels = new Map<string, RelationLabels>();
  const schema = await lookup.describeCollection(source.scope.tableId);
  if (!current() || schema.collection !== source.scope.tableId) return labels;
  const tables = new Map<string, SchemaSnapshot>([[schema.collection, schema]]);
  for (const name of new Set(terms.map(term => term.field.split(".")[0]!))) {
    const column = source.fields.find(field => field.name === name);
    if (!column?.relationId || !column.fieldId) continue;
    const relation = schema.normalizedRelations.find(item => item.sourceCollection === schema.collection
      && item.relationId === column.relationId && item.fieldRef === name && item.state !== "invalid");
    const table = relation?.relatedCollection;
    if (!table || !schema.columns.some(field => field.name === name && field.fieldId === column.fieldId
      && field.relationId === column.relationId)) continue;

    let columns: readonly ColumnSchema[] = [];
    if (terms.some(term => term.field.startsWith(name + "."))) {
      const target = tables.get(table) ?? await lookup.describeCollection(table);
      if (!current()) return labels;
      if (target.collection !== table) continue;
      tables.set(table, target);
      columns = target.columns;
    }

    const values = new Map<string, string>();
    const ids = new Set(terms.filter(term => term.field === name)
      .flatMap(term => Array.isArray(term.value) ? term.value : [term.value])
      .filter((value): value is string => typeof value === "string" && !!value));
    if (ids.size) {
      // A rename during this request must invalidate even the first reply.
      trackTarget?.(table);
      const result = await lookup.searchTargets({ relationId: column.relationId, targetItemIds: [...ids] });
      if (!current()) return labels;
      for (const item of result.items) {
        if (item.collection === table && ids.has(item.itemId) && item.label && item.label !== item.itemId) {
          values.set(item.itemId, item.label);
        }
      }
    }
    labels.set(name, { columns, values });
  }
  return labels;
}

function escapeText(label: string): string {
  return label.replace(/[\\“”]/g, "\\$&");
}

function operand(value: unknown, column?: ColumnSchema, relation?: RelationLabels): string | null {
  if (typeof value === "boolean") return t(value ? "files.results.true" : "files.results.false");
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return gridStateNumberText(value);
  let label: string | undefined = value;
  if (column?.kind === "relation") label = relation?.values.get(value);
  else if (column?.filterInput === "select" || column?.filterInput === "multiSelect" || column?.enumOptions?.length) {
    label = column.enumOptions?.find(option => option.optionId === value)?.label
      ?? column.filterOptions?.find(option => option.value === value)?.label;
  }
  if (label == null) return null;
  return "“" + escapeText(label) + "”";
}

function conditionLabel(term: FilterCondition, source: RecordFileSource, labels: FilterLabels): string {
  const [name, ...path] = term.field.split(".");
  const root = source.fields.find(field => field.name === name);
  const unknown = t("files.results.unavailableRule");
  if (!root?.title) return unknown;
  let title = root.title;
  let column: ColumnSchema | undefined = root;
  const relation = labels.get(root.name);
  if (path.length) {
    if (root.kind === "relation" && path.length === 1) {
      column = relation?.columns.find(field => field.name === path[0]);
      if (!column?.title) return unknown;
      title += " → " + column.title;
    } else if (root.kind !== "relation" && root.dataType === "json") {
      title += " → " + path.join(" → ");
      column = undefined;
    } else return unknown;
  }
  const operator = t("files.filter.operator." + term.operator);
  const prefix = title + " " + operator;
  if (term.operator === "is_null" || term.operator === "is_not_null") return prefix;
  const values: unknown[] = Array.isArray(term.value) ? term.value : [term.value];
  const parts = values.map(value => operand(value, column, path.length ? undefined : relation));
  if (!parts.length || parts.includes(null)) return title + " · " + unknown;
  const separator = term.operator === "between" ? t("files.results.between") : ", ";
  return prefix + " " + parts.join(separator);
}

export function recordFilterLabel(source: RecordFileSource, labels: FilterLabels): string {
  // The authority combines top-level terms left to right. A group, in
  // contrast, overrides the connectors of its immediate children.
  function expression(filters: readonly FilterExpression[], group?: "AND" | "OR"): string {
    let previous: "AND" | "OR" | undefined;
    let result = "";
    for (const filter of filters) {
      let part: string;
      if ("filters" in filter) {
        part = expression(filter.filters, filter.groupLogic ?? "AND");
        if (filter.filters.length > 1) part = "(" + part + ")";
      } else part = conditionLabel(filter, source, labels);
      if (!result) { result = part; continue; }
      const logic = group ?? filter.logic ?? "AND";
      if (previous && previous !== logic) result = "(" + result + ")";
      result += " " + t(logic === "OR" ? "files.results.or" : "files.results.and") + " " + part;
      previous = logic;
    }
    return result;
  }

  const { keyword, filters } = source.scope;
  const text = keyword && t("files.results.keyword", { keyword: escapeText(keyword) });
  const query = expression(filters);
  if (text && query) return text + " " + t("files.results.and") + " (" + query + ")";
  return text || query || t("files.results.all");
}
