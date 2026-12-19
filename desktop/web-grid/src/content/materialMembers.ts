import type { DocumentBridgeEntry, FileRevisionV2 } from "@/contracts";
import type { MaterialMember } from "@/contracts/generated/workbench";
import { t } from "@/i18n";
import { revisionLabel } from "@/i18n/formatRevision";
import { effectiveLabel, hasRevisionGrant, supportsPinnedContent } from "./linkVersions";

export function materialPurposes() {
  return (["draft", "publication", "signed", "supporting"] as const).map(value => ({
    label: t(`materials.purpose.${value}`), value,
  }));
}

export function sameMember(a: MaterialMember, b: { documentId: string; revisionId: string | null }): boolean {
  return a.documentId === b.documentId && a.revisionId === b.revisionId;
}

export function memberKey(member: MaterialMember): string {
  return `${member.documentId}:${member.revisionId}`;
}

export function needsConfirmation(members: readonly MaterialMember[]): boolean {
  return members.some(item => item.representative) && members.some(item => item.purpose === "signed" && !item.representative);
}

// Only changes to the actual signed pins or representative invalidate a prior confirmation.
export function pairIdentity(members: readonly MaterialMember[]): string {
  const signed = members.filter(item => item.purpose === "signed").map(memberKey).sort();
  const representative = members.find(item => item.representative);
  return [representative ? memberKey(representative) : "", ...signed].join("|");
}

export interface MaterialFile {
  readonly document: DocumentBridgeEntry;
  readonly revisions?: ReadonlyMap<string, FileRevisionV2>;
  readonly historyError?: string;
  readonly otherLeaf?: boolean;
}

export function describeMember(member: MaterialMember, file: MaterialFile | undefined, lookupFailed: boolean) {
  const doc = file?.document;
  const active = doc?.status === "active";
  const revision = file?.revisions?.get(member.revisionId);
  const current = active && doc.effectiveRevisionId === member.revisionId;
  const updated = active && !!doc.effectiveRevisionId && (!current || !!file?.otherLeaf);
  const version = revision ? revisionLabel(revision) : current ? effectiveLabel(doc) : member.revisionId;
  const missingRevision = !!file?.revisions && !revision;
  const compatible = supportsPinnedContent(doc, revision ?? (current ? doc : undefined));
  const canLocate = active && !missingRevision && doc.capabilities.includes("history");
  const canOpen = hasRevisionGrant(doc) && compatible && !missingRevision;
  let status = t("recordLinks.active");
  if (lookupFailed) status = t("recordLinks.readFilesFailed");
  else if (!active) status = t("materials.missing");
  else if (missingRevision) status = t("recordLinks.revisionUnavailable");
  else if (!hasRevisionGrant(doc)) status = t("recordLinks.noRevisionGrant");
  else if (file?.historyError) status = `${t("recordLinks.historyFailed")} ${file.historyError}`;
  else if (!compatible) status = t("recordLinks.unsupported");
  else if (doc.availability === "missing") status = t("recordLinks.workingCopyMissing");
  return {
    member, version, status, canLocate, canOpen, unavailable: !active || missingRevision, path: doc?.relativePath ?? member.documentId,
    current, updated, effective: active ? effectiveLabel(doc) : "",
    warning: !canOpen || !!file?.historyError || doc?.availability === "missing",
  };
}
