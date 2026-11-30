// S15: a workspace snapshot package carries the API 3.x plugin catalog (the
// installation with its current/rollback revisions, private settings and the
// completed model audit) but never the host-local package archives. The seed
// builds that source workspace through the real product entry points before
// the ordinary snapshot export/import journey; the resume phase proves the
// imported semantics after a real cold Host start, restores the local package
// through the real upgrade entry and checks the source workspace is intact.
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  commitInspectedApplicationUpgrade,
  installApplication,
  openApplication,
  selectPlugin,
} from "./plugin_applications.mjs";
import { nativeModel } from "./plugin_models.mjs";

export const SNAPSHOT_PLUGIN = "com.vibetable.examples.model-conformance";
const ACTION = "open-model";
const ENTRY = `nav-plugin-app-${SNAPSHOT_PLUGIN}/${ACTION}`;
const REVISION_PACKAGE = "model-revision.vtplugin";
const REVISION_VERSION = "1.1.0";
export const SNAPSHOT_SETTING = Object.freeze({
  key: "snapshot.private",
  value: "source-private-snapshot",
});

const projectKeyOf = workspaceId => `local:${workspaceId.replaceAll("-", "").toLowerCase()}`;
const pluginRow = page => page.locator("button.plugin-row").filter({ hasText: SNAPSHOT_PLUGIN });
const orderedBindings = bindings => Object.keys(bindings).sort().map(key => [key, bindings[key]]);

async function frameCall(frame, method, params = {}) {
  return frame.evaluate(({ method, params }) => new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const channel = chrome.webview;
    const listener = event => {
      if (event.data?.requestId !== requestId) return;
      channel.removeEventListener("message", listener);
      clearTimeout(timer);
      resolve(event.data);
    };
    const timer = setTimeout(() => {
      channel.removeEventListener("message", listener);
      reject(new Error("surface reply deadline"));
    }, 20000);
    channel.addEventListener("message", listener);
    channel.postMessage({
      contract: "vibetable.plugin-api.v1", surfaceToken: window.name, requestId, method, params,
    });
  }), { method, params });
}

async function completedModel(frame) {
  await frame.waitForFunction(() => {
    try {
      return JSON.parse(document.querySelector("#result").textContent).status === "completed";
    } catch { return false; }
  }, null, { timeout: 120000 });
  return JSON.parse(await frame.locator("#result").innerText());
}

// The retained cache belongs to the workspace runtime root, never to the
// snapshot package. A workspace that never retained a package has no directory.
async function retainedPackages(workspaceRoot) {
  const cacheDirectory = path.join(workspaceRoot, ".vibetable", "data", "state", "plugin-packages");
  let entries;
  try {
    entries = await fs.readdir(cacheDirectory);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { cacheDirectory, exists: false, packages: [] };
  }
  return {
    cacheDirectory,
    exists: true,
    packages: entries.filter(name => name.endsWith(".vtplugin")).sort(),
  };
}

async function registeredWorkspaceRoot(dataRoot, workspaceId) {
  const registryPath = path.join(dataRoot, "shell", "workspace-registry-v2.json");
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const registry = await fs.readFile(registryPath, "utf8").then(JSON.parse)
      .catch(error => { if (error.code === "ENOENT") return null; throw error; });
    const matches = (registry?.workspaces ?? []).filter(item => item.workspaceId === workspaceId);
    if (matches.length === 1 && typeof matches[0].selectedRoot === "string") return matches[0].selectedRoot;
    if (matches.length > 1) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`workspace ${workspaceId} is not registered exactly once`);
}

async function catalogEntry(page, helpers, projectKey) {
  const listed = await helpers.rawBridgeRequest(page, "plugin.catalog.list", { projectKey });
  if (!Array.isArray(listed.payload)) throw new Error(`plugin catalog unavailable: ${JSON.stringify(listed)}`);
  return listed.payload.find(item => item.pluginId === SNAPSHOT_PLUGIN) ?? null;
}

const applicationAction = entry => entry?.manifest?.actions?.find(action => action.actionId === ACTION) ?? null;

async function auditEvents(page, helpers, projectKey) {
  const listed = await helpers.rawBridgeRequest(page, "plugin.audit.list", { projectKey, pluginId: SNAPSHOT_PLUGIN });
  if (!Array.isArray(listed.payload)) throw new Error(`plugin audit unavailable: ${JSON.stringify(listed)}`);
  return listed.payload;
}

const completedProgress = (events, requestId) => events.filter(event => event.eventType === "model.progress"
  && event.details?.requestId === requestId && event.details?.status === "completed");
const lifecycleEvent = (events, eventType, packageHash) => events.find(event =>
  event.eventType === eventType && event.packageHash === packageHash) ?? null;

function sameInstallation(entry, expected) {
  return Boolean(entry) && entry.pluginId === SNAPSHOT_PLUGIN && entry.installationId === expected.installationId
    && entry.revision === expected.revision && entry.packageHash === expected.packageHash
    && entry.version === expected.version;
}

// The real offline upgrade entry: host picker inspection bound to the installed
// revision, then the approved lease. `packageHash: null` accepts any new package.
async function inspectUpgrade(page, recorder, runtime, helpers, checkName, expected) {
  await selectPlugin(page, SNAPSHOT_PLUGIN);
  await fs.writeFile(path.join(runtime.controlsDir, "plugin-source.txt"),
    `${path.join(runtime.controlsDir, REVISION_PACKAGE)}\n`);
  await helpers.beginBridgeMessageCapture(page, ["plugin.install.inspect", "operation.failed"]);
  await page.getByTestId("plugin-upgrade").click();
  const inspection = await helpers.waitForCapturedBridgeMessage(page, 30000);
  const plan = inspection.payload ?? null;
  recorder.check(checkName, inspection.type === "plugin.install.inspect" && plan.targetInstallationId === expected.installationId
    && plan.targetRevision === expected.revision && plan.projectKey === expected.projectKey
    && (expected.packageHash === null ? typeof plan.packageHash === "string" && plan.packageHash !== expected.previousPackageHash
      : plan.packageHash === expected.packageHash)
    && plan.manifest?.pluginId === SNAPSHOT_PLUGIN && plan.manifest?.version === expected.version, { inspection });
  return plan;
}

export async function seedSnapshotPluginWorkspace(page, recorder, runtime, helpers, session) {
  const projectKey = projectKeyOf(session.workspaceId);
  const workspaceRoot = await registeredWorkspaceRoot(runtime.dataRoot, session.workspaceId);
  await installApplication(page, runtime, "model-conformance", SNAPSHOT_PLUGIN, ACTION);
  const first = await catalogEntry(page, helpers, projectKey);
  let frame = await openApplication(page, SNAPSHOT_PLUGIN, ACTION);
  const unconfigured = await frameCall(frame, "model.read");
  // The product install entry lands on its enabled generation; only a positive
  // integer revision is assumed, never a literal one.
  recorder.check("fresh API 3.x installation has no model grant and a registered application surface",
    Boolean(first) && first.pluginId === SNAPSHOT_PLUGIN && typeof first.installationId === "string"
      && Number.isInteger(first.revision) && first.revision >= 1 && first.status === "enabled"
      && typeof first.packageHash === "string" && typeof applicationAction(first)?.surfaceToken === "string"
      && unconfigured.result?.status === "unconfigured", { first, unconfigured });
  await page.getByTestId("plugin-app-return").click();

  // The revision only bumps the package version: current/rollback share one
  // model declaration, so the binding below stays bound to the current revision.
  const plan = await inspectUpgrade(page, recorder, runtime, helpers,
    "offline upgrade inspection targets the fresh installation with the same-declaration revision",
    { installationId: first.installationId, revision: first.revision, projectKey, packageHash: null,
      previousPackageHash: first.packageHash, version: REVISION_VERSION });
  const upgraded = await commitInspectedApplicationUpgrade(page, plan, helpers);
  const retained = await retainedPackages(workspaceRoot);
  // The committed generation comes from the authority read after the upgrade terminal.
  const current = { installationId: upgraded.installationId, revision: upgraded.revision, packageHash: upgraded.packageHash, version: upgraded.version };
  recorder.check("approved upgrade keeps the installation identity with current and rollback revisions locally retained",
    sameInstallation(upgraded, current) && current.installationId === first.installationId
      && current.revision === plan.targetRevision + 1 && current.packageHash === plan.packageHash
      && current.packageHash !== first.packageHash && retained.packages.length === 2, { first, upgraded, retained });

  frame = await openApplication(page, SNAPSHOT_PLUGIN, ACTION);
  const afterUpgrade = await frameCall(frame, "model.read");
  recorder.check("the upgraded revision starts without a model grant from the previous revision",
    afterUpgrade.result?.status === "unconfigured", { afterUpgrade });
  await frameCall(frame, "storage.set", SNAPSHOT_SETTING);
  const stored = await frameCall(frame, "storage.get", { key: SNAPSHOT_SETTING.key });
  recorder.check("private setting is stored in the source workspace", stored.result === SNAPSHOT_SETTING.value, { stored });
  await frame.locator("#create").click();
  await nativeModel(runtime, "click", "plugin-model-confirm", "create");
  const model = await completedModel(frame);
  recorder.check("native confirmation completes the model at the current revision",
    model.status === "completed" && model.completed === model.total && typeof model.requestId === "string"
    && Object.keys(model.bindings).sort().join(",") === "assets,people,tickets", { model });
  await page.getByTestId("plugin-app-return").click();

  const audit = await auditEvents(page, helpers, projectKey);
  recorder.check("source audit records the completed model progress and both lifecycle revisions",
    completedProgress(audit, model.requestId).length === 1
    && isDeepStrictEqual(completedProgress(audit, model.requestId)[0].details.bindings, model.bindings)
    && Boolean(lifecycleEvent(audit, "install", first.packageHash) && lifecycleEvent(audit, "upgrade", plan.packageHash)),
  { audit });
  return {
    pluginId: SNAPSHOT_PLUGIN,
    installationId: current.installationId,
    version: current.version,
    packageHash: current.packageHash,
    rollbackPackageHash: first.packageHash,
    revision: current.revision,
    setting: { ...SNAPSHOT_SETTING },
    model: { requestId: model.requestId, bindings: model.bindings },
    projectKey,
  };
}

export async function captureImportedSnapshotWorkspace(page, recorder, runtime, helpers, { plugin, importedSession }) {
  const importedProjectKey = projectKeyOf(importedSession.workspaceId);
  const importedWorkspaceRoot = await registeredWorkspaceRoot(runtime.dataRoot, importedSession.workspaceId);
  const entry = await catalogEntry(page, helpers, importedProjectKey);
  const action = applicationAction(entry);
  const retained = await retainedPackages(importedWorkspaceRoot);
  const audit = await auditEvents(page, helpers, importedProjectKey);
  recorder.check("the imported workspace keeps the installation revision but has no local package or usable application surface",
    sameInstallation(entry, plugin) && entry.status === "enabled" && action && !Object.hasOwn(action, "surfaceToken")
    && retained.packages.length === 0, { entry, action, retained });
  recorder.check("the imported plugin audit is rebound to the new workspace and keeps the completed model progress",
    audit.length > 0 && audit.every(event => event.projectKey === importedProjectKey)
    && completedProgress(audit, plugin.model.requestId).length === 1
    && isDeepStrictEqual(completedProgress(audit, plugin.model.requestId)[0].details.bindings, plugin.model.bindings),
  { audit });
  return {
    importedWorkspaceId: importedSession.workspaceId,
    importedProjectKey,
    importedWorkspaceRoot,
    importedSessionEpoch: importedSession.sessionEpoch,
  };
}

export async function sourceRetainedSnapshotPackages(runtime, session) {
  return (await retainedPackages(await registeredWorkspaceRoot(runtime.dataRoot, session.workspaceId))).packages;
}

async function bindingsResolve(page, helpers, bindings) {
  const resolved = {};
  for (const [entity, binding] of Object.entries(bindings)) {
    const schema = (await helpers.rawBridgeRequest(page, "schema.getTable", { tableId: binding.tableId })).payload;
    const fieldIds = new Set((schema?.fields ?? []).map(field => field.identity.fieldId));
    resolved[entity] = schema?.tableId === binding.tableId
      && Object.values(binding.fields).every(fieldId => fieldIds.has(fieldId));
  }
  return resolved;
}

export async function resumeWorkspaceSnapshotPackage(page, recorder, runtime, helpers, statePath) {
  const seed = JSON.parse(await fs.readFile(statePath, "utf8"));
  const plugin = {
    installationId: seed.installationId, version: seed.version, packageHash: seed.packageHash, revision: seed.revision,
  };
  // Cold Host: the imported workspace is the last one the seed opened.
  const { switched } = await helpers.activateRestartedWorkspace(page, seed.importedWorkspaceId);
  recorder.check("cold Host reopens the imported snapshot workspace at a fresh epoch",
    switched.result?.workspaceId === seed.importedWorkspaceId && switched.result.sessionEpoch > seed.importedSessionEpoch,
  { seedEpoch: seed.importedSessionEpoch, switched: switched.result });

  const entry = await catalogEntry(page, helpers, seed.importedProjectKey);
  const action = applicationAction(entry);
  const importedRoot = await registeredWorkspaceRoot(runtime.dataRoot, seed.importedWorkspaceId);
  const retained = await retainedPackages(seed.importedWorkspaceRoot);
  recorder.check("cold catalog keeps the imported installation revision without a local package",
    sameInstallation(entry, plugin) && entry.status === "enabled" && action && !Object.hasOwn(action, "surfaceToken")
    && importedRoot === seed.importedWorkspaceRoot && retained.packages.length === 0, { entry, action, retained });
  const audit = await auditEvents(page, helpers, seed.importedProjectKey);
  const progress = completedProgress(audit, seed.model.requestId);
  recorder.check("cold audit lists the imported model progress with its original bindings under the new workspace",
    audit.length > 0 && audit.every(event => event.projectKey === seed.importedProjectKey)
    && progress.length === 1 && progress[0].details.installationId === plugin.installationId
    && progress[0].details.installationRevision === plugin.revision
    && isDeepStrictEqual(progress[0].details.bindings, seed.model.bindings), { audit });
  const resolved = await bindingsResolve(page, helpers, seed.model.bindings);
  recorder.check("every imported model binding still resolves to the same imported table and field identities",
    orderedBindings(resolved).length === orderedBindings(seed.model.bindings).length
    && Object.values(resolved).every(Boolean), { resolved });

  await page.getByTestId("nav-plugins").click();
  await pluginRow(page).waitFor({ timeout: 60000 });
  await page.getByRole("button", { name: "刷新目录", exact: true }).click();
  await page.getByTestId(ENTRY).waitFor({ state: "hidden", timeout: 30000 });
  await pluginRow(page).click();
  await page.getByTestId("plugin-upgrade").waitFor({ state: "visible", timeout: 30000 });
  await page.getByTestId("plugin-install-package").waitFor({ state: "visible", timeout: 30000 });
  await page.locator('button[data-testid="plugin-toggle"].enabled:not([disabled])').waitFor({ timeout: 30000 });
  recorder.check("missing local package withholds the application entry while plugin management stays reachable",
    await page.getByTestId(ENTRY).count() === 0, {});
  await page.screenshot({ path: path.join(runtime.evidenceDir, "15-imported-plugin-catalog.png"), fullPage: true });

  // Restore through the real upgrade entry with the same package: the imported
  // installation advances one revision and the archive is retained locally again.
  const plan = await inspectUpgrade(page, recorder, runtime, helpers,
    "offline upgrade inspection binds the imported installation and revision",
    { ...plugin, projectKey: seed.importedProjectKey });
  const restored = await commitInspectedApplicationUpgrade(page, plan, helpers);
  const retainedAfter = await retainedPackages(seed.importedWorkspaceRoot);
  recorder.check("approved same-package upgrade restores the local archive as the next revision of the same installation",
    sameInstallation(restored, { ...plugin, revision: restored.revision }) && restored.installationId === plugin.installationId
      && restored.revision === plan.targetRevision + 1 && restored.packageHash === plan.packageHash
      && retainedAfter.packages.length === 1, { restored, retainedAfter });
  await page.getByTestId(ENTRY).waitFor({ state: "visible", timeout: 30000 });
  let frame = await openApplication(page, SNAPSHOT_PLUGIN, ACTION);
  const stored = await frameCall(frame, "storage.get", { key: seed.setting.key });
  const staleStatus = await frameCall(frame, "model.status", { requestId: seed.model.requestId });
  recorder.check("restored workspace keeps the private setting and attributes the completed model to the retired imported revision",
    stored.result === seed.setting.value && staleStatus.error?.code === "plugin_plan_stale",
  { stored, staleStatus });
  await page.getByTestId("plugin-app-return").click();

  // Source workspace: untouched by the import and the restore.
  const sourceReturn = await helpers.switchWorkspaceByName(page, "E2E Product Workspace", switched.result.sessionEpoch);
  const sourceSession = sourceReturn.payload.session;
  recorder.check("cold Host switches back to the source workspace at a fresh epoch",
    sourceSession?.workspaceId === seed.workspaceId && sourceSession.sessionEpoch > switched.result.sessionEpoch,
  { previousEpoch: switched.result.sessionEpoch, sourceSession });
  const source = await catalogEntry(page, helpers, seed.projectKey);
  const sourceRetained = await retainedPackages(await registeredWorkspaceRoot(runtime.dataRoot, seed.workspaceId));
  const sourceAudit = await auditEvents(page, helpers, seed.projectKey);
  recorder.check("source workspace keeps its installation, both local archives and audit",
    sameInstallation(source, plugin) && source.status === "enabled" && typeof applicationAction(source)?.surfaceToken === "string"
    && isDeepStrictEqual(sourceRetained.packages, seed.sourceRetainedPackages)
    && completedProgress(sourceAudit, seed.model.requestId).length === 1
    && isDeepStrictEqual(completedProgress(sourceAudit, seed.model.requestId)[0].details.bindings, seed.model.bindings)
    && Boolean(lifecycleEvent(sourceAudit, "install", seed.rollbackPackageHash) && lifecycleEvent(sourceAudit, "upgrade", plugin.packageHash))
    && sourceAudit.every(event => event.projectKey === seed.projectKey), { source, sourceRetained, sourceAudit });
  frame = await openApplication(page, SNAPSHOT_PLUGIN, ACTION);
  const { result: reopened } = await frameCall(frame, "model.read");
  const sourceStored = await frameCall(frame, "storage.get", { key: seed.setting.key });
  recorder.check("source application still reads its completed model and private setting",
    reopened.status === "completed" && isDeepStrictEqual(reopened.bindings, seed.model.bindings)
    && sourceStored.result === seed.setting.value, { reopened, sourceStored });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "15-source-workspace-preserved.png"), fullPage: true });
  await page.getByTestId("plugin-app-return").click();

  await fs.writeFile(path.join(runtime.evidenceDir, "15-snapshot-package-reopened.json"), JSON.stringify({
    imported: {
      workspaceId: seed.importedWorkspaceId, sessionEpoch: switched.result.sessionEpoch,
      entry, progress, retained, restored, retainedAfter, stored, staleStatus,
    },
    source: {
      workspaceId: seed.workspaceId, sessionEpoch: sourceSession.sessionEpoch,
      entry: source, retained: sourceRetained, reopened, stored: sourceStored,
    },
  }, null, 2));
  return {
    importedWorkspaceId: seed.importedWorkspaceId,
    importedProjectKey: seed.importedProjectKey,
    importedSessionEpoch: switched.result.sessionEpoch,
    workspaceId: seed.workspaceId,
    sessionEpoch: sourceSession.sessionEpoch,
    projectKey: seed.projectKey,
  };
}
