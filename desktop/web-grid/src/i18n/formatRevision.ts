import type { FileRevisionV2 } from "@/contracts/workspaceV2";
import { t } from "@/i18n";

export function formatRevisionTime(value: string, format: Intl.DateTimeFormat): string | null {
  const time = Date.parse(value);
  return Number.isFinite(time) ? format.format(time) : null;
}

type RevisionIdentity = Pick<FileRevisionV2, "revisionOrdinal" | "formalVersion" | "localSequence">;

export function revisionNumber(revision: RevisionIdentity): string {
  if (revision.formalVersion != null) return `V${revision.formalVersion}`;
  return revision.revisionOrdinal ? `r${revision.revisionOrdinal}` : `p${revision.localSequence}`;
}

export function revisionLabel(revision: RevisionIdentity & Pick<FileRevisionV2, "kind">): string {
  const version = revisionNumber(revision);
  if (!revision.revisionOrdinal) return `${version} · ${t("workspaceV2.fileTree.provisional")}`;
  if (revision.kind === "restore") return `${version} · ${t("workspaceV2.fileTree.restored")}`;
  if (revision.kind === "autosave") return `${version} · ${t("workspaceV2.fileTree.autosave")}`;
  return version;
}
