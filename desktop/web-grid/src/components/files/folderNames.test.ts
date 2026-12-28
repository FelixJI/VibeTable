import { describe, expect, it } from "vitest";
import { planFolderNames } from "./folderNames";

describe("folder list from a spreadsheet column", () => {
  it("keeps identifiers, line numbers and a genuine blank line across line endings", () => {
    expect(planFolderNames(" 001 \r\n \n甲方 合同\rHT-003\r\n", "项目")).toEqual({
      rows: [
        { line: 1, name: "001", issue: null },
        { line: 3, name: "甲方 合同", issue: null },
        { line: 4, name: "HT-003", issue: null },
      ],
      blankCount: 1, tooMany: false,
    });
    expect(planFolderNames("", "")).toEqual({ rows: [], blankCount: 0, tooMany: false });
  });

  it("keeps the first spelling and flags aliases without merging ß with SS", () => {
    const plan = planFolderNames("HT-1\nht-1\nσ\nς\nK\nK\nß\nSS\nẞ\nİ\ni\u0307", "");
    expect(plan.rows.map(row => row.issue)).toEqual([
      null, "duplicate", null, "duplicate", null, "duplicate", null, null, "duplicate", null, null,
    ]);
  });

  it("rejects a second column and non-leaf names, including device aliases", () => {
    const input = ["\tHT", "A\tB", "HT\t", "..", "a.", "a/b", "a\\b", "CON .txt", "lpt¹", "a\u0000b"];
    const { rows } = planFolderNames(input.join("\n"), "");
    expect(rows.map(row => row.name)).toEqual(input);
    expect(rows.every(row => row.issue === "invalid")).toBe(true);
  });

  it("checks Windows component length, the stored path budget and the batch boundary", () => {
    const name = "📁".repeat(127) + "图";
    expect(planFolderNames(name + "\n" + name + "x", "").rows.map(row => row.issue)).toEqual([null, "tooLong"]);
    expect(planFolderNames("12\n123", "项".repeat(170) + "/" + "目".repeat(170)).rows.map(row => row.issue))
      .toEqual([null, "tooLong"]);
    const batch = Array.from({ length: 500 }, (_, index) => String(index)).join("\n");
    expect(planFolderNames(batch, "").tooMany).toBe(false);
    expect(planFolderNames(batch + "\n501", "").tooMany).toBe(true);
  });
});
