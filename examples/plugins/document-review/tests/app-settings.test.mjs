import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const compiled = await build({
  absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
  entryPoints: ["src/app-settings.ts"],
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
});
const { readPair, endpoint, readSettings, settingsFor, projectIdentity, waitTimeoutMs } =
  await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].text).toString("base64"));

const pair = {
  documentId: "93bae16a-423e-4b13-b7a1-b6fef40d079f",
  historicalRevisionId: "11111111-1111-4111-8111-111111111111",
  effectiveRevisionId: "22222222-2222-4222-8222-222222222222",
};

test("正式版本对的粘贴和手动填写产生相同的宿主参数", () => {
  const pasted = JSON.stringify({ ...pair, documentId: pair.documentId.toUpperCase().replaceAll("-", "") }, null, 2);
  assert.deepEqual(readPair(pasted, pair), pair);
  assert.deepEqual(readPair("", pair), pair);
  assert.throws(() => readPair("{", pair), /无法解析/);
  assert.throws(() => readPair(JSON.stringify({ ...pair, path: "example.docx" }), pair), /必须包含/);
  assert.throws(() => readPair("", { ...pair, documentId: "example.docx" }), /UUID/);
  assert.throws(() => readPair("", { ...pair, historicalRevisionId: pair.effectiveRevisionId }), /不同/);
});

test("服务地址只允许同源 API 路径", () => {
  const address = endpoint("https://dify.example.com/", "/workflow/v1/");
  assert.deepEqual(address, { origin: "https://dify.example.com", apiPath: "/workflow/v1" });
  for (const unsafe of ["//other.test/v1", "/a/../v1", "/v1?key=value", "/v1#tag", "/%2fother", "/v1\\other"]) {
    assert.throws(() => endpoint(address.origin, unsafe), /API 路径/);
  }
  assert.throws(() => endpoint("https://key@dify.example.com", "/v1"), /服务地址/);
  assert.throws(() => endpoint("https://dify.example.com/v1", "/v1"), /服务地址/);
});

test("终端标识在同一配置中复用，与新安装或其他目标隔离", () => {
  const binding = { origin: "https://dify.example.com", apiPath: "/v1", mode: "streaming",
    serviceId: "service", secretRef: "secret-ref", timeoutMs: 120_000 };
  const settings = settingsFor(binding, null, true);
  assert.match(settings.user, /^vibetable-review-[a-f0-9-]{36}$/);
  assert.notEqual(settingsFor(binding, null, true).user, settings.user);
  assert.notEqual(settingsFor(binding, settings, true).user, settings.user);
  assert.notEqual(settingsFor({ ...binding, apiPath: "/other/v1" }, settings, false).user, settings.user);
  assert.notEqual(settingsFor({ ...binding, origin: "https://other.example.com" }, settings, false).user, settings.user);
  assert.notEqual(settingsFor({ ...binding, secretRef: "other-secret" }, settings, false).user, settings.user);

  const changed = settingsFor({ ...binding, mode: "blocking", timeoutMs: 2000 }, settings, false);
  assert.equal(changed.user, settings.user);
  assert.deepEqual(readSettings({ ...changed, key: "secret-value" }), { settings: changed, migratedUser: false });
  assert.equal(readSettings({ ...changed, secretRef: null }), null);
  assert.equal(readSettings({ ...changed, timeoutMs: 1500 }), null);

  const old = readSettings({ ...binding, timeoutMs: undefined, user: "vibetable-document-review" });
  assert.ok(old.migratedUser);
  assert.match(old.settings.user, /^vibetable-review-[a-f0-9-]{36}$/);
  assert.equal(old.settings.timeoutMs, 120_000);
  assert.deepEqual(readSettings(old.settings), { settings: old.settings, migratedUser: false });
});

test("每批时限以 1 到 120 的整数秒输入，保存为毫秒", () => {
  assert.equal(waitTimeoutMs(1), 1000);
  assert.equal(waitTimeoutMs(120), 120_000);
  for (const invalid of [0, 1.5, 121, NaN]) assert.throws(() => waitTimeoutMs(invalid), /1～120 秒/);
});

test("报告工作区使用宿主正式身份", () => {
  const key = "local:" + pair.documentId.replaceAll("-", "");
  assert.equal(projectIdentity(key), key);
  assert.throws(() => projectIdentity("local:workspace"), /正式本地工作区/);
});
