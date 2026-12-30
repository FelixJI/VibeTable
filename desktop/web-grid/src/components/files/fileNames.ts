// 与 sidecar 的 validWindowsPathComponent 对齐：控制字符、<>:"|?*、路径
// 分隔符，以及取首个点之前、去尾空格、不区分大小写后的保留设备名。
const INVALID_CHARACTERS = /[\u0000-\u001f<>:"|?*]|[/\\]/u;
const RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/u;

export function validWindowsName(name: string): boolean {
  if (!name || /[. ]$/.test(name) || INVALID_CHARACTERS.test(name)) return false;
  const separator = name.indexOf(".");
  const device = (separator < 0 ? name : name.slice(0, separator)).replace(/ +$/, "").toUpperCase();
  return !RESERVED_DEVICE.test(device);
}

// Predict simple uppercase collisions without expanding one character into
// several (e.g. ß into SS). The sidecar still checks every submitted name.
export function moveNameKey(name: string): string {
  return Array.from(name, character => {
    const upper = character.toUpperCase();
    return upper.length === character.length ? upper : character;
  }).join("");
}

export function suffixOf(name: string): string {
  // 与文件投影和宿主保持一致，".json" 本身也是后缀。
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot) : "";
}

/** 仅校验用户编辑的新名称。普通移动保留原文件名，不追溯限制旧名称。 */
export function renameIssue(stem: string, suffix: string, original: string): string | null {
  const name = stem + suffix;
  if (!stem.trim()) return "files.rename.empty";
  if (name === original) return "files.rename.unchanged";
  // JS 字符串的 length 按 UTF-16 代码单元计数，包含固定后缀。
  if (name.length > 255) return "files.rename.tooLong";
  if (!validWindowsName(name)) return "files.rename.invalid";
  if (suffixOf(name) !== suffix) return "files.rename.noNewExtension";
  // Unicode simple case folding matches the sidecar's EqualFold, including σ and ς.
  const literal = original.replace(/[.*+?$^{}()|[\]\\]/g, "\\$&");
  if (new RegExp("^" + literal + "$", "iu").test(name)) return "files.rename.caseOnly";
  return null;
}

export function targetPath(folder: string, name: string): string {
  return folder ? folder + "/" + name : name;
}

export function parentFolderOf(relativePath: string): string {
  const separator = Math.max(relativePath.lastIndexOf("/"), relativePath.lastIndexOf("\\"));
  return separator < 0 ? "" : relativePath.slice(0, separator);
}

export function basenameOf(relativePath: string): string {
  return relativePath.slice(Math.max(relativePath.lastIndexOf("/"), relativePath.lastIndexOf("\\")) + 1);
}
