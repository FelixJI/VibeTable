import assert from "node:assert/strict";
import test from "node:test";
import { sdk } from "./load-sdk.mjs";

const origin = "http://127.0.0.1:8082";
const request = { method: "POST", url: origin + "/messages", serviceId: "service" };

function fixture(handle) {
  const listeners = new Set(), calls = [];
  const channel = {
    addEventListener(_, callback) { listeners.add(callback); },
    removeEventListener(_, callback) { listeners.delete(callback); },
    postMessage(message) {
      calls.push(message);
      const answer = (result, error) => {
        for (const cb of listeners) cb({ data: { contract: sdk.SURFACE_API_CONTRACT, requestId: message.requestId,
          ...(error ? { error: { code: error } } : { result }) } });
      };
      queueMicrotask(() => handle(message, answer));
    },
  };
  return { client: sdk.createSurfaceClient("surface", channel), calls };
}
const errorCode = code => err => err?.code === code;

test("user-configured service and credential references use the public surface; an old Host reports unsupported", async () => {
  const { client, calls } = fixture(({ method, params }, answer) => {
    if (method === "services.configure") answer({ serviceId: "service", origin: params.origin });
    else if (method === "secrets.set") answer({ secretRef: "test-ref" });
    else if (method === "secrets.delete") answer({ deleted: true });
    else answer(undefined, "plugin_api_unsupported");
  });
  const binding = await client.services.configure({ name: "example", origin });
  const { secretRef } = await client.secrets.set({ serviceId: binding.serviceId, name: "token", value: "fixture-only" });
  assert.deepEqual(await client.secrets.delete({ serviceId: binding.serviceId, secretRef }), { deleted: true });
  await assert.rejects(client.network.request(request), errorCode("plugin_api_unsupported"));
  assert.deepEqual(calls.map(x => x.method), ["services.configure", "secrets.set", "secrets.delete", "network.open"]);
  client.dispose();
});

test("uploads exact binary blocks, returns non-2xx metadata and pulls response bytes on demand", async () => {
  const reads = [Uint8Array.of(0xe4), Uint8Array.of(0xb8, 0xad, 0, 0xff)];
  const sent = [];
  const { client, calls } = fixture(({ method, params }, answer) => {
    if (method === "network.open") answer({ requestId: "r" });
    if (method === "network.write") { sent.push(Buffer.from(params.data, "base64")); answer({ accepted: true }); }
    if (method === "network.send") answer({ status: 422, headers: { "content-type": "application/octet-stream" } });
    if (method === "network.read") {
      const next = reads.shift();
      answer({ data: next ? Buffer.from(next).toString("base64") : "", done: !next });
    }
    if (method === "network.close") answer({ closed: true });
  });
  const body = Uint8Array.from({ length: 65538 }, (_, i) => i % 251);
  const response = await client.network.request({ ...request, body, headers: { Authorization: { secretRef: "ref", prefix: "Bearer " } } });
  assert.equal(response.status, 422);
  assert.equal(response.headers["content-type"], "application/octet-stream");
  assert.deepEqual(sent.map(x => x.length), [65536, 2]);
  assert.deepEqual(Buffer.concat(sent), Buffer.from(body));
  assert.equal(calls.filter(x => x.method === "network.read").length, 0);
  const bytes = [];
  for await (const block of response.body) bytes.push(...block);
  assert.deepEqual(bytes, [0xe4, 0xb8, 0xad, 0, 0xff]);
  await response.close();
  client.dispose();
});

test("iterator break, abort and a failed send close the handle without replaying an unknown POST", async () => {
  for (const mode of ["break", "unread", "abort", "failure"]) {
    const controller = new AbortController();
    const { client, calls } = fixture(({ method }, answer) => {
      if (method === "network.open") answer({ requestId: "r" });
      if (method === "network.send") {
        if (mode === "failure") answer(undefined, "plugin_request_failed");
        else answer({ status: 200, headers: {} });
      }
      if (method === "network.read") {
        if (mode === "abort") { controller.abort(); answer(undefined, "plugin_session_stale"); }
        else answer({ data: "YQ==", done: false });
      }
      if (method === "network.close") answer({ closed: true });
    });
    const pending = client.network.request(request, { signal: controller.signal });
    if (mode === "failure") await assert.rejects(pending, errorCode("plugin_request_failed"));
    else {
      const response = await pending;
      if (mode === "unread") {
        await response.body[Symbol.asyncIterator]().return();
        assert.equal(calls.filter(x => x.method === "network.read").length, 0);
      } else if (mode === "abort") {
        await assert.rejects(response.body[Symbol.asyncIterator]().next(), errorCode("plugin_cancel_requested"));
      } else {
        for await (const block of response.body) { assert.deepEqual([...block], [97]); break; }
      }
      await response.close();
    }
    assert.equal(calls.filter(x => x.method === "network.close").length, 1, mode);
    assert.equal(calls.filter(x => x.method === "network.send").length, 1, mode);
    client.dispose();
  }
});

test("a long service deadline covers admission and upload; an unread response expires locally", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, calls } = fixture(({ method }, answer) => {
    if (method === "network.open" || method === "network.write") {
      t.mock.timers.tick(21_000);
      answer(method === "network.open" ? { requestId: "r" } : { accepted: true });
    } else if (method === "network.send") answer({ status: 204, headers: {} });
    else if (method === "network.close") answer({ closed: true });
  });
  const response = await client.network.request({ ...request, body: Uint8Array.of(1), timeoutMs: 120_000 });
  assert.equal(calls.some(x => x.method === "request.cancel"), false);
  t.mock.timers.tick(120_000);
  assert.equal(calls.filter(x => x.method === "network.close").length, 1);
  await assert.rejects(response.body[Symbol.asyncIterator]().next(), errorCode("plugin_timeout"));
  await response.close();
  client.dispose();
  assert.equal(calls.filter(x => x.method === "network.close").length, 1);
});
