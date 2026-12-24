import type { FileDocumentFilter } from "@/contracts/workspaceV2Bridge";
import type { InspectorTab } from "@/stores/documentWorkspaceStore";

// A return trip must acquire new file grants and reread links for the same workspace.
export interface ReferencePageAnchor {
  readonly workspaceScope: string;
  readonly documentId: string;
  readonly linkId: string;
  readonly tableId: string;
  readonly recordId: string;
  readonly offset: number;
}

// This is a one-trip view snapshot, never a file grant or a copy of the listed records.
export interface FileReferenceOrigin {
  readonly page: ReferencePageAnchor;
  readonly folder: string;
  readonly query: string;
  readonly filters: readonly FileDocumentFilter[];
  readonly logic: "and" | "or";
  readonly filtersOpen: boolean;
  readonly compact: boolean;
  readonly tab: InspectorTab;
  readonly location: { readonly revisionId: string | null; readonly material: boolean } | null;
}
