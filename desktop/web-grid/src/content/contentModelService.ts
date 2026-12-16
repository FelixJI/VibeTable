import type {
  ContentProfile,
  ContentProfileSnapshot,
  RecordDocumentLink,
  RecordDocumentLinkByDocumentRequest,
  RecordDocumentLinkByDocumentResult,
  RecordDocumentLinkListResult,
  RecordDocumentLinkRepairRequest,
  RecordDocumentLinkSnapshot,
} from "@/contracts/generated/workbench";
import type { DocumentBridgeEntry, DocumentListLoadedPayload, FileRevisionV2, MutationReceipt } from "@/contracts";
import type { FileDocumentQuery } from "@/contracts/workspaceV2Bridge";
import { requestWorkspaceV2UiAction } from "@/services/workspaceV2UiPort";
import { t } from "@/i18n";
import { useHostBridge } from "@/services/bridgeContext";
import { mutationRejectionMessage } from "@/services/notificationPolicy";

export class ContentModelClientError extends Error {
  constructor(readonly code: string, message: string, readonly path?: string) {
    super(message);
    this.name = "ContentModelClientError";
  }
}

export function useContentModelService() {
  const bridge = useHostBridge();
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
    listLinks(tableId: string, recordId: string): Promise<RecordDocumentLinkListResult> {
      return checked(bridge.request("recordDocumentLink.list", {
        tableId, recordId,
      }) as Promise<RecordDocumentLinkListResult>);
    },
    listLinksByDocument(request: RecordDocumentLinkByDocumentRequest): Promise<RecordDocumentLinkByDocumentResult> {
      return checked(bridge.request("recordDocumentLink.listByDocument", request));
    },
    listDocuments(query: FileDocumentQuery): Promise<DocumentListLoadedPayload> {
      // A panel query must not replace the workspace file list or its selection.
      return checked(bridge.request("document.listRequested", {
        scope: { kind: "global" }, authority: "workspace", query,
      }) as Promise<DocumentListLoadedPayload>);
    },
    async listRevisions(document: DocumentBridgeEntry): Promise<readonly FileRevisionV2[]> {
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
    async openLink(link: RecordDocumentLink, document: DocumentBridgeEntry): Promise<void> {
      const { documentId, revisionId } = link;
      const { entryHandle } = document;
      if (documentId !== document.documentId || !entryHandle || !document.capabilities.includes("open") ||
          document.status !== "active" || !["available", "remote"].includes(document.availability)) {
        throw new Error(t("recordLinks.documentUnavailable"));
      }
      const result = await checked(bridge.request("document.openRequested", revisionId == null
        ? { entryHandle }
        : { entryHandle, mode: "revision", documentId, revisionId }));
      if (!result || typeof result !== "object" || !("action" in result) || result.action !== "open" ||
          !("entryHandle" in result) || result.entryHandle !== entryHandle) {
        throw new Error(t("recordLinks.openUnconfirmed"));
      }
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
