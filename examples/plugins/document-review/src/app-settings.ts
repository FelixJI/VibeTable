import type { DocumentDiffOpenRequest } from "@vibetable/plugin-sdk";
import type { DifySettings } from "./dify.js";

const revisionFields = ["documentId", "historicalRevisionId", "effectiveRevisionId"] as const;
export const SETTINGS_KEY = "document-review-dify-v1";
const DIFY_USER = "vibetable-document-review";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function guid(value: unknown): string {
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(text)) return text;
    const segments = /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/.exec(text);
    if (segments) return segments.slice(1).join("-");
  }
  throw new Error("请填写正式文档及修订的 UUID，或重新复制版本对。");
}

export function readPair(pasted: string, manual: DocumentDiffOpenRequest): DocumentDiffOpenRequest {
  let value: unknown = manual;
  if (pasted.trim() !== "") {
    try { value = JSON.parse(pasted); }
    catch { throw new Error("无法解析粘贴的版本对，请从文件修订历史重新复制。"); }
  }
  if (!record(value) || Object.keys(value).length !== revisionFields.length ||
      !revisionFields.every(field => Object.hasOwn(value, field))) {
    throw new Error("版本对必须包含文档 ID、历史修订 ID 和当前有效修订 ID。");
  }
  const pair = {
    documentId: guid(value.documentId),
    historicalRevisionId: guid(value.historicalRevisionId),
    effectiveRevisionId: guid(value.effectiveRevisionId),
  };
  if (pair.historicalRevisionId === pair.effectiveRevisionId) throw new Error("请选择不同的历史修订和当前有效修订。");
  return pair;
}

export function endpoint(originInput: string, pathInput: string): Pick<DifySettings, "origin" | "apiPath"> {
  let url: URL;
  try { url = new URL(originInput.trim()); }
  catch { throw new Error("请输入服务的完整地址，例如 https://dify.example.com。"); }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password ||
      url.href !== url.origin + "/") {
    throw new Error("服务地址只填写 HTTP 或 HTTPS 的协议、主机和可选端口。");
  }
  const path = pathInput.trim();
  if (!/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]*$/.test(path) ||
      new URL(path, url).pathname !== path) {
    throw new Error("API 路径应为同一服务下的路径，例如 /v1。");
  }
  return { origin: url.origin, apiPath: path === "/" ? path : path.replace(/\/$/, "") };
}

export function settingsFor(
  address: Pick<DifySettings, "origin" | "apiPath">,
  mode: DifySettings["mode"], serviceId: string, secretRef: string,
): DifySettings {
  return { ...address, mode, serviceId, secretRef, user: DIFY_USER };
}

export function readSettings(value: unknown): DifySettings | null {
  if (!record(value) || typeof value.origin !== "string" || typeof value.apiPath !== "string" ||
      typeof value.serviceId !== "string" || !value.serviceId || typeof value.secretRef !== "string" || !value.secretRef ||
      (value.mode !== "blocking" && value.mode !== "streaming")) return null;
  try { return settingsFor(endpoint(value.origin, value.apiPath), value.mode, value.serviceId, value.secretRef); }
  catch { return null; }
}

export function projectIdentity(projectKey: string): string {
  if (!/^local:[0-9a-f]{32}$/.test(projectKey)) throw new Error("请在正式本地工作区内打开文档变更审阅。");
  return projectKey;
}
