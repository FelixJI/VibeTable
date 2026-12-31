import type {
  ContentProfile,
  ContentProfileSnapshot,
  MaterialGroup,
  MaterialGroupByDocumentRequest,
  MaterialGroupByDocumentResult,
  MaterialGroupDeleteResult,
  MaterialGroupSnapshot,
  MaterialMember,
  RecordDocumentLink,
  RecordDocumentLinkByDocumentRequest,
  RecordDocumentLinkByDocumentResult,
  RecordDocumentLinkListResult,
  RecordDocumentReference,
  RecordDocumentLinkRepairRequest,
  RecordDocumentLinkSnapshot,
} from "@/contracts/generated/workbench";
import type { DocumentBridgeEntry, DocumentListLoadedPayload, FileRevisionV2, MutationReceipt, RecordPin } from "@/contracts";
import type { DocumentEntry } from "@/contracts/documentListPage";
import type { ApplyDocumentMatchesRequest, DocumentMatchRequest } from "@/contracts/documentMatches";
import type { FileDocumentQuery } from "@/contracts/workspaceV2Bridge";
import { requestWorkspaceV2UiAction } from "@/services/workspaceV2UiPort";
import { t } from "@/i18n";
import { useHostBridge } from "@/services/bridgeContext";
import { mutationRejectionMessage } from "@/services/notificationPolicy";
import { hasFollowMimeMismatch, hasRevisionGrant, supportsLinkContent } from "./linkVersions";

const workspaceUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type RecordPinAction = "open" | "export" | "compare";

export class ContentModelClientError extends Error {
  constructor(readonly code: string, message: string, readonly path?: string) {
    super(message);
    this.name = "ContentModelClientError";
  }
}

export class FollowMimeMismatchError extends Error {
  constructor(readonly document: DocumentBridgeEntry) {
    super(t("recordLinks.followMimeMismatch"));
  }
}

export function useContentModelService() {
  const bridge = useHostBridge();

  function listDocuments(query: FileDocumentQuery): Promise<DocumentListLoadedPayload> {
    // A panel query must not replace the workspace file list or its selection.
    return checked(bridge.request("document.listRequested", {
      scope: { kind: "global" }, authority: "workspace", query,
    }) as Promise<DocumentListLoadedPayload>);
  }

  function listLinksByDocument(request: RecordDocumentLinkByDocumentRequest): Promise<RecordDocumentLinkByDocumentResult> {
    return checked(bridge.request("recordDocumentLink.listByDocument", request));
  }

  function listLinks(tableId: string, recordId: string): Promise<RecordDocumentLinkListResult> {
    return checked(bridge.request("recordDocumentLink.list", { tableId, recordId }));
  }

  async function authorizeDocument(documentId: string, isCurrent: () => boolean): Promise<DocumentBridgeEntry | null> {
    // A new global query revokes earlier handles, including those in other batches.
    const page = await listDocuments({
      logic: "and", filters: [{ field: "documentId", operator: "eq", value: documentId }],
      sort: [{ field: "documentId", direction: "asc" }], limit: 1, cursor: null,
    });
    if (!isCurrent()) return null;
    const document = page?.entries?.[0];
    if (!document || !Array.isArray(page.entries) || page.entries.length !== 1 || page.nextCursor !== null ||
        document.documentId !== documentId || typeof document.entryHandle !== "string" || !document.entryHandle.trim() ||
        document.status !== "active") {
      throw new Error(t("recordLinks.documentUnavailable"));
    }
    return document;
  }

  function requireFixedRevision(pin: RecordPin): void {
    const { documentId, revisionId } = pin;
    if (!workspaceUuid.test(documentId) || !workspaceUuid.test(revisionId) ||
        pin.versions.pinned?.revisionId !== revisionId || !pin.versions.effective ||
        !workspaceUuid.test(pin.versions.effective.revisionId) || revisionId === pin.versions.effective.revisionId) {
      throw new Error(t("recordLinks.revisionUnavailable"));
    }
  }

  function requireReadable(document: DocumentEntry | DocumentBridgeEntry): void {
    if (!hasRevisionGrant(document)) throw new Error(t("recordLinks.noRevisionGrant"));
    if (!supportsLinkContent(document)) throw new Error(t("recordLinks.unsupported"));
  }

  async function authorizeLink(link: RecordDocumentLink | MaterialMember, isCurrent: () => boolean) {
    const { documentId } = link;
    if (!workspaceUuid.test(documentId)) throw new Error(t("recordLinks.documentUnavailable"));
    // Material pins never use the record link's optional follow-current mode.
    if ("purpose" in link && !workspaceUuid.test(link.revisionId)) throw new Error(t("recordLinks.revisionUnavailable"));
    const document = await authorizeDocument(documentId, isCurrent);
    if (!document || !isCurrent()) return null;
    requireReadable(document);
    const revisionId = link.revisionId ?? document.effectiveRevisionId;
    if (typeof revisionId !== "string" || !workspaceUuid.test(revisionId)) throw new Error(t("recordLinks.revisionUnavailable"));
    if (hasFollowMimeMismatch(document, link.revisionId)) throw new FollowMimeMismatchError(document);
    return { document, revisionId };
  }

  async function openVersion(entryHandle: string, documentId: string, revisionId: string, follow: boolean): Promise<void> {
    const result = await checked(bridge.request("document.openRequested", {
      entryHandle, mode: follow ? "effective" : "revision", documentId, revisionId,
    }));
    if (!result || typeof result !== "object" || !("action" in result) || result.action !== "open" ||
        !("entryHandle" in result) || result.entryHandle !== entryHandle) {
      throw new Error(t("recordLinks.openUnconfirmed"));
    }
  }

  return {
    async loadProfile(tableId: string): Promise<ContentProfileSnapshot | null> {
      const result = await bridge.request("contentProfile.load", { tableId }) as ContentProfileSnapshot;
      if (isError(result, "content_profile.not_found")) return null;
      return unwrap(result);
    },
    commitProfile(
      profile: ContentProfile,
      expectedRevision: string | null,
    ): Promise<ContentProfileSnapshot> {
      return checked(bridge.request("contentProfile.commit", {
        profile,
        expectedRevision,
        idempotencyKey: crypto.randomUUID(),
      }) as Promise<ContentProfileSnapshot>);
    },
    async deleteProfile(tableId: string, expectedRevision: string): Promise<void> {
      await checked(bridge.request("contentProfile.delete", {
        tableId,
        expectedRevision,
        idempotencyKey: crypto.randomUUID(),
      }));
    },
    commitRecord(input: {
      readonly tableId: string;
      readonly schemaRevision: string;
      readonly recordId: string;
      readonly values: Readonly<Record<string, unknown>>;
      readonly expectedDigest: string | null;
    }): Promise<MutationReceipt> {
      return checked(bridge.request("mutation.apply", {
        contractVersion: "2.0",
        requestId: crypto.randomUUID(),
        idempotencyKey: crypto.randomUUID(),
        tableId: input.tableId,
        schemaRevision: input.schemaRevision,
        operations: [{
          kind: "update",
          recordId: input.recordId,
          values: input.values,
        }],
        actor: { type: "user", id: "local", displayName: null },
        expectedRevision: null,
        expectedDigest: input.expectedDigest,
      }) as Promise<MutationReceipt>);
    },
    listLinks,
    listLinksByDocument,
    listMaterialGroups(request: MaterialGroupByDocumentRequest): Promise<MaterialGroupByDocumentResult> {
      return checked(bridge.request("materialGroup.listByDocument", request));
    },
    async commitMaterialGroup(group: MaterialGroup, expectedRevision: string | null): Promise<MaterialGroupSnapshot> {
      const result = await checked(bridge.request("materialGroup.commit", {
        group, expectedRevision, idempotencyKey: crypto.randomUUID(),
      }));
      if (result?.group?.groupId !== group.groupId || !result.revision) throw new Error(t("materials.unconfirmed"));
      return result;
    },
    async deleteMaterialGroup(groupId: string, expectedRevision: string): Promise<MaterialGroupDeleteResult> {
      const result = await checked(bridge.request("materialGroup.delete", {
        groupId, expectedRevision, idempotencyKey: crypto.randomUUID(),
      }));
      if (result?.groupId !== groupId) throw new Error(t("materials.unconfirmed"));
      return result;
    },
    listDocuments,
    async resolveDocuments(documentIds: readonly string[], isCurrent: () => boolean) {
      // Resolve only exact UUIDs, independently of the currently visible folder and page.
      const ids = [...new Set(documentIds)];
      const resolved = new Map<string, DocumentBridgeEntry>();
      for (let offset = 0; offset < ids.length && isCurrent(); offset += 10) {
        const batch = ids.slice(offset, offset + 10);
        const page = await listDocuments({
          logic: "or",
          filters: batch.map(value => ({ field: "documentId", operator: "eq", value })),
          sort: [{ field: "documentId", direction: "asc" }],
          limit: batch.length,
          cursor: null,
        });
        for (const item of page.entries) if (batch.includes(item.documentId)) resolved.set(item.documentId, item);
      }
      return resolved;
    },
    async listRevisions(document: DocumentBridgeEntry | DocumentEntry): Promise<readonly FileRevisionV2[]> {
      const { documentId, effectiveRevisionId } = document;
      // Use the session-bound port (capabilities, wire and parsed tree), not a raw bridge request.
      const tree = await requestWorkspaceV2UiAction({ method: "fileHistory.readTree", params: { documentId } });
      if (tree.documentId !== documentId || !effectiveRevisionId || tree.effectiveRevisionId !== effectiveRevisionId ||
          tree.revisions.some(item => item.documentId !== documentId) ||
          !tree.revisions.some(item => item.revisionId === effectiveRevisionId)) {
        throw new Error(t("recordLinks.historyStale"));
      }
      return tree.revisions;
    },
    // The file browser already holds a grant. Running another global file
    // search here would revoke the handles of the list the reader is using.
    async openReference(
      expected: RecordDocumentReference, entry: DocumentEntry, offset: number,
      versionScope: NonNullable<RecordDocumentLinkByDocumentRequest["versionScope"]>,
      isCurrent: () => boolean,
      onRecheck: (page: RecordDocumentLinkByDocumentResult | null) => void,
    ): Promise<void> {
      const { link } = expected;
      const { documentId, entryHandle } = entry;
      if (expected.recordAvailable !== true || !link.linkId?.trim() || !workspaceUuid.test(documentId) ||
          link.documentId !== documentId || !entryHandle?.trim()) {
        throw new Error(t("recordLinks.documentUnavailable"));
      }
      if (!hasRevisionGrant(entry)) throw new Error(t("recordLinks.noRevisionGrant"));
      if (!supportsLinkContent(entry)) throw new Error(t("recordLinks.unsupported"));
      if (hasFollowMimeMismatch(entry, link.revisionId)) throw new Error(t("recordLinks.followMimeMismatch"));
      const revisionId = link.revisionId ?? entry.effectiveRevisionId;
      if (!revisionId || !workspaceUuid.test(revisionId)) throw new Error(t("recordLinks.revisionUnavailable"));

      // Recheck just this position. A different link at the same offset
      // can point to the same file with a different purpose or version.
      const page = await listLinksByDocument({ documentId, offset, limit: 1, versionScope });
      if (!isCurrent()) return;
      const item = page?.items?.[0];
      const fresh = item?.link;
      if (!Array.isArray(page?.items) || page.items.length !== 1 || item?.recordAvailable !== true ||
          !expected.revision || item.revision !== expected.revision || !fresh ||
          fresh.linkId !== link.linkId || fresh.documentId !== documentId ||
          fresh.tableId !== link.tableId || fresh.recordId !== link.recordId ||
          fresh.role !== link.role || (fresh.revisionId ?? null) !== (link.revisionId ?? null)) {
        onRecheck(null);
        throw new Error(t("recordLinks.referenceChanged"));
      }
      // The chosen use may still be exact even if other uses changed.
      onRecheck(page);
      await openVersion(entryHandle, documentId, revisionId, link.revisionId == null);
    },
    async prepareRecordPins(
      pins: readonly RecordPin[], visible: readonly DocumentEntry[] | null, topologyRevision: number,
      isCurrent: () => boolean, onReplace: () => void,
    ) {
      for (const pin of pins) requireFixedRevision(pin);
      const ids = [...new Set(pins.map(pin => pin.documentId))];
      let entries: readonly (DocumentEntry | DocumentBridgeEntry)[] = visible ?? [];
      if (!ids.every(id => entries.some(entry => entry.documentId === id))) {
        // Every new query revokes the previous handles. Obtain the whole
        // selection in one request, including documents already in view.
        onReplace();
        const page = await listDocuments({
          logic: "and", filters: [{ field: "documentId", operator: "in", value: ids }],
          sort: [{ field: "documentId", direction: "asc" }], limit: ids.length, cursor: null,
        });
        if (!isCurrent()) return null;
        if (!Array.isArray(page?.entries) || page.entries.length !== ids.length ||
            page.nextCursor !== null || page.topologyRevision !== topologyRevision) return null;
        entries = page.entries;
      }
      const byId = new Map(entries.map(entry => [entry.documentId, entry]));
      return pins.map(pin => {
        const entry = byId.get(pin.documentId);
        if (!entry?.entryHandle?.trim() || entry.relativePath !== pin.versions.relativePath ||
            entry.effectiveRevisionId !== pin.versions.effective?.revisionId) {
          throw new Error(t("recordLinks.documentUnavailable"));
        }
        requireReadable(entry);
        return { entryHandle: entry.entryHandle, pin };
      });
    },
    async prepareRecordPin(
      pin: RecordPin, action: RecordPinAction, visible: DocumentEntry | undefined, isCurrent: () => boolean,
      recheck: (entry: DocumentEntry | DocumentBridgeEntry) => Promise<boolean>,
    ) {
      requireFixedRevision(pin);
      const { documentId, revisionId } = pin;
      const document = visible ?? await authorizeDocument(documentId, isCurrent);
      if (!document || !isCurrent()) return null;
      if (document.documentId !== documentId || !document.entryHandle?.trim()) {
        throw new Error(t("recordLinks.documentUnavailable"));
      }
      if (action === "compare") {
        if (!hasRevisionGrant(document)) throw new Error(t("recordLinks.noRevisionGrant"));
      } else {
        requireReadable(document);
      }
      // Recheck the table position after a possible new grant. A pin must
      // never follow the effective revision, even if the reference changed.
      if (!await recheck(document) || !isCurrent()) return null;
      return {
        entryHandle: document.entryHandle,
        open: () => openVersion(document.entryHandle, documentId, revisionId, false),
      };
    },
    async openLink(link: RecordDocumentLink | MaterialMember, isCurrent: () => boolean): Promise<DocumentBridgeEntry | null> {
      const current = await authorizeLink(link, isCurrent);
      if (!current || !isCurrent()) return null;
      await openVersion(current.document.entryHandle, link.documentId, current.revisionId, link.revisionId == null);
      return current.document;
    },
    async preparePinnedExport(expected: RecordDocumentLinkSnapshot, isCurrent: () => boolean) {
      const { link } = expected;
      if (!link.revisionId || !workspaceUuid.test(link.revisionId)) throw new Error(t("recordLinks.exportUnavailable"));
      const page = await listLinks(link.tableId, link.recordId);
      if (!isCurrent()) return null;
      const entry = page.items.find(item => item.link.linkId === link.linkId);
      if (!entry || !entry.revision || entry.revision !== expected.revision || entry.link.role !== link.role ||
          entry.link.tableId !== link.tableId || entry.link.recordId !== link.recordId ||
          entry.link.documentId !== link.documentId || entry.link.revisionId !== link.revisionId) {
        return null;
      }
      return authorizeLink(link, isCurrent);
    },
    previewMatches(request: DocumentMatchRequest) {
      return checked(bridge.request("recordDocumentLink.previewMatches", request));
    },
    applyMatches(request: Omit<ApplyDocumentMatchesRequest, "idempotencyKey">) {
      return checked(bridge.request("recordDocumentLink.applyMatches", {
        ...request, idempotencyKey: crypto.randomUUID(),
      }));
    },
    commitLink(
      link: RecordDocumentLink,
      expectedRevision: string | null = null,
    ): Promise<RecordDocumentLinkSnapshot> {
      return checked(bridge.request("recordDocumentLink.commit", {
        link,
        expectedRevision,
        idempotencyKey: crypto.randomUUID(),
      }) as Promise<RecordDocumentLinkSnapshot>);
    },
    repairLink(request: Omit<RecordDocumentLinkRepairRequest, "idempotencyKey">): Promise<RecordDocumentLinkSnapshot> {
      return checked(bridge.request("recordDocumentLink.repair", {
        ...request,
        idempotencyKey: crypto.randomUUID(),
      }) as Promise<RecordDocumentLinkSnapshot>);
    },
    async deleteLink(linkId: string, expectedRevision: string): Promise<void> {
      await checked(bridge.request("recordDocumentLink.delete", {
        linkId,
        expectedRevision,
        idempotencyKey: crypto.randomUUID(),
      }));
    },
  };
}

async function checked<T>(request: Promise<T>): Promise<T> {
  return unwrap(await request);
}

function unwrap<T>(value: T): T {
  const error = productError(value);
  if (error) throw error;
  return value;
}

function isError(value: unknown, code: string): boolean {
  return productError(value)?.code === code;
}

function productError(value: unknown): ContentModelClientError | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const envelope = value as { error?: unknown };
  if (!envelope.error || typeof envelope.error !== "object" || Array.isArray(envelope.error)) {
    return null;
  }
  const error = envelope.error as { code?: unknown; message?: unknown; path?: unknown };
  if (typeof error.code !== "string" || typeof error.message !== "string") return null;
  const message = error.code === "mutation.field_protected"
    ? mutationRejectionMessage({ kind: "not_writable", code: error.code, message: error.message })
    : error.message;
  return new ContentModelClientError(error.code, message, typeof error.path === "string" ? error.path : undefined);
}
