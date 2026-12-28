export function installBridgeDiagnosticsInPage() {
  if (window.__vibetableE2EBridgeDiagnostics?.installed) return;

  const diagnostics = {
    installed: true,
    installedAt: new Date().toISOString(),
    requests: [],
    notifications: [],
    roundTrips: [],
    recentCompleted: [],
    failures: [],
    catalogReadSettlements: [],
    retiredRequests: [],
    // Redacted identity for retired requests so a late terminal still reports
    // which request failed; shares the retirement ledger bound so eviction
    // stays fail closed instead of retaining identity indefinitely.
    retiredAssociations: [],
    inboundRevisions: [],
    taskStates: [],
    replicaObservations: [],
    diagnosticCursor: 0,
    pending: {},
    workspaceSession: null,
    maxWorkspaceSequence: 0,
    dialogFocus: {
      cursor: 0,
      events: [],
    },
  };
  const webview = window.chrome.webview;
  const maxEntries = 200;
  const pushBounded = (items, value, onEvicted) => {
    items.push(value);
    if (items.length <= maxEntries) return;
    const evicted = items.shift();
    onEvicted?.(evicted);
  };
  const pushDiagnostic = (items, value) => {
    diagnostics.diagnosticCursor += 1;
    pushBounded(items, {
      cursor: diagnostics.diagnosticCursor,
      ...value,
    });
  };
  window.addEventListener?.("vibetable:bridge-request-retired", event => {
    const detail = event?.detail;
    const request = diagnostics.pending[detail?.requestId];
    if (!request || !request.retirementScope
      || request.requestType !== detail.requestType
      || request.retirementScope.workspaceId !== detail.workspaceId
      || request.retirementScope.sessionEpoch !== detail.sessionEpoch) return;
    delete diagnostics.pending[detail.requestId];
    pushDiagnostic(diagnostics.retiredRequests, {
      requestId: detail.requestId,
      requestType: detail.requestType,
      workspaceId: detail.workspaceId,
      sessionEpoch: detail.sessionEpoch,
      outcome: "workspace-retired",
    });
    pushBounded(diagnostics.retiredAssociations, {
      requestId: request.requestId,
      requestType: request.requestType,
      payloadShape: request.payloadShape,
      startedAt: request.startedAt,
      startedMonotonicMs: request.startedMonotonicMs,
    });
  });
  const dialogFocusTargets = new Set(["attachment", "json"]);
  const dialogFocusPendingReasons = new Set(["grid", "row", "cell", "focus-rejected"]);
  const dialogFocusCancellationReasons = new Set([
    "scope",
    "window",
    "external",
    "disposed",
    "stale",
  ]);
  const dialogFocusRestoreTargets = new Set(["captured", "reprojected"]);
  const hasExactKeys = (value, expected) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const keys = Object.keys(value);
    return keys.length === expected.length && expected.every((key) => keys.includes(key));
  };
  window.addEventListener?.("vibetable:e2e-dialog-focus-outcome", (event) => {
    const detail = event?.detail;
    if (!Number.isSafeInteger(detail?.leaseId) || detail.leaseId <= 0) return;
    if (!dialogFocusTargets.has(detail.target)) return;
    let outcome = null;
    if ((detail.state === "claimed" || detail.state === "released")
      && hasExactKeys(detail, ["leaseId", "state", "target"])) {
      outcome = { state: detail.state };
    } else if (detail.state === "restored"
      && hasExactKeys(detail, ["leaseId", "state", "target", "via"])
      && dialogFocusRestoreTargets.has(detail.via)) {
      outcome = { state: detail.state, via: detail.via };
    } else if (detail.state === "pending"
      && hasExactKeys(detail, ["leaseId", "state", "target", "reason"])
      && dialogFocusPendingReasons.has(detail.reason)) {
      outcome = { state: detail.state, reason: detail.reason };
    } else if (detail.state === "cancelled"
      && hasExactKeys(detail, ["leaseId", "state", "target", "reason"])
      && dialogFocusCancellationReasons.has(detail.reason)) {
      outcome = { state: detail.state, reason: detail.reason };
    }
    if (outcome === null) return;
    diagnostics.dialogFocus.cursor += 1;
    pushBounded(diagnostics.dialogFocus.events, {
      cursor: diagnostics.dialogFocus.cursor,
      leaseId: detail.leaseId,
      target: detail.target,
      ...outcome,
    });
  });
  const messageLength = (message) => typeof message === "string"
    ? message.length
    : null;
  const diagnosticCodes = new Set([
    "BACKEND_UNAVAILABLE",
    "BAD_PAYLOAD",
    "BAD_WORKSPACE_SCOPE",
    "CANCELLED",
    "CAPABILITY_NOT_PUBLIC",
    "DASHBOARD_CANCELLED",
    "DOCUMENT_LIST_FAILED",
    "DOCUMENT_LIST_INVALID",
    "PRODUCT_DATA_FAILED",
    "QUERY_CANCELLED",
    "PLUGIN_REQUEST_CANCELLED",
    "realtime.stopped",
    "SCHEMA_LIFECYCLE_CANCELLED",
    "SCHEMA_LIFECYCLE_TIMEOUT",
    "UNKNOWN_TYPE",
    "UNKNOWN_V2_METHOD",
    "WORKSPACE_ERROR",
    "dashboard_edit_conflict",
    "history.field_not_found",
    "preset_edit_conflict",
    "retention.policy_revision_stale",
    "snapshot.package_invalid",
    "workspace.internal_failed",
    "workspace.operation_conflict",
    "workspace.operation_failed",
    "workspace.scope_required",
    "workspace.sequence_stale",
    "workspace.session_epoch_stale",
    "workspace.session_stale",
  ]);
  const stableCode = (value) => diagnosticCodes.has(value) ? value : null;
  const supersededCatalogReads = [];
  const completedCatalogReads = [];
  const validCatalogScope = request => request.requestType === "plugin.catalog.list"
    && typeof request.catalogProjectKey === "string" && request.catalogProjectKey.length > 0
    && typeof request.retirementScope?.workspaceId === "string" && request.retirementScope.workspaceId.length > 0
    && Number.isSafeInteger(request.retirementScope.sessionEpoch) && request.retirementScope.sessionEpoch > 0;
  const sameCatalogScope = (left, right) => validCatalogScope(left) && validCatalogScope(right)
    && left.catalogProjectKey === right.catalogProjectKey
    && left.retirementScope.workspaceId === right.retirementScope.workspaceId
    && left.retirementScope.sessionEpoch === right.retirementScope.sessionEpoch;
  const reconcileCatalogReads = () => {
    for (let index = supersededCatalogReads.length - 1; index >= 0; index -= 1) {
      const candidate = supersededCatalogReads[index];
      const authority = completedCatalogReads.find(read => sameCatalogScope(candidate.request, read)
        && read.startedMonotonicMs > candidate.failedMonotonicMs);
      if (!authority) continue;
      const failureIndex = diagnostics.failures.findIndex(failure => failure.cursor === candidate.failure.cursor);
      if (failureIndex < 0) { supersededCatalogReads.splice(index, 1); continue; }
      diagnostics.failures.splice(failureIndex, 1);
      pushBounded(diagnostics.catalogReadSettlements, { ...candidate.failure,
        outcome: "superseded-reconciled", authorityRequestId: authority.requestId,
        scope: { ...candidate.request.retirementScope } });
      supersededCatalogReads.splice(index, 1);
    }
  };

  // Bounded host-side failure classifier (for example the exception type behind
  // realtime.stopped) so failure artifacts stay diagnosable without accepting
  // arbitrary host strings into artifacts.
  const boundedDetail = (value) => typeof value === "string"
    && value.length > 0
    && value.length <= 64
    ? value
    : null;
  // Mutation outcomes carry a closed kind vocabulary (grid query paths plus
  // the shared error kinds); gate recordings to it like diagnosticCodes.
  const mutationKinds = new Set([
    "query",
    "query.cursor",
    "backend_unavailable",
    "cancelled",
    "unknown",
  ]);
  const stableMutationKind = (value) => mutationKinds.has(value) ? value : null;
  // The outbound bridge is the authority for request type names. Reuse the
  // bounded, sanitized observation ledger as a dynamic closed catalog so new
  // protocol operations remain diagnosable without accepting arbitrary host
  // strings into artifacts.
  const stableOperation = (value) => typeof value === "string"
    && (
      diagnostics.requests.some(request => request.requestType === value)
      || diagnostics.notifications.some(notification => notification.requestType === value)
    )
    ? value
    : null;
  const describePayload = (requestPayload) => requestPayload
    && typeof requestPayload === "object"
    && !Array.isArray(requestPayload)
    ? Object.fromEntries(Object.entries(requestPayload).map(([key, value]) => [
      key,
      typeof value === "string"
        ? { kind: "string", length: value.length }
        : Array.isArray(value)
          ? { kind: "array", length: value.length }
          : { kind: value === null ? "null" : typeof value },
    ]))
    : null;
  const originalPostMessage = webview.postMessage.bind(webview);
  webview.postMessage = (...args) => {
    const candidate = args[0];
    let message = candidate;
    if (typeof candidate === "string") {
      try { message = JSON.parse(candidate); } catch { message = null; }
    }
    const workspaceWires = [
      message?.scope,
      message?.wire,
      message?.payload?.wire,
    ].filter((wire, index, values) =>
      wire?.scope === "workspace"
      && Number.isSafeInteger(wire.sequence)
      && values.indexOf(wire) === index,
    );
    if (workspaceWires.length > 0) {
      diagnostics.maxWorkspaceSequence = Math.max(
        diagnostics.maxWorkspaceSequence,
        ...workspaceWires.map(wire => wire.sequence),
      );
    }
    if (message?.requestId && message?.type) {
      const payloadShape = describePayload(message.payload);
      const request = {
        requestId: message.requestId,
        requestType: message.type === "workspace.v2.request"
          && typeof message.payload?.method === "string"
          ? message.payload.method
          : message.type,
        payloadShape,
        ...(message.type === "plugin.catalog.list" && typeof message.payload?.projectKey === "string"
          ? { catalogProjectKey: message.payload.projectKey } : {}),
        ...((message.type === "dashboard.listRequested" || message.type === "dashboard.manifestRequested"
          || message.type === "settings.readWorkCalendar" || message.type === "gridState.get"
          || message.type === "lookup.query" || message.type === "table.queryRequested"
          || message.type === "plugin.catalog.list" || message.type === "plugin.audit.list"
          || message.type === "plugin.audit.page"
          || message.type === "plugin.cleanup.listPending")
          && message.scope?.scope === "workspace" ? {
            retirementScope: {
              workspaceId: message.scope.workspaceId,
              sessionEpoch: message.scope.sessionEpoch,
            },
          } : {}),
        startedAt: new Date().toISOString(),
        startedMonotonicMs: performance.now(),
      };
      pushBounded(diagnostics.requests, request, (evicted) => {
        if (diagnostics.pending[evicted.requestId] === evicted) {
          delete diagnostics.pending[evicted.requestId];
        }
      });
      diagnostics.pending[message.requestId] = request;
    } else if (message?.type) {
      const recoveryWindow = window.__vibetableE2ESidecarRecoveryFailureWindow;
      pushDiagnostic(diagnostics.notifications, {
        requestType: message.type,
        payloadShape: describePayload(message.payload),
        startedAt: new Date().toISOString(),
        recoveryOwnerToken: message.type === "table.selected"
          && message.payload?.table === recoveryWindow?.tableId
          ? recoveryWindow.ownerToken
          : null,
      });
    }
    return originalPostMessage(...args);
  };
  webview.addEventListener("message", (event) => {
    let message = event.data;
    if (typeof message === "string") {
      try { message = JSON.parse(message); } catch { return; }
    }
    const inboundWire = message?.wire ?? message?.payload?.wire;
    if (
      inboundWire?.scope === "workspace"
      && Number.isSafeInteger(inboundWire.sequence)
    ) {
      diagnostics.maxWorkspaceSequence = Math.max(
        diagnostics.maxWorkspaceSequence,
        inboundWire.sequence,
      );
    }
    if (message?.type === "workspace.v2.bootstrap") {
      const session = message.payload?.session;
      diagnostics.workspaceSession =
        typeof session?.workspaceId === "string"
        && Number.isSafeInteger(session?.sessionEpoch)
        && session.sessionEpoch > 0
          ? {
              workspaceId: session.workspaceId,
              sessionEpoch: session.sessionEpoch,
            }
          : null;
    }
    const replicaEvent = message?.type === "workspace.v2.event"
      && message.payload?.topic === "replica.changed";
    const replicaReply = message?.type === "workspace.v2.response"
      && message.payload?.method === "replica.status" && message.payload?.ok === true;
    if (replicaEvent || replicaReply) {
      const value = replicaEvent ? message.payload.payload : message.payload.result;
      const wire = message.payload.wire;
      pushBounded(diagnostics.replicaObservations, {
        at: new Date().toISOString(),
        source: replicaEvent ? "replica.changed" : "replica.status",
        workspaceId: typeof wire?.workspaceId === "string" ? wire.workspaceId.slice(0, 64) : null,
        sessionEpoch: Number.isSafeInteger(wire?.sessionEpoch) ? wire.sessionEpoch : null,
        syncState: ["localOnly", "pending", "syncing", "replicated", "failed"].includes(value?.syncState)
          ? value.syncState : null,
        pendingSync: typeof value?.pendingSync === "boolean" ? value.pendingSync : null,
      });
    }
    const rawRequestId = typeof message?.requestId === "string"
      ? message.requestId
      : null;
    const request = rawRequestId
      ? diagnostics.pending[rawRequestId]
      : null;
    const isFailure = message?.type === "operation.failed"
      || message?.type === "document.operationFailed"
      || message?.ok === false
      || message?.payload?.ok === false;
    if (!request) {
      // Host-driven dataset/schema notifications decide revision-floor
      // acceptance in the renderer; record their protocol revisions (same
      // trust level as request ids) so stale-snapshot loops stay diagnosable.
      const revisionPayload = message?.payload?.revision;
      if (typeof message?.type === "string"
        && (message.type.startsWith("table.")
          || message.type === "data.changed"
          || message.type === "realtime.recovered")) {
        pushBounded(diagnostics.inboundRevisions, {
          type: message.type,
          at: new Date().toISOString(),
          schemaRevision: typeof revisionPayload?.schemaRevision === "string"
            ? revisionPayload.schemaRevision.slice(0, 64) : null,
          dataRevision: typeof revisionPayload?.dataRevision === "number"
            ? revisionPayload.dataRevision
            : (typeof revisionPayload?.dataRevision === "string"
              ? revisionPayload.dataRevision.slice(0, 32) : null),
          sessionTail: typeof revisionPayload?.databaseSessionId === "string"
            ? revisionPayload.databaseSessionId.slice(-12) : null,
          columns: Array.isArray(message.payload?.columns)
            ? message.payload.columns.length : null,
          table: typeof message.payload?.table === "string"
            ? message.payload.table.slice(0, 64) : null,
        });
      }
      // Host-owned task.changed envelopes drive renderer task progress; keep
      // their stable protocol identity timeline so failed jobs stay diagnosable
      // without retaining task messages, cursors, or raw payload data.
      if (message?.type === "task.changed") {
        const task = message.payload;
        pushBounded(diagnostics.taskStates, {
          at: new Date().toISOString(),
          taskId: typeof task?.taskId === "string" ? task.taskId : null,
          taskType: typeof task?.taskType === "string" ? task.taskType : null,
          state: typeof task?.state === "string" ? task.state : null,
          progress: typeof task?.progress === "number" && Number.isFinite(task.progress)
            ? task.progress
            : null,
          sequence: Number.isSafeInteger(task?.sequence) ? task.sequence : null,
          occurredAt: typeof task?.occurredAt === "string" ? task.occurredAt : null,
          errorCode: typeof task?.error?.code === "string" ? task.error.code : null,
        });
      }
      if (isFailure) {
        let completedRequest = null;
        for (let index = diagnostics.recentCompleted.length - 1; index >= 0; index -= 1) {
          if (diagnostics.recentCompleted[index].requestId === rawRequestId) {
            completedRequest = diagnostics.recentCompleted[index];
            break;
          }
        }
        let retiredRequest = null;
        if (completedRequest === null) {
          for (let index = diagnostics.retiredAssociations.length - 1; index >= 0; index -= 1) {
            if (diagnostics.retiredAssociations[index].requestId === rawRequestId) {
              retiredRequest = diagnostics.retiredAssociations[index];
              break;
            }
          }
        }
        const associatedRequest = completedRequest ?? retiredRequest;
        const rawMessage = message?.payload?.message
          ?? message?.payload?.error?.message
          ?? message?.error?.message
          ?? null;
        pushDiagnostic(diagnostics.failures, {
          requestId: rawRequestId,
          requestType: associatedRequest?.requestType ?? null,
          payloadShape: associatedRequest?.payloadShape ?? null,
          responseType: message?.type ?? null,
          code: stableCode(message?.payload?.code
            ?? message?.payload?.error?.code
            ?? message?.error?.code
            ?? null),
          messageLength: messageLength(rawMessage),
          detail: boundedDetail(message?.payload?.detail ?? message?.error?.detail ?? null),
          mutationKind: stableMutationKind(
            message?.payload?.mutationResult?.kind ?? message?.payload?.error?.kind ?? null),
          operation: stableOperation(message?.payload?.operation),
          startedAt: associatedRequest?.startedAt ?? null,
          finishedAt: new Date().toISOString(),
          durationMs: associatedRequest === null
            ? null
            : Math.round((performance.now() - associatedRequest.startedMonotonicMs) * 100) / 100,
        });
      }
      return;
    }
    const roundTrip = {
      requestId: request.requestId,
      requestType: request.requestType,
      payloadShape: request.payloadShape,
      responseType: message.type ?? null,
      code: stableCode(message.payload?.code
        ?? message.payload?.error?.code
        ?? message.error?.code
        ?? null),
      messageLength: messageLength(
        message.payload?.message
          ?? message.payload?.error?.message
          ?? message.error?.message
          ?? null,
      ),
      operation: stableOperation(message.payload?.operation),
      startedAt: request.startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Math.round((performance.now() - request.startedMonotonicMs) * 100) / 100,
    };
    pushBounded(diagnostics.roundTrips, roundTrip);
    pushBounded(diagnostics.recentCompleted, request);
    if (isFailure) {
      pushDiagnostic(diagnostics.failures, roundTrip);
      // A superseded read is settled only by a newer authority reply in its exact scope.
      if (validCatalogScope(request) && message.type === "operation.failed"
        && message.payload?.code === "PLUGIN_REQUEST_CANCELLED"
        && message.payload?.message === "Plugin catalog read was superseded.") {
        pushBounded(supersededCatalogReads, { request, failure: diagnostics.failures[diagnostics.failures.length - 1], failedMonotonicMs: performance.now() });
      }
    } else if (validCatalogScope(request) && message.type === "plugin.catalog.list"
      && Array.isArray(message.payload) && message.payload.every(item => item?.projectKey === request.catalogProjectKey)) {
      pushBounded(completedCatalogReads, request);
    }
    delete diagnostics.pending[message.requestId];
    reconcileCatalogReads();
  });
  window.__vibetableE2EBridgeDiagnostics = diagnostics;
}

export function readBridgeDiagnosticsInPage() {
  const diagnostics = window.__vibetableE2EBridgeDiagnostics;
  if (!diagnostics) return null;
  const now = performance.now();
  return {
    installedAt: diagnostics.installedAt,
    diagnosticCursor: diagnostics.diagnosticCursor,
    catalogReadSettlements: [...diagnostics.catalogReadSettlements],
    requests: diagnostics.requests.map((request) => ({
      requestId: request.requestId,
      requestType: request.requestType,
      payloadShape: request.payloadShape,
      startedAt: request.startedAt,
    })),
    notifications: diagnostics.notifications.map((notification) => ({
      requestType: notification.requestType,
      payloadShape: notification.payloadShape,
      startedAt: notification.startedAt,
    })),
    roundTrips: diagnostics.roundTrips,
    failures: diagnostics.failures,
    inboundRevisions: diagnostics.inboundRevisions,
    taskStates: diagnostics.taskStates,
    replicaObservations: diagnostics.replicaObservations ?? [],
    acknowledgedFailures: diagnostics.acknowledgedFailures ?? [],
    retiredRequests: diagnostics.retiredRequests ?? [],
    pending: Object.values(diagnostics.pending).map((request) => ({
      requestId: request.requestId,
      requestType: request.requestType,
      payloadShape: request.payloadShape,
      startedAt: request.startedAt,
      pendingMs: Math.round((now - request.startedMonotonicMs) * 100) / 100,
    })),
    dialogFocus: {
      cursor: diagnostics.dialogFocus.cursor,
      events: diagnostics.dialogFocus.events,
    },
  };
}
