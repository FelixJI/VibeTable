import { PluginCapabilityError } from "./capabilities.js";

type Options = { readonly signal?: AbortSignal };
type Call = <T>(method: string, params: unknown, signal?: AbortSignal, timeoutMs?: number) => Promise<T>;
type Release = (method: string, params: unknown) => void;

export interface PluginServiceBinding {
  readonly serviceId: string;
  readonly origin: string;
}
export interface PluginServices {
  configure(input: { name: string; origin: string }, options?: Options): Promise<PluginServiceBinding>;
}
export interface PluginSecrets {
  set(input: { serviceId: string; name: string; value: string }, options?: Options): Promise<{ secretRef: string }>;
  delete(input: { serviceId: string; secretRef: string }, options?: Options): Promise<{ deleted: true }>;
}
export interface PluginNetworkRequest {
  readonly serviceId: string;
  readonly url: string;
  readonly method: string;
  readonly headers?: Readonly<Record<string, string | { readonly secretRef: string; readonly prefix?: string }>>;
  readonly body?: Uint8Array;
  readonly timeoutMs?: number;
}
export interface PluginNetworkResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: AsyncIterable<Uint8Array>;
  close(): Promise<void>;
}
export interface PluginNetwork {
  request(input: PluginNetworkRequest, options?: Options): Promise<PluginNetworkResponse>;
}

const blockSize = 64 * 1024;
const maxUpload = 16 * 1024 * 1024;
const maxDownload = 32 * 1024 * 1024;
const protocol = () => new PluginCapabilityError("plugin_transport_failed", "Invalid service response.");
const cancelled = () => new PluginCapabilityError("plugin_cancel_requested", "Service request cancelled.");
const stale = () => new PluginCapabilityError("plugin_session_stale", "Service request has ended.");
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function encode(bytes: Uint8Array): string {
  let raw = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    raw += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(raw);
}

function decode(data: unknown): Uint8Array {
  if (typeof data !== "string" || data.length > Math.ceil(blockSize / 3) * 4) throw protocol();
  let raw: string;
  try { raw = atob(data); } catch { throw protocol(); }
  if (raw.length > blockSize) throw protocol();
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

export function createExternalServices(call: Call, release: Release) {
  const services: PluginServices = {
    async configure({ name, origin }, options) {
      const result = await call("services.configure", { name, origin }, options?.signal);
      if (!isRecord(result) || !isId(result.serviceId) || typeof result.origin !== "string"
        || new URL(origin).origin !== result.origin) throw protocol();
      return { serviceId: result.serviceId, origin: result.origin };
    },
  };
  const secrets: PluginSecrets = {
    async set({ serviceId, name, value }, options) {
      const result = await call("secrets.set", { serviceId, name, value }, options?.signal);
      if (!isRecord(result) || !isId(result.secretRef)) throw protocol();
      return { secretRef: result.secretRef };
    },
    async delete({ serviceId, secretRef }, options) {
      const result = await call("secrets.delete", { serviceId, secretRef }, options?.signal);
      if (!isRecord(result) || result.deleted !== true) throw protocol();
      return { deleted: true };
    },
  };

  const owned = new Map<string, () => void>();
  let disposed = false;
  const network: PluginNetwork = {
    async request({ serviceId, url, method, headers = {}, body, timeoutMs }, { signal } = {}) {
      if (disposed) throw new PluginCapabilityError("plugin_surface_closed", "Plugin surface closed.");
      if (signal?.aborted) throw cancelled();
      if (body !== undefined && !(body instanceof Uint8Array)) {
        throw new PluginCapabilityError("plugin_capability_invalid", "Expected request bytes.");
      }
      if (body && body.length > maxUpload) throw new PluginCapabilityError("plugin_message_too_large", "Upload is too large.");
      const duration = timeoutMs ?? 30_000;
      if (!Number.isInteger(duration) || duration < 1 || duration > 120_000) {
        throw new PluginCapabilityError("plugin_capability_invalid", "Invalid service timeout.");
      }
      const deadline = performance.now() + duration;
      const budget = () => Math.max(1, Math.ceil(deadline - performance.now()));
      const bytes = body?.slice();
      const result = await call("network.open", { serviceId, url, method, headers, timeoutMs }, signal, budget());
      if (!isRecord(result) || !isId(result.requestId) || owned.has(result.requestId)) throw protocol();
      const requestId = result.requestId;
      let closed = false;
      let timedOut = false;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      const timeout = () => new PluginCapabilityError("plugin_timeout", "Service request timed out.");
      let closing: Promise<void> | undefined;
      function forget() {
        closed = true;
        clearTimeout(expiry);
        signal?.removeEventListener("abort", abandon);
        owned.delete(requestId);
      }
      function abandon() {
        if (closed) return;
        forget();
        release("network.close", { requestId });
      }
      function check() {
        if (signal?.aborted) throw cancelled();
        if (timedOut) throw timeout();
        if (closed || closing || disposed) throw stale();
      }
      async function close(): Promise<void> {
        if (closed) return;
        if (!closing) {
          closing = call("network.close", { requestId }).then(receipt => {
            if (!isRecord(receipt) || receipt.closed !== true) throw protocol();
            forget();
          }).finally(() => { closing = undefined; });
        }
        await closing;
      }
      owned.set(requestId, abandon);
      const expire = () => { timedOut = true; abandon(); };
      const remaining = deadline - performance.now();
      if (remaining > 0) expiry = setTimeout(expire, Math.ceil(remaining));
      else expire();
      if (!closed) signal?.addEventListener("abort", abandon, { once: true });
      try {
        check();
        for (let offset = 0; bytes && offset < bytes.length; offset += blockSize) {
          const data = encode(bytes.subarray(offset, offset + blockSize));
          const written = await call("network.write", { requestId, data }, signal, budget());
          check();
          if (!isRecord(written) || written.accepted !== true) throw protocol();
        }
        const response = await call("network.send", { requestId }, signal, budget());
        check();
        if (!isRecord(response) || typeof response.status !== "number" || !Number.isInteger(response.status)
          || response.status < 100 || response.status > 599 || !isRecord(response.headers)) throw protocol();
        const responseHeaders: Record<string, string> = Object.create(null);
        for (const [key, value] of Object.entries(response.headers)) {
          if (typeof value !== "string") throw protocol();
          responseHeaders[key] = value;
        }
        async function* chunks() {
          let downloaded = 0;
          try {
            while (true) {
              check();
              const block = await call("network.read", { requestId }, signal, budget());
              check();
              if (!isRecord(block) || typeof block.done !== "boolean") throw protocol();
              const chunk = decode(block.data);
              downloaded += chunk.length;
              if (downloaded > maxDownload || (!block.done && !chunk.length)) throw protocol();
              if (block.done) forget();
              if (chunk.length) yield chunk;
              if (block.done) return;
            }
          } catch (err) {
            if (signal?.aborted) throw cancelled();
            if (timedOut) throw timeout();
            throw err;
          } finally {
            if (!closed && !closing) await close();
          }
        }
        const stream = chunks();
        const iterator: AsyncIterableIterator<Uint8Array> = {
          next: () => stream.next(),
          async return() {
            // An async generator's finally only runs after its first next().
            await close();
            return stream.return(undefined);
          },
          [Symbol.asyncIterator]() { return this; },
        };
        return { status: response.status, headers: responseHeaders, body: iterator, close };
      } catch (err) {
        abandon();
        if (signal?.aborted) throw cancelled();
        if (timedOut) throw timeout();
        throw err;
      }
    },
  };

  return { services, secrets, network, dispose() {
    disposed = true;
    for (const end of owned.values()) end();
  } };
}
