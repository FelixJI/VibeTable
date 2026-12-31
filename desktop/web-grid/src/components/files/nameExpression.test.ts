import { describe, expect, it } from "vitest";
import { evaluateNames } from "./nameExpression";

const sources = [
  { stem: "  草稿-草稿  ", folder: "东岸" },
  { stem: "A📜", folder: "" },
];

describe("file name expressions", () => {
  it("chains transformations on individual strings and numbers the original list", () => {
    expect(evaluateNames(
      '  index.padStart(3, "0") + "-" + folder + stem.trim().replaceAll("草稿", "合同").toLowerCase()  ',
      sources,
    )).toEqual({ ok: true, names: ["001-东岸合同-合同", "002-a📜"] });
    expect(evaluateNames('"a+\\u4e2d".toUpperCase() + stem', sources))
      .toEqual({ ok: true, names: ["A+中  草稿-草稿  ", "A+中A📜"] });
    const full = Array.from({ length: 500 }, () => sources[1]!);
    const result = evaluateNames('index.padStart(3, "0")', full);
    expect(result.ok && result.names.at(-1)).toBe("500");
  });

  it.each([
    "", "stem + ", "stem.", "stem()", "stem[0]", "stem.toString()", "stem.trim(2)",
    "name", "folder.length", "index + 1", "stem; stem", 'stem + "open', '"\\q"', '"\\ud800"',
    'stem.padStart(02, "x")', 'stem.padStart(2, folder)', 'stem.replaceAll(/a/, "x")',
    'stem.replaceAll("", "x")', 'stem.replaceAll("a", "$&")', `stem.replaceAll("a", "$'")`,
  ])("rejects unsupported syntax without producing partial output: %s", expression => {
    expect(evaluateNames(expression, sources)).toEqual({ ok: false, error: "syntax", position: expect.any(Number) });
  });

  it("uses the file name scope and rejects the text-only variable", () => {
    expect(evaluateNames("value", sources)).toEqual({ ok: false, error: "syntax", position: 1 });
    expect(evaluateNames('"value" + folder', sources)).toEqual({
      ok: true,
      names: ["value东岸", "value"],
    });
  });

  it("reports the start of an unsupported method and rejects a split emoji in padding", () => {
    expect(evaluateNames("  stem.nope()", sources)).toEqual({ ok: false, error: "syntax", position: 8 });
    expect(evaluateNames('index.padStart(2, "📜")', sources)).toMatchObject({ ok: false, error: "syntax" });
  });

  it("rejects excessive work before transforming the rest of a batch", () => {
    const large = [{ stem: "a", folder: "" }, { stem: "a".repeat(240), folder: "" }];
    for (const expression of [
      " ".repeat(509) + "stem", 'index.padStart(900000000, "0")',
      'stem.replaceAll("a", "12345")', 'stem.padStart(1024, "a") + "-"',
      'stem.replaceAll("a", "aa").replaceAll("a", "aa").replaceAll("a", "aa")',
    ]) {
      expect(evaluateNames(expression, large)).toEqual({ ok: false, error: "limit", position: expect.any(Number) });
    }
  });
});
