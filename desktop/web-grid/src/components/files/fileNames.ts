// 与 sidecar 的 validWindowsPathComponent 对齐：控制字符、<>:"|?*、路径
// 分隔符，以及取首个点之前、去尾空格、不区分大小写后的保留设备名。
const INVALID_CHARACTERS = /[\u0000-\u001f<>:"|?*]|[/\\]/u;
const RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/u;

export function suffixOf(name: string): string {
  // 与文件投影和宿主保持一致，".json" 本身也是后缀。
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot) : "";
}

export function validWindowsName(name: string): boolean {
  if (!name || /[. ]$/.test(name) || INVALID_CHARACTERS.test(name)) return false;
  const separator = name.indexOf(".");
  const device = (separator < 0 ? name : name.slice(0, separator)).replace(/ +$/, "").toUpperCase();
  return !RESERVED_DEVICE.test(device);
}

export function targetPath(folder: string, name: string): string {
  return folder ? folder + "/" + name : name;
}

export function basenameOf(relativePath: string): string {
  return relativePath.slice(Math.max(relativePath.lastIndexOf("/"), relativePath.lastIndexOf("\\")) + 1);
}
