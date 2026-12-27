import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { nativePluginInput, relocateApplicationWorkspace, assertSidebarPluginReachable, commitInspectedApplicationUpgrade, installPluginUpgradeCaptureInPage } from "./plugin_applications.mjs";
import { captureCompletedInPage, waitForCapturedBridgeMessage } from "./bridge_capture_wait.mjs";

for (const outcome of ["completed", "failed", "stale", "missing", "read-overrun", "other-scenario"]) {
  test(`S11 native rejection respects the bounded receipt window: ${outcome}`, async t => {
    let now = 0;
    let request;
    let reads = 0;
    t.mock.method(Date, "now", () => 1700000000000 + now);
    t.mock.method(performance, "now", () => now);
    t.mock.method(globalThis, "setTimeout", (resolve, ms) => { now += ms; resolve(); });
    t.mock.method(fs, "writeFile", async (_file, data) => { request = JSON.parse(data); });
    const publish = t.mock.method(fs, "rename", async () => {});
    t.mock.method(fs, "readFile", async () => {
      reads++;
      if (reads === 1) now = 14980;
      if (outcome === "missing") throw Object.assign(new Error("no receipt"), { code: "ENOENT" });
      if (reads === 1 || outcome === "stale")
        return JSON.stringify({ requestId: "old", status: "completed", input: "SendInput" });
      // Simulate Windows replacing the receipt after sharing conflicts.
      now = outcome === "read-overrun" ? 17000 : 16450;
      return JSON.stringify(outcome === "failed"
        ? { requestId: request.requestId, status: "failed", error: "uia-timeout" }
        : { requestId: request.requestId, status: "completed", input: "SendInput" });
    });
    const scenario = outcome === "other-scenario" ? "52-plugin-capability-services" : "11-plugin-mutation";
    const result = nativePluginInput({ evidenceDir: ".", scenario }, "click", "plugin-confirm-reject", "rejected");
    if (outcome === "completed" || outcome === "failed") {
      const receipt = await result;
      assert.equal(receipt.requestId, request.requestId);
      assert.equal(receipt.status, outcome);
      if (outcome === "failed") assert.equal(receipt.error, "uia-timeout");
      else assert.equal(receipt.input, "SendInput");
    } else if (outcome === "other-scenario") {
      await assert.rejects(result, /owned native plugin input deadline/);
      assert.equal(reads, 1);
    } else {
      await assert.rejects(result, error =>
        error.code === "S11_NATIVE_RECEIPT_TIMEOUT" && error.requestId === request.requestId
          && error.message.includes(request.requestId));
      if (outcome !== "read-overrun") assert.ok(now >= 16500 && now <= 16600);
    }
    assert.equal(publish.mock.callCount(), 1);
    assert.deepEqual(Object.keys(request).sort(), ["action", "buttonId", "requestId", "stage"]);
  });
}

test("recovered shell waits for the catalog-backed sidebar application before asserting reachability", async () => {
  let visible = false;
  let projectCatalog;
  const catalogReady = new Promise(resolve => { projectCatalog = () => { visible = true; resolve(); }; });
  const observations = [];
  const page = { getByTestId(id) {
    assert.ok(id === "nav-plugins" || id === "nav-plugin-app-com.vibetable.e2e.application-a/open-app");
    return {
      async isVisible() { return id === "nav-plugins" || visible; },
      async waitFor() { if (id !== "nav-plugins") await catalogReady; },
    };
  } };
  const recorder = { check(name, passed) {
    observations.push({ name, passed });
    assert.equal(passed, true);
  } };
  let failure;
  const waiting = assertSidebarPluginReachable(page, recorder, "renderer recovery")
    .catch(error => { failure = error; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(observations, [], "static navigation is not catalog readiness");
  projectCatalog();
  await waiting;
  assert.equal(failure, undefined);
  assert.deepEqual(observations, [{ name: "renderer recovery", passed: true }]);
});

test("sidebar recovery readiness propagates a missing application instead of accepting the static shell", async () => {
  const failure = new Error("application entry did not become visible");
  const page = { getByTestId(id) { return { async waitFor() { throw failure; }, async isVisible() { return id === "nav-plugins"; } }; } };
  let checks = 0;
  await assert.rejects(assertSidebarPluginReachable(page, { check() { checks++; } }, "renderer recovery"),
    error => error === failure);
  assert.equal(checks, 0);
});

const plan = { planId: "lease", projectKey: "local:workspace", projectRevision: "revision",
  packageHash: "package-v2", manifest: { pluginId: "application", version: "2.0.0" } };
const request = { type: "plugin.lifecycle.upgrade", requestId: "approved-upgrade", payload: {
  projectKey: plan.projectKey, projectRevision: plan.projectRevision, pluginId: plan.manifest.pluginId, planId: plan.planId } };
const updated = { pluginId: plan.manifest.pluginId, projectKey: plan.projectKey, version: "2.0.0", packageHash: plan.packageHash };

test("renderer recovery waits for the installed application projection before checking reachability", async () => {
  let reveal;
  const projected = new Promise(resolve => { reveal = resolve; });
  let visible = false;
  const observed = [];
  const page = { getByTestId(id) { return {
    async waitFor(options) {
      assert.equal(options.state, "visible");
      assert.equal(options.timeout, 60000);
      if (id.startsWith("nav-plugin-app-")) await projected;
    },
    async isVisible() { return id === "nav-plugins" || visible; },
  }; } };
  const waiting = assertSidebarPluginReachable(page, { check(...args) { observed.push(args); } }, "recovered");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(observed, []);
  visible = true; reveal();
  await waiting;
  assert.deepEqual(observed, [["recovered", true, {}]]);
});

test("renderer recovery cannot pass when its installed application never becomes visible", async () => {
  const missing = new Error("installed application projection timed out");
  const page = { getByTestId(id) { return {
    async waitFor() { if (id.startsWith("nav-plugin-app-")) throw missing; },
    async isVisible() { return id === "nav-plugins"; },
  }; } };
  await assert.rejects(assertSidebarPluginReachable(page, {
    check() { assert.fail("an unavailable application must not reach the successful check"); },
  }, "recovered"), error => error === missing);
});

function fixture() {
  const listeners = new Set(); const outbound = []; let predicate; let argument; let resolveWait;
  let reads = 0; let hiddenChecks = 0;
  const webview = { postMessage(message) { outbound.push(message); },
    addEventListener(_type, callback) { listeners.add(callback); }, removeEventListener(_type, callback) { listeners.delete(callback); } };
  globalThis.window = { chrome: { webview } };
  const originalPost = webview.postMessage;
  const page = { async evaluate(callback, value) { return callback(value); },
    waitForFunction(callback, value) { predicate = callback; argument = value; return callback(value) ? Promise.resolve() : new Promise(resolve => { resolveWait = resolve; }); },
    getByTestId(id) { return { async click() { assert.equal(id, "plugin-install-commit"); webview.postMessage(request); },
      async waitFor() { assert.equal(id, "plugin-install-plan"); hiddenChecks++; } }; } };
  const helpers = { waitForCapturedBridgeMessage, async rawBridgeRequest() { reads++; return { payload: [updated] }; } };
  return { page, helpers, webview, outbound, originalPost, listeners, reads: () => reads, hiddenChecks: () => hiddenChecks,
    dispatch(message) { for (const callback of [...listeners]) callback({ data: message }); if (predicate?.(argument)) resolveWait?.(); } };
}

test("approved upgrade waits for its actual terminal before an authority read, even when the plan hides immediately", async () => {
  const f = fixture();
  try {
    const waiting = commitInspectedApplicationUpgrade(f.page, plan, f.helpers);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.reads(), 0); assert.equal(f.hiddenChecks(), 0);
    f.dispatch({ type: "operation.failed", requestId: "other-request", payload: { code: "failure" } });
    f.dispatch({ type: "plugin.lifecycle.upgrade", requestId: "old-upgrade", payload: updated });
    assert.equal(captureCompletedInPage(`plugin-upgrade/${plan.planId}`), false);
    f.dispatch({ type: "plugin.lifecycle.upgrade", requestId: request.requestId, payload: updated });
    assert.deepEqual(await waiting, updated);
    assert.equal(f.reads(), 1); assert.equal(f.hiddenChecks(), 1); assert.equal(f.outbound.length, 1);
    assert.equal(f.listeners.size, 0); assert.equal(f.webview.postMessage, f.originalPost);
  } finally { delete globalThis.window; }
});

test("matched upgrade failure is preserved without retrying the write or reading an old catalog", async () => {
  const f = fixture();
  try {
    const waiting = commitInspectedApplicationUpgrade(f.page, plan, f.helpers);
    await new Promise(resolve => setImmediate(resolve));
    f.dispatch({ type: "operation.failed", requestId: request.requestId, payload: { code: "UPGRADE_FAILED", message: "keep current installation" } });
    await assert.rejects(waiting, /UPGRADE_FAILED: keep current installation/);
    assert.equal(f.reads(), 0); assert.equal(f.outbound.length, 1);
    assert.equal(f.listeners.size, 0); assert.equal(f.webview.postMessage, f.originalPost);
  } finally { delete globalThis.window; }
});

test("a different lease or scope cannot provide the upgrade terminal", () => {
  const f = fixture();
  try {
    installPluginUpgradeCaptureInPage(plan);
    for (const payload of [{ ...request.payload, planId: "other-lease" },
      { ...request.payload, projectKey: "local:other" }]) f.webview.postMessage({ ...request, payload });
    f.dispatch({ type: "plugin.lifecycle.upgrade", requestId: request.requestId, payload: updated });
    assert.equal(captureCompletedInPage(`plugin-upgrade/${plan.planId}`), false);
    window.__vibetableE2EBridgeCapture.release();
  } finally { delete globalThis.window; }
});


test("a terminal with a different package cannot trigger an authority read", async () => {
  const f = fixture();
  try {
    const waiting = commitInspectedApplicationUpgrade(f.page, plan, f.helpers);
    await new Promise(resolve => setImmediate(resolve));
    f.dispatch({ type: "plugin.lifecycle.upgrade", requestId: request.requestId, payload: { ...updated, packageHash: "old-package" } });
    await assert.rejects(waiting, /complete package/);
    assert.equal(f.reads(), 0); assert.equal(f.outbound.length, 1);
  } finally { delete globalThis.window; }
});

test("a missing terminal releases its capture without repeating the write", async () => {
  const f = fixture();
  try {
    f.page.waitForFunction = async () => { throw Object.assign(new Error("not settled"), { name: "TimeoutError" }); };
    await assert.rejects(commitInspectedApplicationUpgrade(f.page, plan, f.helpers), /response timed out/);
    assert.equal(f.reads(), 0); assert.equal(f.outbound.length, 1);
    assert.equal(f.listeners.size, 0); assert.equal(f.webview.postMessage, f.originalPost);
  } finally { delete globalThis.window; }
});

test("S48 copies the committed audit ledger only after close and registers its new root before reopening", async () => {
  await using fixture = await fs.mkdtempDisposable(path.join(tmpdir(), "s48-relocation-"));
  const fixtureRoot = await fs.realpath(fixture.path);
  const source = path.join(fixtureRoot, "workspace");
  const target = path.join(fixtureRoot, "relocated");
  const state = { workspaceId: "798886c8-c86e-4d79-9571-8b86801238f8", workspaceRoot: source, sessionEpoch: 4 };
  const statePath = path.join(fixtureRoot, "seed-state.json");
  const metadata = path.join(source, ".vibetable");
  await fs.mkdir(path.join(metadata, "audit"), { recursive: true });
  await fs.writeFile(path.join(metadata, "workspace.json"), JSON.stringify({ workspaceId: state.workspaceId }));
  const ledgerPath = root => path.join(root, ".vibetable", "audit", "ledger.db");
  const ledger = new DatabaseSync(ledgerPath(source));
  let closed = false;
  try {
    ledger.exec("PRAGMA journal_mode=WAL; CREATE TABLE events(id INTEGER); BEGIN IMMEDIATE; INSERT INTO events VALUES(42)");
    const methods = [];
    let selectedRoot = source;
    const page = {
      getByTestId() { return this; }, locator() { return this; }, filter() { return this; },
      getByRole() { return this; }, async click() {},
      getByText(expected) { return { async waitFor() { assert.equal(expected, selectedRoot); } }; },
    };
    const session = { workspaceId: state.workspaceId, sessionEpoch: 5, writable: true };
    const helpers = {
      async openWorkspaceCenterFromSwitcher() {},
      async replicaUiMethod(_page, _recorder, method, click) {
        methods.push(method);
        await click();
        if (method === "workspace.close") {
          assert.equal(await fs.stat(target).catch(error => error.code), "ENOENT");
          if (methods.length === 1) return { result: { state: "switching", sessionEpoch: 4 } };
          ledger.exec("COMMIT");
          ledger.close();
          closed = true;
          return { result: { state: "closed", sessionEpoch: 4, workspaceId: null } };
        }
        assert.equal(method, "workspace.register");
        selectedRoot = (await fs.readFile(path.join(fixtureRoot, "workspace-root.txt"), "utf8")).trim();
        assert.equal(selectedRoot, target);
        for (const root of [source, target]) {
          using audit = new DatabaseSync(ledgerPath(root), { readOnly: true });
          assert.equal(audit.prepare("SELECT id FROM events").get().id, 42);
        }
        const manifest = JSON.parse(await fs.readFile(path.join(target, ".vibetable", "workspace.json"), "utf8"));
        return { result: { status: "registered", workspaceId: manifest.workspaceId } };
      },
      async activateWorkspaceThroughUi(_page, { method, activate }) {
        methods.push(method);
        assert.equal(selectedRoot, target);
        await activate();
        return { session };
      },
    };
    const relocate = () => relocateApplicationWorkspace(page,
      { check(name, passed) { assert.ok(passed, name); } }, { controlsDir: fixtureRoot }, helpers, state, statePath);
    await assert.rejects(relocate(), /closed/);
    assert.equal(await fs.stat(target).catch(error => error.code), "ENOENT");
    assert.deepEqual(await relocate(), { target, session });
    assert.deepEqual(methods, ["workspace.close", "workspace.close", "workspace.register", "workspace.open"]);
  } finally {
    if (!closed) ledger.close();
  }
});
