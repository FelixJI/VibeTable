import { createSurfaceClient, PluginCapabilityError, type DocumentDiffOpenRequest } from "@vibetable/plugin-sdk";
import type { DifySettings } from "./dify.js";
import { parseReport, ReviewController, serializeReport, type ReviewReport, type ReviewState } from "./review.js";
import {
  DEFAULT_TIMEOUT_MS, endpoint, projectIdentity, readPair, readSettings, SETTINGS_KEY, settingsFor, waitTimeoutMs,
} from "./app-settings.js";
import { renderReport } from "./app-report.js";

const byId = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const status = byId<HTMLParagraphElement>("status");
const idleMessage = "请载入正式文档的历史修订与当前有效修订。";
const unsupportedMessage = "当前宿主缺少文档审阅所需能力。请升级 VibeTable 并从工作区打开插件。";
const modes = { blocking: "阻塞模式", streaming: "流式模式" };
const savedOutcomes: Record<ReviewReport["outcome"], string> = {
  ready: "仅有本地差异", complete: "已完成计划批次", partial: "部分完成", failed: "分析失败", cancelled: "分析已取消",
};
const remoteReceipts: Record<ReviewState["remoteStop"], string> = {
  none: "",
  unsupported: "阻塞模式没有远端停止回执。",
  unconfirmed: "未获得可用于请求远端停止的流式任务编号。",
  pending: "正在等待 Dify 确认停止请求。",
  confirmed: "Dify 已确认收到停止请求。",
  failed: "未能确认 Dify 收到停止请求。",
};

function pluginError(error: unknown, fallback: string): string {
  if (error instanceof PluginCapabilityError) {
    if (error.code === "plugin_api_unsupported") return unsupportedMessage;
    if (error.code === "plugin_session_stale" || error.code === "plugin_surface_closed") {
      return "工作区会话已变更，请重新打开插件。";
    }
    if (error.code === "plugin_commit_unknown") return "宿主未能确认是否保存，请先查看选择的文件。";
  }
  return fallback;
}

function setStatus(node: HTMLElement, state: string, message: string): void {
  node.dataset.state = state;
  node.textContent = message;
}

function mount(client: ReturnType<typeof createSurfaceClient>): void {
  const pairForm = byId<HTMLFormElement>("pair-form");
  const pairFields = byId<HTMLFieldSetElement>("pair-fields");
  const pastedPair = byId<HTMLTextAreaElement>("pair-json");
  const documentId = byId<HTMLInputElement>("document-id");
  const historicalRevisionId = byId<HTMLInputElement>("historical-revision-id");
  const effectiveRevisionId = byId<HTMLInputElement>("effective-revision-id");
  const open = byId<HTMLButtonElement>("open");

  const serviceForm = byId<HTMLFormElement>("service-form");
  const serviceFields = byId<HTMLFieldSetElement>("service-fields");
  const origin = byId<HTMLInputElement>("origin");
  const apiPath = byId<HTMLInputElement>("api-path");
  const mode = byId<HTMLSelectElement>("mode");
  const timeout = byId<HTMLInputElement>("timeout");
  const key = byId<HTMLInputElement>("api-key");
  const serviceStatus = byId<HTMLParagraphElement>("service-status");
  const run = byId<HTMLButtonElement>("run");
  const cancel = byId<HTMLButtonElement>("cancel");

  const fileStatus = byId<HTMLParagraphElement>("file-status");
  const save = byId<HTMLButtonElement>("save");
  const reopen = byId<HTMLButtonElement>("reopen");
  const reportPanel = byId<HTMLElement>("report");
  const reportBody = byId<HTMLElement>("report-body");

  let workspaceId: string | null = null;
  let settings: DifySettings | null = null;
  let serviceDirty = false;
  let serviceBusy = true;
  let fileBusy = false;
  let pairVersion = 0;
  let readingWorkspace = false;
  let historical: ReviewReport | null = null;
  let rendered: ReviewReport | null = null;
  let disposed = false;

  const review = new ReviewController(client.documentDiff, client.network, render);
  function render(state = review.state): void {
    if (disposed) return;

    const report = historical ?? state.report;
    if (rendered !== report) {
      if (report) renderReport(reportBody, report);
      else reportBody.replaceChildren();
      rendered = report;
    }
    reportPanel.hidden = !report;
    const opening = readingWorkspace || state.phase === "opening";
    const running = state.phase === "running";
    const locked = !workspaceId || fileBusy;
    const stopping = state.remoteStop === "pending";
    pairFields.disabled = locked;
    open.disabled = opening;
    serviceFields.disabled = locked || serviceBusy || running || stopping;
    run.disabled = locked || opening || running || stopping || state.phase === "cancelled" ||
      !state.report || !settings || serviceBusy || serviceDirty || historical !== null;
    cancel.disabled = locked || (state.phase !== "opening" && !running);
    reopen.disabled = locked || opening || running || stopping || serviceBusy;
    save.disabled = locked || opening || running || stopping || serviceBusy || !report;
    status.dataset.phase = historical ? "historical" : readingWorkspace ? "opening" : state.phase;
    const remoteStop = historical?.remoteStop ?? state.remoteStop;
    status.dataset.remoteStop = remoteStop;
    status.dataset.hasTask = String(state.hasTask);
    const main = historical ? "已打开保存的报告 · " + savedOutcomes[historical.outcome] + "。" :
      readingWorkspace ? "正在核对当前工作区。" : state.message || idleMessage;
    status.textContent = [main, remoteReceipts[remoteStop]].filter(Boolean).join(" ");
  }

  function fillPair(pair: DocumentDiffOpenRequest): void {
    documentId.value = pair.documentId;
    historicalRevisionId.value = pair.historicalRevisionId;
    effectiveRevisionId.value = pair.effectiveRevisionId;
  }

  function changePair(): void {
    pairVersion++;
    readingWorkspace = false;
    historical = null;
    setStatus(fileStatus, "", "");
    review.reset();
  }

  pastedPair.addEventListener("input", changePair);
  for (const field of [documentId, historicalRevisionId, effectiveRevisionId]) {
    field.addEventListener("input", () => {
      pastedPair.value = "";
      changePair();
    });
  }

  async function currentWorkspace(): Promise<string> {
    const actual = projectIdentity((await client.context.read()).projectKey);
    if (workspaceId !== actual) throw new Error("工作区已切换，请重新打开插件。");
    return actual;
  }

  async function loadPair(): Promise<void> {
    const version = ++pairVersion;
    try {
      const pair = readPair(pastedPair.value, {
        documentId: documentId.value, historicalRevisionId: historicalRevisionId.value, effectiveRevisionId: effectiveRevisionId.value,
      });
      historical = null;
      setStatus(fileStatus, "", "");
      readingWorkspace = true;
      review.reset();
      const current = await currentWorkspace();
      if (disposed || version !== pairVersion) return;
      readingWorkspace = false;
      fillPair(pair);
      await review.open(current, pair);
    } catch (error) {
      if (disposed || version !== pairVersion) return;
      readingWorkspace = false;
      render();
      status.dataset.phase = "failed";
      status.textContent = pluginError(error, error instanceof Error ? error.message : "无法载入所选版本。");
    }
  }

  pairForm.addEventListener("submit", event => { event.preventDefault(); if (!pairFields.disabled && !open.disabled) void loadPair(); });

  function serviceCaption(): string {
    return settings ? "已配置 · " + settings.origin + settings.apiPath + " · " + modes[settings.mode] +
      " · 每批最多 " + (settings.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000 + " 秒" : "先配置 Dify 服务即可启动分析。";
  }

  function fillService(): void {
    if (!settings) return;
    origin.value = settings.origin;
    apiPath.value = settings.apiPath;
    mode.value = settings.mode;
    timeout.value = String((settings.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000);
  }

  serviceForm.addEventListener("input", () => {
    serviceDirty = true;
    setStatus(serviceStatus, "unconfigured", "服务配置有修改，请保存后启动分析。");
    render();
  });

  async function configure(): Promise<void> {
    let address: ReturnType<typeof endpoint>;
    let timeoutMs: number;
    try {
      address = endpoint(origin.value, apiPath.value);
      timeoutMs = waitTimeoutMs(timeout.valueAsNumber);
    } catch (error) {
      setStatus(serviceStatus, "error", error instanceof Error ? error.message : "请核对服务地址和 API 路径。");
      return;
    }
    const previous = settings?.origin === address.origin ? settings : null;
    const value = key.value.trim();
    if (!previous && !value) {
      setStatus(serviceStatus, "error", "请填写该服务的 API 密钥。");
      key.focus();
      return;
    }
    if (mode.value !== "blocking" && mode.value !== "streaming") return;
    const selectedMode = mode.value;
    key.value = "";
    serviceBusy = true;
    render();
    setStatus(serviceStatus, "busy", "正在保存服务配置，请检查宿主的授权提示。");
    try {
      // 宿主将服务名称绑定到 origin。切换地址时需要取得另一个原生服务授权。
      const label = "Dify " + address.origin;
      const name = label.length <= 128 ? label : "Dify 文档审阅 " + crypto.randomUUID();
      const binding = previous && !value
        ? previous : await client.services.configure({ name, origin: address.origin });
      const secretRef = value
        ? (await client.secrets.set({ serviceId: binding.serviceId, name: "workflow-api-key", value })).secretRef
        : previous?.secretRef;
      if (!secretRef) throw new Error("缺少密钥引用。");
      const next = settingsFor({ ...address, mode: selectedMode, serviceId: binding.serviceId, secretRef, timeoutMs }, settings, Boolean(value));
      await client.storage.set(SETTINGS_KEY, { ...next });
      settings = next;
      serviceDirty = false;
      fillService();
      setStatus(serviceStatus, "ready", serviceCaption());
    } catch (error) {
      setStatus(serviceStatus, "error", pluginError(error, "服务配置未保存，请检查地址、密钥和宿主授权。"));
    } finally {
      serviceBusy = false;
      render();
    }
  }

  serviceForm.addEventListener("submit", event => { event.preventDefault(); if (!serviceFields.disabled) void configure(); });
  run.addEventListener("click", () => { if (!run.disabled && settings) void review.analyze(settings); });
  cancel.addEventListener("click", () => { if (!cancel.disabled) void review.cancel(); });

  async function saveReport(report: ReviewReport): Promise<void> {
    const identity = await currentWorkspace();
    if (report.workspaceId !== identity) throw new Error("报告工作区与当前工作区不一致。");
    const bytes = new TextEncoder().encode(serializeReport(report));
    const output = await client.output.create(bytes, {
      suggestedName: "document-review.json",
      mediaType: "application/json",
      source: { templateVersion: report.schema, dataVersion: report.pair.effectiveRevisionId, purpose: "document-review" },
    });
    try {
      const saveId = crypto.randomUUID();
      const receipt = await output.save(saveId).catch(async error => {
        if (!(error instanceof PluginCapabilityError) || error.code !== "plugin_commit_unknown") throw error;
        return output.status(saveId).catch(() => { throw error; });
      });
      if (receipt.state === "succeeded") {
        setStatus(fileStatus, "saved", "已保存报告 · " + receipt.displayName);
      } else if (receipt.state === "cancelled") {
        setStatus(fileStatus, "cancelled", "已取消保存。");
      } else {
        setStatus(fileStatus, "error", receipt.state === "pending" ? "宿主尚未确认是否保存，请先查看选择的文件。" : "宿主未能保存报告。");
      }
    } finally {
      output.release();
    }
  }

  async function reopenReport(): Promise<void> {
    const grant = await client.file.pickRead({ mediaTypes: ["application/json"] });
    if (!grant) {
      setStatus(fileStatus, "cancelled", "已取消打开报告。");
      return;
    }
    const report = parseReport(new TextDecoder("utf-8", { fatal: true }).decode(await grant.read()));
    if (report.workspaceId !== await currentWorkspace()) throw new Error("请选择属于当前工作区的报告。");
    if (disposed) return;
    historical = report;
    pastedPair.value = "";
    fillPair(report.pair);
    review.reset();
    setStatus(fileStatus, "opened", "已打开报告 · " + grant.displayName);
  }

  async function withFile(action: () => Promise<void>, onError: string): Promise<void> {
    fileBusy = true;
    setStatus(fileStatus, "busy", "等待宿主完成报告文件操作…");
    render();
    try { await action(); }
    catch (error) { setStatus(fileStatus, "error", pluginError(error, onError)); }
    finally {
      fileBusy = false;
      render();
    }
  }

  save.addEventListener("click", () => {
    const report = historical ?? review.state.report;
    if (!save.disabled && report) void withFile(() => saveReport(report), "报告保存失败。");
  });
  reopen.addEventListener("click", () => {
    if (!reopen.disabled) void withFile(reopenReport, "无法打开报告，请选择当前工作区内保存的有效审阅报告。");
  });

  void (async () => {
    try {
      workspaceId = projectIdentity((await client.context.read()).projectKey);
      try {
        const loaded = readSettings(await client.storage.get(SETTINGS_KEY));
        if (loaded?.migratedUser) await client.storage.set(SETTINGS_KEY, { ...loaded.settings });
        settings = loaded?.settings ?? null;
        fillService();
        setStatus(serviceStatus, settings ? "ready" : "unconfigured", serviceCaption());
      } catch (error) {
        setStatus(serviceStatus, "error", pluginError(error, "无法读取服务配置，可尝试重新配置。"));
      }
      serviceBusy = false;
      render();
    } catch (error) {
      status.dataset.phase = "failed";
      status.textContent = pluginError(error, "无法连接正式工作区，请重新打开插件。");
      setStatus(serviceStatus, "error", "服务配置不可用。");
    }
  })();

  // 独立 application 可能没有父页面展示通道。
  try {
    client.context.onChanged(presentation => {
      document.documentElement.dataset.theme = presentation.mode;
      document.documentElement.dataset.density = presentation.density;
      for (const [name, value] of Object.entries(presentation.variables)) document.documentElement.style.setProperty(name, value);
    });
  } catch (error) {
    if (!(error instanceof PluginCapabilityError) || error.code !== "plugin_api_unsupported") throw error;
  }

  window.addEventListener("pagehide", () => {
    disposed = true;
    review.reset();
    client.dispose();
  }, { once: true });
}

try { mount(createSurfaceClient(window.name)); }
catch (error) {
  status.dataset.phase = "failed";
  status.textContent = pluginError(error, "无法连接宿主，请重新打开插件。");
  setStatus(byId("service-status"), "error", "服务配置不可用。");
}
