import { describe, expect, it } from "vitest";
import { evaluateText } from "./textExpression";

describe("text expressions", () => {
  it("keeps input order and uses one-based indices as strings", () => {
    expect(evaluateText(
      'index.padStart(2, "0") + ": " + value.trim().toUpperCase().replaceAll("DRAFT", "final").toLowerCase()',
      [" draft:DRAFT ", "", "草稿\n二"],
    )).toEqual({ ok: true, values: ["01: final:final", "02: ", "03: 草稿\n二"] });
    expect(evaluateText("index + index", ["first", "second"])).toEqual({
      ok: true,
      values: ["11", "22"],
    });
  });

  it("preserves spaces, line breaks, and literal string content by default", () => {
    const values = ["  a\r\nb\n  ", 'value + "\\n"', ""];
    expect(evaluateText("value", values)).toEqual({ ok: true, values });
    expect(evaluateText('"stem\\n" + value + "\\u4e2d"', ["A📜"])).toEqual({
      ok: true,
      values: ["stem\nA📜中"],
    });
  });

  it.each([
    ["  stem", 3],
    ["value + folder", 9],
    ["constructor", 1],
    ["__proto__", 1],
    ["value.nope()", 7],
    ["value[0]", 6],
    ["value + 3", 9],
    ['value.replaceAll("a", "$&")', 23],
  ])("reports the one-based position of unsupported syntax in %s", (expression, position) => {
    expect(evaluateText(expression, ["a"])).toEqual({ ok: false, error: "syntax", position });
  });

  it("validates expressions for empty input", () => {
    expect(evaluateText("value", [])).toEqual({ ok: true, values: [] });
    expect(evaluateText("value +", [])).toEqual({ ok: false, error: "syntax", position: 8 });
  });

  it("enforces the expression and intermediate text limits for a whole batch", () => {
    const values = ["ok", "x".repeat(1024)];
    expect(evaluateText(" ".repeat(507) + "value", values)).toEqual({ ok: true, values });
    expect(evaluateText(" ".repeat(508) + "value", values))
      .toEqual({ ok: false, error: "limit", position: 513 });
    expect(evaluateText("value.trim()", ["ok", " ".repeat(1025)]))
      .toEqual({ ok: false, error: "limit", position: 1 });
    expect(evaluateText('value.replaceAll("x", "xx")', values))
      .toEqual({ ok: false, error: "limit", position: 7 });
    expect(evaluateText('value + "!"', values))
      .toEqual({ ok: false, error: "limit", position: 11 });
    expect(evaluateText('index.padStart(1025, "0")', values))
      .toEqual({ ok: false, error: "limit", position: 16 });
  });

  it("rejects padding that splits a surrogate pair", () => {
    expect(evaluateText('value.padStart(2, "📜")', ["x"]))
      .toEqual({ ok: false, error: "syntax", position: 7 });
  });
});
