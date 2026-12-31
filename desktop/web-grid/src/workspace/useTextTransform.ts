import { onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { BridgeOperationError } from "@/bridge/hostBridge";
import type { PastePlan } from "@/contracts";
import { checkTextPlan, selectText, textRequest, type TextChange, type TextSelection } from "@/grid/textTransform";
import { t } from "@/i18n";
import { useHostBridge } from "@/services/bridgeContext";
import { useHistoryStore } from "@/stores/historyStore";
import { usePasteStore } from "@/stores/pasteStore";
import { useTableStore } from "@/stores/tableStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import type { TableInteractionGridPort } from "./workspaceTableInteractionController";

interface Options {
  rangeToken: () => symbol | null;
  readRange: TableInteractionGridPort["readActiveRange"];
  available: () => boolean;
  report: (text: string) => void;
  apply: () => void;
}

export function useTextTransform(options: Options) {
  const bridge = useHostBridge();
  const table = useTableStore();
  const workspace = useWorkspaceStore();
  const session = useWorkspaceSessionStore();
  const history = useHistoryStore();
  const paste = usePasteStore();
  const selection = shallowRef<TextSelection | null>(null);
  const opening = ref(false);
  const checking = ref(false);
  const error = ref("");
  let generation = 0;

  function cancel(): void {
    generation++;
    opening.value = false;
    checking.value = false;
    selection.value = null;
    error.value = "";
  }

  // Retire both asynchronous reads, even across A -> B -> A. The modal may
  // close while the authority is reading, never after a write is dispatched.
  watch(() => [
    session.activeWorkspaceId, session.sessionEpoch, workspace.currentTable,
    table.pageGeneration, table.loadGeneration, table.revision?.databaseSessionId,
    table.revision?.schemaRevision, table.revision?.dataRevision, options.available(),
  ], () => {
    if (!opening.value && !selection.value) return;
    cancel();
    options.report(t("transform.refresh"));
  }, { flush: "sync" });
  onBeforeUnmount(cancel);

  async function open(): Promise<void> {
    const collection = workspace.currentTable;
    if (!options.available() || opening.value || selection.value || !collection) return;
    if (history.writeUncertain) return options.report(t("transform.uncertain"));
    const token = options.rangeToken();
    const range = token && options.readRange();
    if (!range) return options.report(t("transform.choose"));
    const target = selectText({
      collection, label: workspace.displayNames[collection] || null, range,
      columns: table.schema, edits: table.editSchema, loaded: table.allRows,
      revision: table.revision, snapshot: table.pages[0]?.querySnapshot,
    });
    if (typeof target === "string") return options.report(t(`transform.${target}`));
    // The grid is still interactive while the field definition is loading.
    // A new selection can revisit the original cells. A retained selection
    // can also receive new values, including previously skipped blanks.
    const rows = range.rows.map(row => ({
      key: row.rowKey, guard: row.__vibetableDigest, value: row[target.field],
    }));
    const owner = ++generation;
    opening.value = true;
    try {
      // Editor and email fields can use the same grid editor as plain text.
      const definition = await bridge.request("schema.getTable", { tableId: collection });
      if (owner !== generation) return;
      const current = token === options.rangeToken() ? options.readRange() : null;
      if (!current || current.fields.length !== 1 || current.fields[0] !== target.field
        || current.rows.length !== rows.length || current.rows.some((row, i) =>
          row.rowKey !== rows[i].key || row.__vibetableDigest !== rows[i].guard || row[target.field] !== rows[i].value)) {
        return options.report(t("transform.rangeChanged"));
      }
      if (definition.tableId !== collection || definition.schemaRevision !== target.snapshot.schemaRevision) {
        return options.report(t("transform.refresh"));
      }
      const field = definition.fields.find(item => item.identity.fieldId === target.fieldId);
      if (field?.logicalType !== "text" || field.lifecycle.state !== "active"
        || field.identity.physicalName !== target.field) return options.report(t("transform.field"));
      selection.value = target;
    } catch {
      if (owner === generation) options.report(t("transform.verifyError"));
    } finally {
      if (owner === generation) opening.value = false;
    }
  }

  async function confirm(changes: readonly TextChange[]): Promise<void> {
    const target = selection.value;
    if (!target || checking.value || !changes.length || !options.available()) return;
    if (history.writeUncertain) {
      error.value = t("transform.uncertain");
      return;
    }
    const owner = generation;
    checking.value = true;
    error.value = "";
    let plan: PastePlan;
    try {
      plan = await bridge.request("table.previewPasteRequested", textRequest(target, changes)) as PastePlan;
      if (owner !== generation) return;
      const problem = checkTextPlan(target, changes, plan);
      if (problem) {
        error.value = t(`transform.${problem}`);
        return;
      }
    } catch (cause) {
      if (owner !== generation) return;
      const code = cause instanceof BridgeOperationError ? cause.code : undefined;
      if (code === "MESSAGE_TOO_LARGE") error.value = t("transform.previewTooLarge");
      else if (code === "PASTE_PREVIEW_FAILED") error.value = t("transform.previewFailed");
      else error.value = t("transform.verifyError");
      return;
    } finally {
      if (owner === generation) checking.value = false;
    }
    if (owner !== generation || !options.available()) return;
    cancel();
    paste.setPlan(plan, "transform");
    options.apply();
  }

  return { selection, opening, checking, error, cancel, open, confirm };
}
