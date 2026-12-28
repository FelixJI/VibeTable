import { moveNameKey, targetPath, validWindowsName } from "./fileNames";

export const MAX_FOLDER_NAMES = 500;

export interface FolderLine {
  line: number;
  name: string;
  issue: "invalid" | "duplicate" | "tooLong" | null;
}

const utf8 = new TextEncoder();

export function planFolderNames(input: string, parent: string) {
  const rows: FolderLine[] = [];
  const listed = new Set<string>();
  const folded = new Set<string>();
  let blankCount = 0;
  const lines = input.split(/\r\n?|\n/);
  // A copied spreadsheet column often has one terminating newline.
  if (lines.at(-1) === "") lines.pop();
  for (const [index, value] of lines.entries()) {
    // Preserve tabs so that two copied columns can never become one name.
    let start = 0;
    let end = value.length;
    while (start < end && value[start] === " ") start++;
    while (end > start && value[end - 1] === " ") end--;
    const name = value.slice(start, end);
    if (!name) {
      blankCount++;
      continue;
    }
    if (rows.length === MAX_FOLDER_NAMES) return { rows, blankCount, tooMany: true };
    const row: FolderLine = { line: index + 1, name, issue: null };
    if (name.length > 255 || utf8.encode(targetPath(parent, name)).length > 1024) row.issue = "tooLong";
    else if (!validWindowsName(name) || !name.trim()) row.issue = "invalid";
    else {
      const key = moveNameKey(name);
      // Physical aliases can differ from the stored uppercase key (K and K).
      // Simple folding keeps İ distinct from i plus a combining dot.
      const diskKey = moveNameKey(Array.from(name, char => {
        const lower = char.toLowerCase();
        return lower.length === char.length ? lower : char;
      }).join(""));
      if (listed.has(key) || folded.has(diskKey)) row.issue = "duplicate";
      listed.add(key);
      folded.add(diskKey);
    }
    rows.push(row);
  }
  return { rows, blankCount, tooMany: false };
}
