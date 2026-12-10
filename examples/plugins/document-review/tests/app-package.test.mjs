import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const plugin = fileURLToPath(new URL("../", import.meta.url));

test("构建输出可以通过生产打包器安装为独立应用", async () => {
  const artifacts = join(root, "build", "qa");
  await mkdir(artifacts, { recursive: true });
  const directory = await mkdtemp(join(artifacts, "document-review-package-"));
  const out = join(directory, "document-review.vtplugin");
  const cli = (...args) => JSON.parse(execFileSync("uv", [
    "run", "--frozen", "--no-sync", "python", "scripts/vibetable_plugin.py", ...args, "--json",
  ], { cwd: root, encoding: "utf-8" }));
  assert.equal(cli("pack", plugin, "--output", out).ok, true);
  const inspected = cli("validate", out);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.pluginId, "com.vibetable.document-review");

  const manifest = JSON.parse(await readFile(join(plugin, "manifest.json"), "utf-8"));
  const [action] = manifest.actions;
  assert.equal(action.actionId, "open-app");
  assert.equal(action.presentation, "application");
  const html = await readFile(join(plugin, action.entry), "utf-8");
  assert.match(html, /src="\.\.\/dist\/app\.js"/);
  for (const attribute of ["pair-json", "run", "cancel", "save", "reopen", "status"]) {
    assert.ok(html.includes('data-testid="review-' + attribute + '"'), attribute);
  }
});
