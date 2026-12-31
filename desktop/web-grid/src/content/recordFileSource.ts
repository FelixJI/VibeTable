import { cloneGridQuery, unverifiedFilterNumbers } from "@/contracts/gridStateJson";
import type { ColumnSchema, FilterExpression, QuerySnapshot, RecordDocumentScope, TableQuery } from "@/contracts";

export interface RecordFileSource {
  readonly workspaceScope: string;
  readonly title: string;
  // Return-only state. Never part of the document query or its cursor.
  readonly presetId?: string | null;
  readonly fields: readonly ColumnSchema[];
  readonly scope: RecordDocumentScope;
  readonly labelFields?: readonly string[];
  readonly ordering?: Pick<TableQuery, "sorts" | "groups" | "summaries">;
}

// The table compiler fills both logic defaults and normalizes the connectors
// of group children. Compare the predicates, not the pagination or ordering.
function sameFilters(
  wanted: readonly FilterExpression[],
  applied: unknown,
  group?: "AND" | "OR",
): boolean {
  if (applied === undefined) return wanted.length === 0;
  if (!Array.isArray(applied) || wanted.length !== applied.length) return false;
  return wanted.every((filter, index) => {
    const item: unknown = applied[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const current = item as Record<string, unknown>;
    // A leading connector is ignored, even if this term used to be second.
    const logic = index === 0 ? "AND" : group ?? filter.logic ?? "AND";
    if (logic !== (current.logic ?? "AND")) return false;
    if ("filters" in filter) {
      const mode = filter.groupLogic ?? "AND";
      return mode === (current.groupLogic ?? "AND") && sameFilters(filter.filters, current.filters, mode);
    }
    if ("filters" in current || current.field !== filter.field || current.operator !== filter.operator) return false;
    // Saved presets supply null for operators whose query snapshot omits the operand.
    if (filter.operator === "is_null" || filter.operator === "is_not_null") {
      return current.value == null && filter.value == null;
    }
    return JSON.stringify(current.value) === JSON.stringify(filter.value);
  });
}

export function recordLabelFields(columns: readonly ColumnSchema[], visibleFields: readonly string[]): string[] {
  return visibleTextFieldIds(columns, visibleFields).slice(0, 2);
}

export function visibleTextFieldIds(columns: readonly ColumnSchema[], visibleFields: readonly string[]): string[] {
  const byName = new Map(columns.map(column => [column.name, column]));
  const ids = new Set<string>();
  for (const name of visibleFields) {
    const column = byName.get(name);
    if (column?.kind === "scalar" && column.dataType === "text" && column.fieldId) ids.add(column.fieldId);
  }
  return [...ids];
}

// Never substitute an older window or an in-flight search for the visible
// controls. Keep the authored expressions, including groups and typed values.
export function recordFileSource(
  workspaceScope: string, tableId: string, title: string, columns: readonly ColumnSchema[],
  query: TableQuery, snapshot: QuerySnapshot | null | undefined,
  visibleFields: readonly string[] = [],
): RecordFileSource | null {
  if (snapshot?.table !== tableId) return null;
  const applied = snapshot.normalizedQuery;
  if (unverifiedFilterNumbers in applied) return null;
  const keyword = query.keyword?.trim() ?? "";
  const filters = query.filters ?? [];
  if ((applied.keyword ?? "") !== keyword || !sameFilters(filters, applied.filters)) return null;

  const fields = new Set<string>();
  function collect(filter: FilterExpression): void {
    if ("filters" in filter) filter.filters.forEach(collect);
    else fields.add(filter.field.split(".")[0]!);
  }
  filters.forEach(collect);
  return {
    workspaceScope, title, fields: columns.filter(column => fields.has(column.name)), labelFields: recordLabelFields(columns, visibleFields),
    scope: { tableId, keyword, filters: cloneGridQuery(filters) },
    ordering: cloneGridQuery({ sorts: query.sorts, groups: query.groups, summaries: query.summaries }),
  };
}
