import type { RecordDocumentScope } from "./index";
import type { RecordDocumentLink } from "./generated/workbench";
import type { FileRevisionV2 } from "./workspaceV2";

export interface DocumentMatchRequest {
  readonly recordScope: RecordDocumentScope;
  readonly fieldId: string;
  readonly recordVersion: string;
}

type DocumentMatchFile = Pick<FileRevisionV2,
  "documentId" | "revisionId" | "revisionOrdinal" | "formalVersion" | "localSequence"> & {
  readonly relativePath: string;
  readonly pinnable: boolean;
};

export interface DocumentMatchItem {
  readonly recordId: string;
  readonly key: string;
  readonly state: "ready" | "linked" | "blank" | "duplicateKey" | "missing" | "unavailable" | "multipleFiles";
  readonly document?: DocumentMatchFile | null;
  readonly fileCount?: number | null;
  readonly examplePaths?: readonly string[] | null;
}

export interface DocumentMatchPreview {
  readonly tableId: string;
  readonly fieldId: string;
  readonly recordVersion: string;
  readonly fileVersion: string;
  readonly activeDocuments: number;
  readonly items: readonly DocumentMatchItem[];
}

export interface ApplyDocumentMatchesRequest {
  readonly preview: DocumentMatchRequest;
  readonly fileVersion: string;
  readonly role: RecordDocumentLink["role"];
  readonly versionMode: "follow" | "pinned";
  readonly items: readonly { readonly recordId: string; readonly documentId: string; readonly revisionId: string }[];
  readonly idempotencyKey: string;
}

export interface DocumentMatchReceipt {
  readonly status: "applied" | "replayed";
  readonly applied: number;
  readonly changeSetId: string;
  readonly emittedEvents: readonly string[];
}
