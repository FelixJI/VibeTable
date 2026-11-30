import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sourceRetainedSnapshotPackages, resumeWorkspaceSnapshotPackage, SNAPSHOT_PLUGIN, SNAPSHOT_SETTING } from "./workspace_snapshot_package.mjs";

const SOURCE = "11111111-1111-4111-8111-111111111111";
const IMPORTED = "22222222-2222-4222-8222-222222222222";
const keyOf = id => `local:${id.replaceAll("-", "")}`;
const BINDINGS = {
  assets: { tableId: "tbl_assets", fields: { name: "fld_assets_name" } },
  people: { tableId: "tbl_people", fields: { name: "fld_people_name" } },
};

async function sceneRoot(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "vibetable-snapshot-scene-"));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const dataRoot = path.join(dir, "local-data");
  const sourceRoot = path.join(dir, "source");
  const importedRoot = path.join(dir, "shell", "workspaces", IMPORTED);
  await fs.mkdir(path.join(dataRoot, "shell", "workspaces", IMPORTED), { recursive: true });
  await fs.mkdir(path.join(sourceRoot, ".vibetable", "data", "state", "plugin-packages"), { recursive: true });
  await fs.writeFile(path.join(sourceRoot, ".vibetable", "data", "state", "plugin-packages", "bbb.vtplugin"), "b");
  await fs.writeFile(path.join(sourceRoot, ".vibetable", "data", "state", "plugin-packages", "aaa.vtplugin"), "a");
  await fs.writeFile(path.join(sourceRoot, ".vibetable", "data", "state", "plugin-packages", "index.json"), "{}");
  const writeRegistry = async workspaces => fs.writeFile(path.join(dataRoot, "shell", "workspace-registry-v2.json"),
    JSON.stringify({ workspaces }));
  return { dir, dataRoot, sourceRoot, importedRoot, writeRegistry };
}

test("source retained packages come from the registered workspace runtime root, sorted and archives only", async t => {
  const scene = await sceneRoot(t);
  await scene.writeRegistry([{ workspaceId: SOURCE, selectedRoot: scene.sourceRoot }]);
  assert.deepEqual(await sourceRetainedSnapshotPackages({ dataRoot: scene.dataRoot }, { workspaceId: SOURCE }), ["aaa.vtplugin", "bbb.vtplugin"]);
  await scene.writeRegistry([{ workspaceId: SOURCE, selectedRoot: scene.sourceRoot }, { workspaceId: SOURCE, selectedRoot: scene.sourceRoot }]);
  await assert.rejects(sourceRetainedSnapshotPackages({ dataRoot: scene.dataRoot }, { workspaceId: SOURCE }), /not registered exactly once/);
});

// Scene-assertion harness for the cold resume: it proves the acceptance fails
// closed on a registered imported surface, foreign audit scope, unresolved
// bindings, a wrong restored revision, or a changed source cache.
async function coldScene(t, fault = "") {
  const scene = await sceneRoot(t);
  const plugin = { installationId: "inst_snapshot", version: "1.1.0", packageHash: "hash_v11", revision: 2 };
  const seed = {
    workspaceId: SOURCE, projectKey: keyOf(SOURCE), sessionEpoch: 5,
    importedWorkspaceId: IMPORTED, importedProjectKey: keyOf(IMPORTED), importedWorkspaceRoot: scene.importedRoot, importedSessionEpoch: 9,
    pluginId: SNAPSHOT_PLUGIN, installationId: plugin.installationId, version: plugin.version, packageHash: plugin.packageHash,
    rollbackPackageHash: "hash_v10", revision: plugin.revision, setting: { ...SNAPSHOT_SETTING },
    model: { requestId: "req_model", bindings: structuredClone(BINDINGS) }, sourceRetainedPackages: ["aaa.vtplugin", "bbb.vtplugin"],
  };
  const statePath = path.join(scene.dir, "state.json");
  await fs.writeFile(statePath, JSON.stringify(seed));
  await scene.writeRegistry([
    { workspaceId: SOURCE, selectedRoot: scene.sourceRoot },
    { workspaceId: IMPORTED, selectedRoot: scene.importedRoot },
  ]);
  const entry = projectKey => ({
    pluginId: SNAPSHOT_PLUGIN, projectKey, installationId: plugin.installationId, revision: plugin.revision,
    packageHash: plugin.packageHash, version: plugin.version, status: "enabled", sourceLocation: "host-managed",
  });
  const progress = (projectKey, revision = 2) => ({ eventType: "model.progress", projectKey, packageHash: plugin.packageHash,
    details: { requestId: "req_model", status: "completed", installationId: plugin.installationId, installationRevision: revision, bindings: BINDINGS } });
  const auditFor = projectKey => {
    if (projectKey === keyOf(SOURCE)) {
      return [{ eventType: "install", projectKey, packageHash: "hash_v10" }, { eventType: "upgrade", projectKey, packageHash: "hash_v11" },
        { eventType: "model.preview", projectKey, packageHash: "hash_v11" }, progress(projectKey)];
    }
    if (fault === "foreign-audit") return [{ eventType: "install", projectKey: keyOf(SOURCE), packageHash: "hash_v10" }, progress(projectKey)];
    if (fault === "foreign-revision") return [progress(projectKey, 1)];
    return [{ eventType: "install", projectKey, packageHash: "hash_v10" }, { eventType: "upgrade", projectKey, packageHash: "hash_v11" }, progress(projectKey)];
  };
  const actions = {
    "plugin.catalog.list": ({ projectKey }) => [{
      ...entry(projectKey),
      revision: projectKey === seed.importedProjectKey && state.restored ? 3 : plugin.revision,
      manifest: { pluginId: SNAPSHOT_PLUGIN, version: plugin.version, actions: [
        projectKey === keyOf(SOURCE) || state.restored || fault === "registered"
          ? { actionId: "open-model", surfaceToken: "tok" } : { actionId: "open-model" },
      ] },
    }],
    "plugin.audit.list": ({ projectKey }) => auditFor(projectKey),
    "schema.getTable": ({ tableId }) => ({ tableId, fields: Object.values(BINDINGS).flatMap(binding => Object.values(binding.fields))
      .filter(fieldId => !(fault === "binding" && fieldId === "fld_people_name"))
      .map(fieldId => ({ identity: { fieldId } })) }),
  };
  const state = { restored: false, switches: [], clicks: [], raw: [] };
  const helpers = {
    async rawBridgeRequest(_page, method, params) { state.raw.push(method); return { type: method, payload: actions[method](params) }; },
    async beginBridgeMessageCapture() {},
    async waitForCapturedBridgeMessage(_page, _timeout, captureId) {
      if (!captureId) return { type: "plugin.install.inspect", payload: {
        targetInstallationId: plugin.installationId, targetRevision: plugin.revision, projectKey: seed.importedProjectKey,
        packageHash: plugin.packageHash, planId: "plan_restore", manifest: { pluginId: SNAPSHOT_PLUGIN, version: plugin.version } } };
      state.restored = true;
      await fs.mkdir(path.join(scene.importedRoot, ".vibetable", "data", "state", "plugin-packages"), { recursive: true });
      await fs.writeFile(path.join(scene.importedRoot, ".vibetable", "data", "state", "plugin-packages", "hash_v11.vtplugin"), "pkg");
      return { type: "plugin.lifecycle.upgrade", payload: { pluginId: SNAPSHOT_PLUGIN, projectKey: seed.importedProjectKey,
        packageHash: plugin.packageHash, version: plugin.version } };
    },
    async activateRestartedWorkspace(_page, workspaceId) {
      assert.equal(workspaceId, IMPORTED);
      state.switches.push(workspaceId);
      return { start: {}, switched: { result: { workspaceId, sessionEpoch: 12 } } };
    },
    async rawWorkspaceV2Request(_page, method, params) {
      assert.equal(method, "workspace.switch");
      assert.deepEqual(params, { targetWorkspaceId: SOURCE, openMode: "writable" });
      state.switches.push(SOURCE);
      return { result: { workspaceId: SOURCE, sessionEpoch: 13 } };
    },
  };
  const chain = (label, behaviour = {}) => {
    const self = {
      click: async () => { state.clicks.push(label); },
      waitFor: async () => {},
      count: async () => (label.includes("/open-model") && state.switches.at(-1) === IMPORTED && !state.restored && fault !== "registered" ? 0 : 1),
      filter: () => self, locator: () => chain(`${label} > loc`),
      innerText: async () => JSON.stringify({ status: "completed", bindings: BINDINGS }),
      evaluate: async (operation, params) => {
        const listeners = new Set();
        globalThis.window = { name: "surface-token", chrome: { webview: {
          addEventListener: (_t, listener) => listeners.add(listener), removeEventListener: (_t, listener) => listeners.delete(listener),
          postMessage: message => {
            const reply = message.method === "storage.get" ? { requestId: message.requestId, result: SNAPSHOT_SETTING.value }
              : message.method === "model.read" ? { requestId: message.requestId, result: { status: "completed", bindings: BINDINGS } }
              : { requestId: message.requestId, error: { code: "plugin_plan_stale" } };
            queueMicrotask(() => { for (const listener of listeners) listener({ data: reply }); });
          } } } };
        globalThis.chrome = globalThis.window.chrome;
        try { return await operation(params); } finally { delete globalThis.window; delete globalThis.chrome; }
      },
      ...behaviour,
    };
    return self;
  };
  const upgradeCapture = { postMessage() {}, addEventListener() {}, removeEventListener() {} };
  const page = {
    getByTestId: id => chain(`testid:${id}`),
    getByRole: role => chain(`role:${role}`),
    locator: selector => chain(`locator:${selector}`),
    frameLocator: () => chain("frame"),
    frames: () => [{ url: () => "https://example.plugins.vibetable.local/ui/index.html", ...chain("plugin-frame") }],
    async evaluate(operation, params) {
      const previous = globalThis.window;
      globalThis.window = { chrome: { webview: upgradeCapture } };
      try { return await operation(params); } finally {
        if (previous === undefined) delete globalThis.window; else globalThis.window = previous;
      }
    },
    async screenshot({ path: file }) { state.screenshots = [...(state.screenshots ?? []), path.basename(file)]; },
  };
  const checks = [];
  const recorder = { check: (name, passed, detail) => checks.push({ name, passed, detail }) };
  const runtime = { dataRoot: scene.dataRoot, controlsDir: scene.dir, evidenceDir: scene.dir };
  return {
    seed, state, checks, runtime, page, dir: scene.dir,
    run: () => resumeWorkspaceSnapshotPackage(page, recorder, runtime, helpers, statePath),
    failed: () => checks.filter(check => !check.passed).map(check => check.name),
  };
}

test("cold resume restores the imported package through the upgrade entry and preserves the source workspace", async t => {
  const scene = await coldScene(t);
  const result = await scene.run();
  assert.deepEqual(scene.failed(), []);
  assert.equal(scene.checks.length, 11);
  assert.deepEqual(scene.state.switches, [IMPORTED, SOURCE]);
  assert.ok(scene.state.clicks.includes("testid:plugin-upgrade") && scene.state.clicks.includes("testid:plugin-install-commit"));
  assert.equal(await fs.readFile(path.join(scene.dir, "plugin-source.txt"), "utf8"), `${path.join(scene.dir, "model-revision.vtplugin")}\n`);
  assert.deepEqual(scene.state.screenshots, ["15-imported-plugin-catalog.png", "15-source-workspace-preserved.png"]);
  const reopened = JSON.parse(await fs.readFile(path.join(scene.dir, "15-snapshot-package-reopened.json"), "utf8"));
  assert.equal(reopened.imported.restored.revision, 3);
  assert.equal(reopened.imported.staleStatus.error.code, "plugin_plan_stale");
  assert.deepEqual(reopened.source.retained.packages, ["aaa.vtplugin", "bbb.vtplugin"]);
  assert.equal(result.importedWorkspaceId, IMPORTED);
  assert.equal(result.sessionEpoch, 13);
});

for (const [fault, expected] of [
  ["registered", "cold catalog keeps the imported installation revision without a local package"],
  ["foreign-audit", "cold audit lists the imported model progress with its original bindings under the new workspace"],
  ["foreign-revision", "cold audit lists the imported model progress with its original bindings under the new workspace"],
  ["binding", "every imported model binding still resolves to the same imported table and field identities"],
]) {
  test(`cold resume fails closed on ${fault}`, async t => {
    const scene = await coldScene(t, fault);
    await scene.run();
    assert.deepEqual(scene.failed(), fault === "registered" ? [
      "cold catalog keeps the imported installation revision without a local package",
      "missing local package withholds the application entry while plugin management stays reachable",
    ] : [expected]);
  });
}
