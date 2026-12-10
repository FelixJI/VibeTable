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
const { readPair, endpoint, readSettings, settingsFor, projectIdentity } =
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

test("服务设置保留同源路径、密钥引用和固定插件用户", () => {
  const address = endpoint("https://dify.example.com/", "/workflow/v1/");
  assert.deepEqual(address, { origin: "https://dify.example.com", apiPath: "/workflow/v1" });
  for (const unsafe of ["//other.test/v1", "/a/../v1", "/v1?key=value", "/v1#tag", "/%2fother", "/v1\\other"]) {
    assert.throws(() => endpoint(address.origin, unsafe), /API 路径/);
  }
  assert.throws(() => endpoint("https://key@dify.example.com", "/v1"), /服务地址/);
  assert.throws(() => endpoint("https://dify.example.com/v1", "/v1"), /服务地址/);
  const settings = settingsFor(address, "streaming", "service", "secret-ref");
  const loaded = readSettings({ ...settings, key: "secret-value", user: "arbitrary-user" });
  assert.deepEqual(loaded, settings);
  assert.equal(settings.user, "vibetable-document-review");
  assert.equal(readSettings({ ...settings, secretRef: null }), null);
});

test("报告工作区使用宿主正式身份", () => {
  const key = "local:" + pair.documentId.replaceAll("-", "");
  assert.equal(projectIdentity(key), key);
  assert.throws(() => projectIdentity("local:workspace"), /正式本地工作区/);
});
