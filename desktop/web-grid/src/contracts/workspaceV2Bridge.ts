import {
  parseFileDocumentV2,
  parseFileRevisionV2,
  parseGlobalWireScope,
  parseRetentionPolicyV2,
  parseWorkspaceEventV2,
  parseWorkspaceRegistryEntryV2,
  parseWorkspaceSessionV2,
  parseWorkspaceWireScope,
  type FileDocumentV2,
  type FileRevisionV2,
  type RetentionPolicyV2,
  type WireScopeV2,
  type WorkspaceEncryptionMode,
  type WorkspaceEventV2,
  type WorkspaceRegistryEntryV2,
  type WorkspaceSessionV2,
  type WorkspaceStorageMode,
} from "@/contracts/workspaceV2";
import type {
  HistoryChangeSet,
  HistoryPage,
  HistoryRecordChange,
  RelationFieldChange,
  RestorePreview,
  RestoreResult,
} from "@/contracts";
import type {
  FileDocumentQuery,
  FileDocumentSummary,
} from "@/contracts/fileDocumentQuery";
import type {
  SearchHit,
  SearchRequest,
  SearchResolveRequest,
  SearchResolveResult,
  SearchStatus,
} from "@/contracts/generated/workbench";
import {
  WORKSPACE_V2_PUBLIC_METHOD_SCOPES,
  type WorkspaceV2RpcMethod,
} from "@/contracts/generated/workspaceV2RpcCapabilities";
export {
  WORKSPACE_V2_PUBLIC_METHOD_SCOPES,
  type WorkspaceV2RpcMethod,
  type WorkspaceV2RpcScope,
} from "@/contracts/generated/workspaceV2RpcCapabilities";
export type {
  FileDocumentFilter,
  FileDocumentFilterField,
  FileDocumentQuery,
  FileDocumentSortField,
  FileDocumentSummary,
} from "@/contracts/fileDocumentQuery";

export const WORKSPACE_V2_RPC_METHODS = Object.freeze(
  Object.keys(WORKSPACE_V2_PUBLIC_METHOD_SCOPES) as WorkspaceV2RpcMethod[],
);

export interface FileMoveEntry {
  readonly documentId: string;
  readonly expectedRevisionId: string;
  readonly expectedPath: string;
}

export interface FileOrganizeEntry extends FileMoveEntry {
  readonly targetName?: string;
}

export interface WorkspaceV2RpcParams {
  readonly "workspace.list": Readonly<Record<string, never>>;
  readonly "workspace.create": {
    readonly displayName: string;
    readonly encryptionMode: WorkspaceEncryptionMode;
  } & (
    | {
      readonly locationPolicy: "managedDefault";
      readonly selectedRootGrant: null;
      readonly storageMode: "direct";
      readonly userMarkedSync: false;
    }
    | {
      readonly locationPolicy: "other";
      readonly selectedRootGrant: string;
      readonly storageMode: WorkspaceStorageMode;
      readonly userMarkedSync: boolean;
    }
  );
  readonly "workspace.register": { readonly selectedRootGrant: string };
  readonly "workspace.open": {
    readonly workspaceId: string;
    readonly openMode: "readOnly" | "writable";
  };
  readonly "workspace.switch": {
    readonly targetWorkspaceId: string;
    readonly openMode: "readOnly" | "writable";
  };
  readonly "workspace.close": { readonly reason: "user" | "shutdown" };
  readonly "workspace.remove": { readonly workspaceId: string };
  readonly "workspace.planDelete": { readonly workspaceId: string };
  readonly "workspace.applyDelete": {
    readonly planId: string;
    readonly confirmation: string;
  };
  readonly "workspace.storage.preview": {
    readonly workspaceId: string;
    readonly action: "relocate" | "convertTopology" | "releaseActivityCache";
    readonly targetMode: WorkspaceStorageMode | null;
    readonly selectedRootGrant: string | null;
  };
  readonly "workspace.storage.apply": {
    readonly planId: string;
    readonly confirmation: string;
  };
  readonly "snapshot.request": {
    readonly trigger: "manual";
    readonly urgency: "foreground";
  };
  readonly "snapshot.list": { readonly cursor: string | null; readonly limit: number };
  readonly "snapshot.inspect": { readonly snapshotId: string };
  readonly "snapshot.update": {
    readonly snapshotId: string;
    readonly action: "pin" | "unpin";
    readonly expectedCatalogRevision: number;
  };
  readonly "snapshot.previewRestore": {
    readonly snapshotId: string;
    readonly targetMode: "currentWorkspace" | "newWorkspace";
  };
  readonly "snapshot.applyRestore": { readonly planId: string; readonly confirmed: true };
  readonly "snapshot.openAsNewWorkspace": { readonly snapshotId: string };
  readonly "snapshot.previewExtract": {
    readonly snapshotId: string;
    readonly documentId: string;
  };
  readonly "snapshot.applyExtract": {
    readonly planId: string;
    readonly pathGrant: string;
  };
  readonly "snapshot.export": {
    readonly snapshotId: string;
    readonly pathGrant: string;
    readonly encryption: "none" | "age";
    readonly recipients: readonly string[];
    readonly credential: string | null;
  };
  readonly "snapshot.inspectPackage": {
    readonly pathGrant: string;
    readonly credential: string | null;
  };
  readonly "snapshot.import": {
    readonly planId: string;
    readonly credential: string | null;
    readonly targetMode: "newWorkspace" | "currentWorkspace";
    readonly targetWorkspaceId: string | null;
  };
  readonly "history.query": {
    readonly collection: string;
    readonly scope: "table" | "row" | "cell" | "archived";
    readonly itemId: string | null;
    readonly field: string | null;
    readonly search: string;
    readonly dateFrom: string | null;
    readonly dateTo: string | null;
    readonly actorId: string | null;
    readonly actions: readonly string[];
    readonly recordId: string | null;
    readonly limit: number;
    readonly offset: number;
  };
  readonly "history.previewRestore": {
    readonly collection: string;
    readonly itemId: string;
    readonly targetRevision: string;
    readonly scope: "row" | "cell" | "archived";
    readonly field: string | null;
  };
  readonly "history.applyRestore": {
    readonly collection: string;
    readonly itemId: string;
    readonly token: string;
  };
  readonly "repository.verify": Readonly<Record<string, never>>;
  readonly "repository.previewKeyRotation": Readonly<Record<string, never>>;
  readonly "repository.applyKeyRotation": {
    readonly planId: string;
    readonly confirmed: true;
    readonly targetMode: "protected" | "convenient";
  };
  readonly "fileHistory.import": {
    readonly pathGrant: string;
    readonly relativePath: string;
    readonly mimeType: string;
  };
  readonly "fileHistory.queryDocuments": FileDocumentQuery;
  readonly "fileHistory.listPendingChanges": Readonly<Record<string, never>>;
  readonly "fileHistory.applyPendingChange": {
    readonly changeId: string;
    readonly action: "new" | "move" | "copy" | "delete" | "dismiss";
    readonly documentId: string | null;
    readonly expectedEffectiveRevisionId: string | null;
  };
  readonly "fileHistory.folders": Readonly<Record<string, never>>;
  readonly "fileHistory.previewFolders": { readonly folder: string; readonly names: readonly string[] };
  readonly "fileHistory.createFolders": { readonly previewId: string; readonly folder: string; readonly names: readonly string[] };
  readonly "fileHistory.organize": { readonly folder: string; readonly entries: readonly FileOrganizeEntry[] };
  readonly "fileHistory.previewMoves": { readonly folder: string; readonly entries: readonly FileOrganizeEntry[] };
  readonly "fileHistory.rename": { readonly renameTo: string; readonly entry: FileMoveEntry };
  readonly "fileHistory.unlink": {
    readonly documentId: string;
    readonly expectedEffectiveRevisionId: string;
  };
  readonly "fileHistory.relink": {
    readonly documentId: string;
    readonly expectedEffectiveRevisionId: string;
    readonly pathGrant: string;
  };
  readonly "fileHistory.pathChanges": { readonly documentId: string; readonly keyword: string; readonly cursor: string };
  readonly "fileHistory.readTree": { readonly documentId: string };
  readonly "fileHistory.restore": {
    readonly documentId: string;
    readonly expectedEffectiveRevisionId: string;
    readonly historicalRevisionId: string;
  };
  readonly "fileHistory.upgrade": {
    readonly documentId: string;
    readonly revisionId: string;
    readonly pathGrant: string;
  };
  readonly "fileHistory.activateLeaf": {
    readonly documentId: string;
    readonly expectedEffectiveRevisionId: string;
    readonly targetLeafRevisionId: string;
  };
  readonly "workspaceSearch.query": SearchRequest;
  readonly "workspaceSearch.resolveHit": SearchResolveRequest;
  readonly "workspaceSearch.status": Readonly<Record<string, never>>;
  readonly "workspaceSearch.rebuild": Readonly<Record<string, never>>;
  readonly "workspaceSearch.cancel": Readonly<Record<string, never>>;
  readonly "retention.get": Readonly<Record<string, never>>;
  readonly "retention.status": Readonly<Record<string, never>>;
  readonly "retention.update": {
    readonly expectedRevision: number;
    readonly snapshotDays: number;
    readonly snapshotCount: number;
    readonly snapshotBuckets: RetentionPolicyV2["snapshotBuckets"];
    readonly fileRevisionDays: number;
    readonly fileRevisionCount: number;
    readonly fileRevisionBuckets: readonly ("hourly" | "daily" | "weekly" | "monthly")[];
    readonly repositoryLimitBytes: number | null;
  };
  readonly "retention.plan": Readonly<Record<string, never>>;
  readonly "retention.apply": { readonly planId: string };
  readonly "replica.status": Readonly<Record<string, never>>;
  readonly "replica.forceTakeover": { readonly mode: "provisional" };
  readonly "conflict.list": { readonly cursor: string | null; readonly limit: number };
  readonly "conflict.inspect": { readonly conflictId: string };
  readonly "conflict.preview": {
    readonly conflictId: string;
    readonly choices: readonly {
      readonly itemId: string;
      readonly kind: "file" | "table" | "settings";
      readonly side: "local" | "replica" | "both";
    }[];
  };
  readonly "conflict.apply": { readonly planId: string };
}

export type WorkspaceV2UiAction<M extends WorkspaceV2RpcMethod = WorkspaceV2RpcMethod> = {
  readonly [K in M]: {
    readonly method: K;
    readonly params: WorkspaceV2RpcParams[K];
    // Local UI projection only. Never sent to the host as an RPC parameter.
    readonly purpose?: K extends "fileHistory.queryDocuments" ? "pendingCandidates" : never;
  };
}[M];

export interface SnapshotTimelineItem {
  readonly snapshotId: string;
  readonly createdAt: string;
  readonly state:
    | "queued" | "barrier" | "captured" | "chunking" | "verifying" | "published"
    | "syncing" | "ready" | "failed" | "corrupt" | "repairing";
  readonly trigger: "automatic" | "manual" | "protection" | "import" | "restore";
  readonly integrity: "pending" | "verified" | "corrupt" | "repairing";
  readonly syncState: "localOnly" | "pending" | "syncing" | "replicated" | "failed";
  readonly pinned: boolean;
  readonly retentionReasons: readonly string[];
  readonly logicalSize: number;
  readonly physicalSize: number;
  readonly note: string | null;
  readonly catalogRevision: number;
}

export interface PendingFileChange {
  readonly changeId: string;
  readonly relativePath: string;
  readonly missing: boolean;
  readonly observedHash: string;
  readonly observedSize: number;
  readonly reason: string;
  readonly candidateDocumentIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}


export interface WorkspaceStorageProjection {
  readonly location: string;
  readonly activityRoot: string;
  readonly mode: WorkspaceStorageMode;
  readonly provider: string;
  readonly health: "healthy" | "attention" | "offline";
  readonly logicalSize: number;
  readonly physicalSize: number;
  readonly reclaimableSize: number;
  readonly encryption: WorkspaceEncryptionMode;
  readonly keyVersion: number;
  readonly pendingSync: boolean;
  readonly replicaVerified: boolean;
}

export interface WorkspaceStorageLocation {
  readonly selectedRoot: string;
  readonly activityRoot: string | null;
  readonly mode: WorkspaceStorageMode;
}

export interface WorkspaceStoragePlan {
  readonly planId: string;
  readonly workspaceId: string;
  readonly action: "relocate" | "convertTopology" | "releaseActivityCache";
  readonly source: WorkspaceStorageLocation;
  readonly target: WorkspaceStorageLocation;
  readonly bytesToCopy: number;
  readonly requiresClosedSession: true;
  readonly warnings: readonly string[];
  readonly expiresAt: string;
  readonly verificationReceiptId: string | null;
}

export interface WorkspaceConflictSummary {
  readonly conflictId: string;
  readonly state: "pending" | "validating" | "ready" | "failed";
  readonly createdAt: string;
  readonly itemCount: number;
}

export interface WorkspaceConflictItem {
  readonly conflictId: string;
  readonly itemId: string;
  readonly path: string;
  readonly kind: "file" | "table" | "settings";
  readonly state: "pending" | "validating" | "ready" | "failed";
  readonly localSummary: string;
  readonly replicaSummary: string;
  readonly baseSummary: string;
  readonly dependencies: readonly string[];
  readonly selected: "local" | "replica" | "both" | null;
}

export interface FilePathChange {
  readonly documentId: string;
  readonly effectiveRevisionId: string;
  readonly currentPath: string;
  readonly previousPath: string;
  readonly nextPath: string;
  readonly changeKind: "change" | "snapshotRestore" | "reactivation";
  readonly changedAt: string;
}

export interface FileRevisionTreeProjection {
  readonly documentId: string;
  readonly effectiveRevisionId: string | null;
  readonly revisions: readonly FileRevisionV2[];
}

export interface RestorePlanResult {
  readonly planId: string;
  readonly protectionRequired: boolean;
  readonly changes: readonly string[];
}

export interface SnapshotExtractPlan {
  readonly planId: string;
  readonly displayName: string;
  readonly size: number;
  readonly expiresAt: string;
}

export interface RepositoryVerificationResult {
  readonly state: "verified" | "corrupt";
  readonly snapshotCount: number;
  readonly objectCount: number;
  readonly corruptSnapshotIds: readonly string[];
}

export interface RepositoryKeyRotationPlan {
  readonly planId: string;
  readonly expiresAt: string;
  readonly protectionRequired: true;
}

export interface RepositoryKeyRotationResult {
  readonly operationId: string;
  readonly state: "hostRestartRequired";
  readonly newRecoveryKeyAvailable: false;
}

export interface CleanupPlanResult {
  readonly planId: string;
  readonly reclaimableBytes: number;
  readonly blockedReasons: readonly string[];
}

export interface ConflictPlanResult {
  readonly planId: string;
  readonly diagnostics: readonly string[];
  readonly valid: boolean;
}

export interface SnapshotPackagePlan {
  readonly planId: string;
  readonly trusted: boolean;
  readonly workspaceId: string;
  readonly sourceSnapshotId: string | null;
  readonly snapshotCount: number;
  readonly encrypted: boolean;
  readonly verified: boolean;
  readonly expiresAt: string;
}

export interface SnapshotImportResult {
  readonly operationId: string;
  readonly snapshotId: string;
  readonly sourceWorkspaceId: string;
  readonly sourceSnapshotId: string;
  readonly state: "restoreRequired";
}

export interface HistoryRestoreResultV2 extends RestoreResult {
  readonly mutationRevision: number;
}

export interface WorkspaceDeletePlan {
  readonly workspaceId: string;
  readonly planId: string;
  readonly displayName: string;
  readonly requiresTypedName: boolean;
}

export type WorkspaceDeletePlanResult = Omit<WorkspaceDeletePlan, "workspaceId">;

export interface RetentionProtectionStatus {
  readonly repositoryUsageBytes: number;
  readonly repositoryLimitBytes: number | null;
  readonly automaticSnapshotsPaused: boolean;
  readonly warningCode: string | null;
  readonly integrityStatus: "unknown" | "verified" | "corrupt";
  readonly integrityFailure: string | null;
  readonly lastIncrementalCheckAt: string | null;
  readonly lastFullCheckAt: string | null;
  readonly maintenanceFailure: string | null;
  readonly maintenanceFailureStage: "integrity" | "sweep" | null;
  readonly lastMaintenanceFailureAt: string | null;
}

export interface WorkspaceV2RpcResultMap {
  readonly "workspace.list": { readonly workspaces: readonly WorkspaceRegistryEntryV2[] };
  readonly "workspace.create": WorkspaceOperationResult;
  readonly "workspace.register": WorkspaceOperationResult;
  readonly "workspace.open": WorkspaceSessionResult;
  readonly "workspace.switch": WorkspaceSessionResult;
  readonly "workspace.close": WorkspaceSessionResult;
  readonly "workspace.remove": WorkspaceOperationResult;
  readonly "workspace.planDelete": WorkspaceDeletePlanResult;
  readonly "workspace.applyDelete": WorkspaceOperationResult;
  readonly "workspace.storage.preview": WorkspaceStoragePlan;
  readonly "workspace.storage.apply": {
    readonly workspaceId: string;
    readonly status: "applied";
    readonly storage: WorkspaceStorageProjection;
  };
  readonly "snapshot.request": OperationResult & {
    readonly snapshotId: string;
    readonly mutationRevision: number;
  };
  readonly "snapshot.list": {
    readonly snapshots: readonly SnapshotTimelineItem[];
    readonly nextCursor: string | null;
  };
  readonly "snapshot.inspect": SnapshotStateResult;
  readonly "snapshot.update": SnapshotStateResult;
  readonly "snapshot.previewRestore": RestorePlanResult;
  readonly "snapshot.applyRestore": OperationResult;
  readonly "snapshot.openAsNewWorkspace": WorkspaceSessionResult;
  readonly "snapshot.previewExtract": SnapshotExtractPlan;
  readonly "snapshot.applyExtract": OperationResult;
  readonly "snapshot.export": { readonly displayName: string; readonly sha256: string };
  readonly "snapshot.inspectPackage": SnapshotPackagePlan;
  readonly "snapshot.import": SnapshotImportResult;
  readonly "history.query": HistoryPage;
  readonly "history.previewRestore": RestorePreview;
  readonly "history.applyRestore": HistoryRestoreResultV2;
  readonly "repository.verify": RepositoryVerificationResult;
  readonly "repository.previewKeyRotation": RepositoryKeyRotationPlan;
  readonly "repository.applyKeyRotation": RepositoryKeyRotationResult;
  readonly "fileHistory.import": FileDocumentV2;
  readonly "fileHistory.queryDocuments": {
    readonly documents: readonly FileDocumentSummary[];
    readonly nextCursor: string | null;
    readonly topologyRevision: number;
  };
  readonly "fileHistory.listPendingChanges": {
    readonly changes: readonly PendingFileChange[];
  };
  readonly "fileHistory.applyPendingChange": {
    readonly changeId: string;
    readonly state: "applied" | "dismissed";
    readonly document: FileDocumentV2 | null;
  };
  readonly "fileHistory.folders": { readonly folders: readonly string[] };
  readonly "fileHistory.previewFolders": {
    readonly previewId: string;
    readonly missingParent: boolean;
    readonly targets: readonly {
      readonly name: string;
      readonly state: "available" | "ready" | "listed" | "disk" | "occupied";
    }[];
  };
  readonly "fileHistory.createFolders": { readonly count: number };
  readonly "fileHistory.organize": { readonly count: number };
  readonly "fileHistory.previewMoves": {
    readonly targets: readonly { readonly documentId: string; readonly duplicate: boolean; readonly occupied: boolean }[];
  };
  readonly "fileHistory.rename": { readonly count: number };
  readonly "fileHistory.unlink": FileDocumentV2;
  readonly "fileHistory.relink": FileDocumentV2;
  readonly "fileHistory.pathChanges": {
    readonly items: readonly FilePathChange[];
    readonly nextCursor: string;
    readonly incomplete: boolean;
  };
  readonly "fileHistory.readTree": FileRevisionTreeProjection;
  readonly "fileHistory.restore": FileRevisionResult;
  readonly "fileHistory.upgrade": FileRevisionResult;
  readonly "fileHistory.activateLeaf": {
    readonly revisionId: string;
    readonly effective: true;
  };
  readonly "workspaceSearch.query": {
    readonly hits: readonly SearchHit[];
    readonly nextCursor: string | null;
    readonly generation: number;
  };
  readonly "workspaceSearch.resolveHit": SearchResolveResult;
  readonly "workspaceSearch.status": SearchStatus;
  readonly "workspaceSearch.rebuild": SearchStatus;
  readonly "workspaceSearch.cancel": SearchStatus;
  readonly "retention.get": RetentionPolicyV2;
  readonly "retention.status": RetentionProtectionStatus;
  readonly "retention.update": RetentionPolicyV2;
  readonly "retention.plan": CleanupPlanResult;
  readonly "retention.apply": {
    readonly deletedObjects: number;
    readonly reclaimedBytes: number;
  };
  readonly "replica.status": {
    readonly coordinationStrength: "strong" | "advisory";
    readonly syncState: SnapshotTimelineItem["syncState"];
    readonly pendingSync: boolean;
  };
  readonly "replica.forceTakeover": {
    readonly fenceEpoch: number;
    readonly claimId: string;
    readonly mode: "provisional";
  };
  readonly "conflict.list": {
    readonly conflicts: readonly WorkspaceConflictSummary[];
    readonly nextCursor: string | null;
  };
  readonly "conflict.inspect": {
    readonly conflictId: string;
    readonly state: WorkspaceConflictItem["state"];
    readonly items: readonly WorkspaceConflictItem[];
  };
  readonly "conflict.preview": ConflictPlanResult;
  readonly "conflict.apply": {
    readonly operationId: string;
    readonly state: "applied";
    readonly recoverySnapshotIds: readonly string[];
  };
}

interface WorkspaceOperationResult {
  readonly workspaceId: string;
  readonly status: "created" | "registered" | "removed" | "deleted";
}

interface WorkspaceSessionResult {
  readonly workspaceId: string | null;
  readonly sessionEpoch: number;
  readonly state: WorkspaceSessionV2["state"];
}

interface OperationResult {
  readonly operationId: string;
  readonly state: string;
}

interface FileRevisionResult {
  readonly revisionId: string;
  readonly revisionOrdinal: number;
  readonly localSequence: number | null;
  readonly formalVersion: number | null;
}

interface SnapshotStateResult {
  readonly snapshotId: string;
  readonly state: SnapshotTimelineItem["state"];
  readonly integrity: SnapshotTimelineItem["integrity"];
}

export type WorkspaceV2RpcResult<M extends WorkspaceV2RpcMethod> =
  WorkspaceV2RpcResultMap[M];

export type WorkspaceV2RequestPayload<
  M extends WorkspaceV2RpcMethod = WorkspaceV2RpcMethod,
> = {
  readonly [K in M]: {
    readonly method: K;
    readonly params: WorkspaceV2RpcParams[K];
    readonly wire: WireScopeV2;
  };
}[M];

export interface WorkspaceV2Failure {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export type WorkspaceV2SuccessReply<
  M extends WorkspaceV2RpcMethod = WorkspaceV2RpcMethod,
> = {
  readonly [K in M]: {
    readonly method: K;
    readonly wire: WireScopeV2;
    readonly ok: true;
    readonly result: WorkspaceV2RpcResultMap[K];
    readonly error: null;
  };
}[M];

export type WorkspaceV2FailureReply<
  M extends WorkspaceV2RpcMethod = WorkspaceV2RpcMethod,
> = {
  readonly [K in M]: {
    readonly method: K;
    readonly wire: WireScopeV2;
    readonly ok: false;
    readonly result: null;
    readonly error: WorkspaceV2Failure;
  };
}[M];

export type WorkspaceV2Reply<M extends WorkspaceV2RpcMethod = WorkspaceV2RpcMethod> =
  | WorkspaceV2SuccessReply<M>
  | WorkspaceV2FailureReply<M>;

export interface WorkspaceV2Bootstrap {
  readonly contractVersion: "2.0";
  readonly capabilities: readonly string[];
  readonly workspaces: readonly WorkspaceRegistryEntryV2[];
  readonly session: WorkspaceSessionV2;
  readonly snapshots: readonly SnapshotTimelineItem[];
  readonly storage: WorkspaceStorageProjection | null;
  readonly retention: null;
  readonly conflicts: readonly WorkspaceConflictItem[];
  readonly fileTrees: readonly FileRevisionTreeProjection[];
}

import {
  WORKSPACE_V2_HOST_MESSAGE_TYPES,
  WORKSPACE_V2_WEB_MESSAGE_TYPES,
} from "@/contracts/generated/hostBridgeCatalog";

export { WORKSPACE_V2_HOST_MESSAGE_TYPES, WORKSPACE_V2_WEB_MESSAGE_TYPES };

export type WorkspaceV2HostMessageType =
  (typeof WORKSPACE_V2_HOST_MESSAGE_TYPES)[number];
export type WorkspaceV2WebMessageType =
  (typeof WORKSPACE_V2_WEB_MESSAGE_TYPES)[number];

export interface WorkspaceV2HostPayloadMap {
  readonly "workspace.v2.bootstrap": unknown;
  readonly "workspace.v2.event": unknown;
  readonly "workspace.v2.reply": unknown;
  readonly "workspace.v2.response": unknown;
}

export interface WorkspaceV2WebPayloadMap {
  readonly "workspace.v2.request": WorkspaceV2RequestPayload;
}

type JsonObject = Record<string, unknown>;

function object(value: unknown, label: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as JsonObject;
}

function exact(source: JsonObject, keys: readonly string[], label: string): void {
  const actual = Object.keys(source);
  if (
    actual.length !== keys.length
    || actual.some((key) => !keys.includes(key))
  ) {
    throw new Error(`${label} has unknown or missing fields`);
  }
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isInteger(value) || (value as number) < minimum) {
    throw new Error(`${label} must be an integer >= ${minimum}`);
  }
  return value as number;
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`);
  }
  return value;
}

function jsonScalar(value: unknown, label: string): string | number | boolean | null {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  return finiteNumber(value, label);
}

function bool(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function nullableText(value: unknown, label: string): string | null {
  return value === null ? null : text(value, label);
}

function stringList(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((item, index) => text(item, `${label}[${index}]`));
}

function oneOf<T extends string>(
  value: unknown,
  values: readonly T[],
  label: string,
): T {
  if (typeof value !== "string" || !values.includes(value as T)) {
    throw new Error(`${label} is invalid`);
  }
  return value as T;
}

function parseWire(value: unknown): WireScopeV2 {
  const source = object(value, "workspace v2 wire");
  return source.scope === "global"
    ? parseGlobalWireScope(source)
    : parseWorkspaceWireScope(source);
}

const fileUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function parseFilePathChange(value: unknown): FilePathChange {
  const source = object(value, "file path change");
  exact(source, [
    "documentId", "effectiveRevisionId", "currentPath", "previousPath", "nextPath", "changeKind", "changedAt",
  ], "file path change");
  const documentId = text(source.documentId, "documentId");
  const effectiveRevisionId = text(source.effectiveRevisionId, "effectiveRevisionId");
  const changedAt = text(source.changedAt, "changedAt");
  if (!fileUuid.test(documentId) || !fileUuid.test(effectiveRevisionId) || !Number.isFinite(Date.parse(changedAt))) {
    throw new Error("invalid file path change");
  }
  function path(key: string): string {
    const value = text(source[key], key);
    if (value.includes(":") || value.includes("\\") || value.split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error("file_history.path_invalid");
    }
    return value;
  }
  return {
    documentId, effectiveRevisionId, changedAt,
    changeKind: oneOf(source.changeKind, ["change", "snapshotRestore", "reactivation"] as const, "path change kind"),
    currentPath: path("currentPath"), previousPath: path("previousPath"), nextPath: path("nextPath"),
  };
}

function parseFileDocumentSummary(value: unknown): FileDocumentSummary {
  const source = object(value, "file document summary");
  exact(source, [
    "contractVersion", "documentId", "relativePath", "displayName", "extension",
    "mimeType", "sizeBytes", "effectiveRevisionId", "effectiveRevisionCreatedAt",
    "formalVersion", "status",
    ...["revisionOrdinal", "localSequence"].filter(key => key in source),
  ], "file document summary");
  if (source.contractVersion !== "2.0") throw new Error("file document summary version is invalid");
  const documentId = text(source.documentId, "file documentId");
  const effectiveRevisionId = text(source.effectiveRevisionId, "effectiveRevisionId");
  if (!fileUuid.test(documentId) || !fileUuid.test(effectiveRevisionId)) {
    throw new Error("file document summary identity is invalid");
  }
  const relativePath = text(source.relativePath, "file relativePath");
  const parts = relativePath.replaceAll("\\", "/").split("/");
  if (relativePath.startsWith("/") || parts.some((part) => !part || part === "..")) {
    throw new Error("file_history.path_invalid");
  }
  const effectiveRevisionCreatedAt = text(source.effectiveRevisionCreatedAt, "effectiveRevisionCreatedAt");
  if (!Number.isFinite(Date.parse(effectiveRevisionCreatedAt))) {
    throw new Error("effectiveRevisionCreatedAt is invalid");
  }
  if (typeof source.extension !== "string" || source.extension.startsWith(".")) {
    throw new Error("file extension is invalid");
  }
  return {
    contractVersion: "2.0",
    documentId,
    relativePath,
    displayName: text(source.displayName, "file displayName"),
    extension: source.extension,
    mimeType: text(source.mimeType, "file mimeType"),
    sizeBytes: integer(source.sizeBytes, "file sizeBytes"),
    effectiveRevisionId,
    effectiveRevisionCreatedAt,
    ...("revisionOrdinal" in source ? { revisionOrdinal: integer(source.revisionOrdinal, "revisionOrdinal") } : {}),
    ...("localSequence" in source ? { localSequence: source.localSequence === null ? null : integer(source.localSequence, "localSequence", 1) } : {}),
    formalVersion: source.formalVersion === null ? null : integer(source.formalVersion, "formalVersion", 1),
    status: oneOf(source.status, ["active", "deleted"] as const, "file status"),
  };
}

function parseSnapshot(value: unknown): SnapshotTimelineItem {
  const source = object(value, "snapshot projection");
  exact(source, [
    "snapshotId", "createdAt", "state", "trigger", "integrity", "syncState",
    "pinned", "retentionReasons", "logicalSize", "physicalSize", "note",
    "catalogRevision",
  ], "snapshot projection");
  return {
    snapshotId: text(source.snapshotId, "snapshotId"),
    createdAt: text(source.createdAt, "createdAt"),
    state: oneOf(source.state, [
      "queued", "barrier", "captured", "chunking", "verifying", "published",
      "syncing", "ready", "failed", "corrupt", "repairing",
    ], "snapshot state"),
    trigger: oneOf(source.trigger, ["automatic", "manual", "protection", "import", "restore"], "snapshot trigger"),
    integrity: oneOf(source.integrity, ["pending", "verified", "corrupt", "repairing"], "snapshot integrity"),
    syncState: oneOf(source.syncState, ["localOnly", "pending", "syncing", "replicated", "failed"], "snapshot sync state"),
    pinned: bool(source.pinned, "snapshot pinned"),
    retentionReasons: stringList(source.retentionReasons, "retention reasons"),
    logicalSize: integer(source.logicalSize, "logicalSize"),
    physicalSize: integer(source.physicalSize, "physicalSize"),
    note: nullableText(source.note, "snapshot note"),
    catalogRevision: integer(source.catalogRevision, "catalogRevision", 1),
  };
}

function parseStorage(value: unknown): WorkspaceStorageProjection {
  const source = object(value, "storage projection");
  exact(source, [
    "location", "activityRoot", "mode", "provider", "health", "logicalSize",
    "physicalSize", "reclaimableSize", "encryption", "keyVersion",
    "pendingSync", "replicaVerified",
  ], "storage projection");
  return {
    location: text(source.location, "storage location"),
    activityRoot: text(source.activityRoot, "activity root"),
    mode: oneOf(source.mode, ["direct", "mirrored"], "storage mode"),
    provider: text(source.provider, "storage provider"),
    health: oneOf(source.health, ["healthy", "attention", "offline"], "storage health"),
    logicalSize: integer(source.logicalSize, "logicalSize"),
    physicalSize: integer(source.physicalSize, "physicalSize"),
    reclaimableSize: integer(source.reclaimableSize, "reclaimableSize"),
    encryption: oneOf(source.encryption, ["none", "convenient", "protected"], "encryption"),
    keyVersion: integer(source.keyVersion, "keyVersion"),
    pendingSync: bool(source.pendingSync, "pendingSync"),
    replicaVerified: bool(source.replicaVerified, "replicaVerified"),
  };
}

function parseConflict(value: unknown): WorkspaceConflictItem {
  const source = object(value, "conflict projection");
  exact(source, [
    "conflictId", "itemId", "path", "kind", "state", "localSummary", "replicaSummary",
    "baseSummary", "dependencies", "selected",
  ], "conflict projection");
  const selected: "local" | "replica" | "both" | null = source.selected === null
    ? null
    : oneOf(source.selected, ["local", "replica", "both"] as const, "conflict selection");
  return {
    conflictId: text(source.conflictId, "conflictId"),
    itemId: text(source.itemId, "itemId"),
    path: text(source.path, "conflict path"),
    kind: oneOf(source.kind, ["file", "table", "settings"], "conflict kind"),
    state: oneOf(source.state, ["pending", "validating", "ready", "failed"], "conflict state"),
    localSummary: text(source.localSummary, "local summary"),
    replicaSummary: text(source.replicaSummary, "replica summary"),
    baseSummary: text(source.baseSummary, "base summary"),
    dependencies: stringList(source.dependencies, "conflict dependencies"),
    selected,
  };
}

function parseConflictSummary(value: unknown): WorkspaceConflictSummary {
  const source = object(value, "conflict summary");
  exact(source, [
    "conflictId", "state", "createdAt", "itemCount",
  ], "conflict summary");
  return {
    conflictId: text(source.conflictId, "conflictId"),
    state: oneOf(source.state, ["pending", "validating", "ready", "failed"], "conflict state"),
    createdAt: text(source.createdAt, "createdAt"),
    itemCount: integer(source.itemCount, "itemCount", 0),
  };
}

function parseFileTree(value: unknown): FileRevisionTreeProjection {
  const source = object(value, "file revision tree");
  exact(source, ["documentId", "effectiveRevisionId", "revisions"], "file revision tree");
  if (!Array.isArray(source.revisions)) throw new Error("file revisions must be an array");
  return {
    documentId: text(source.documentId, "documentId"),
    effectiveRevisionId: nullableText(source.effectiveRevisionId, "effectiveRevisionId"),
    revisions: source.revisions.map(parseFileRevisionV2),
  };
}

function parseHistoryRelationChange(value: unknown): RelationFieldChange {
  const source = object(value, "history relation change");
  exact(source, [
    "field", "kind", "relatedCollection", "relatedItemId", "displayValue",
    "beforeItemId", "afterItemId", "beforeDisplayValue",
    "afterDisplayValue", "targetAvailable",
  ], "history relation change");
  return {
    field: text(source.field, "history relation field"),
    kind: oneOf(source.kind, ["m2o", "o2m", "m2m", "file"], "history relation kind"),
    relatedCollection: nullableText(source.relatedCollection, "relatedCollection"),
    relatedItemId: nullableText(source.relatedItemId, "relatedItemId"),
    displayValue: nullableText(source.displayValue, "displayValue"),
    beforeItemId: nullableText(source.beforeItemId, "beforeItemId"),
    afterItemId: nullableText(source.afterItemId, "afterItemId"),
    beforeDisplayValue: nullableText(source.beforeDisplayValue, "beforeDisplayValue"),
    afterDisplayValue: nullableText(source.afterDisplayValue, "afterDisplayValue"),
    targetAvailable: bool(source.targetAvailable, "targetAvailable"),
  };
}

function parseHistoryScalarChange(value: unknown): {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
} {
  const source = object(value, "history scalar change");
  exact(source, ["field", "before", "after"], "history scalar change");
  return {
    field: text(source.field, "history scalar field"),
    before: source.before,
    after: source.after,
  };
}

function parseHistoryRecordChange(value: unknown): HistoryRecordChange {
  const source = object(value, "history record change");
  exact(source, [
    "revisionId", "itemId", "recordLabel", "action",
    "scalarChanges", "relationChanges",
  ], "history record change");
  if (!Array.isArray(source.scalarChanges)
      || !Array.isArray(source.relationChanges)) {
    throw new Error("history record change collections are invalid");
  }
  return {
    revisionId: text(source.revisionId, "history revisionId"),
    itemId: text(source.itemId, "history record itemId"),
    recordLabel: nullableText(source.recordLabel, "history record label"),
    action: text(source.action, "history record action"),
    scalarChanges: source.scalarChanges.map(parseHistoryScalarChange),
    relationChanges: source.relationChanges.map(parseHistoryRelationChange),
  };
}

function parseHistoryChangeSet(value: unknown): HistoryChangeSet {
  const source = object(value, "history change set");
  exact(source, [
    "rootRevisionId", "changeSetId", "activityId", "action", "timestamp",
    "actor", "scalarChanges", "relationChanges", "itemId", "recordLabel",
    "revisionIds", "affectedRecords", "recordChanges",
  ], "history change set");
  if (!Array.isArray(source.scalarChanges)
      || !Array.isArray(source.relationChanges)
      || !Array.isArray(source.recordChanges)) {
    throw new Error("history change set collections are invalid");
  }
  const actor = object(source.actor, "history actor");
  exact(actor, ["userId", "displayName"], "history actor");
  return {
    rootRevisionId: text(source.rootRevisionId, "history rootRevisionId"),
    changeSetId: text(source.changeSetId, "history changeSetId"),
    activityId: nullableText(source.activityId, "history activityId"),
    action: text(source.action, "history action"),
    timestamp: text(source.timestamp, "history timestamp"),
    actor: {
      userId: nullableText(actor.userId, "history actor userId"),
      displayName: nullableText(actor.displayName, "history actor displayName"),
    },
    scalarChanges: source.scalarChanges.map(parseHistoryScalarChange),
    relationChanges: source.relationChanges.map(parseHistoryRelationChange),
    itemId: nullableText(source.itemId, "history itemId"),
    recordLabel: nullableText(source.recordLabel, "history record label"),
    revisionIds: stringList(source.revisionIds, "history revisionIds"),
    affectedRecords: integer(
      source.affectedRecords,
      "history affectedRecords",
    ),
    recordChanges: source.recordChanges.map(parseHistoryRecordChange),
  };
}

function parseHistoryPage(value: unknown): HistoryPage {
  const source = object(value, "history page");
  exact(source, [
    "collection", "itemId", "changeSets", "total", "capabilityHash",
    "schemaRevision", "scope", "field", "hasMore",
    "archivedDefaultRevisionIds",
  ], "history page");
  if (!Array.isArray(source.changeSets)) {
    throw new Error("history changeSets must be an array");
  }
  const archived = object(
    source.archivedDefaultRevisionIds,
    "archived default revision ids",
  );
  return {
    collection: text(source.collection, "history collection"),
    itemId: nullableText(source.itemId, "history page itemId"),
    changeSets: source.changeSets.map(parseHistoryChangeSet),
    total: integer(source.total, "history total"),
    capabilityHash: text(source.capabilityHash, "history capabilityHash"),
    schemaRevision: text(source.schemaRevision, "history schemaRevision"),
    scope: oneOf(
      source.scope,
      ["table", "row", "cell", "archived"] as const,
      "history scope",
    ),
    field: nullableText(source.field, "history page field"),
    hasMore: bool(source.hasMore, "history hasMore"),
    archivedDefaultRevisionIds: Object.fromEntries(
      Object.entries(archived).map(([itemId, revisionId]) => [
        text(itemId, "archived itemId"),
        text(revisionId, "archived revisionId"),
      ]),
    ),
  };
}

function parseHistoryRestorePreview(value: unknown): RestorePreview {
  const source = object(value, "history restore preview");
  exact(source, [
    "collection", "itemId", "targetRevision", "currentHash",
    "schemaRevision", "scalarChanges", "relationChanges", "diagnostics",
    "token", "expiresAt", "scope", "field", "canApply",
    "restorableFields",
  ], "history restore preview");
  if (!Array.isArray(source.scalarChanges)
      || !Array.isArray(source.relationChanges)
      || !Array.isArray(source.diagnostics)) {
    throw new Error("history restore preview collections are invalid");
  }
  return {
    collection: text(source.collection, "history collection"),
    itemId: text(source.itemId, "history itemId"),
    targetRevision: text(source.targetRevision, "targetRevision"),
    currentHash: text(source.currentHash, "currentHash"),
    schemaRevision: text(source.schemaRevision, "schemaRevision"),
    scalarChanges: source.scalarChanges.map(parseHistoryScalarChange),
    relationChanges: source.relationChanges.map(parseHistoryRelationChange),
    diagnostics: source.diagnostics.map((value) => {
      const diagnostic = object(value, "history restore diagnostic");
      exact(diagnostic, [
        "field", "classification", "severity", "code", "message",
      ], "history restore diagnostic");
      return {
        field: text(diagnostic.field, "diagnostic field"),
        classification: oneOf(diagnostic.classification, [
          "recoverable", "readonly_system", "derived", "sensitive",
          "schema_retired", "permission_denied", "incompatible",
          "relation_unsafe",
        ], "diagnostic classification"),
        severity: oneOf(diagnostic.severity, ["warning", "error"], "diagnostic severity"),
        code: text(diagnostic.code, "diagnostic code"),
        message: text(diagnostic.message, "diagnostic message"),
      };
    }),
    token: text(source.token, "history restore token"),
    expiresAt: text(source.expiresAt, "history restore expiry"),
    scope: oneOf(
      source.scope,
      ["row", "cell", "archived"] as const,
      "history restore scope",
    ),
    field: nullableText(source.field, "history restore field"),
    canApply: bool(source.canApply, "history restore canApply"),
    restorableFields: stringList(source.restorableFields, "restorableFields"),
  };
}

export function parseWorkspaceV2Bootstrap(value: unknown): WorkspaceV2Bootstrap {
  const source = object(value, "workspace v2 bootstrap");
  exact(source, [
    "contractVersion", "capabilities", "workspaces", "session", "snapshots",
    "storage", "retention", "conflicts", "fileTrees",
  ], "workspace v2 bootstrap");
  if (source.contractVersion !== "2.0") throw new Error("workspace v2 bootstrap version is invalid");
  if (!Array.isArray(source.capabilities)
      || !Array.isArray(source.workspaces)
      || !Array.isArray(source.snapshots)
      || !Array.isArray(source.conflicts)
      || !Array.isArray(source.fileTrees)) {
    throw new Error("workspace v2 bootstrap collections are invalid");
  }
  if (source.retention !== null) {
    throw new Error("workspace v2 bootstrap retention must be null");
  }
  return {
    contractVersion: "2.0",
    capabilities: source.capabilities.map((item, index) =>
      text(item, `capabilities[${index}]`)),
    workspaces: source.workspaces.map(parseWorkspaceRegistryEntryV2),
    session: parseWorkspaceSessionV2(source.session),
    snapshots: source.snapshots.map(parseSnapshot),
    storage: source.storage === null ? null : parseStorage(source.storage),
    retention: null,
    conflicts: source.conflicts.map(parseConflict),
    fileTrees: source.fileTrees.map(parseFileTree),
  };
}

export function parseWorkspaceV2Event(value: unknown): WorkspaceEventV2 {
  return parseWorkspaceEventV2(value);
}

function parseSearchHit(value: unknown): SearchHit {
  const source = object(value, "workspace search hit");
  exact(source, [
    "contractVersion", "hitId", "kind", "canonicalId", "title", "snippet",
    "highlights", "sourceRevision", "score", "revisionTime", "metadata", "openTarget",
  ], "workspace search hit");
  if (source.contractVersion !== "1.0") {
    throw new Error("workspace search hit contractVersion is invalid");
  }
  if (!Array.isArray(source.metadata) || source.metadata.length > 50) {
    throw new Error("workspace search metadata must be a bounded array");
  }
  const metadata = source.metadata.map((value) => {
    const item = object(value, "workspace search metadata item");
    exact(item, ["key", "value"], "workspace search metadata item");
    return {
      key: text(item.key, "workspace search metadata key"),
      value: jsonScalar(item.value, "workspace search metadata value"),
    };
  });
  const openTarget = object(source.openTarget, "workspace search open target");
  exact(openTarget, [
    "kind", "tableId", "recordId", "fieldId", "documentId",
  ], "workspace search open target");
  const kind = oneOf(source.kind, ["record", "attachment", "file"] as const, "search hit kind");
  const targetKind = oneOf(
    openTarget.kind,
    ["record", "attachment", "file"] as const,
    "search open target kind",
  );
  if (targetKind !== kind) throw new Error("workspace search target kind does not match hit kind");
  const tableId = nullableText(openTarget.tableId, "search tableId");
  const recordId = nullableText(openTarget.recordId, "search recordId");
  const fieldId = nullableText(openTarget.fieldId, "search fieldId");
  const documentId = nullableText(openTarget.documentId, "search documentId");
  if (kind === "file"
    ? !documentId?.trim() || tableId !== null || recordId !== null || fieldId !== null
    : !tableId?.trim() || !recordId?.trim() || documentId !== null ||
      (kind === "attachment" ? !fieldId?.trim() : fieldId !== null)) {
    throw new Error("workspace search open target does not match its source");
  }
  return {
    contractVersion: "1.0",
    hitId: text(source.hitId, "search hitId"),
    kind,
    canonicalId: text(source.canonicalId, "search canonicalId"),
    title: text(source.title, "search title"),
    snippet: nullableText(source.snippet, "search snippet"),
    highlights: stringList(source.highlights, "search highlights"),
    sourceRevision: text(source.sourceRevision, "search sourceRevision"),
    score: finiteNumber(source.score, "search score"),
    revisionTime: text(source.revisionTime, "search revisionTime"),
    metadata,
    openTarget: { kind, tableId, recordId, fieldId, documentId },
  };
}

function parseSearchStatus(value: unknown): SearchStatus {
  const source = object(value, "workspace search status");
  exact(source, [
    "state", "generation", "checkpoint", "processed", "total", "errorCode",
  ], "workspace search status");
  return {
    state: oneOf(
      source.state,
      ["idle", "building", "ready", "degraded", "failed"] as const,
      "workspace search state",
    ),
    generation: integer(source.generation, "workspace search generation"),
    checkpoint: nullableText(source.checkpoint, "workspace search checkpoint"),
    processed: integer(source.processed, "workspace search processed"),
    total: source.total === null ? null : integer(source.total, "workspace search total"),
    errorCode: nullableText(source.errorCode, "workspace search errorCode"),
  };
}

export function parseFileFolders(value: unknown): readonly string[] {
  const source = object(value, "file folders");
  exact(source, ["folders"], "file folders");
  return stringList(source.folders, "folders");
}

function parseResult<M extends WorkspaceV2RpcMethod>(
  method: M,
  value: unknown,
): WorkspaceV2RpcResultMap[M] {
  const source = object(value, `${method} result`);
  let parsed: unknown;
  if (method === "workspace.list") {
    exact(source, ["workspaces"], `${method} result`);
    if (!Array.isArray(source.workspaces)) throw new Error("workspaces must be an array");
    parsed = { workspaces: source.workspaces.map(parseWorkspaceRegistryEntryV2) };
  } else if ([
    "workspace.open",
    "workspace.switch",
    "workspace.close",
    "snapshot.openAsNewWorkspace",
  ].includes(method)) {
    exact(source, ["workspaceId", "sessionEpoch", "state"], `${method} result`);
    parsed = {
      workspaceId: source.workspaceId === null ? null : text(source.workspaceId, "workspaceId"),
      sessionEpoch: integer(source.sessionEpoch, "sessionEpoch"),
      state: oneOf(source.state, [
        "closed", "opening", "openedReadOnly", "openedWritable",
        "openedProvisional", "switching", "failed",
      ], "session state"),
    };
  } else if ([
    "workspace.create",
    "workspace.register",
    "workspace.remove",
    "workspace.applyDelete",
  ].includes(method)) {
    exact(source, ["workspaceId", "status"], `${method} result`);
    parsed = {
      workspaceId: text(source.workspaceId, "workspaceId"),
      status: oneOf(
        source.status,
        ["created", "registered", "removed", "deleted"],
        "workspace status",
      ),
    };
  } else if (method === "workspace.planDelete") {
    exact(source, ["planId", "displayName", "requiresTypedName"], `${method} result`);
    parsed = {
      planId: text(source.planId, "planId"),
      displayName: text(source.displayName, "displayName"),
      requiresTypedName: bool(source.requiresTypedName, "requiresTypedName"),
    };
  } else if (method === "workspace.storage.preview") {
    exact(source, [
      "planId", "workspaceId", "action", "source", "target", "bytesToCopy",
      "requiresClosedSession", "warnings", "expiresAt",
      "verificationReceiptId",
    ], `${method} result`);
    const parseLocation = (
      value: unknown,
      label: string,
    ): WorkspaceStorageLocation => {
      const location = object(value, label);
      exact(location, [
        "selectedRoot", "activityRoot", "mode",
      ], label);
      return {
        selectedRoot: text(location.selectedRoot, `${label} selectedRoot`),
        activityRoot: nullableText(
          location.activityRoot,
          `${label} activityRoot`,
        ),
        mode: oneOf(location.mode, ["direct", "mirrored"], `${label} mode`),
      };
    };
    if (source.requiresClosedSession !== true) {
      throw new Error("storage plan must require a closed session");
    }
    parsed = {
      planId: text(source.planId, "planId"),
      workspaceId: text(source.workspaceId, "workspaceId"),
      action: oneOf(
        source.action,
        ["relocate", "convertTopology", "releaseActivityCache"],
        "storage action",
      ),
      source: parseLocation(source.source, "storage source"),
      target: parseLocation(source.target, "storage target"),
      bytesToCopy: integer(source.bytesToCopy, "bytesToCopy"),
      requiresClosedSession: true,
      warnings: stringList(source.warnings, "storage warnings"),
      expiresAt: text(source.expiresAt, "expiresAt"),
      verificationReceiptId: nullableText(
        source.verificationReceiptId,
        "verificationReceiptId",
      ),
    };
  } else if (method === "workspace.storage.apply") {
    exact(source, ["workspaceId", "status", "storage"], `${method} result`);
    if (source.status !== "applied") {
      throw new Error("storage apply status is invalid");
    }
    parsed = {
      workspaceId: text(source.workspaceId, "workspaceId"),
      status: "applied",
      storage: parseStorage(source.storage),
    };
  } else if (method === "snapshot.list") {
    exact(source, ["snapshots", "nextCursor"], `${method} result`);
    if (!Array.isArray(source.snapshots)) throw new Error("snapshots must be an array");
    parsed = {
      snapshots: source.snapshots.map(parseSnapshot),
      nextCursor: nullableText(source.nextCursor, "nextCursor"),
    };
  } else if (method === "snapshot.inspect" || method === "snapshot.update") {
    exact(source, ["snapshotId", "state", "integrity"], `${method} result`);
    parsed = {
      snapshotId: text(source.snapshotId, "snapshotId"),
      state: oneOf(source.state, [
        "queued", "barrier", "captured", "chunking", "verifying", "published",
        "syncing", "ready", "failed", "corrupt", "repairing",
      ], "snapshot state"),
      integrity: oneOf(source.integrity, ["pending", "verified", "corrupt", "repairing"], "snapshot integrity"),
    };
  } else if (method === "snapshot.previewRestore") {
    exact(source, ["planId", "protectionRequired", "changes"], `${method} result`);
    parsed = {
      planId: text(source.planId, "planId"),
      protectionRequired: bool(source.protectionRequired, "protectionRequired"),
      changes: stringList(source.changes, "restore changes"),
    };
  } else if (method === "snapshot.previewExtract") {
    exact(source, ["planId", "displayName", "size", "expiresAt"], `${method} result`);
    parsed = {
      planId: text(source.planId, "planId"),
      displayName: text(source.displayName, "displayName"),
      size: integer(source.size, "size"),
      expiresAt: text(source.expiresAt, "expiresAt"),
    };
  } else if (method === "repository.verify") {
    exact(source, [
      "state", "snapshotCount", "objectCount", "corruptSnapshotIds",
    ], `${method} result`);
    parsed = {
      state: oneOf(source.state, ["verified", "corrupt"], "repository state"),
      snapshotCount: integer(source.snapshotCount, "snapshotCount"),
      objectCount: integer(source.objectCount, "objectCount"),
      corruptSnapshotIds: stringList(
        source.corruptSnapshotIds,
        "corruptSnapshotIds",
      ),
    };
  } else if (method === "repository.previewKeyRotation") {
    exact(source, [
      "planId", "expiresAt", "protectionRequired",
    ], `${method} result`);
    if (source.protectionRequired !== true) {
      throw new Error("repository key rotation must require protection");
    }
    parsed = {
      planId: text(source.planId, "planId"),
      expiresAt: text(source.expiresAt, "expiresAt"),
      protectionRequired: true,
    };
  } else if (method === "repository.applyKeyRotation") {
    exact(source, [
      "operationId", "state", "newRecoveryKeyAvailable",
    ], `${method} result`);
    if (source.state !== "hostRestartRequired"
        || source.newRecoveryKeyAvailable !== false) {
      throw new Error("repository key rotation result is invalid");
    }
    parsed = {
      operationId: text(source.operationId, "operationId"),
      state: "hostRestartRequired",
      newRecoveryKeyAvailable: false,
    };
  } else if (method === "snapshot.export") {
    exact(source, ["displayName", "sha256"], `${method} result`);
    parsed = { displayName: text(source.displayName, "displayName"), sha256: text(source.sha256, "sha256") };
  } else if (method === "snapshot.inspectPackage") {
    exact(source, [
      "planId", "trusted", "workspaceId", "sourceSnapshotId",
      "snapshotCount", "encrypted", "verified", "expiresAt",
    ], `${method} result`);
    const verified = bool(source.verified, "verified");
    const encrypted = bool(source.encrypted, "encrypted");
    const snapshotCount = integer(source.snapshotCount, "snapshotCount");
    const sourceSnapshotId = nullableText(
      source.sourceSnapshotId,
      "sourceSnapshotId",
    );
    if (verified !== (sourceSnapshotId !== null)) {
      throw new Error("snapshot package source identity is invalid");
    }
    parsed = {
      planId: text(source.planId, "planId"),
      trusted: bool(source.trusted, "trusted"),
      workspaceId: encrypted && !verified && snapshotCount === 0 && source.workspaceId === ""
        ? ""
        : text(source.workspaceId, "workspaceId"),
      sourceSnapshotId,
      snapshotCount,
      encrypted,
      verified,
      expiresAt: text(source.expiresAt, "expiresAt"),
    };
  } else if (method === "snapshot.import") {
    exact(source, [
      "operationId", "snapshotId", "sourceWorkspaceId",
      "sourceSnapshotId", "state",
    ], `${method} result`);
    if (source.state !== "restoreRequired") {
      throw new Error("snapshot import state is invalid");
    }
    parsed = {
      operationId: text(source.operationId, "operationId"),
      snapshotId: text(source.snapshotId, "snapshotId"),
      sourceWorkspaceId: text(
        source.sourceWorkspaceId,
        "sourceWorkspaceId",
      ),
      sourceSnapshotId: text(
        source.sourceSnapshotId,
        "sourceSnapshotId",
      ),
      state: "restoreRequired",
    };
  } else if (method === "history.query") {
    parsed = parseHistoryPage(source);
  } else if (method === "history.previewRestore") {
    parsed = parseHistoryRestorePreview(source);
  } else if (method === "history.applyRestore") {
    exact(source, [
      "collection", "itemId", "restoredToRevision", "newRevisionId",
      "item", "mutationRevision",
    ], `${method} result`);
    parsed = {
      collection: text(source.collection, "history collection"),
      itemId: text(source.itemId, "history itemId"),
      restoredToRevision: text(
        source.restoredToRevision,
        "restoredToRevision",
      ),
      newRevisionId: nullableText(source.newRevisionId, "newRevisionId"),
      item: { ...object(source.item, "restored item") },
      mutationRevision: integer(
        source.mutationRevision,
        "mutationRevision",
        1,
      ),
    };
  } else if (
    method === "fileHistory.import"
    || method === "fileHistory.unlink"
    || method === "fileHistory.relink"
  ) {
    parsed = parseFileDocumentV2(source);
  } else if (method === "fileHistory.queryDocuments") {
    exact(source, ["documents", "nextCursor", "topologyRevision"], `${method} result`);
    if (!Array.isArray(source.documents) || source.documents.length > 500) {
      throw new Error("file document summaries must be a bounded array");
    }
    parsed = {
      documents: source.documents.map(parseFileDocumentSummary),
      nextCursor: nullableText(source.nextCursor, "file document nextCursor"),
      topologyRevision: integer(source.topologyRevision, "file topologyRevision"),
    };
  } else if (method === "fileHistory.pathChanges") {
    exact(source, ["items", "nextCursor", "incomplete"], "file path changes");
    if (!Array.isArray(source.items) || source.items.length > 50 || typeof source.nextCursor !== "string") {
      throw new Error("invalid file path changes page");
    }
    parsed = {
      items: source.items.map(parseFilePathChange),
      nextCursor: source.nextCursor,
      incomplete: bool(source.incomplete, "incomplete"),
    };
  } else if (method === "fileHistory.folders") {
    parsed = { folders: parseFileFolders(source) };
  } else if (method === "fileHistory.previewFolders") {
    exact(source, ["previewId", "missingParent", "targets"], "folder preview");
    if (!Array.isArray(source.targets) || source.targets.length === 0 || source.targets.length > 500) {
      throw new Error("expected a non-empty bounded folder list");
    }
    parsed = {
      previewId: text(source.previewId, "previewId"),
      missingParent: bool(source.missingParent, "missingParent"),
      targets: source.targets.map(item => {
        const target = object(item, "folder target");
        exact(target, ["name", "state"], "folder target");
        return {
          name: text(target.name, "name"),
          state: oneOf(target.state, ["available", "ready", "listed", "disk", "occupied"] as const, "folder status"),
        };
      }),
    };
  } else if (method === "fileHistory.previewMoves") {
    exact(source, ["targets"], "file move preview");
    if (!Array.isArray(source.targets) || source.targets.length === 0 || source.targets.length > 500) {
      throw new Error("expected a non-empty bounded file move preview");
    }
    parsed = {
      targets: source.targets.map(item => {
        const target = object(item, "file move target");
        exact(target, ["documentId", "duplicate", "occupied"], "file move target");
        return {
          documentId: text(target.documentId, "documentId"),
          duplicate: bool(target.duplicate, "duplicate"),
          occupied: bool(target.occupied, "occupied"),
        };
      }),
    };
  } else if (method === "fileHistory.createFolders" || method === "fileHistory.organize" || method === "fileHistory.rename") {
    exact(source, ["count"], "file organization result");
    parsed = { count: integer(source.count, "count") };
  } else if (method === "fileHistory.listPendingChanges") {
    exact(source, ["changes"], `${method} result`);
    if (!Array.isArray(source.changes)) {
      throw new Error("pending file changes must be an array");
    }
    parsed = {
      changes: source.changes.map((item) => {
        const change = object(item, "pending file change");
        exact(change, [
          "changeId", "relativePath", "missing", "observedHash",
          "observedSize", "reason", "candidateDocumentIds",
          "createdAt", "updatedAt",
        ], "pending file change");
        return {
          changeId: text(change.changeId, "changeId"),
          relativePath: text(change.relativePath, "relativePath"),
          missing: bool(change.missing, "missing"),
          observedHash: change.missing === true && change.observedHash === ""
            ? ""
            : text(change.observedHash, "observedHash"),
          observedSize: integer(change.observedSize, "observedSize"),
          reason: text(change.reason, "reason"),
          candidateDocumentIds: stringList(
            change.candidateDocumentIds,
            "candidateDocumentIds",
          ),
          createdAt: text(change.createdAt, "createdAt"),
          updatedAt: text(change.updatedAt, "updatedAt"),
        };
      }),
    };
  } else if (method === "fileHistory.applyPendingChange") {
    exact(source, ["changeId", "state", "document"], `${method} result`);
    parsed = {
      changeId: text(source.changeId, "changeId"),
      state: oneOf(source.state, ["applied", "dismissed"], "pending file change state"),
      document: source.document === null ? null : parseFileDocumentV2(source.document),
    };
  } else if (method === "fileHistory.readTree") {
    parsed = parseFileTree(source);
  } else if (["fileHistory.restore", "fileHistory.upgrade"].includes(method)) {
    exact(
      source,
      ["revisionId", "revisionOrdinal", "localSequence", "formalVersion"],
      `${method} result`,
    );
    const revisionOrdinal = integer(source.revisionOrdinal, "revisionOrdinal");
    const localSequence = source.localSequence === null
      ? null
      : integer(source.localSequence, "localSequence", 1);
    const formalVersion = source.formalVersion === null
      ? null
      : integer(source.formalVersion, "formalVersion", 1);
    if (revisionOrdinal === 0 && localSequence === null) {
      throw new Error(`${method} provisional result requires localSequence`);
    }
    if (revisionOrdinal === 0 && formalVersion !== null) {
      throw new Error(`${method} provisional result cannot allocate formalVersion`);
    }
    if (revisionOrdinal > 0 && formalVersion === null) {
      throw new Error(`${method} canonical result requires formalVersion`);
    }
    parsed = {
      revisionId: text(source.revisionId, "revisionId"),
      revisionOrdinal,
      localSequence,
      formalVersion,
    };
  } else if (method === "fileHistory.activateLeaf") {
    exact(source, ["revisionId", "effective"], `${method} result`);
    if (source.effective !== true) {
      throw new Error("activated file revision must be effective");
    }
    parsed = {
      revisionId: text(source.revisionId, "revisionId"),
      effective: true,
    };
  } else if (method === "workspaceSearch.query") {
    exact(source, ["hits", "nextCursor", "generation"], `${method} result`);
    if (!Array.isArray(source.hits) || source.hits.length > 200) {
      throw new Error("workspace search hits must be a bounded array");
    }
    parsed = {
      hits: source.hits.map(parseSearchHit),
      nextCursor: nullableText(source.nextCursor, "workspace search nextCursor"),
      generation: integer(source.generation, "workspace search generation"),
    };
  } else if (method === "workspaceSearch.resolveHit") {
    exact(source, ["status", "hit"], `${method} result`);
    parsed = {
      status: oneOf(source.status, ["current", "stale"] as const, "search hit status"),
      hit: parseSearchHit(source.hit),
    };
  } else if (
    method === "workspaceSearch.status"
    || method === "workspaceSearch.rebuild"
    || method === "workspaceSearch.cancel"
  ) {
    parsed = parseSearchStatus(source);
  } else if (method === "retention.get" || method === "retention.update") {
    parsed = parseRetentionPolicyV2(source);
  } else if (method === "retention.status") {
    exact(source, [
      "repositoryUsageBytes",
      "repositoryLimitBytes",
      "automaticSnapshotsPaused",
      "warningCode",
      "integrityStatus",
      "integrityFailure",
      "lastIncrementalCheckAt",
      "lastFullCheckAt",
      "maintenanceFailure",
      "maintenanceFailureStage",
      "lastMaintenanceFailureAt",
    ], `${method} result`);
    const paused = bool(
      source.automaticSnapshotsPaused,
      "automaticSnapshotsPaused",
    );
    const warningCode = nullableText(source.warningCode, "warningCode");
    const integrityStatus = oneOf(
      source.integrityStatus,
      ["unknown", "verified", "corrupt"],
      "integrityStatus",
    );
    const integrityFailure = nullableText(
      source.integrityFailure,
      "integrityFailure",
    );
    const maintenanceFailure = nullableText(
      source.maintenanceFailure,
      "maintenanceFailure",
    );
    const maintenanceFailureStage = source.maintenanceFailureStage === null
      ? null
      : oneOf(
        source.maintenanceFailureStage,
        ["integrity", "sweep"] as const,
        "maintenanceFailureStage",
      );
    const lastMaintenanceFailureAt = nullableText(
      source.lastMaintenanceFailureAt,
      "lastMaintenanceFailureAt",
    );
    if (paused !== (warningCode !== null)
      || (integrityStatus === "corrupt") !== (integrityFailure !== null)
      || (maintenanceFailure !== null) !== (maintenanceFailureStage !== null)
      || (maintenanceFailure !== null) !== (lastMaintenanceFailureAt !== null)) {
      throw new Error("retention status is inconsistent");
    }
    parsed = {
      repositoryUsageBytes: integer(
        source.repositoryUsageBytes,
        "repositoryUsageBytes",
      ),
      repositoryLimitBytes: source.repositoryLimitBytes === null
        ? null
        : integer(source.repositoryLimitBytes, "repositoryLimitBytes", 1),
      automaticSnapshotsPaused: paused,
      warningCode,
      integrityStatus,
      integrityFailure,
      lastIncrementalCheckAt: nullableText(
        source.lastIncrementalCheckAt,
        "lastIncrementalCheckAt",
      ),
      lastFullCheckAt: nullableText(
        source.lastFullCheckAt,
        "lastFullCheckAt",
      ),
      maintenanceFailure,
      maintenanceFailureStage,
      lastMaintenanceFailureAt,
    };
  } else if (method === "retention.plan") {
    exact(source, ["planId", "reclaimableBytes", "blockedReasons"], `${method} result`);
    parsed = {
      planId: text(source.planId, "planId"),
      reclaimableBytes: integer(source.reclaimableBytes, "reclaimableBytes"),
      blockedReasons: stringList(source.blockedReasons, "blockedReasons"),
    };
  } else if (method === "retention.apply") {
    exact(source, ["deletedObjects", "reclaimedBytes"], `${method} result`);
    parsed = {
      deletedObjects: integer(source.deletedObjects, "deletedObjects"),
      reclaimedBytes: integer(source.reclaimedBytes, "reclaimedBytes"),
    };
  } else if (method === "replica.status") {
    exact(source, ["coordinationStrength", "syncState", "pendingSync"], `${method} result`);
    parsed = {
      coordinationStrength: oneOf(source.coordinationStrength, ["strong", "advisory"], "coordinationStrength"),
      syncState: oneOf(source.syncState, ["localOnly", "pending", "syncing", "replicated", "failed"], "syncState"),
      pendingSync: bool(source.pendingSync, "pendingSync"),
    };
  } else if (method === "replica.forceTakeover") {
    exact(source, ["fenceEpoch", "claimId", "mode"], `${method} result`);
    parsed = {
      fenceEpoch: integer(source.fenceEpoch, "fenceEpoch", 1),
      claimId: text(source.claimId, "claimId"),
      mode: oneOf(source.mode, ["provisional"], "lease mode"),
    };
  } else if (method === "conflict.list") {
    exact(source, ["conflicts", "nextCursor"], `${method} result`);
    if (!Array.isArray(source.conflicts)) throw new Error("conflicts must be an array");
    parsed = {
      conflicts: source.conflicts.map(parseConflictSummary),
      nextCursor: nullableText(source.nextCursor, "nextCursor"),
    };
  } else if (method === "conflict.inspect") {
    exact(source, ["conflictId", "state", "items"], `${method} result`);
    if (!Array.isArray(source.items)) throw new Error("conflict items must be an array");
    parsed = {
      conflictId: text(source.conflictId, "conflictId"),
      state: oneOf(source.state, ["pending", "validating", "ready", "failed"], "conflict state"),
      items: source.items.map(parseConflict),
    };
  } else if (method === "conflict.preview") {
    exact(source, ["planId", "diagnostics", "valid"], `${method} result`);
    parsed = {
      planId: text(source.planId, "planId"),
      diagnostics: stringList(source.diagnostics, "diagnostics"),
      valid: bool(source.valid, "valid"),
    };
  } else if (method === "conflict.apply") {
    exact(source, ["operationId", "state", "recoverySnapshotIds"], `${method} result`);
    if (source.state !== "applied") throw new Error("conflict resolution state is invalid");
    parsed = {
      operationId: text(source.operationId, "operationId"),
      state: "applied",
      recoverySnapshotIds: stringList(source.recoverySnapshotIds, "recoverySnapshotIds"),
    };
  } else if (method === "snapshot.request") {
    exact(
      source,
      ["operationId", "state", "snapshotId", "mutationRevision"],
      `${method} result`,
    );
    parsed = {
      operationId: text(source.operationId, "operationId"),
      state: text(source.state, "operation state"),
      snapshotId: text(source.snapshotId, "snapshotId"),
      mutationRevision: integer(source.mutationRevision, "mutationRevision", 0),
    };
  } else {
    exact(source, ["operationId", "state"], `${method} result`);
    parsed = {
      operationId: text(source.operationId, "operationId"),
      state: text(source.state, "operation state"),
    };
  }
  return parsed as WorkspaceV2RpcResultMap[M];
}

export function parseWorkspaceV2Reply(value: unknown): WorkspaceV2Reply {
  const source = object(value, "workspace v2 reply");
  exact(source, ["method", "wire", "ok", "result", "error"], "workspace v2 reply");
  const method = oneOf(source.method, WORKSPACE_V2_RPC_METHODS, "workspace v2 method");
  const wire = parseWire(source.wire);
  const ok = bool(source.ok, "workspace v2 reply ok");
  if (ok) {
    if (source.error !== null) throw new Error("successful workspace v2 reply cannot contain an error");
    return {
      method,
      wire,
      ok: true,
      result: parseResult(method, source.result),
      error: null,
    } as WorkspaceV2Reply;
  }
  if (source.result !== null) throw new Error("failed workspace v2 reply cannot contain a result");
  const error = object(source.error, "workspace v2 failure");
  exact(error, ["code", "message", "retryable"], "workspace v2 failure");
  return {
    method,
    wire,
    ok: false,
    result: null,
    error: {
      code: text(error.code, "error code"),
      message: text(error.message, "error message"),
      retryable: bool(error.retryable, "error retryable"),
    },
  } as WorkspaceV2Reply;
}
