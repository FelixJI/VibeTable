import type { FileRevisionV2 } from "@/contracts/workspaceV2";
import { t } from "@/i18n";

export function formatRevisionTime(value: string, format: Intl.DateTimeFormat): string | null {
  const time = Date.parse(value);
  return Number.isFinite(time) ? format.format(time) : null;
}

export function revisionNumber(revision: FileRevisionV2): string {
  if (revision.formalVersion != null) return `V${revision.formalVersion}`;
  return revision.revisionOrdinal ? `r${revision.revisionOrdinal}` : `p${revision.localSequence}`;
}

export function revisionLabel(revision: FileRevisionV2): string {
  const version = revisionNumber(revision);
  if (!revision.revisionOrdinal) return `${version} · ${t("workspaceV2.fileTree.provisional")}`;
  if (revision.kind === "restore") return `${version} · ${t("workspaceV2.fileTree.restored")}`;
  if (revision.kind === "autosave") return `${version} · ${t("workspaceV2.fileTree.autosave")}`;
  return version;
}
