import type { RecordDocumentLinkByDocumentResult } from "@/contracts/generated/workbench";
import { t } from "@/i18n";
import type { ReferenceVersionScope } from "./documentReferenceNavigation";

// The same (table, record) can have roles in both groups. Only the authority
// sees all pages in one snapshot and can report the union of those records.
export function referenceImpact(page: RecordDocumentLinkByDocumentResult, scope?: ReferenceVersionScope) {
  const { total, recordCount, followCount, pinnedCount, followRecordCount, pinnedRecordCount } = page;
  const counts = [recordCount, followCount, pinnedCount, followRecordCount, pinnedRecordCount];
  if (!scope && counts.every(count => count == null)) return null; // Legacy unfiltered reply.
  if (recordCount == null || followCount == null || pinnedCount == null
    || followRecordCount == null || pinnedRecordCount == null
    || !counts.every(count => count != null && Number.isSafeInteger(count) && count >= 0)
    || followRecordCount > followCount || pinnedRecordCount > pinnedCount
    || (followRecordCount === 0) !== (followCount === 0) || (pinnedRecordCount === 0) !== (pinnedCount === 0)
    || recordCount < Math.max(followRecordCount, pinnedRecordCount) || recordCount > followRecordCount + pinnedRecordCount
    || total !== (scope === "follow" ? followCount : scope === "pinned" ? pinnedCount : followCount + pinnedCount)
    || (scope && page.items.some(({ link }) => (link.revisionId == null) !== (scope === "follow")))) {
    throw new Error(t("recordLinks.impactUnavailable"));
  }
  return { recordCount, followRecordCount, pinnedRecordCount, all: followCount + pinnedCount, follow: followCount, pinned: pinnedCount };
}

// A one-row recheck cannot replace the displayed page. It can disprove it,
// even when two roles still point to the same number of distinct records.
export function sameReferenceImpact(
  page: RecordDocumentLinkByDocumentResult, total: number, previous: ReturnType<typeof referenceImpact>,
): boolean {
  if (page.total !== total) return false;
  const { recordCount, followCount, pinnedCount, followRecordCount, pinnedRecordCount } = page;
  if (!previous) return [recordCount, followCount, pinnedCount, followRecordCount, pinnedRecordCount].every(count => count == null);
  return previous.follow === followCount && previous.pinned === pinnedCount
    && previous.recordCount === recordCount && previous.followRecordCount === followRecordCount
    && previous.pinnedRecordCount === pinnedRecordCount;
}
