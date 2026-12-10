import type {
  DocumentDiffChange, DocumentDiffOpenRequest, DocumentDiffRichSnippet, DocumentDiffSession,
  DocumentDiffSide, PluginNetwork, SurfaceDocumentDiff,
} from "@vibetable/plugin-sdk";
import { runWorkflow, stopWorkflow, type DifySettings } from "./dify.js";
import {
  REVIEW_LIMITS, readSuggestions, serializeReport, type ReviewReport, type ReviewSide, type ReviewSource,
} from "./review-report.js";
export * from "./review-report.js";

export type ReviewPhase = ReviewReport["outcome"] | "idle" | "opening" | "running" | "stale";
export interface ReviewState {
  phase: ReviewPhase;
  report: ReviewReport | null;
  message: string;
  hasTask: boolean;
  remoteStop: ReviewReport["remoteStop"];
}
interface WorkflowCall { settings: DifySettings; taskId: string | null }
const initial: ReviewState = { phase: "idle", report: null, message: "", hasTask: false, remoteStop: "none" };
const staleMessage = "原比较会话已失效或无法确认版本，请重新打开所选版本。";

function boundedSnippet(snippet: DocumentDiffRichSnippet | null): Pick<ReviewSide, "snippet" | "snippetTruncated"> {
  if (!snippet) return { snippet: null, snippetTruncated: false };
  let result = "";
  for (const run of snippet.runs) {
    const remaining = REVIEW_LIMITS.snippetCharacters - result.length;
    if (run.text.length > remaining) {
      const prefix = run.text.slice(0, remaining).replace(/[\uD800-\uDBFF]$/, "");
      return { snippet: result + prefix, snippetTruncated: true };
    }
    result += run.text;
  }
  return { snippet: result, snippetTruncated: false };
}

export class ReviewController {
  state: ReviewState = initial;
  private operation: AbortController | null = null;
  private session: DocumentDiffSession | null = null;
  private workflow: WorkflowCall | null = null;

  constructor(private diff: SurfaceDocumentDiff, private network: PluginNetwork,
    private onChange: (state: ReviewState) => void) {}

  private publish(state: ReviewState) {
    this.state = state;
    this.onChange(state);
  }

  private release(session: DocumentDiffSession) {
    // The SDK retains failed releases for its surface disposal.
    void this.diff.close({ sessionId: session.sessionId }).catch(() => {});
  }

  private retire(): WorkflowCall | null {
    const workflow = this.workflow;
    this.workflow = null;
    const operation = this.operation;
    this.operation = null;
    operation?.abort();
    if (this.session) this.release(this.session);
    this.session = null;
    return workflow;
  }

  private stopRetired(call: WorkflowCall | null) {
    if (call?.taskId && call.settings.mode === "streaming") {
      // The old task belongs to the retired selection. Its receipt cannot update the new one.
      void stopWorkflow(this.network, call.settings, call.taskId).catch(() => {});
    }
  }

  reset(): void {
    this.stopRetired(this.retire());
    this.publish(initial);
  }

  private async readSide(sessionId: string, change: DocumentDiffChange, side: DocumentDiffSide,
    signal: AbortSignal): Promise<ReviewSide> {
    const context = await this.diff.context({
      sessionId, changeId: change.changeId, side, maxCharacters: REVIEW_LIMITS.contextCharacters,
    }, { signal });
    const { revisionId, location, sourceRange, status, text, truncated, reason } = context;
    return { revisionId, location, sourceRange, status, text, truncated, reason, ...boundedSnippet(change[side]) };
  }

  async open(workspaceId: string, pair: DocumentDiffOpenRequest): Promise<void> {
    this.stopRetired(this.retire());
    const operation = new AbortController();
    this.operation = operation;
    const { signal } = operation;
    this.publish({ ...initial, phase: "opening", message: "正在读取所选版本的差异与两侧原文。" });
    try {
      const session = await this.diff.open(pair, { signal });
      if (this.operation !== operation) { this.release(session); return; }
      this.session = session;
      const sources: ReviewSource[] = [];
      const seen = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | null = null;
      do {
        const { changes, nextCursor } = await this.diff.page({
          sessionId: session.sessionId, cursor, limit: Math.min(REVIEW_LIMITS.batchSize, REVIEW_LIMITS.sources - sources.length),
        }, { signal });
        signal.throwIfAborted();
        for (const change of changes) {
          if (seen.has(change.changeId)) throw new Error("变更清单重复。");
          seen.add(change.changeId);
          const [before, after] = await Promise.all([
            this.readSide(session.sessionId, change, "before", signal),
            this.readSide(session.sessionId, change, "after", signal),
          ]);
          signal.throwIfAborted();
          sources.push({ sourceId: "S" + (sources.length + 1), kind: change.kind,
            confidence: change.confidence, location: change.location, before, after });
        }
        cursor = nextCursor;
        if (cursor && cursors.has(cursor)) throw new Error("比较分页游标重复。");
        if (cursor) cursors.add(cursor);
      } while (cursor && sources.length < REVIEW_LIMITS.sources);

      const { documentId, historicalRevisionId, effectiveRevisionId, format, provider, fidelity, summary, coverage, warnings } = session;
      const report: ReviewReport = {
        schema: "vibetable.document-review.v1", createdAt: new Date().toISOString(), workspaceId,
        pair: { documentId, historicalRevisionId, effectiveRevisionId }, format, provider, fidelity, summary, coverage, warnings,
        sources, diffExhausted: cursor === null, totalBatches: Math.ceil(sources.length / REVIEW_LIMITS.batchSize),
        completedBatches: 0, suggestions: [], outcome: "ready", remoteStop: "none",
      };
      serializeReport(report);
      if (this.operation === operation) this.publish({ ...initial, phase: "ready", report, message: "已读取本地差异。" });
    } catch (error) {
      if (this.operation !== operation) return;
      this.retire();
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      const stale = code === "plugin_session_stale" || code === "plugin_surface_closed";
      const message = code === "plugin_api_unsupported" ? "当前宿主不支持文档比较，请升级宿主。"
        : stale ? staleMessage : "无法打开所选版本或读取受限差异，请检查版本、权限与宿主状态。";
      this.publish({ ...initial, phase: stale ? "stale" : "failed", message });
    }
  }

  // A successful read on the original Host handle confirms workspace epoch, version pair and read authority.
  private async live(session: DocumentDiffSession, operation: AbortController): Promise<boolean> {
    if (this.operation !== operation) return false;
    try {
      await this.diff.page({ sessionId: session.sessionId, limit: 1 }, { signal: operation.signal });
      return this.operation === operation;
    } catch {
      if (this.operation === operation) {
        this.retire();
        this.publish({ ...initial, phase: "stale", message: staleMessage });
      }
      return false;
    }
  }

  async analyze(settings: DifySettings): Promise<void> {
    const session = this.session;
    const baseline = this.state.report;
    if (!baseline || !session || this.state.phase === "running") return;
    // Each explicitly requested run starts from this snapshot; earlier suggestions are never appended.
    this.operation?.abort();
    const operation = new AbortController();
    this.operation = operation;
    let report: ReviewReport = { ...baseline, completedBatches: 0, suggestions: [], outcome: "ready" };
    this.publish({ ...initial, phase: "running", report, message: "正在核对原比较会话。" });
    for (let index = 0; index < report.totalBatches; index++) {
      if (!await this.live(session, operation) || this.operation !== operation) return;
      const sources = report.sources.slice(index * REVIEW_LIMITS.batchSize, (index + 1) * REVIEW_LIMITS.batchSize);
      const input = JSON.stringify({
        schema: report.schema, pair: report.pair, format: report.format, provider: report.provider, fidelity: report.fidelity,
        summary: report.summary, coverage: report.coverage, warnings: report.warnings, diffExhausted: report.diffExhausted,
        batch: { index: index + 1, total: report.totalBatches }, sources,
      });
      const call: WorkflowCall = { settings: { ...settings }, taskId: null };
      this.workflow = call;
      try {
        if (new TextEncoder().encode(input).length > REVIEW_LIMITS.inputBytes) throw new Error("超过单批输入预算。");
        const output = await runWorkflow(this.network, call.settings, input, operation.signal, id => {
          if (this.workflow === call) {
            call.taskId = id;
            this.publish({ ...this.state, hasTask: true, message: "正在等待流式工作流返回本批结果。" });
          }
        });
        if (this.operation !== operation) return;
        this.workflow = null;
        const suggestions = readSuggestions(output, sources);
        if (!await this.live(session, operation) || this.operation !== operation) return;
        const complete = index + 1 === report.totalBatches;
        report = { ...report, completedBatches: index + 1, suggestions: [...report.suggestions, ...suggestions],
          outcome: complete ? "complete" : "partial" };
        this.publish({ ...initial, phase: complete ? "complete" : "running", report,
          message: complete ? "已完成计划批次，请结合来源与覆盖范围复核。" : "已核对一个批次，正在处理下一批。" });
      } catch {
        if (this.operation !== operation) return;
        this.workflow = null;
        if (!await this.live(session, operation) || this.operation !== operation) return;
        const outcome = report.completedBatches ? "partial" : "failed";
        this.publish({ ...initial, phase: outcome, report: { ...report, outcome },
          message: "该批次未获得可验证的工作流结果，已停止后续批次。可查看本地差异与已完成的建议。" });
        return;
      }
    }
    if (report.totalBatches === 0 && await this.live(session, operation) && this.operation === operation) {
      this.publish({ ...initial, phase: "complete", report: { ...report, outcome: "complete" }, message: "当前比较范围中没有变更组。" });
    }
  }

  async cancel(): Promise<void> {
    if (this.state.phase !== "running" && this.state.phase !== "opening") return;
    const call = this.retire();
    const report = this.state.report;
    const remoteStop = !call ? "none" : call.settings.mode === "blocking" ? "unsupported"
      : call.taskId ? "pending" : "unconfirmed";
    const cancelled: ReviewState = { phase: "cancelled", report: report && { ...report, outcome: "cancelled", remoteStop },
      message: "本地已取消，已完成的批次可继续查看。", hasTask: false, remoteStop };
    this.publish(cancelled);
    if (remoteStop !== "pending" || !call?.taskId) return;
    let status: ReviewState["remoteStop"] = "confirmed";
    try { await stopWorkflow(this.network, call.settings, call.taskId); }
    catch { status = "failed"; }
    if (this.state === cancelled) this.publish({ ...cancelled, remoteStop: status,
      report: cancelled.report && { ...cancelled.report, remoteStop: status } });
  }
}
