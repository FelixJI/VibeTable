import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { flushPromises, mount } from "@vue/test-utils";
import PendingFileChangeCard from "@/components/files/PendingFileChangeCard.vue";
import { setWorkspaceV2UiPort } from "@/services/workspaceV2UiPort";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { nextTick } from "vue";
import ConflictCenterView from "@/views/ConflictCenterView.vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { HostBridge } from "@/bridge/hostBridge";
import { parseRpcContractCatalogV2 } from "@/contracts/workspaceV2";
import {
  createWorkspaceV2HostAdapter,
} from "@/services/workspaceV2HostAdapter";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import type {
  WorkspaceV2HostMessageType,
  WorkspaceV2RequestPayload,
} from "@/contracts/workspaceV2Bridge";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const SNAPSHOT_ID = "77777777-7777-4777-8777-777777777777";
const NEW_SNAPSHOT_ID = "88888888-8888-4888-8888-888888888888";

function bootstrap() {
  return {
    contractVersion: "2.0",
    capabilities: [
      "workspace.session.v2",
      "workspace.storage.relocate.v2",
      "snapshot.timeline.v2",
      "snapshot.package.v2",
      "snapshot.open-as-new.v2",
      "history.restore.v2",
      "fileHistory.tree.v2",
      "retention.policy.v2",
      "repository.settings.v2",
      "repository.key-rotation.v2",
      "conflict.center.v2",
    ],
    workspaces: [{
      contractVersion: "2.0",
      workspaceId: WORKSPACE_ID,
      displayName: "季度规划",
      selectedRoot: "D:\\Workspaces\\Quarter",
      activityRoot: null,
      storageKind: "fixed",
      coordinationStrength: "strong",
      lastOpenedAt: "2026-07-28T08:00:00Z",
      lastKnownHealth: "healthy",
      lastSnapshotAt: "2026-07-28T07:30:00Z",
      lastSyncAt: "2026-07-28T07:40:00Z",
      pendingSync: false,
    }],
    session: {
      contractVersion: "2.0",
      workspaceId: WORKSPACE_ID,
      sessionEpoch: 7,
      state: "openedWritable",
      openMode: "writable",
      writable: true,
      provisional: false,
      phase: "idle",
      errorCode: null,
    },
    snapshots: [{
      snapshotId: SNAPSHOT_ID,
      createdAt: "2026-07-28T08:00:00Z",
      state: "ready",
      trigger: "manual",
      integrity: "verified",
      syncState: "localOnly",
      pinned: true,
      retentionReasons: ["manual"],
      logicalSize: 4096,
      physicalSize: 2048,
      note: "发布前",
      catalogRevision: 3,
    }],
    storage: null,
    retention: null,
    conflicts: [],
    fileTrees: [],
  } as const;
}

function fakeBridge(resultFor?: (payload: WorkspaceV2RequestPayload) => unknown) {
  const handlers = new Map<WorkspaceV2HostMessageType, (payload: unknown) => void>();
  const request = vi.fn(async (
    type: string,
    payload: WorkspaceV2RequestPayload,
  ): Promise<unknown> => {
    expect(type).toBe("workspace.v2.request");
    let result: unknown;
    if (resultFor) {
      result = resultFor(payload);
    } else if (payload.method === "snapshot.update") {
      result = {
        snapshotId: payload.params.snapshotId,
        state: "ready",
        integrity: "verified",
      };
    } else if (payload.method === "snapshot.request") {
      result = {
        operationId: payload.wire.operationId,
        snapshotId: NEW_SNAPSHOT_ID,
        state: "ready",
        mutationRevision: 4,
      };
    } else if (payload.method === "snapshot.list") {
      result = {
        snapshots: [{
          ...bootstrap().snapshots[0],
          snapshotId: NEW_SNAPSHOT_ID,
          createdAt: "2026-07-28T09:00:00Z",
          catalogRevision: 4,
        }, ...bootstrap().snapshots],
        nextCursor: null,
      };
    } else if (payload.method === "snapshot.previewRestore") {
      result = {
        planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        protectionRequired: true,
        changes: ["table:projects"],
      };
    } else if (payload.method === "snapshot.applyRestore") {
      result = {
        operationId: payload.wire.operationId,
        state: "prepared",
      };
    } else if (payload.method === "history.previewRestore") {
      result = {
        collection: payload.params.collection,
        itemId: payload.params.itemId,
        targetRevision: payload.params.targetRevision,
        currentHash: "sha256:current",
        schemaRevision: "schema-1",
        scalarChanges: [],
        relationChanges: [],
        diagnostics: [],
        token: "restore-token",
        expiresAt: "2026-07-29T10:00:00Z",
        scope: payload.params.scope,
        field: payload.params.field,
        canApply: true,
        restorableFields: [],
      };
    } else if (payload.method === "workspace.list") {
      result = { workspaces: bootstrap().workspaces };
    } else if (payload.method === "snapshot.inspectPackage") {
      result = {
        planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        trusted: false,
        workspaceId: "",
        sourceSnapshotId: null,
        snapshotCount: 0,
        encrypted: true,
        verified: false,
        expiresAt: "2026-07-28T10:10:00Z",
      };
    } else if (payload.method === "snapshot.openAsNewWorkspace") {
      result = {
        workspaceId: "99999999-9999-4999-8999-999999999999",
        sessionEpoch: 8,
        state: "openedWritable",
      };
    } else if (payload.method === "workspace.storage.apply") {
      result = {
        workspaceId: WORKSPACE_ID,
        status: "applied",
        storage: {
          location: "E:\\Workspaces\\Quarter",
          activityRoot: "E:\\Workspaces\\Quarter",
          mode: "direct",
          provider: "fixed",
          health: "healthy",
          logicalSize: 4096,
          physicalSize: 2048,
          reclaimableSize: 0,
          encryption: "convenient",
          keyVersion: 1,
          pendingSync: false,
          replicaVerified: true,
        },
      };
    } else if (payload.method === "fileHistory.queryDocuments") {
      result = { documents: [], nextCursor: null, topologyRevision: 0 };
    } else if (payload.method === "fileHistory.pathChanges") {
      result = { items: [], nextCursor: "", incomplete: false };
    } else if (payload.method === "fileHistory.listPendingChanges") {
      result = { changes: [] };
    } else if (payload.method === "retention.get") {
      result = {
        contractVersion: "2.0", policyRevision: 2,
        snapshotDays: 30, snapshotCount: 20, snapshotBuckets: ["daily"],
        fileRevisionDays: 30, fileRevisionCount: 20, fileRevisionBuckets: ["weekly"],
        trashMonths: 3, repositoryLimitBytes: null,
      };
    } else if (payload.method === "retention.status") {
      result = {
        repositoryUsageBytes: 0, repositoryLimitBytes: null,
        automaticSnapshotsPaused: false, warningCode: null,
        integrityStatus: "unknown", integrityFailure: null,
        lastIncrementalCheckAt: null, lastFullCheckAt: null,
        maintenanceFailure: null, maintenanceFailureStage: null, lastMaintenanceFailureAt: null,
      };
    } else if (payload.method === "replica.status") {
      result = { coordinationStrength: "advisory", syncState: "syncing", pendingSync: true };
    } else if (payload.method === "conflict.list") {
      result = { conflicts: [], nextCursor: null };
    } else {
      throw new Error(`unexpected method ${payload.method}`);
    }
    return {
      method: payload.method,
      wire: payload.wire,
      ok: true,
      result,
      error: null,
    };
  });
  const on = vi.fn((
    type: WorkspaceV2HostMessageType,
    handler: (payload: unknown) => void,
  ) => {
    handlers.set(type, handler);
    return () => handlers.delete(type);
  });
  return {
    handlers,
    request,
    bridge: { request, on } as unknown as HostBridge,
  };
}

describe("workspace v2 production host adapter", () => {
  beforeEach(() => setActivePinia(createPinia()));

  it.each([
    "workspace.relink",
    "replica.synchronize",
  ])("rejects non-public %s before allocating wire state or calling the bridge", async (method) => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    const session = useWorkspaceSessionStore();
    session.configureCapabilities([
      "workspace.session.v2",
      "repository.settings.v2",
    ]);
    session.applySession(bootstrap().session);
    const requestUnchecked = port.request as unknown as (
      action: { readonly method: string; readonly params: Readonly<Record<string, never>> },
    ) => Promise<unknown>;

    await expect(requestUnchecked({ method, params: {} })).rejects.toMatchObject({
      code: "workspace.method_not_public",
      retryable: false,
    });
    expect(fake.request).not.toHaveBeenCalled();
  });

  it("keeps concurrent workspace requests in their allocated sequence order", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const fake = fakeBridge();
    fake.request.mockImplementation(async (
      _type: string,
      payload: WorkspaceV2RequestPayload,
    ) => {
      if (fake.request.mock.calls.length === 1) await firstGate;
      return {
        method: payload.method,
        wire: payload.wire,
        ok: true,
        result: {
          contractVersion: "2.0",
          policyRevision: 2,
          snapshotDays: 30,
          snapshotCount: 20,
          snapshotBuckets: ["daily"],
          fileRevisionDays: 30,
          fileRevisionCount: 20,
          fileRevisionBuckets: ["weekly"],
          trashMonths: 3,
          repositoryLimitBytes: null,
        },
        error: null,
      };
    });
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(bootstrap().capabilities);
    session.applySession(bootstrap().session);

    const first = port.request({ method: "retention.get", params: {} });
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(1));
    const second = port.request({ method: "retention.get", params: {} });
    await Promise.resolve();
    expect(fake.request).toHaveBeenCalledTimes(1);

    releaseFirst();
    await first;
    await second;
    expect(fake.request).toHaveBeenCalledTimes(2);
    const sequences = fake.request.mock.calls.map((call) => call[1].wire.sequence);
    expect(sequences[1]).toBeGreaterThan(sequences[0]);
  });

  it("requires a new original after a rejected revision even if the same row and pending change return", async () => {
    const old = {
      contractVersion: "2.0", documentId: WORKSPACE_ID, relativePath: "旧册/保修单.json",
      displayName: "保修单.json", extension: "json", mimeType: "application/json", sizeBytes: 59,
      status: "active", formalVersion: 1, effectiveRevisionId: SNAPSHOT_ID,
      effectiveRevisionCreatedAt: "2026-07-28T08:00:00Z",
    } as const;
    const change = {
      changeId: SNAPSHOT_ID, relativePath: "新收/保修单.json", missing: false,
      observedHash: "same", observedSize: 59, reason: "ambiguous", candidateDocumentIds: [old.documentId],
      createdAt: "2026-07-28T08:00:00Z", updatedAt: "2026-07-28T08:00:00Z",
    };
    const fake = fakeBridge(({ method }) => {
      if (method === "fileHistory.listPendingChanges") return { changes: [change] };
      if (method === "fileHistory.queryDocuments") return {
        documents: [{ ...old, formalVersion: 2, effectiveRevisionId: NEW_SNAPSHOT_ID }],
        nextCursor: null, topologyRevision: 2,
      };
      throw new Error(method);
    });
    const { port, dispose } = createWorkspaceV2HostAdapter(fake.bridge);
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(bootstrap().capabilities);
    session.applySession(bootstrap().session);
    const protection = useWorkspaceProtectionStore();
    protection.setPendingFileChanges([change]);
    const store = useDocumentWorkspaceStore();
    store.setEntries([{ ...old, entryHandle: old.documentId, capabilities: [], availability: "available" }]);
    const card = () => mount(PendingFileChangeCard, {
      props: { change: protection.pendingFileChanges[0]!, timeFormat: new Intl.DateTimeFormat() },
    });
    let view = card();
    const button = (key: string) => view.get<HTMLButtonElement>(`[data-testid="pending-${key}-${change.changeId}"]`);
    setWorkspaceV2UiPort(port);
    try {
      await button("move").trigger("click");
      const decision = {
        method: "fileHistory.applyPendingChange",
        params: { changeId: change.changeId, action: "move", documentId: old.documentId,
          expectedEffectiveRevisionId: old.effectiveRevisionId },
      } as const;
      expect(view.emitted("apply")).toEqual([[decision]]);
      expect(fake.request).not.toHaveBeenCalled();
      fake.request.mockImplementationOnce(async (_, { method, wire }) => ({
        method, wire, ok: false, result: null,
        error: { code: "filehistory.revision_conflict", message: "revision changed", retryable: false },
      }));
      await expect(port.request(decision)).rejects.toMatchObject({ code: "filehistory.revision_conflict" });
      await flushPromises();
      expect.soft(button("move").element.disabled).toBe(true);
      view.unmount();
      view = card();
      expect(store.entries[0]!.effectiveRevisionId).toBe(SNAPSHOT_ID);
      expect.soft(button("copy").element.disabled).toBe(true);
      await button("copy").trigger("click");
      expect.soft(view.emitted("apply")).toBeUndefined();
      await button("load").trigger("click");
      await flushPromises();
      expect(view.text()).toContain("V2");
      expect(view.emitted("apply")).toBeUndefined();
      await button("move").trigger("click");
      await flushPromises();
      expect(view.emitted("apply")).toEqual([[{
        ...decision, params: { ...decision.params, expectedEffectiveRevisionId: NEW_SNAPSHOT_ID },
      }]]);
      view.unmount();
      const other = { ...old, documentId: NEW_SNAPSHOT_ID, relativePath: "另一册/保修单.json" };
      const otherChange = { ...change, changeId: WORKSPACE_ID, candidateDocumentIds: [other.documentId] };
      store.setEntries([{ ...other, entryHandle: other.documentId, capabilities: [], availability: "available" }]);
      protection.setPendingFileChanges([otherChange, change]);
      view = card();
      expect(view.get<HTMLButtonElement>(`[data-testid="pending-copy-${otherChange.changeId}"]`).element.disabled).toBe(false);
      expect(protection.pendingOriginalChecks.has(old.documentId)).toBe(true);
      session.applySession({ ...bootstrap().session, sessionEpoch: session.sessionEpoch + 1 });
      expect(protection.pendingOriginalChecks.size).toBe(0);
    } finally {
      view.unmount();
      setWorkspaceV2UiPort(null);
      dispose();
    }
  });

  it.each(["file_history.pending_change_not_found", "file_history.pending_change_stale"])(
    "reads the real pending list after %s, never resubmits the decision", async code => {
      const fake = fakeBridge();
      const { port } = createWorkspaceV2HostAdapter(fake.bridge);
      const session = useWorkspaceSessionStore();
      session.configureCapabilities(bootstrap().capabilities);
      session.applySession(bootstrap().session);
      const protection = useWorkspaceProtectionStore();
      const first = {
        changeId: SNAPSHOT_ID, relativePath: "待确认保修单.json", missing: false,
        observedHash: "old", observedSize: 59, reason: "ambiguous", candidateDocumentIds: [WORKSPACE_ID],
        createdAt: "2026-07-28T08:00:00Z", updatedAt: "2026-07-28T08:00:00Z",
      };
      const replacement = { ...first, changeId: NEW_SNAPSHOT_ID, candidateDocumentIds: [SNAPSHOT_ID] };
      protection.setPendingFileChanges([first]);
      fake.request.mockImplementationOnce(async (_, { method, wire }) => ({
        method, wire, ok: false, result: null, error: { code, message: "out of date", retryable: false },
      })).mockImplementationOnce(async (_, { method, wire }) => ({
        method, wire, ok: true, result: { changes: [replacement] }, error: null,
      }));
      await expect(port.request({
        method: "fileHistory.applyPendingChange",
        params: { changeId: first.changeId, action: "new", documentId: null, expectedEffectiveRevisionId: null },
      })).rejects.toMatchObject({ code });
      await vi.waitFor(() => expect(protection.pendingFileChanges).toEqual([replacement]));
      expect(fake.request.mock.calls.map(([, payload]) => payload.method)).toEqual([
        "fileHistory.applyPendingChange", "fileHistory.listPendingChanges",
      ]);
    },
  );

  it.each(["same session", "new session"])("contains delayed pending refresh failure in the %s", async scope => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(bootstrap().capabilities);
    session.applySession(bootstrap().session);
    const protection = useWorkspaceProtectionStore();
    const first = {
      changeId: SNAPSHOT_ID, relativePath: "待确认保修单.json", missing: false,
      observedHash: "first", observedSize: 59, reason: "ambiguous", candidateDocumentIds: [WORKSPACE_ID],
      createdAt: "2026-07-28T08:00:00Z", updatedAt: "2026-07-28T08:00:00Z",
    };
    protection.setPendingFileChanges([first]);
    let fail!: (error: Error) => void;
    fake.request.mockImplementationOnce(async (_, { method, wire }) => ({
      method, wire, ok: false, result: null,
      error: { code: "file_history.pending_change_not_found", message: "missing", retryable: false },
    })).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    await expect(port.request({
      method: "fileHistory.applyPendingChange",
      params: { changeId: first.changeId, action: "dismiss", documentId: null, expectedEffectiveRevisionId: null },
    })).rejects.toMatchObject({ code: "file_history.pending_change_not_found" });
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(2));
    expect(protection.pendingRefresh).toBe("loading");
    if (scope === "new session") {
      session.applySession({ ...bootstrap().session, sessionEpoch: session.sessionEpoch + 1 });
      protection.setPendingFileChanges([{ ...first, relativePath: "another.txt" }]);
    }
    fail(new Error("unavailable"));
    // Wait for the queue to advance past the failed list read.
    await port.request({ method: "fileHistory.queryDocuments", params: {
      logic: "and", filters: [], sort: [], limit: 1, cursor: null,
    } });
    expect(protection.pendingRefresh).toBe(scope === "new session" ? null : "failed");
    expect(protection.pendingFileChanges[0]?.relativePath)
      .toBe(scope === "new session" ? "another.txt" : first.relativePath);
    expect(fake.request.mock.calls.map(([, payload]) => payload.method)).toEqual([
      "fileHistory.applyPendingChange", "fileHistory.listPendingChanges", "fileHistory.queryDocuments",
    ]);
    if (scope === "same session") {
      await port.request({ method: "fileHistory.listPendingChanges", params: {} });
      expect(protection.pendingRefresh).toBeNull();
      expect(protection.pendingFileChanges).toEqual([]);
    }
  });

  it("keeps pending candidate reads local without suppressing regular catalog updates", async () => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(bootstrap().capabilities);
    session.applySession(bootstrap().session);
    const protection = useWorkspaceProtectionStore();
    const catalog = [{
      contractVersion: "2.0", documentId: NEW_SNAPSHOT_ID,
      relativePath: "已关联/收据.json", displayName: "收据.json", extension: "json",
      mimeType: "application/json", sizeBytes: 47, status: "active", formalVersion: 1,
      effectiveRevisionId: WORKSPACE_ID, effectiveRevisionCreatedAt: "2026-07-28T08:00:00Z",
    }] as const;
    protection.setDocuments(catalog);
    const action = {
      method: "fileHistory.queryDocuments",
      params: {
        logic: "and", filters: [{ field: "documentId", operator: "in", value: [SNAPSHOT_ID] }],
        sort: [], limit: 1, cursor: null,
      },
    } as const;
    await expect(port.request({ ...action, purpose: "pendingCandidates" })).resolves.toMatchObject({ documents: [] });
    expect(fake.request.mock.calls[0]![1]).not.toHaveProperty("purpose");
    expect(protection.documents).toEqual(catalog);
    await port.request(action);
    expect(protection.documents).toEqual([]);
  });

  it("sends complete document query params for hydration, legacy and filtered requests", async () => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    fake.handlers.get("workspace.v2.bootstrap")!({
      ...bootstrap(),
      capabilities: ["workspace.session.v2", "fileHistory.tree.v2"],
    });
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(2));

    const method = "fileHistory.queryDocuments";
    const params = { logic: "and", filters: [], sort: [], limit: 50, cursor: null } as const;
    await port.request({ method, params });
    for (const referenceState of ["linked", "unlinked"] as const) {
      await port.request({ method, params: { ...params, folder: "reports", referenceState } });
    }

    const catalog = JSON.parse(readFileSync(resolve(import.meta.dirname,
      "../../../../contracts/v2/fixtures/rpc-catalog.json"), "utf8")) as {
      rpcCases: { method: string; request: { params: unknown } }[];
    };
    const query = catalog.rpcCases.find(item => item.method === method)!;
    const queries = fake.request.mock.calls.map(([, payload]) => payload)
      .filter(payload => payload.method === method);
    for (const payload of queries) {
      query.request.params = payload.params;
      expect(() => parseRpcContractCatalogV2(catalog)).not.toThrow();
    }
    expect(queries.map(payload => payload.params)).toMatchObject([
      { folder: null, referenceState: null },
      { ...params, folder: null, referenceState: null },
      { ...params, folder: "reports", referenceState: "linked" },
      { ...params, folder: "reports", referenceState: "unlinked" },
    ]);
  });

  it.each(["direct", "mirrored"] as const)("hydrates %s repositories through conflict.list last", async (mode) => {
    const fake = fakeBridge();
    createWorkspaceV2HostAdapter(fake.bridge);
    fake.handlers.get("workspace.v2.bootstrap")!({
      ...bootstrap(),
      storage: {
        location: "D:\\Workspaces\\Quarter",
        activityRoot: "D:\\Workspaces\\Quarter",
        mode,
        provider: "fixed",
        health: "healthy",
        logicalSize: 0,
        physicalSize: 0,
        reclaimableSize: 0,
        encryption: "none",
        keyVersion: 1,
        pendingSync: false,
        replicaVerified: false,
      },
    });

    const requestCount = mode === "direct" ? 6 : 7;
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(requestCount));
    expect(fake.request.mock.calls.map((call) => call[1].method)).toEqual([
      "snapshot.list",
      "fileHistory.queryDocuments",
      "fileHistory.listPendingChanges",
      "retention.get",
      "retention.status",
      ...(mode === "mirrored" ? ["replica.status"] : []),
      "conflict.list",
    ]);
    fake.handlers.get("workspace.v2.bootstrap")!({
      ...bootstrap(),
      storage: useWorkspaceProtectionStore().storage,
    });
    await Promise.resolve();
    expect(fake.request).toHaveBeenCalledTimes(requestCount);
  });

  it.each([false, true])("hydrates after a starting bootstrap (activation reply first: %s)", async (replyFirst) => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    const publish = fake.handlers.get("workspace.v2.bootstrap")!;
    const ready = {
      ...bootstrap(),
      session: {
        ...bootstrap().session,
        state: "openedProvisional",
        openMode: "provisional",
        writable: false,
        provisional: true,
      },
    };
    publish({
      ...ready,
      capabilities: ["workspace.session.v2", "snapshot.package.v2"],
      session: { ...ready.session, state: "opening", phase: "starting" },
    });
    await Promise.resolve();
    expect(fake.request).not.toHaveBeenCalled();

    if (replyFirst) {
      // Echo the actual outbound operation identity through the public bridge.
      fake.request.mockImplementationOnce(async (_type, payload) => ({
        method: payload.method, wire: payload.wire, ok: true,
        result: { workspaceId: WORKSPACE_ID, sessionEpoch: 7, state: "openedProvisional" },
        error: null,
      }));
      await port.request({
        method: "workspace.switch",
        params: { targetWorkspaceId: WORKSPACE_ID, openMode: "writable" },
      });
      fake.request.mockClear();
    }
    publish(ready);
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(6));
    expect(fake.request.mock.calls.at(-1)?.[1].method).toBe("conflict.list");
    expect(fake.request.mock.calls.every(([, payload]) =>
      payload.wire.scope === "workspace"
      && payload.wire.workspaceId === WORKSPACE_ID
      && payload.wire.sessionEpoch === ready.session.sessionEpoch)).toBe(true);
    publish(ready);
    await Promise.resolve();
    expect(fake.request).toHaveBeenCalledTimes(6);
  });

  it("retries a failed projection on a later same-session bootstrap", async () => {
    let attempts = 0;
    const fake = fakeBridge(() => {
      if (++attempts === 1) throw new Error("sidecar temporarily unavailable");
      return { snapshots: bootstrap().snapshots, nextCursor: null };
    });
    const adapter = createWorkspaceV2HostAdapter(fake.bridge);
    const ready = { ...bootstrap(), snapshots: [], capabilities: [
      "workspace.session.v2", "snapshot.timeline.v2",
    ] };
    const publish = fake.handlers.get("workspace.v2.bootstrap")!;
    publish(ready);
    await vi.waitFor(() => expect(attempts).toBe(1));
    publish(ready);
    await vi.waitFor(() => expect(useWorkspaceProtectionStore().snapshots).toHaveLength(1));
    expect(attempts).toBe(2);
    publish(ready);
    await nextTick();
    expect(attempts).toBe(2);
    adapter.dispose();
  });

  it("does not let a late old-session failure reopen current hydration", async () => {
    const fake = fakeBridge(() => ({ snapshots: bootstrap().snapshots, nextCursor: null }));
    let rejectOld!: (error: Error) => void;
    fake.request.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }));
    const adapter = createWorkspaceV2HostAdapter(fake.bridge);
    const ready = { ...bootstrap(), snapshots: [], capabilities: [
      "workspace.session.v2", "snapshot.timeline.v2",
    ] };
    const publish = fake.handlers.get("workspace.v2.bootstrap")!;
    publish(ready);
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(1));
    const next = { ...ready, session: { ...ready.session, sessionEpoch: ready.session.sessionEpoch + 1 } };
    publish(next);
    rejectOld(new Error("old session failed late"));
    await vi.waitFor(() => expect(useWorkspaceProtectionStore().snapshots).toHaveLength(1));
    await nextTick();
    await nextTick();
    publish(next);
    await nextTick();
    expect(fake.request).toHaveBeenCalledTimes(2);
    adapter.dispose();
  });

  it("retains hydrated snapshots across an empty health bootstrap but accepts an empty list reply", async () => {
    let snapshots = [bootstrap().snapshots[0], { ...bootstrap().snapshots[0], snapshotId: NEW_SNAPSHOT_ID }];
    const fake = fakeBridge((payload) => {
      expect(payload.method).toBe("snapshot.list");
      return { snapshots, nextCursor: null };
    });
    const adapter = createWorkspaceV2HostAdapter(fake.bridge);
    const ready = { ...bootstrap(), snapshots: [], capabilities: [
      "workspace.session.v2", "snapshot.timeline.v2", "repository.settings.v2",
    ] };
    const publish = fake.handlers.get("workspace.v2.bootstrap")!;
    const protection = useWorkspaceProtectionStore();
    publish(ready);
    await vi.waitFor(() => expect(protection.snapshots).toHaveLength(2));
    protection.selectSnapshot(SNAPSHOT_ID);

    publish({ ...ready, workspaces: ready.workspaces.map((workspace) => ({
      ...workspace, pendingSync: true, lastKnownHealth: "degraded",
    })) });
    await nextTick();
    expect(useWorkspaceSessionStore().workspaces[0]?.lastKnownHealth).toBe("degraded");
    expect(protection.snapshots.map((snapshot) => snapshot.snapshotId)).toEqual([SNAPSHOT_ID, NEW_SNAPSHOT_ID]);
    expect(protection.selectedSnapshotId).toBe(SNAPSHOT_ID);
    expect(fake.request).toHaveBeenCalledTimes(1);

    snapshots = [];
    await adapter.port.request({ method: "snapshot.list", params: { cursor: null, limit: 50 } });
    expect(protection.snapshots).toEqual([]);
    expect(protection.selectedSnapshotId).toBeNull();
    adapter.dispose();
  });

  it.each([WORKSPACE_ID, "99999999-9999-4999-8999-999999999999"])(
    "resets and rehydrates snapshots for a new session in %s", async (workspaceId) => {
      let snapshots = [bootstrap().snapshots[0], { ...bootstrap().snapshots[0], snapshotId: NEW_SNAPSHOT_ID }];
      const fake = fakeBridge((payload) => {
        expect(payload.method).toBe("snapshot.list");
        return { snapshots, nextCursor: null };
      });
      const adapter = createWorkspaceV2HostAdapter(fake.bridge);
      const ready = { ...bootstrap(), snapshots: [], capabilities: ["workspace.session.v2", "snapshot.timeline.v2"] };
      const publish = fake.handlers.get("workspace.v2.bootstrap")!;
      const protection = useWorkspaceProtectionStore();
      publish(ready);
      await vi.waitFor(() => expect(protection.snapshots).toHaveLength(2));
      protection.selectSnapshot(SNAPSHOT_ID);

      snapshots = [{ ...bootstrap().snapshots[0], snapshotId: NEW_SNAPSHOT_ID }];
      publish({ ...ready,
        workspaces: ready.workspaces.map((workspace) => ({ ...workspace, workspaceId })),
        session: { ...ready.session, workspaceId, sessionEpoch: 8 },
      });
      expect(protection.snapshots).toEqual([]);
      expect(protection.selectedSnapshotId).toBeNull();
      await vi.waitFor(() => expect(protection.snapshots.map((snapshot) => snapshot.snapshotId)).toEqual([NEW_SNAPSHOT_ID]));
      expect(fake.request).toHaveBeenCalledTimes(2);
      expect(fake.request.mock.calls.at(-1)?.[1].wire).toMatchObject({ workspaceId, sessionEpoch: 8 });
      adapter.dispose();
    },
  );

  it("retains the inspected conflict apply action across same-session host bootstrap", async () => {
    const conflict = {
      conflictId: "conflict-1", itemId: "item-1", path: "orders", kind: "table",
      state: "pending", localSummary: "local", replicaSummary: "replica",
      baseSummary: "base", dependencies: [], selected: null,
    } as const;
    const fake = fakeBridge((payload) => {
      switch (payload.method) {
        case "conflict.list": return { conflicts: [{ conflictId: "conflict-1",
          state: "pending", createdAt: "2026-09-16T00:00:00Z", itemCount: 1 }], nextCursor: null };
        case "conflict.inspect": return { conflictId: "conflict-1", state: "pending", items: [conflict] };
        case "conflict.preview": return { planId: "plan-conflict", diagnostics: [], valid: true };
        default: throw new Error(`unexpected ${payload.method}`);
      }
    });
    const adapter = createWorkspaceV2HostAdapter(fake.bridge);
    const ready = { ...bootstrap(), capabilities: ["workspace.session.v2", "conflict.center.v2"] };
    const publish = fake.handlers.get("workspace.v2.bootstrap")!;
    publish(ready);
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(1));
    await adapter.port.request({ method: "conflict.inspect", params: { conflictId: "conflict-1" } });
    const protection = useWorkspaceProtectionStore();
    protection.chooseConflict("conflict-1", "item-1", "replica");
    await adapter.port.request({ method: "conflict.preview", params: {
      conflictId: "conflict-1", choices: [{ itemId: "item-1", kind: "table", side: "replica" }],
    } });
    const view = mount(ConflictCenterView);
    try {
      expect(view.get('[data-testid="conflict-apply"]').attributes("disabled")).toBeUndefined();
      publish(ready);
      await nextTick();
      expect(view.get('[data-testid="conflict-apply"]').attributes("disabled")).toBeUndefined();
      expect(protection.conflicts[0]?.selected).toBe("replica");
      expect(protection.conflictPlans["conflict-1"]?.planId).toBe("plan-conflict");
      await view.get('[data-testid="conflict-apply"]').trigger("click");
      expect(view.emitted("action")?.at(-1)?.[0]).toEqual({
        method: "conflict.apply",
        params: { planId: "plan-conflict" },
      });
    } finally {
      view.unmount();
      adapter.dispose();
    }
  });

  it("clears inspected conflict state on epoch rotation and rejects the stale bootstrap", async () => {
    const conflict = {
      conflictId: "conflict-1", itemId: "item-1", path: "orders", kind: "table",
      state: "pending", localSummary: "local", replicaSummary: "replica",
      baseSummary: "base", dependencies: [], selected: null,
    } as const;
    let listConflicts = [{ conflictId: "conflict-1",
      state: "pending", createdAt: "2026-09-16T00:00:00Z", itemCount: 1 }];
    const fake = fakeBridge((payload) => {
      switch (payload.method) {
        case "conflict.list": return { conflicts: listConflicts, nextCursor: null };
        case "conflict.inspect": return { conflictId: "conflict-1", state: "pending", items: [conflict] };
        case "conflict.preview": return { planId: "plan-conflict", diagnostics: [], valid: true };
        default: throw new Error(`unexpected ${payload.method}`);
      }
    });
    const adapter = createWorkspaceV2HostAdapter(fake.bridge);
    const ready = { ...bootstrap(), capabilities: ["workspace.session.v2", "conflict.center.v2"] };
    const publish = fake.handlers.get("workspace.v2.bootstrap")!;
    publish(ready);
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(1));
    await adapter.port.request({ method: "conflict.inspect", params: { conflictId: "conflict-1" } });
    const protection = useWorkspaceProtectionStore();
    protection.chooseConflict("conflict-1", "item-1", "replica");
    await adapter.port.request({ method: "conflict.preview", params: {
      conflictId: "conflict-1", choices: [{ itemId: "item-1", kind: "table", side: "replica" }],
    } });
    expect(protection.conflicts).toHaveLength(1);
    expect(protection.conflictPlans["conflict-1"]?.planId).toBe("plan-conflict");

    listConflicts = [];
    publish({ ...ready, session: { ...ready.session, sessionEpoch: 8 } });
    expect(protection.conflicts).toEqual([]);
    expect(protection.conflictSets).toEqual([]);
    expect(protection.conflictPlans).toEqual({});

    publish(ready);
    await Promise.resolve();
    expect(protection.conflicts).toEqual([]);
    expect(protection.conflictSets).toEqual([]);
    expect(protection.conflictPlans).toEqual({});
    adapter.dispose();
  });

  it("binds the closed host topics and strictly projects bootstrap state", () => {
    const fake = fakeBridge();
    const adapter = createWorkspaceV2HostAdapter(fake.bridge);

    expect([...fake.handlers.keys()].sort()).toEqual([
      "workspace.v2.bootstrap",
      "workspace.v2.event",
      "workspace.v2.reply",
    ]);
    fake.handlers.get("workspace.v2.bootstrap")!(bootstrap());

    const session = useWorkspaceSessionStore();
    const protection = useWorkspaceProtectionStore();
    expect(session.enabled).toBe(true);
    expect(session.activeWorkspaceId).toBe(WORKSPACE_ID);
    expect(session.workspaces[0]?.displayName).toBe("季度规划");
    expect(protection.snapshots[0]?.catalogRevision).toBe(3);
    expect(protection.retention).toBeNull();
    expect(protection.retentionHydrated).toBe(false);

    expect(() => fake.handlers.get("workspace.v2.bootstrap")!({
      ...bootstrap(),
      unknown: true,
    })).toThrow(/unknown or missing fields/);
    adapter.dispose();
    expect(fake.handlers.size).toBe(0);
  });

  it("sends typed method/params/wire and projects preview plans", async () => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    fake.handlers.get("workspace.v2.bootstrap")!(bootstrap());
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(6));
    fake.request.mockClear();

    await port.request({
      method: "snapshot.update",
      params: {
        snapshotId: SNAPSHOT_ID,
        action: "unpin",
        expectedCatalogRevision: 3,
      },
    });
    const firstPayload = fake.request.mock.calls[0]![1] as WorkspaceV2RequestPayload;
    expect(firstPayload).toMatchObject({
      method: "snapshot.update",
      params: {
        snapshotId: SNAPSHOT_ID,
        action: "unpin",
        expectedCatalogRevision: 3,
      },
      wire: {
        scope: "workspace",
        workspaceId: WORKSPACE_ID,
        sessionEpoch: 7,
        sequence: expect.any(Number),
      },
    });
    expect(useWorkspaceProtectionStore().snapshots.find(
      (snapshot) => snapshot.snapshotId === SNAPSHOT_ID,
    )).toMatchObject({
      pinned: false,
      catalogRevision: 4,
    });

    await port.request({
      method: "snapshot.previewRestore",
      params: { snapshotId: SNAPSHOT_ID, targetMode: "currentWorkspace" },
    });
    expect(useWorkspaceProtectionStore().restorePlan).toMatchObject({
      planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      protectionRequired: true,
    });
  });

  it("refreshes the snapshot timeline after creating a snapshot", async () => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    fake.handlers.get("workspace.v2.bootstrap")!(bootstrap());
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(6));
    fake.request.mockClear();

    await port.request({
      method: "snapshot.request",
      params: { trigger: "manual", urgency: "foreground" },
    });

    await vi.waitFor(() => {
      expect(useWorkspaceProtectionStore().snapshots[0]?.snapshotId).toBe(NEW_SNAPSHOT_ID);
    });
    expect(fake.request.mock.calls.map((call) => call[1].method)).toEqual([
      "snapshot.request",
      "snapshot.list",
    ]);
  });

  it("waits for the new bootstrap instead of refreshing with the restored old epoch", async () => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    fake.handlers.get("workspace.v2.bootstrap")!(bootstrap());
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(6));
    fake.request.mockClear();

    await port.request({
      method: "snapshot.previewRestore",
      params: { snapshotId: SNAPSHOT_ID, targetMode: "currentWorkspace" },
    });
    const planId = useWorkspaceProtectionStore().restorePlan?.planId;
    expect(planId).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");

    await port.request({
      method: "snapshot.applyRestore",
      params: { planId: planId!, confirmed: true },
    });

    expect(useWorkspaceProtectionStore().restorePlan).toBeNull();
    expect(fake.request.mock.calls.map((call) => call[1].method)).toEqual([
      "snapshot.previewRestore",
      "snapshot.applyRestore",
    ]);
  });

  it("checks the path history capability even when a host can still read trees", async () => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    const base = ["workspace.session.v2", "fileHistory.tree.v2"];
    const configure = fake.handlers.get("workspace.v2.bootstrap")!;
    const request = {
      method: "fileHistory.pathChanges", params: { documentId: "", keyword: "旧收据", cursor: "" },
    } as const;
    configure({ ...bootstrap(), capabilities: [...base, "fileHistory.pathChanges.v2"] });
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(2));
    await port.request(request);
    expect(fake.request.mock.calls.at(-1)?.[1]).toMatchObject(request);

    configure({ ...bootstrap(), capabilities: base });
    await expect(port.request(request)).rejects.toMatchObject({ code: "workspace.capability_unavailable" });
    expect(fake.request.mock.calls.filter(([, msg]) => msg.method === request.method)).toHaveLength(1);
  });

  it("fails closed before sending methods whose production capability is absent", async () => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    fake.handlers.get("workspace.v2.bootstrap")!({
      ...bootstrap(),
      capabilities: ["workspace.session.v2"],
    });

    expect(useWorkspaceProtectionStore().retentionHydrated).toBe(false);
    await expect(port.request({
      method: "snapshot.list",
      params: { cursor: null, limit: 50 },
    })).rejects.toMatchObject({ code: "workspace.capability_unavailable" });
    expect(fake.request).not.toHaveBeenCalled();

    await port.request({ method: "workspace.list", params: {} });
    expect(fake.request).toHaveBeenCalledOnce();
  });

  it("routes history restore only through its dedicated capability", async () => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    fake.handlers.get("workspace.v2.bootstrap")!(bootstrap());
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(6));
    fake.request.mockClear();

    const preview = await port.request({
      method: "history.previewRestore",
      params: {
        collection: "orders",
        itemId: "row-1",
        targetRevision: "revision-1",
        scope: "row",
        field: null,
      },
    });
    expect(preview.token).toBe("restore-token");
    expect(fake.request.mock.calls[0]![1].method)
      .toBe("history.previewRestore");

    fake.handlers.get("workspace.v2.bootstrap")!({
      ...bootstrap(),
      capabilities: [
        "workspace.session.v2",
        "repository.settings.v2",
      ],
    });
    await expect(port.request({
      method: "history.previewRestore",
      params: {
        collection: "orders",
        itemId: "row-1",
        targetRevision: "revision-1",
        scope: "row",
        field: null,
      },
    })).rejects.toMatchObject({
      code: "workspace.capability_unavailable",
    });
    expect(fake.request).toHaveBeenCalledOnce();
  });

  it("keeps global package inspection available without an active workspace", async () => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    fake.handlers.get("workspace.v2.bootstrap")!({
      ...bootstrap(),
      capabilities: ["workspace.session.v2", "snapshot.package.v2"],
      session: {
        ...bootstrap().session,
        workspaceId: null,
        sessionEpoch: 0,
        state: "closed",
        openMode: "readOnly",
        writable: false,
      },
    });

    await port.request({
      method: "snapshot.inspectPackage",
      params: {
        pathGrant: "host-picker://snapshot-import",
        credential: null,
      },
    });
    const payload = fake.request.mock.calls[0]![1] as WorkspaceV2RequestPayload;
    expect(payload.wire).toMatchObject({ scope: "global", sequence: 1 });
    expect(useWorkspaceProtectionStore().snapshotPackagePlan?.encrypted).toBe(true);
  });

  it("rotates to the broker-created session and projects global relocation", async () => {
    const fake = fakeBridge();
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    fake.handlers.get("workspace.v2.bootstrap")!(bootstrap());
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(6));
    fake.request.mockClear();

    await port.request({
      method: "snapshot.openAsNewWorkspace",
      params: { snapshotId: SNAPSHOT_ID },
    });
    expect(useWorkspaceSessionStore()).toMatchObject({
      activeWorkspaceId: "99999999-9999-4999-8999-999999999999",
      sessionEpoch: 8,
    });
    const openPayload = fake.request.mock.calls.find(
      (call) => call[1].method === "snapshot.openAsNewWorkspace",
    )![1] as WorkspaceV2RequestPayload;
    expect(openPayload.wire).toMatchObject({
      scope: "workspace",
      workspaceId: WORKSPACE_ID,
      sessionEpoch: 7,
    });
    expect(fake.request).toHaveBeenCalledTimes(1);
    fake.handlers.get("workspace.v2.bootstrap")!({
      ...bootstrap(),
      session: {
        ...bootstrap().session,
        workspaceId: "99999999-9999-4999-8999-999999999999",
        sessionEpoch: 8,
      },
    });
    await vi.waitFor(() => expect(fake.request).toHaveBeenCalledTimes(7));
    fake.request.mockClear();

    await port.request({
      method: "workspace.storage.apply",
      params: {
        planId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        confirmation: "季度规划",
      },
    });
    const applyPayload = fake.request.mock.calls.at(-1)![1] as WorkspaceV2RequestPayload;
    expect(applyPayload.wire).toMatchObject({ scope: "global" });
    expect(useWorkspaceProtectionStore().storage?.location)
      .toBe("E:\\Workspaces\\Quarter");
  });

  it("reloads the restored document tree, then retires the session on close", async () => {
    const documentId = "22222222-2222-4222-8222-222222222222";
    const historicalRevisionId = "66666666-6666-4666-8666-666666666666";
    const restoredRevisionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const fake = fakeBridge(payload => {
      switch (payload.method) {
        case "fileHistory.restore":
          return { revisionId: restoredRevisionId, revisionOrdinal: 4, localSequence: null, formalVersion: 4 };
        case "fileHistory.readTree":
          return { documentId, effectiveRevisionId: restoredRevisionId, revisions: [] };
        case "workspace.close":
          return { workspaceId: null, sessionEpoch: 8, state: "closed" };
        default:
          throw new Error(`unexpected request ${payload.method}`);
      }
    });
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(bootstrap().capabilities);
    session.applySession(bootstrap().session);
    const protection = useWorkspaceProtectionStore();
    await port.request({ method: "fileHistory.restore", params: {
      documentId, historicalRevisionId, expectedEffectiveRevisionId: "33333333-3333-4333-8333-333333333333",
    } });
    await vi.waitFor(() => expect(protection.fileTrees[documentId]?.effectiveRevisionId).toBe(restoredRevisionId));
    expect(fake.request.mock.calls.map(([, payload]) => payload.method)).toEqual(["fileHistory.restore", "fileHistory.readTree"]);
    await port.request({ method: "workspace.close", params: { reason: "user" } });
    expect(session.activeWorkspaceId).toBeNull();
    expect(session.writable).toBe(false);
  });

  it("projects catalog session and snapshot events only for the active epoch", () => {
    const catalog = JSON.parse(readFileSync(resolve(import.meta.dirname,
      "../../../../contracts/v2/fixtures/rpc-catalog.json"), "utf8")) as {
        eventCases: Array<{ topic: string; wire: { sessionEpoch: number; sequence: number }; payload: Record<string, unknown> }>;
      };
    const fake = fakeBridge();
    createWorkspaceV2HostAdapter(fake.bridge);
    const pending = { conflictId: "first", itemId: "item", path: "orders", kind: "table", state: "pending",
      localSummary: "local", replicaSummary: "replica", baseSummary: "base", dependencies: [], selected: null };
    fake.handlers.get("workspace.v2.bootstrap")!({ ...bootstrap(), conflicts: [pending, { ...pending, conflictId: "second" }] });
    const project = fake.handlers.get("workspace.v2.event")!;
    const sessionEvent = catalog.eventCases.find(entry => entry.topic === "workspace.session.changed")!;
    const snapshotEvent = catalog.eventCases.find(entry => entry.topic === "snapshot.changed")!;
    const protection = useWorkspaceProtectionStore();
    const session = useWorkspaceSessionStore();
    project({ ...sessionEvent, payload: { ...sessionEvent.payload, state: "openedReadOnly" } });
    expect(session).toMatchObject({ sessionState: "openedReadOnly", writable: false });
    const changed = { ...snapshotEvent, payload: { ...snapshotEvent.payload,
      snapshotId: SNAPSHOT_ID, integrity: "corrupt" } };
    project({ ...changed, wire: { ...snapshotEvent.wire, sessionEpoch: 6 } });
    expect(protection.snapshots[0]?.integrity).toBe("verified");
    project(changed);
    expect(protection.snapshots[0]?.integrity).toBe("corrupt");
    const conflict = catalog.eventCases.find(entry => entry.topic === "conflict.changed")!;
    project({ ...conflict, payload: { conflictId: "second", state: "resolved" } });
    expect(protection.conflicts.map(item => [item.conflictId, item.state])).toEqual([["first", "pending"], ["second", "resolved"]]);
  });

  it("projects replica.changed into live storage health and verification", () => {
    const fake = fakeBridge();
    createWorkspaceV2HostAdapter(fake.bridge);
    fake.handlers.get("workspace.v2.bootstrap")!({
      ...bootstrap(),
      storage: {
        location: "D:\\Workspaces\\Quarter",
        activityRoot: "C:\\VibeTable\\Activity\\Quarter",
        mode: "mirrored",
        provider: "fixed",
        health: "healthy",
        logicalSize: 4096,
        physicalSize: 2048,
        reclaimableSize: 0,
        encryption: "convenient",
        keyVersion: 1,
        pendingSync: false,
        replicaVerified: true,
      },
    });
    const event = (
      sequence: number,
      syncState: "pending" | "replicated",
      pendingSync: boolean,
    ) => ({
      contractVersion: "2.0",
      topic: "replica.changed",
      wire: {
        scope: "workspace",
        workspaceId: WORKSPACE_ID,
        sessionEpoch: 7,
        operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        sequence,
      },
      payloadModel: "ReplicaChangedEvent",
      payloadSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          syncState: { type: "string" },
          pendingSync: { type: "boolean" },
        },
        required: ["syncState", "pendingSync"],
      },
      payload: { syncState, pendingSync },
    });

    fake.handlers.get("workspace.v2.event")!(event(1, "pending", true));
    expect(useWorkspaceProtectionStore().storage).toMatchObject({
      health: "attention",
      pendingSync: true,
      replicaVerified: false,
    });
    fake.handlers.get("workspace.v2.event")!(event(2, "replicated", false));
    expect(useWorkspaceProtectionStore().storage).toMatchObject({
      health: "healthy",
      pendingSync: false,
      replicaVerified: true,
    });
  });

  it("projects every durable repository result family into its owning store", async () => {
    const retention = {
      contractVersion: "2.0",
      policyRevision: 2,
      snapshotDays: 30,
      snapshotCount: 20,
      snapshotBuckets: ["daily"],
      fileRevisionDays: 30,
      fileRevisionCount: 20,
      fileRevisionBuckets: ["weekly"],
      trashMonths: 3,
      repositoryLimitBytes: null,
    } as const;
    const storagePlan = {
      planId: "plan-storage",
      workspaceId: WORKSPACE_ID,
      action: "relocate",
      source: { selectedRoot: "D:\\Old", activityRoot: null, mode: "direct" },
      target: { selectedRoot: "E:\\New", activityRoot: null, mode: "direct" },
      bytesToCopy: 4096,
      requiresClosedSession: true,
      warnings: [],
      expiresAt: "2026-08-13T00:00:00Z",
      verificationReceiptId: null,
    } as const;
    const conflict = {
      conflictId: "conflict-1",
      itemId: "item-1",
      path: "orders",
      kind: "table",
      state: "pending",
      localSummary: "local",
      replicaSummary: "replica",
      baseSummary: "base",
      dependencies: [],
      selected: null,
    } as const;
    const fake = fakeBridge((payload) => {
      switch (payload.method) {
        case "workspace.list": return { workspaces: bootstrap().workspaces };
        case "workspace.create": return { workspaceId: WORKSPACE_ID, status: "created" };
        case "workspace.register": return { workspaceId: WORKSPACE_ID, status: "registered" };
        case "workspace.planDelete": return { planId: "plan-delete", displayName: "季度规划", requiresTypedName: true };
        case "workspace.storage.preview": return storagePlan;
        case "workspace.remove": return { workspaceId: "workspace-old", status: "removed" };
        case "snapshot.inspect": return { snapshotId: SNAPSHOT_ID, state: "repairing", integrity: "repairing" };
        case "snapshot.previewExtract": return { planId: "plan-extract", displayName: "brief.docx", size: 1024, expiresAt: "2026-08-13T00:00:00Z" };
        case "snapshot.applyExtract": return { operationId: payload.wire.operationId, state: "succeeded" };
        case "repository.verify": return { state: "corrupt", snapshotCount: 2, objectCount: 8, corruptSnapshotIds: [SNAPSHOT_ID] };
        case "repository.previewKeyRotation": return { planId: "plan-key", expiresAt: "2026-08-13T00:00:00Z", protectionRequired: true };
        case "repository.applyKeyRotation": return { operationId: payload.wire.operationId, state: "hostRestartRequired", newRecoveryKeyAvailable: false };
        case "fileHistory.readTree": return { documentId: "document-1", effectiveRevisionId: null, revisions: [] };
        case "fileHistory.listPendingChanges": return { changes: [] };
        case "fileHistory.queryDocuments": return { documents: [], nextCursor: null, topologyRevision: 4 };
        case "fileHistory.applyPendingChange": return { changeId: "change-1", state: "dismissed", document: null };
        case "retention.get": return retention;
        case "retention.status": return {
          repositoryUsageBytes: 1024, repositoryLimitBytes: null,
          automaticSnapshotsPaused: false, warningCode: null,
          integrityStatus: "unknown", integrityFailure: null,
          lastIncrementalCheckAt: null, lastFullCheckAt: null,
          maintenanceFailure: null, maintenanceFailureStage: null,
          lastMaintenanceFailureAt: null,
        };
        case "retention.plan": return { planId: "plan-retention", reclaimableBytes: 512, blockedReasons: [] };
        case "retention.apply": return { deletedObjects: 2, reclaimedBytes: 512 };
        case "replica.status": return { coordinationStrength: "advisory", syncState: "syncing", pendingSync: true };
        case "conflict.list": return { conflicts: [{ conflictId: "conflict-1", state: "pending", createdAt: "2026-08-13T00:00:00Z", itemCount: 1 }], nextCursor: null };
        case "conflict.inspect": return { conflictId: "conflict-1", state: "pending", items: [conflict] };
        case "conflict.preview": return { planId: "plan-conflict", diagnostics: [], valid: true };
        case "conflict.apply": return { operationId: payload.wire.operationId, state: "applied", recoverySnapshotIds: [SNAPSHOT_ID] };
        default: throw new Error(`unexpected method ${payload.method}`);
      }
    });
    const { port } = createWorkspaceV2HostAdapter(fake.bridge);
    const session = useWorkspaceSessionStore();
    session.configureCapabilities(bootstrap().capabilities);
    session.setWorkspaces(bootstrap().workspaces);
    session.applySession(bootstrap().session);
    const protection = useWorkspaceProtectionStore();
    protection.setSnapshots(bootstrap().snapshots);
    protection.setStorage({
      location: "D:\\Old", activityRoot: "C:\\Activity", mode: "mirrored",
      provider: "fixed", health: "healthy", logicalSize: 4096, physicalSize: 2048,
      reclaimableSize: 0, encryption: "protected", keyVersion: 1,
      pendingSync: false, replicaVerified: true,
    });

    await port.request({ method: "workspace.create", params: { displayName: "新工作区", encryptionMode: "convenient", locationPolicy: "managedDefault", selectedRootGrant: null, storageMode: "direct", userMarkedSync: false } });
    await port.request({ method: "workspace.register", params: { selectedRootGrant: "host-picker://workspace-root" } });
    await port.request({ method: "workspace.planDelete", params: { workspaceId: WORKSPACE_ID } });
    expect(session.deletePlan?.planId).toBe("plan-delete");
    await port.request({ method: "workspace.storage.preview", params: { workspaceId: WORKSPACE_ID, action: "relocate", targetMode: "direct", selectedRootGrant: "host-picker://workspace-root" } });
    expect(protection.storagePlan?.target.selectedRoot).toBe("E:\\New");
    await port.request({ method: "workspace.remove", params: { workspaceId: "workspace-old" } });
    await port.request({ method: "snapshot.inspect", params: { snapshotId: SNAPSHOT_ID } });
    expect(protection.snapshots[0]?.integrity).toBe("repairing");
    await port.request({ method: "snapshot.previewExtract", params: { snapshotId: SNAPSHOT_ID, documentId: "document-1" } });
    await port.request({ method: "snapshot.applyExtract", params: { planId: "plan-extract", pathGrant: "host-picker://snapshot-extract" } });
    expect(protection.extractPlan).toBeNull();
    await port.request({ method: "repository.verify", params: {} });
    await port.request({ method: "repository.previewKeyRotation", params: {} });
    await port.request({ method: "repository.applyKeyRotation", params: { planId: "plan-key", confirmed: true, targetMode: "protected" } });
    expect(protection.keyRotationPlan).toBeNull();
    await port.request({ method: "fileHistory.readTree", params: { documentId: "document-1" } });
    await port.request({ method: "fileHistory.queryDocuments", params: { logic: "and", filters: [], sort: [], limit: 50, cursor: null } });
    await port.request({ method: "fileHistory.applyPendingChange", params: { changeId: "change-1", action: "dismiss", documentId: null, expectedEffectiveRevisionId: null } });
    await port.request({ method: "retention.get", params: {} });
    await port.request({ method: "retention.status", params: {} });
    await port.request({ method: "retention.plan", params: {} });
    await port.request({ method: "retention.apply", params: { planId: "plan-retention" } });
    await port.request({ method: "replica.status", params: {} });
    await port.request({ method: "conflict.list", params: { cursor: null, limit: 50 } });
    await port.request({ method: "conflict.inspect", params: { conflictId: "conflict-1" } });
    await port.request({ method: "conflict.preview", params: { conflictId: "conflict-1", choices: [{ itemId: "item-1", kind: "table", side: "local" }] } });
    await port.request({ method: "conflict.apply", params: { planId: "plan-conflict" } });
    await vi.waitFor(() => expect(protection.retention?.policyRevision).toBe(2));
    expect(protection.conflicts[0]?.itemId).toBe("item-1");
    expect(protection.repositoryVerification?.state).toBe("corrupt");
  });

  it("rejects an event whose payload values violate its closed schema", () => {
    const fake = fakeBridge();
    createWorkspaceV2HostAdapter(fake.bridge);
    fake.handlers.get("workspace.v2.bootstrap")!(bootstrap());

    expect(() => fake.handlers.get("workspace.v2.event")!({
      contractVersion: "2.0",
      topic: "replica.changed",
      wire: {
        scope: "workspace",
        workspaceId: WORKSPACE_ID,
        sessionEpoch: 7,
        operationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        sequence: 1,
      },
      payloadModel: "ReplicaChangedEvent",
      payloadSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          syncState: { type: "string" },
          pendingSync: { type: "boolean" },
        },
        required: ["syncState", "pendingSync"],
      },
      payload: { syncState: "replicated", pendingSync: "not-a-boolean" },
    })).toThrow(/invalid type/);
  });
});
