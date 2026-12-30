import { describe, expect, it } from "vitest";
import { folderLevel } from "./folderLevel";

const folders = [
  "HT-002",
  "HT-002/初稿",
  "HT-002/签章",
  "HT-002/签章/第一版",
  "HT-0020",
  "HT-0020/签章",
];

describe("folderLevel", () => {
  it.each(["/", ""])("lists the top-level folders for %j without a parent", current => {
    expect(folderLevel(folders, current)).toEqual({
      parent: null,
      children: [
        { name: "HT-002", path: "HT-002" },
        { name: "HT-0020", path: "HT-0020" },
      ],
    });
  });

  it("keeps direct children in order and separates similar branch names", () => {
    expect(folderLevel(folders, "HT-002")).toEqual({
      parent: "",
      children: [
        { name: "初稿", path: "HT-002/初稿" },
        { name: "签章", path: "HT-002/签章" },
      ],
    });
    expect(folderLevel(folders, "HT-002/签章")).toEqual({
      parent: "HT-002",
      children: [{ name: "第一版", path: "HT-002/签章/第一版" }],
    });
    expect(folderLevel(folders, "HT-0020/签章")).toEqual({
      parent: "HT-0020",
      children: [],
    });
  });

  it("resolves mixed case using the listed paths and preserves leading spaces", () => {
    const mixed = ["HT-002", "ht-002/ Draft", "Ht-002/ dRAFT/First"];
    expect(folderLevel(mixed, "ht-002")).toEqual({
      parent: "",
      children: [{ name: " Draft", path: "ht-002/ Draft" }],
    });
    expect(folderLevel(mixed, "HT-002/ Draft")).toEqual({
      parent: "HT-002",
      children: [{ name: "First", path: "Ht-002/ dRAFT/First" }],
    });
  });

  it("prefers an exact parent spelling when both spellings are listed", () => {
    const mixed = ["K", "K/Alpha", "k", "k/Beta"];
    expect(folderLevel(mixed, "k")).toEqual({
      parent: "",
      children: [{ name: "Beta", path: "k/Beta" }],
    });
    expect(folderLevel(mixed, "k/Beta")).toEqual({ parent: "k", children: [] });
  });
});
