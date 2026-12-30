import { BridgeRequestNotSentError } from "@/bridge/hostBridge";
import { t } from "@/i18n";
import { useHostBridge } from "./bridgeContext";
import { useMutationScope } from "./mutationScope";
import { isDefiniteMutationRejection, mutationRejectionMessage } from "./notificationPolicy";
import { commitOrder, isPasteReceipt, matchesPaste } from "./pasteReceipts";
import { useTableStore } from "@/stores/tableStore";
import { usePasteStore } from "@/stores/pasteStore";
import { useHistoryStore } from "@/stores/historyStore";
import type { ApplyPasteResult, MutationErrorPayload, MutationRevision, PastePlan, PreviewPasteRequestedPayload } from "@/contracts";

type OnApplied = (result: ApplyPasteResult, revision: MutationRevision | null) => boolean | void;

export function usePasteService() {
  const bridge = useHostBridge();
  const store = usePasteStore();
  const history = useHistoryStore();
  const table = useTableStore();
  let onApplied: OnApplied | undefined;
  let previewSequence = 0;
  let applying = false;
  let disposed = false;
  let retireApplying: (() => void) | undefined;
  const scope = useMutationScope(() => {
    retireApplying?.();
    retireApplying = undefined;
    previewSequence += 1;
    applying = false;
    store.reset();
  });

  function init(handler?: OnApplied): void {
    // Dispose is permanent: init can never re-arm a retired owner's callback.
    if (disposed) return;
    onApplied = handler ?? onApplied;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    // scope.dispose keeps #506 retirement semantics for an in-flight apply.
    scope.dispose();
    onApplied = undefined;
  }

  function preview(payload: PreviewPasteRequestedPayload): void {
    if (disposed || applying) return;
    const sequence = ++previewSequence;
    const isCurrent = scope.capture();
    if (!isCurrent()) return;
    void bridge.request("table.previewPasteRequested", payload).then((result) => {
      if (isCurrent() && sequence === previewSequence) store.setPlan(result as PastePlan);
    }, (error: Error) => {
      if (isCurrent() && sequence === previewSequence) store.setError(error.message);
    });
  }

  function apply(payload: ApplyPasteInput): void {
    if (disposed || applying) return;
    if (history.writeUncertain) {
      store.setError("粘贴结果尚未确认，请刷新并核实权威数据；不要直接重试。");
      return;
    }
    const isCurrent = scope.capture();
    if (!isCurrent()) return;
    // A same-schema refresh may withhold the live revision between dispatch
    // and receipt. The scope still retires real database session changes.
    const revision = table.revision;
    const plan = store.plan;
    if (plan && (plan.collection !== payload.collection || !plan.token?.token || plan.token.token !== payload.token ||
      (plan.canUndo && (!revision?.databaseSessionId || revision.schemaRevision !== plan.schemaRevision)))) {
      store.setError(t("paste.previewExpired"));
      return;
    }
    applying = true;
    previewSequence += 1;
    const historyIsCurrent = history.captureGeneration();
    const markUncertain = history.captureWriteUncertainty();
    store.beginApply();
    let request: ReturnType<typeof bridge.requestWithHandle>;
    try {
      request = bridge.requestWithHandle("table.applyPasteRequested", {
        collection: payload.collection, token: payload.token, idempotencyKey: payload.idempotencyKey,
      });
    } catch (error) {
      const notSent = error instanceof BridgeRequestNotSentError;
      if (!notSent) markUncertain();
      if (isCurrent()) {
        applying = false;
        store.setError(notSent ? error.message : "粘贴结果尚未确认，请刷新并核实权威数据；不要直接重试。");
      }
      return;
    }
    if (request.sent) retireApplying = markUncertain;
    const settleAction = request.sent && isCurrent() && historyIsCurrent() ? history.beginAction() : undefined;
    void request.promise.then((result) => {
      if (typeof result === "object" && result !== null && "kind" in result) {
        const rejection = result as MutationErrorPayload;
        const zeroWrites = isDefiniteMutationRejection(rejection);
        settleAction?.(zeroWrites);
        if (!zeroWrites) markUncertain();
        if (!isCurrent()) return;
        applying = false;
        retireApplying = undefined;
        const message = rejection.kind === "not_writable" ? mutationRejectionMessage(rejection) : rejection.message;
        store.setError(zeroWrites ? message : "粘贴结果尚未确认，请刷新并核实权威数据；不要直接重试。");
        return;
      }
      const applied = isPasteReceipt(result) && matchesPaste(result, payload, plan) ? result : null;
      // Conflict is an atomic rejection; an empty committed result is the all-skip path.
      const zeroWrites = applied?.outcome === "conflict" || (applied?.outcome === "committed"
        && applied.createdRowKeys.length === 0 && applied.updatedRowKeys.length === 0);
      settleAction?.(zeroWrites, applied ? commitOrder(applied) : undefined);
      if (!isCurrent()) return;
      applying = false;
      retireApplying = undefined;
      if (!applied || applied.outcome === "pending") {
        markUncertain();
        store.setError("粘贴结果尚未确认，请刷新并核实权威数据；不要直接重试。");
        return;
      }
      const recorded = applied.outcome === "committed" && historyIsCurrent() && onApplied?.(applied, revision);
      if (isCurrent()) store.setResult(applied.undo && !recorded ? { ...applied, undo: null } : applied);
    }, (error: Error) => {
      const notSent = !request.sent || error instanceof BridgeRequestNotSentError;
      settleAction?.(notSent);
      if (notSent) {
        if (isCurrent()) {
          applying = false;
          retireApplying = undefined;
          store.setError(error.message);
        }
        return;
      }
      markUncertain();
      if (!isCurrent()) return;
      applying = false;
      retireApplying = undefined;
      store.setError(`${error.message} 粘贴结果尚未确认，请刷新并核实权威数据；不要直接重试。`);
    });
  }

  return { init, preview, apply, dispose };
}

export interface ApplyPasteInput {
  readonly collection: string;
  readonly token: string;
  readonly idempotencyKey: string;
}
