import type { RecordDocumentLinkByDocumentRequest } from "@/contracts/generated/workbench";
import type { FileDocumentFilter, FileDocumentQuery } from "@/contracts/workspaceV2Bridge";
import type { RecordFileSource } from "./recordFileSource";
import type { InspectorTab } from "@/stores/documentWorkspaceStore";

export type ReferenceVersionScope = Exclude<RecordDocumentLinkByDocumentRequest["versionScope"], "all" | null | undefined>;

export interface ReferenceDetail {
  readonly tableId: string;
  readonly fieldId: string;
}

// A return trip must acquire new file grants and reread links for the same workspace.
export type ReferencePageAnchor = {
  readonly workspaceScope: string;
  readonly documentId: string;
  readonly offset: number;
  readonly versionScope?: ReferenceVersionScope;
  readonly detail?: ReferenceDetail;
} & ({
  readonly linkId: string;
  readonly tableId: string;
  readonly recordId: string;
  // Existing links return to the original page. A new link has no known page.
  readonly locateCreated?: boolean;
} | { readonly linkId: null });

export interface SourceDocument {
  readonly documentId: string;
  readonly revisionId: string | null;
}

// This is a one-trip view snapshot, never a file grant or a copy of the listed records.
export interface FileListSettings {
  readonly recordSource?: RecordFileSource;
  readonly folder: string;
  readonly query: string;
  readonly filters: readonly FileDocumentFilter[];
  readonly referenceState?: NonNullable<FileDocumentQuery["referenceState"]>;
  readonly logic: "and" | "or";
  readonly filtersOpen: boolean;
  readonly compact: boolean;
}

export interface RecordResultsOrigin extends FileListSettings {
  readonly recordVersion: string;
  readonly recordSource: RecordFileSource;
}

export interface FileReferenceOrigin extends FileListSettings {
  readonly page: ReferencePageAnchor;
  readonly tab: InspectorTab;
  readonly location: { readonly revisionId: string | null; readonly material: boolean } | null;
}
