import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../src/dify.ts", import.meta.url))],
  tsconfig: fileURLToPath(new URL("../tsconfig.json", import.meta.url)),
  bundle: true, format: "esm", platform: "neutral", write: false,
});
const { runWorkflow, stopWorkflow } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);
const settings = { serviceId: "service-a", origin: "https://example.invalid", apiPath: "/v1",
  secretRef: "opaque-handle", mode: "blocking", user: "synthetic-user" };
const suggestions = { suggestions: [{ sourceId: "S1", title: "金额", detail: "核对差额" }] };
const success = { status: "succeeded", outputs: { review_json: JSON.stringify(suggestions) } };
function service(wire, status = 200) {
  const calls = [];
  let closed = 0;
  return { calls, get closed() { return closed; }, async request(req, options) {
    calls.push({ req, options });
    return { status, headers: {}, body: (async function* () {
      const bytes = new TextEncoder().encode(wire);
      for (const byte of bytes) yield Uint8Array.of(byte);
    })(), async close() { closed++; } };
  } };
}
const signal = new AbortController().signal;
const run = (network, mode = "blocking", onTask = () => {}) =>
  runWorkflow(network, { ...settings, mode }, '{"sources":[]}', signal, onTask);
const event = obj => "data: " + JSON.stringify(obj) + "\r\n\r\n";

test("blocking posts the configured workflow once with a host secret reference", async () => {
  const network = service(JSON.stringify({ data: success }));
  assert.deepEqual(await run(network), suggestions);
  assert.equal(network.closed, 1);
  assert.equal(network.calls.length, 1);
  const { req, options } = network.calls[0];
  assert.equal(req.url, settings.origin + "/v1/workflows/run");
  assert.equal(req.method, "POST");
  assert.equal(req.serviceId, settings.serviceId);
  assert.deepEqual(req.headers.Authorization, { secretRef: settings.secretRef, prefix: "Bearer " });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(req.body)), {
    inputs: { review_input: '{"sources":[]}' }, response_mode: "blocking", user: settings.user,
  });
  assert.equal(options.signal, signal);
});

test("SSE handles CRLF and UTF-8 split at every byte, comments and multiple data lines", async () => {
  const tasks = [];
  const network = service(": heartbeat\r\n\r\n" + event({ event: "workflow_started", task_id: "task-A" })
    + event({ event: "node_started" }) + event({ event: "ping" })
    + 'data: {"event":"workflow_finished",\r\ndata: "data":' + JSON.stringify(success) + "}\r\n\r\n");
  assert.deepEqual(await run(network, "streaming", id => tasks.push(id)), suggestions);
  assert.deepEqual(tasks, ["task-A"]);
  assert.equal(network.closed, 1);
});

test("business errors, invalid outputs, premature EOF and HTTP errors close and never replay", async () => {
  for (const [mode, wire, status] of [
    ["blocking", JSON.stringify({ data: { ...success, status: "failed" } }), 200],
    ["blocking", "{", 200], ["blocking", '{"data":{"status":"succeeded","outputs":{}}}', 200],
    ["blocking", '{"data":{"status":"succeeded","outputs":{"review_json":"["}}}', 200],
    ["blocking", "private-response-text", 503],
    ["streaming", event({ event: "node_finished" }), 200],
    ["streaming", event({ event: "workflow_started", task_id: "task-A" })
      + event({ event: "workflow_finished", task_id: "task-B", data: success }), 200],
    ["streaming", event({ event: "error", message: "private-response-text" }), 200],
    ["streaming", event({ event: "workflow_finished", data: { ...success, status: "stopped" } }), 200],
  ]) {
    const network = service(wire, status);
    await assert.rejects(run(network, mode), error => !String(error).includes("private-response-text"));
    assert.equal(network.calls.length, 1);
    assert.equal(network.closed, 1);
  }
});

test("stop uses the run's user and task, and requires a positive receipt", async () => {
  const network = service('{"result":"success"}');
  await stopWorkflow(network, { ...settings, mode: "streaming" }, "task-A");
  assert.equal(network.calls[0].req.url, settings.origin + "/v1/workflows/tasks/task-A/stop");
  assert.deepEqual(JSON.parse(new TextDecoder().decode(network.calls[0].req.body)), { user: settings.user });
  const denied = service('{"result":"failed"}');
  await assert.rejects(stopWorkflow(denied, settings, "task-A"));
  assert.equal(denied.calls.length, 1);
});

test("a timeout after the service accepts a workflow closes the body without a second POST", async () => {
  const timeouts = [];
  let closed = false;
  const timeout = new Error("synthetic service timeout");
  const network = { async request(request) {
    timeouts.push(request.timeoutMs);
    return { status: 200, headers: {}, body: (async function* () {
      yield new TextEncoder().encode('{"data":');
      throw timeout;
    })(), async close() { closed = true; } };
  } };
  await assert.rejects(run(network), error => error === timeout);
  await assert.rejects(runWorkflow(network, { ...settings, timeoutMs: 2000 }, "{}", signal, () => {}),
    error => error === timeout);
  await assert.rejects(runWorkflow(network, { ...settings, timeoutMs: -1 }, "{}", signal, () => {}));
  assert.deepEqual(timeouts, [120_000, 2000]);
  assert.equal(closed, true);
});
