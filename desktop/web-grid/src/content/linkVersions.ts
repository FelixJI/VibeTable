import type { DocumentBridgeEntry, FileRevisionV2 } from "@/contracts";
import type { RecordDocumentLinkSnapshot } from "@/contracts/generated/workbench";
import type { FileRevisionTreeProjection } from "@/contracts/workspaceV2Bridge";
import { t } from "@/i18n";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";

const contentExtensions = new Set([
  ".pdf", ".docx", ".xlsx", ".pptx", ".txt", ".csv", ".png", ".jpg", ".jpeg", ".md", ".json",
]);

export function supportsLinkContent(document: DocumentBridgeEntry | DocumentEntry | undefined): boolean {
  if (!document || typeof document.extension !== "string" || typeof document.relativePath !== "string") return false;
  const extension = document.extension.toLowerCase();
  const suffix = extension.startsWith(".") ? extension : `.${extension}`;
  return contentExtensions.has(suffix) && document.relativePath.toLowerCase().endsWith(suffix);
}

export function revisionLabel(revision: FileRevisionV2): string {
  const version = revision.formalVersion != null ? `V${revision.formalVersion}`
    : revision.revisionOrdinal ? `r${revision.revisionOrdinal}` : `p${revision.localSequence}`;
  if (!revision.revisionOrdinal) return `${version} · ${t("workspaceV2.fileTree.provisional")}`;
  if (revision.kind === "restore") return `${version} · ${t("workspaceV2.fileTree.restored")}`;
  if (revision.kind === "autosave") return `${version} · ${t("workspaceV2.fileTree.autosave")}`;
  return version;
}

export function effectiveLabel(entry: DocumentBridgeEntry | DocumentEntry): string {
  const label = "currentRevision" in entry ? entry.currentRevision : entry.versionLabel;
  return label ?? entry.effectiveRevisionId ?? t("recordLinks.unknownVersion");
}

// History is optional display metadata. Never fetch a tree per link or derive the
// effective pointer from formalVersion, the newest timestamp or the last node.
export function linkVersions(
  items: readonly RecordDocumentLinkSnapshot[],
  documentFor: (id: string) => DocumentBridgeEntry | DocumentEntry | undefined,
  treeFor: (id: string) => FileRevisionTreeProjection | null | undefined,
  localTrees?: ReadonlyMap<string, FileRevisionTreeProjection>,
) {
  const revisions = new Map<string, Map<string, FileRevisionV2>>();
  const versions = new Map<string, { label: string; updated: boolean; needsHistory: boolean }>();
  for (const { link } of items) {
    const { documentId, revisionId } = link;
    const entry = documentFor(documentId);
    const current = entry?.status === "active" ? entry : null;
    const effective = current?.effectiveRevisionId;
    const updated = revisionId != null && !!effective && revisionId !== effective;
    let label = t("recordLinks.follow");
    let needsHistory = false;
    if (revisionId != null) {
      if (!revisions.has(documentId)) {
        // Acceptance preserves the UUID. A provisional row from either cache must
        // never replace an admitted revision or the fresh effective version label.
        const index = new Map<string, FileRevisionV2>();
        for (const tree of [treeFor(documentId), localTrees?.get(documentId)]) {
          if (tree?.documentId !== documentId) continue;
          for (const item of tree.revisions) {
            if (item.documentId !== documentId || index.get(item.revisionId)?.revisionOrdinal) continue;
            index.set(item.revisionId, item);
          }
        }
        revisions.set(documentId, index);
      }
      const revision = revisions.get(documentId)?.get(revisionId);
      needsHistory = updated && !revision?.revisionOrdinal;
      let version = revision ? revisionLabel(revision) : revisionId;
      if (current && effective === revisionId && !revision?.revisionOrdinal) {
        const fresh = effectiveLabel(current);
        if (!revision || fresh !== `p${revision.localSequence}`) version = fresh;
      }
      label = `${t("recordLinks.pin")} · ${version}`;
      if (effective === revisionId) label += ` · ${t("workspaceV2.fileTree.effective")}`;
    }
    if (current && (revisionId == null || updated)) {
      label += updated ? ` · ${t("recordLinks.updated", { version: effectiveLabel(current) })}` : ` · ${effectiveLabel(current)}`;
    }
    versions.set(link.linkId, { label, updated, needsHistory });
  }
  return versions;
}
