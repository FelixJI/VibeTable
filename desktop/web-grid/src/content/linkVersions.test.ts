import { describe, expect, it } from "vitest";
import { supportsLinkContent } from "./linkVersions";

describe("record link revision MIME compatibility", () => {
  it.each([
    [".PDF", " Application/PDF ; version=1.7", true],
    [".pdf", "text/plain", false],
    [".pdf", "application/octet-stream", false],
    [".csv", "text/csv", true],
    [".md", "text/markdown", true],
    [".json", "application/json", true],
    [".md", "text/plain; charset=utf-8", false],
    [".json", "text/plain", false],
    [".csv", "TEXT/PLAIN", false],
    [".txt", "text/plain", true],
    [".txt", "text/csv", false],
    [".jpg", "image/jpeg", true],
    [".jpeg", "image/png", false],
    [".png", "text/plain", false],
    [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", true],
    [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", true],
    [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", true],
    [".zip", "application/octet-stream", false],
  ] as const)("checks %s against %s", (extension, mimeType, allowed) => {
    const document = { extension, relativePath: `docs/proof${extension}` };
    expect(supportsLinkContent(document, { mimeType })).toBe(allowed);
  });
});
