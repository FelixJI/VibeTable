import type {
  ColumnSchema, ColumnEditSchema, MutationRevision, PastePlan,
  PreviewPasteRequestedPayload, QuerySnapshot,
} from "@/contracts";
import { PASTE_CELL_LIMIT } from "./clipboardParser";
import { evaluateText } from "./textExpression";

type Row = Readonly<Record<string, unknown>>;
interface SelectedCell {
  readonly rowKey: string | number;
  readonly position: number;
  readonly guard: string;
  readonly before: string;
}

export interface TextSelection {
  readonly collection: string;
  readonly label: string;
  readonly field: string;
  readonly fieldId: string;
  readonly title: string;
  readonly snapshot: QuerySnapshot;
  readonly total: number;
  readonly cells: readonly SelectedCell[];
}
export interface TextChange extends SelectedCell {
  readonly after: string;
}

interface SelectionSource {
  readonly range: { readonly rows: readonly Row[]; readonly fields: readonly string[] } | null;
  readonly collection: string | null;
  readonly label: string | null;
  readonly columns: readonly ColumnSchema[] | null;
  readonly edits: readonly ColumnEditSchema[] | null;
  readonly loaded: readonly Row[];
  readonly revision: MutationRevision | null;
  readonly snapshot?: QuerySnapshot | null;
}

// Copy the selected values and guards in display order. Never reconstruct a
// range from page offsets or extend a short selection to the rest of a page.
export function selectText(source: SelectionSource): TextSelection | "choose" | "field" | "refresh" | "size" {
  const { range, revision, snapshot, collection } = source;
  if (!range?.rows.length || range.fields.length !== 1) return "choose";
  if (range.rows.length > PASTE_CELL_LIMIT) return "size";
  if (!collection || !snapshot || !revision?.databaseSessionId || snapshot.table !== collection
    || revision.schemaRevision !== snapshot.schemaRevision || revision.dataRevision !== snapshot.dataRevision) return "refresh";
  const field = range.fields[0];
  const column = source.columns?.find(item => item.name === field);
  const edit = source.edits?.find(item => item.name === field);
  if (!column?.fieldId || column.kind !== "scalar" || !column.editable || column.dataType !== "text"
    || !edit?.editable || edit.primaryKey || edit.dataType !== "text" || edit.editor.kind !== "text") return "field";

  const loaded = new Map(source.loaded.map(row => [row.rowKey, row]));
  const seen = new Set<string>();
  const cells: SelectedCell[] = [];
  for (const [i, row] of range.rows.entries()) {
    const { rowKey, __vibetableDigest: guard } = row;
    const current = loaded.get(rowKey);
    const before = row[field];
    if (typeof rowKey !== "string" && typeof rowKey !== "number") return "refresh";
    if (!current || (typeof rowKey === "string" ? !rowKey : !Number.isSafeInteger(rowKey))
      || seen.has(String(rowKey)) || typeof guard !== "string" || !guard
      || current.__vibetableDigest !== guard || current[field] !== before) return "refresh";
    seen.add(String(rowKey));
    if (before === "" || before === null) continue;
    if (typeof before !== "string") return "field";
    cells.push({ rowKey, guard, before, position: i + 1 });
  }
  return {
    collection, label: source.label ?? collection, field, fieldId: column.fieldId,
    title: column.title, snapshot, total: range.rows.length, cells,
  };
}

export function transformText(selection: TextSelection, expression: string) {
  const result = evaluateText(expression, selection.cells.map(cell => cell.before));
  if (!result.ok) return result;
  const changes: TextChange[] = [];
  for (const [index, cell] of selection.cells.entries()) {
    const after = result.values[index];
    if (after === cell.before) continue;
    if (!after) return { ok: false, error: "empty", position: cell.position } as const;
    changes.push({ ...cell, after });
  }
  return { ok: true, changes } as const;
}

export function textRequest(selection: TextSelection, changes: readonly TextChange[]): PreviewPasteRequestedPayload {
  const { collection, field: column, snapshot } = selection;
  return {
    collection,
    schemaRevision: snapshot.schemaRevision,
    selection: {
      querySnapshot: snapshot, dataRevision: snapshot.dataRevision,
      rowKeys: changes.map(change => change.rowKey),
    },
    startCell: { rowKey: changes[0].rowKey, column },
    cells: changes.map(({ after }, rowIndex) => [
      { rowIndex, columnIndex: 0, column, rawValue: after, parsedValue: after },
    ]),
  };
}

// The server rereads each row when it prepares the mutation. Only the exact
// guarded set reviewed by the user may proceed to the single-use apply.
export function checkTextPlan(selection: TextSelection, changes: readonly TextChange[], plan: PastePlan) {
  const { summary, token } = plan;
  if (plan.overflow) return "size";
  if (!changes.length || plan.collection !== selection.collection
    || plan.schemaRevision !== selection.snapshot.schemaRevision || !token?.token || token.consumed
    || !(token.expiresAt * 1000 > Date.now()) || plan.rows.length !== changes.length) return "refresh";
  if (summary.errorCount || summary.warningCount || plan.diagnostics.length
    || plan.rows.some(row => row.diagnostics.length)) return "validation";
  if (summary.updateRows !== changes.length || summary.insertRows !== 0 || summary.skipRows !== 0) return "refresh";
  for (const [i, change] of changes.entries()) {
    const row = plan.rows[i];
    const diff = row.changes[selection.field];
    if (row.kind !== "update" || row.targetRowKey !== change.rowKey || row.expectedDateUpdated !== change.guard
      || Object.keys(row.changes).length !== 1 || diff?.before !== change.before || diff.after !== change.after) return "refresh";
  }
  if (!("canUndo" in plan) || plan.canUndo !== true) return "noUndo";
  return null;
}
