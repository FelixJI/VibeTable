import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const compiled = await build({
  absWorkingDir: fileURLToPath(new URL("../", import.meta.url)),
  entryPoints: ["src/app-report.ts"],
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
});
const { describeRun } =
  await import("data:text/javascript;base64," + Buffer.from(compiled.outputFiles[0].text).toString("base64"));

test("来源格式事实区分已确认的样式和宿主未检查的字段", () => {
  const before = {
    text: "样本", role: "changed", bold: true, italic: false, underline: null, strike: false,
    fontSizePt: 11.5, fontFamily: "Calibri", foreground: "123456", background: null, styleName: "Body",
  };
  assert.deepEqual(Object.fromEntries(describeRun(before)), {
    粗体: "有", 斜体: "无", 下划线: "未知", 删除线: "无",
    字号: "11.5 pt", 字体: "Calibri", 前景色: "123456", 背景色: "未知", 样式: "Body",
  });
  const after = { ...before, bold: false, fontSizePt: null };
  const updated = Object.fromEntries(describeRun(after));
  assert.equal(updated.粗体, "无");
  assert.equal(updated.字号, "未知");
});
