import { PluginCapabilityError, type PluginNetwork } from "@vibetable/plugin-sdk";

/**
 * Dify v1 workflow service binding. Plain settings keep the credential as a
 * host secret reference only; `origin` is the canonical origin registered for
 * `serviceId` and `apiPath` a same-origin path such as `/v1`.
 */
export interface DifySettings {
  serviceId: string;
  origin: string;
  apiPath: string;
  secretRef: string;
  mode: "blocking" | "streaming";
  user: string;
  timeoutMs?: number;
}

/** One run gets the SDK maximum request duration; the stop receipt is quick. */
const runTimeoutMs = 120_000;
const stopTimeoutMs = 30_000;
/** Byte budgets: whole run reply, stop reply and one SSE frame. Exceeding fails without replay. */
const maxRunBytes = 8 * 1024 * 1024;
const maxStopBytes = 64 * 1024;
const maxEventChars = 1024 * 1024;
/** Dify task ids are opaque tokens; anything else would be interpolated into a path. */
const taskIdPattern = /^[A-Za-z0-9_-]{1,128}$/u;
const json = "application/json";
const eventStream = "text/event-stream";

type Code = "plugin_input_invalid" | "plugin_request_failed" | "plugin_transport_failed";
const fail = (code: Code, message: string): PluginCapabilityError => new PluginCapabilityError(code, message);
const invalid = (message: string) => fail("plugin_input_invalid", message);
const rejected = (message: string) => fail("plugin_request_failed", message);
const malformed = (message: string) => fail("plugin_transport_failed", message);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
/** Only a short status token may reach error text; never free-form reply content. */
const statusWord = (status: string) => (/^[A-Za-z0-9_-]{1,32}$/u.test(status) ? status : "unknown");

interface Target {
  readonly serviceId: string;
  readonly secretRef: string;
  readonly user: string;
  /** Exactly the configured origin followed by the configured path; nothing else contributes. */
  readonly base: string;
}

function resolveTarget(settings: DifySettings): Target {
  if (!isRecord(settings)) throw invalid("Dify 服务配置缺失");
  const { serviceId, secretRef, user } = settings;
  if (!isText(serviceId) || !isText(secretRef) || !isText(user)
    || (settings.mode !== "blocking" && settings.mode !== "streaming")) {
    throw invalid("Dify 服务配置不完整");
  }
  let origin: URL;
  try { origin = new URL(settings.origin); } catch { throw invalid("Dify 服务 origin 无效"); }
  if (!/^https?:$/u.test(origin.protocol) || origin.origin !== settings.origin) throw invalid("Dify 服务 origin 无效");
  const apiPath = settings.apiPath;
  if (typeof apiPath !== "string" || !/^\/(?![/\\])/u.test(apiPath) || /[?#\\\s\u0000-\u001f\u007f]/u.test(apiPath)
    || apiPath.split("/").some(segment => segment === "." || segment === "..")) {
    throw invalid("Dify apiPath 必须是同 origin 的路径");
  }
  return { serviceId, secretRef, user, base: `${settings.origin}${apiPath.replace(/\/+$/u, "")}` };
}

function parseJson(text: string, message: string): unknown {
  try { return JSON.parse(text); } catch { throw malformed(message); }
}

/** `outputs.review_json` carries the review as a JSON string; an already structured value is accepted as-is. */
function decodeOutputs(outputs: unknown): unknown {
  if (!isRecord(outputs)) throw malformed("Dify 工作流缺少 review_json 输出");
  const value = outputs.review_json;
  if (typeof value === "string") return parseJson(value, "Dify review_json 不是有效的 JSON");
  if (typeof value === "object" && value !== null) return value;
  throw malformed("Dify 工作流缺少 review_json 输出");
}

const utf8 = (decoder: TextDecoder, chunk?: Uint8Array): string => {
  try { return decoder.decode(chunk, chunk ? { stream: true } : undefined); }
  catch { throw malformed("Dify 响应不是有效的 UTF-8"); }
};

/**
 * Decodes the reply incrementally so a multi-byte character split across chunks survives.
 * `onText` returns true to stop reading; the last call is marked EOF.
 */
async function readBody(
  body: AsyncIterable<Uint8Array>, limit: number, onText: (text: string, eof: boolean) => boolean,
): Promise<void> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > limit) throw malformed("Dify 响应超出大小限制");
    const text = utf8(decoder, chunk);
    if (text && onText(text, false)) return;
  }
  onText(utf8(decoder), true);
}

async function readText(body: AsyncIterable<Uint8Array>, limit: number): Promise<string> {
  const parts: string[] = [];
  await readBody(body, limit, text => { parts.push(text); return false; });
  return parts.join("");
}

/** One POST with the credential reference; every exit path closes the body and nothing is replayed. */
async function post<T>(
  network: PluginNetwork, target: Target, path: string, payload: unknown, accept: string, timeoutMs: number,
  limit: number, signal: AbortSignal | undefined, read: (body: AsyncIterable<Uint8Array>, limit: number) => Promise<T>,
): Promise<T> {
  const response = await network.request({
    serviceId: target.serviceId, url: `${target.base}${path}`, method: "POST",
    headers: { Authorization: { secretRef: target.secretRef, prefix: "Bearer " }, "Content-Type": json, Accept: accept },
    body: new TextEncoder().encode(JSON.stringify(payload)), timeoutMs,
  }, { signal });
  try {
    if (response.status !== 200) throw rejected(`Dify 服务返回 HTTP ${response.status}`);
    return await read(response.body, limit);
  } finally {
    await response.close().catch(() => undefined);
  }
}

interface EventStream {
  /** Feeds decoded text; returns true once the terminal event has been consumed. */
  feed(text: string, eof: boolean): boolean;
  readonly done: boolean;
  readonly result: unknown;
}

/**
 * Incremental SSE reader: events end at a blank line (LF, CRLF or CR), several `data:` lines
 * join with LF, comments (`:`) and Dify `ping` heartbeats are skipped, and a trailing
 * incomplete event at EOF is discarded.
 */
function createEventStream(onTask: (id: string) => void): EventStream {
  let buffer = "";
  let data: string[] | undefined;
  let name: string | undefined;
  let size = 0;
  let result: unknown;
  let done = false;
  let taskId: string | undefined;
  function handle(eventName: string | undefined, payload: string): void {
    const event = parseJson(payload, "Dify 事件不是有效的 JSON");
    if (!isRecord(event)) throw malformed("Dify 事件结构无效");
    // Dify names events inside the JSON; the SSE `event:` field is only a fallback.
    const type = typeof event.event === "string" ? event.event : eventName;
    if (!isText(type)) throw malformed("Dify 事件结构无效");
    if (event.task_id !== undefined) {
      if (typeof event.task_id !== "string" || !taskIdPattern.test(event.task_id)
        || (taskId !== undefined && taskId !== event.task_id)) throw malformed("Dify 事件任务编号无效或不一致");
      taskId = event.task_id;
    }
    if (type === "ping") return;
    if (type === "workflow_started") {
      if (!isText(event.task_id)) throw malformed("Dify workflow_started 缺少 task_id");
      onTask(event.task_id);
      return;
    }
    if (type === "error") throw rejected("Dify 工作流返回 error 事件");
    if (type === "workflow_finished") {
      const detail = event.data;
      if (!isRecord(detail) || typeof detail.status !== "string") throw malformed("Dify workflow_finished 结构无效");
      if (detail.status !== "succeeded") throw rejected(`Dify 工作流未成功结束：${statusWord(detail.status)}`);
      result = decodeOutputs(detail.outputs);
      done = true;
    }
  }
  function line(text: string): void {
    size += text.length;
    if (size > maxEventChars) throw malformed("Dify 事件帧超出大小限制");
    if (text === "") {
      const lines = data;
      const declared = name;
      data = undefined;
      name = undefined;
      size = 0;
      if (lines !== undefined) handle(declared, lines.join("\n"));
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") (data ??= []).push(value);
    else if (field === "event") name = value;
  }
  function feed(text: string, eof: boolean): boolean {
    buffer += text;
    for (;;) {
      const end = buffer.search(/[\r\n]/u);
      // A trailing CR may still pair with a LF in the next chunk.
      if (end < 0 || (buffer[end] === "\r" && end === buffer.length - 1 && !eof)) {
        if (buffer.length + size > maxEventChars) throw malformed("Dify 事件帧超出大小限制");
        return done;
      }
      const width = buffer[end] === "\r" && buffer[end + 1] === "\n" ? 2 : 1;
      const current = buffer.slice(0, end);
      buffer = buffer.slice(end + width);
      line(current);
      if (done) return true;
    }
  }
  return { feed, get done() { return done; }, get result() { return result; } };
}

/**
 * Runs the Dify workflow with `inputs.review_input` (a JSON string), `response_mode` and `user`,
 * and resolves with the JSON value the service placed in `outputs.review_json`.
 * Only HTTP 200 with `data.status === "succeeded"` succeeds; in streaming mode
 * `workflow_started` yields the task id through `onTask`. Everything else — remote error,
 * malformed reply, premature EOF, over budget, cancellation — rejects, and the request is never replayed.
 */
export async function runWorkflow(
  network: PluginNetwork, settings: DifySettings, reviewInput: string, signal: AbortSignal, onTask: (id: string) => void,
): Promise<unknown> {
  const target = resolveTarget(settings);
  const timeout = settings.timeoutMs ?? runTimeoutMs;
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > runTimeoutMs) {
    throw invalid("工作流请求时限应在 1 至 120 秒之间");
  }
  const payload = { inputs: { review_input: reviewInput }, response_mode: settings.mode, user: target.user };
  if (settings.mode === "blocking") {
    const reply = parseJson(
      await post(network, target, "/workflows/run", payload, json, timeout, maxRunBytes, signal, readText),
      "Dify 响应不是有效的 JSON",
    );
    if (!isRecord(reply) || !isRecord(reply.data) || typeof reply.data.status !== "string") {
      throw malformed("Dify 工作流响应结构无效");
    }
    if (reply.data.status !== "succeeded") throw rejected(`Dify 工作流未成功结束：${statusWord(reply.data.status)}`);
    return decodeOutputs(reply.data.outputs);
  }
  const stream = createEventStream(onTask);
  await post(network, target, "/workflows/run", payload, eventStream, timeout, maxRunBytes, signal,
    (body, limit) => readBody(body, limit, stream.feed));
  if (!stream.done) throw malformed("Dify 事件流在 workflow_finished 前结束");
  return stream.result;
}

/**
 * Asks Dify to stop one streaming task for the same user and resolves only when the service
 * confirms `result === "success"`. That confirms the stop request, not that the run has ended.
 */
export async function stopWorkflow(
  network: PluginNetwork, settings: DifySettings, taskId: string, signal?: AbortSignal,
): Promise<void> {
  const target = resolveTarget(settings);
  if (typeof taskId !== "string" || !taskIdPattern.test(taskId)) throw invalid("Dify task_id 无效");
  const reply = parseJson(
    await post(network, target, `/workflows/tasks/${taskId}/stop`, { user: target.user }, json, stopTimeoutMs, maxStopBytes, signal, readText),
    "Dify 响应不是有效的 JSON",
  );
  if (!isRecord(reply) || reply.result !== "success") throw rejected("Dify 未确认停止请求");
}
