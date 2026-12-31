import { basenameOf, moveNameKey, parentFolderOf } from "./fileNames";

export function folderLevel(paths: readonly string[], current: string): {
  parent: string | null;
  children: { name: string; path: string }[];
} {
  const exactPaths = new Set(paths);
  const pathsByKey = new Map<string, string>();
  for (const path of paths) {
    const key = moveNameKey(path);
    if (!pathsByKey.has(key)) pathsByKey.set(key, path);
  }

  function listedPath(path: string): string | null {
    if (path === "" || exactPaths.has(path)) return path;
    return pathsByKey.get(moveNameKey(path)) ?? null;
  }

  const selected = current === "/" ? "" : listedPath(current) ?? current;
  const parent = selected === "" ? null : listedPath(parentFolderOf(selected));
  const children = [];
  for (const path of paths) {
    if (listedPath(parentFolderOf(path)) === selected) {
      children.push({ name: basenameOf(path), path });
    }
  }
  return { parent, children };
}
