import assert from "node:assert/strict";
import test from "node:test";

import {
  installBridgeDiagnosticsInPage,
  readBridgeDiagnosticsInPage,
} from "./bridge_diagnostics_instrumentation.mjs";

test("diagnostics observes workspace sequences without injecting or rewriting them", () => {
  const posted = [];
  const listeners = [];
  const webview = {
    postMessage(message) {
      posted.push(message);
    },
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    listeners[0]({
      data: {
        type: "workspace.v2.bootstrap",
        payload: {
          session: {
            workspaceId: "11111111-1111-4111-8111-111111111111",
            sessionEpoch: 7,
          },
        },
      },
    });
    webview.postMessage({
      type: "query.page",
      requestId: "e2e-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      payload: {},
    });
    assert.equal(posted[0].scope, undefined);
    assert.equal(window.__vibetableE2EBridgeDiagnostics.maxWorkspaceSequence, 0);
    const normal = {
      type: "events.reconcile",
      requestId: "hostbridge-reconcile",
      payload: {},
      scope: {
        scope: "workspace",
        workspaceId: "11111111-1111-4111-8111-111111111111",
        sessionEpoch: 7,
        operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        sequence: 2,
      },
    };

    webview.postMessage(normal);

    assert.equal(normal.scope.sequence, 2);
    assert.equal(
      window.__vibetableE2EBridgeDiagnostics.maxWorkspaceSequence,
      2,
    );
  } finally {
    delete globalThis.window;
  }
});

test("observes every workspace wire copy without normalizing the envelope", () => {
  const posted = [];
  const webview = {
    postMessage(message) {
      posted.push(message);
    },
    addEventListener() {},
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    const outerWire = {
      scope: "workspace",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionEpoch: 7,
      operationId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      sequence: 4,
    };
    const payloadWire = { ...outerWire, sequence: 9 };
    const envelope = {
      type: "workspace.v2.request",
      requestId: "e2e-cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      wire: outerWire,
      payload: { method: "workspaceSearch.status", params: {}, wire: payloadWire },
    };

    webview.postMessage(envelope);

    assert.equal(posted.length, 1);
    assert.equal(outerWire.sequence, 4);
    assert.equal(payloadWire.sequence, 9);
    assert.equal(
      9,
      window.__vibetableE2EBridgeDiagnostics.maxWorkspaceSequence,
    );
  } finally {
    delete globalThis.window;
  }
});

test("records fire-and-forget notifications and uncorrelated host failures", () => {
  const posted = [];
  const listeners = [];
  const webview = {
    postMessage(message) {
      posted.push(message);
    },
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    window.__vibetableE2ESidecarRecoveryFailureWindow = {
      ownerToken: "scenario-07",
      tableId: "Orders",
    };
    webview.postMessage({
      type: "table.selected",
      payload: { table: "Orders" },
    });
    listeners[0]({
      data: {
        type: "operation.failed",
        requestId: null,
        payload: {
          code: "WORKSPACE_ERROR",
          message: "Workspace operation failed at C:\\Users\\secret\\Orders.db.",
          operation: "table.selected",
        },
      },
    });

    assert.equal(posted.length, 1);
    assert.equal(window.__vibetableE2EBridgeDiagnostics.notifications.length, 1);
    assert.equal(window.__vibetableE2EBridgeDiagnostics.notifications[0].cursor, 1);
    assert.equal(
      window.__vibetableE2EBridgeDiagnostics.notifications[0].recoveryOwnerToken,
      "scenario-07",
    );
    assert.equal(
      window.__vibetableE2EBridgeDiagnostics.notifications[0].requestType,
      "table.selected",
    );
    assert.deepEqual(
      window.__vibetableE2EBridgeDiagnostics.failures.map((failure) => ({
        requestId: failure.requestId,
        responseType: failure.responseType,
        code: failure.code,
        messageLength: failure.messageLength,
        operation: failure.operation,
      })),
      [{
        requestId: null,
        responseType: "operation.failed",
        code: "WORKSPACE_ERROR",
        messageLength: 56,
        operation: "table.selected",
      }],
    );
    assert.equal(window.__vibetableE2EBridgeDiagnostics.failures[0].cursor, 2);
    assert.equal(window.__vibetableE2EBridgeDiagnostics.diagnosticCursor, 2);
    const artifact = JSON.stringify(window.__vibetableE2EBridgeDiagnostics);
    assert.equal(artifact.includes("Orders"), false);
    assert.equal(artifact.includes("C:\\Users\\secret"), false);
    assert.equal(
      Object.hasOwn(readBridgeDiagnosticsInPage().notifications[0], "recoveryOwnerToken"),
      false,
    );
  } finally {
    delete globalThis.window;
  }
});

test("keeps bridge diagnostic history bounded", () => {
  const listeners = [];
  const webview = {
    postMessage() {},
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    for (let index = 0; index < 250; index += 1) {
      listeners[0]({
        data: {
          type: "operation.failed",
          requestId: null,
          payload: {
            code: "WORKSPACE_ERROR",
            message: `private-${index}`,
            operation: "table.selected",
          },
        },
      });
    }

    const diagnostics = window.__vibetableE2EBridgeDiagnostics;
    assert.equal(diagnostics.failures.length, 200);
    assert.equal(JSON.stringify(diagnostics).includes("private-249"), false);
  } finally {
    delete globalThis.window;
  }
});

test("drops code and operation names outside the protocol diagnostic catalog", () => {
  const listeners = [];
  const webview = {
    postMessage() {},
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    listeners[0]({
      data: {
        type: "operation.failed",
        requestId: null,
        payload: {
          code: "CUSTOMER_SECRET",
          message: "hidden",
          operation: "Orders",
        },
      },
    });

    const [failure] = window.__vibetableE2EBridgeDiagnostics.failures;
    assert.equal(failure.code, null);
    assert.equal(failure.operation, null);
    assert.equal(JSON.stringify(failure).includes("CUSTOMER_SECRET"), false);
    assert.equal(JSON.stringify(failure).includes("Orders"), false);
  } finally {
    delete globalThis.window;
  }
});

test("records host-driven dataset notification revisions", () => {
  const listeners = [];
  const webview = {
    postMessage() {},
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    listeners[0]({
      data: {
        type: "table.datasetReady",
        requestId: null,
        payload: {
          table: "articles",
          columns: [{ name: "id" }, { name: "region" }],
          revision: {
            databaseSessionId: "session-abcdef123456",
            schemaRevision: "rev-11",
            dataRevision: 42,
          },
        },
      },
    });
    listeners[0]({
      data: { type: "dashboard.listLoaded", requestId: null, payload: {} },
    });

    const revisions = readBridgeDiagnosticsInPage().inboundRevisions;
    assert.equal(revisions.length, 1);
    assert.equal(revisions[0].type, "table.datasetReady");
    assert.equal(revisions[0].schemaRevision, "rev-11");
    assert.equal(revisions[0].dataRevision, 42);
    assert.equal(revisions[0].sessionTail, "abcdef123456");
    assert.equal(revisions[0].columns, 2);
    assert.equal(revisions[0].table, "articles");
  } finally {
    delete globalThis.window;
  }
});

test("records a bounded inbound task.changed timeline with stable job identity and error codes", () => {
  const posted = [];
  const listeners = [];
  const webview = {
    postMessage(message) {
      posted.push(message);
    },
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    const taskEvent = (sequence, state, progress, error = null) => ({
      data: {
        type: "task.changed",
        payload: {
          contractVersion: "2.0",
          topic: "task.changed",
          eventId: `evt_task_${sequence}`,
          sequence,
          occurredAt: "2026-07-24T08:31:00Z",
          taskId: "job_formula_01HZX",
          taskType: "formulaBackfill",
          state,
          progress,
          cursor: "row:6250",
          error,
        },
      },
    });
    for (let sequence = 10; sequence < 215; sequence += 1) {
      listeners[0](taskEvent(sequence, "running", 0.25));
    }
    listeners[0](taskEvent(3, "running", 0.5));
    const failedEnvelope = taskEvent(4, "failed", 0.5, {
      contractVersion: "2.0",
      code: "formula.resource_limit",
      path: null,
      message: "private failure message",
      details: { secret: "private-detail" },
      retryable: false,
    });
    listeners[0](failedEnvelope);

    const snapshot = readBridgeDiagnosticsInPage();
    assert.equal(snapshot.taskStates.length, 200);
    assert.equal(snapshot.taskStates[0].sequence, 17);
    assert.deepEqual({ ...snapshot.taskStates.at(-2), at: null }, {
      at: null,
      taskId: "job_formula_01HZX",
      taskType: "formulaBackfill",
      state: "running",
      progress: 0.5,
      sequence: 3,
      occurredAt: "2026-07-24T08:31:00Z",
      errorCode: null,
    });
    assert.deepEqual({ ...snapshot.taskStates.at(-1), at: null }, {
      at: null,
      taskId: "job_formula_01HZX",
      taskType: "formulaBackfill",
      state: "failed",
      progress: 0.5,
      sequence: 4,
      occurredAt: "2026-07-24T08:31:00Z",
      errorCode: "formula.resource_limit",
    });
    assert.ok(snapshot.taskStates.every((entry) => typeof entry.at === "string"));
    assert.equal(snapshot.notifications.length, 0);
    assert.equal(posted.length, 0);
    assert.equal(failedEnvelope.data.payload.error.message, "private failure message");
    assert.deepEqual(Object.keys(failedEnvelope.data.payload), [
      "contractVersion", "topic", "eventId", "sequence", "occurredAt",
      "taskId", "taskType", "state", "progress", "cursor", "error",
    ]);
    const artifact = JSON.stringify(snapshot);
    assert.equal(artifact.includes("private failure message"), false);
    assert.equal(artifact.includes("private-detail"), false);
    assert.equal(artifact.includes("row:6250"), false);
  } finally {
    delete globalThis.window;
  }
});

test("retains realtime.stopped notification with bounded host failure detail", () => {  const listeners = [];
  const webview = {
    postMessage() {},
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    listeners[0]({
      data: {
        type: "operation.failed",
        requestId: null,
        payload: {
          operation: "realtime.stream",
          code: "realtime.stopped",
          message: "Live updates stopped. Close and reopen the workspace.",
          detail: "HttpRequestException",
        },
      },
    });
    listeners[0]({
      data: {
        type: "operation.failed",
        requestId: null,
        payload: {
          message: "The host Product RPC binding is no longer current.",
          mutationResult: {
            kind: "query.cursor",
            success: false,
            error: { kind: "backend_unavailable" },
          },
        },
      },
    });
    listeners[0]({
      data: {
        type: "operation.failed",
        requestId: null,
        payload: {
          code: "realtime.stopped",
          detail: "x".repeat(65),
        },
      },
    });

    const [bounded, mutation, oversized] = readBridgeDiagnosticsInPage().failures;
    assert.equal(bounded.code, "realtime.stopped");
    assert.equal(bounded.detail, "HttpRequestException");
    assert.equal(bounded.operation, null);
    assert.equal(mutation.messageLength, 50);
    assert.equal(mutation.messagePreview, undefined);
    assert.equal(
      JSON.stringify(mutation).includes("no longer current"),
      false,
    );
    assert.equal(mutation.mutationKind, "query.cursor");
    assert.equal(oversized.detail, null);
  } finally {
    delete globalThis.window;
  }
});

test("retains closed renderer capability rejection codes", () => {
  const listeners = [];
  const webview = {
    postMessage() {},
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    webview.postMessage({
      type: "workspace.v2.request",
      requestId: "host-only-1",
      payload: { method: "fileHistory.materializeDiffPair", params: {} },
    });
    listeners[0]({
      data: {
        type: "operation.failed",
        requestId: "host-only-1",
        payload: {
          code: "CAPABILITY_NOT_PUBLIC",
          message: "Workspace method is not a public renderer capability.",
        },
      },
    });

    const [failure] = readBridgeDiagnosticsInPage().failures;
    assert.equal(failure.requestType, "fileHistory.materializeDiffPair");
    assert.equal(failure.code, "CAPABILITY_NOT_PUBLIC");
  } finally {
    delete globalThis.window;
  }
});

test("accepts an observed protocol operation without a duplicated static catalog", () => {
  const listeners = [];
  const webview = {
    postMessage() {},
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    webview.postMessage({
      type: "plugin.catalog.list",
      requestId: "plugin-list-1",
      payload: { projectKey: "private-project" },
    });
    listeners[0]({
      data: {
        type: "operation.failed",
        requestId: "plugin-list-1",
        payload: {
          code: "WORKSPACE_ERROR",
          message: "Workspace operation failed.",
          operation: "plugin.catalog.list",
        },
      },
    });

    const [failure] = window.__vibetableE2EBridgeDiagnostics.failures;
    assert.equal(failure.operation, "plugin.catalog.list");
    assert.equal(JSON.stringify(failure).includes("private-project"), false);
  } finally {
    delete globalThis.window;
  }
});

test("records preset conflict product envelopes as typed completed round trips", () => {
  const listeners = [];
  const webview = {
    postMessage() {},
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    webview.postMessage({
      type: "preset.save",
      requestId: "preset-save-1",
      payload: { presetId: "private-preset", expectedRevision: "private-revision" },
    });
    listeners[0]({
      data: {
        type: "preset.save",
        requestId: "preset-save-1",
        payload: {
          error: {
            code: "preset_edit_conflict",
            message: "Preset changed elsewhere.",
          },
        },
      },
    });

    const snapshot = readBridgeDiagnosticsInPage();
    assert.equal(snapshot.roundTrips.at(-1).code, "preset_edit_conflict");
    assert.equal(snapshot.roundTrips.at(-1).requestType, "preset.save");
    assert.equal(snapshot.failures.length, 0);
    assert.equal(JSON.stringify(snapshot).includes("private-preset"), false);
    assert.equal(JSON.stringify(snapshot).includes("private-revision"), false);
  } finally {
    delete globalThis.window;
  }
});

test("late failure reconnects to an already completed request without losing identity", () => {
  const listeners = [];
  const webview = {
    postMessage() {},
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    webview.postMessage({
      type: "field.change.apply",
      requestId: "field-apply-1",
      payload: { planId: "private-plan" },
    });
    listeners[0]({
      data: {
        type: "field.change.apply",
        requestId: "field-apply-1",
        payload: { status: "applied" },
      },
    });
    listeners[0]({
      data: {
        type: "operation.failed",
        requestId: "field-apply-1",
        payload: {
          code: "WORKSPACE_ERROR",
          message: "Workspace operation failed.",
          operation: "field.change.apply",
        },
      },
    });

    const [failure] = window.__vibetableE2EBridgeDiagnostics.failures;
    assert.equal(failure.requestId, "field-apply-1");
    assert.equal(failure.requestType, "field.change.apply");
    assert.equal(failure.operation, "field.change.apply");
    assert.equal(typeof failure.startedAt, "string");
  } finally {
    delete globalThis.window;
  }
});

test("artifact snapshot includes bounded sanitized notifications", () => {
  const webview = {
    postMessage() {},
    addEventListener() {},
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    webview.postMessage({
      type: "table.selected",
      payload: { table: "private-orders" },
    });

    const snapshot = readBridgeDiagnosticsInPage();
    assert.deepEqual(snapshot.notifications, [{
      requestType: "table.selected",
      payloadShape: { table: { kind: "string", length: 14 } },
      startedAt: snapshot.notifications[0].startedAt,
    }]);
    assert.equal(JSON.stringify(snapshot).includes("private-orders"), false);
  } finally {
    delete globalThis.window;
  }
});

test("records a bounded closed dialog-focus ledger without business identity", () => {
  const pageListeners = new Map();
  const webview = {
    postMessage() {},
    addEventListener() {},
  };
  globalThis.window = {
    chrome: { webview },
    addEventListener(type, listener) {
      pageListeners.set(type, listener);
    },
  };
  try {
    installBridgeDiagnosticsInPage();
    const listener = pageListeners.get("vibetable:e2e-dialog-focus-outcome");
    assert.equal(typeof listener, "function");
    listener({
      detail: {
        leaseId: 1,
        state: "claimed",
        target: "json",
      },
    });
    listener({
      detail: {
        leaseId: 1,
        state: "pending",
        target: "json",
        reason: "row",
      },
    });
    listener({
      detail: {
        leaseId: 1,
        state: "restored",
        target: "json",
        via: "reprojected",
      },
    });
    listener({
      detail: {
        leaseId: 99,
        state: "claimed",
        target: "json",
        rowKey: "private-row",
        field: "private-field",
      },
    });
    listener({ detail: { leaseId: 1, state: "pending", reason: "private-reason" } });
    listener({ detail: { leaseId: 1, state: "restored", via: "private-via" } });
    listener({ detail: { leaseId: 1, state: "claimed", target: "private-target" } });
    for (let leaseId = 2; leaseId <= 205; leaseId += 1) {
      listener({
        detail: { leaseId, state: "cancelled", reason: "stale", target: "attachment" },
      });
    }

    const snapshot = readBridgeDiagnosticsInPage();
    assert.equal(snapshot.dialogFocus.events.length, 200);
    assert.equal(snapshot.dialogFocus.cursor, 207);
    assert.deepEqual(snapshot.dialogFocus.events.at(-1), {
      cursor: 207,
      leaseId: 205,
      state: "cancelled",
      reason: "stale",
      target: "attachment",
    });
    const artifact = JSON.stringify(snapshot.dialogFocus);
    assert.equal(artifact.includes("private-row"), false);
    assert.equal(artifact.includes("private-field"), false);
    assert.equal(artifact.includes("private-reason"), false);
    assert.equal(artifact.includes("private-via"), false);
    assert.equal(artifact.includes("private-target"), false);
  } finally {
    delete globalThis.window;
  }
});

test("retains public document-list failure codes without messages or response data", () => {
  const listeners = [];
  const webview = {
    postMessage() {},
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    const codes = ["DOCUMENT_LIST_FAILED", "DOCUMENT_LIST_INVALID"];
    for (const code of codes) {
      webview.postMessage({ type: "document.listRequested", requestId: code, payload: {} });
      listeners[0]({
        data: {
          type: "operation.failed",
          requestId: code,
          payload: { code, message: "private document path", details: { path: "private-path" } },
        },
      });
    }
    const result = readBridgeDiagnosticsInPage();
    assert.deepEqual(result.failures.map(failure => failure.code), codes);
    assert.deepEqual(result.roundTrips.map(reply => reply.code), codes);
    assert.equal(result.pending.length, 0);
    assert.equal(JSON.stringify(result).includes("private document path"), false);
    assert.equal(JSON.stringify(result).includes("private-path"), false);
  } finally {
    delete globalThis.window;
  }
});

test("records document operation failure notifications without retaining private payloads", () => {
  const listeners = [];
  const webview = {
    postMessage() {},
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
  };
  globalThis.window = { chrome: { webview } };
  try {
    installBridgeDiagnosticsInPage();
    const codes = [
      "workspace.internal_failed",
      "workspace.operation_conflict",
      "workspace.scope_required",
      "workspace.sequence_stale",
      "workspace.session_epoch_stale",
      "private-code",
    ];
    for (const code of codes) {
      listeners[0]({ data: {
        type: "document.operationFailed",
        payload: { code, message: "private source path", path: "private-file.txt" },
      } });
    }
    const result = readBridgeDiagnosticsInPage();
    assert.deepEqual(result.failures.map(failure => failure.code), [...codes.slice(0, -1), null]);
    assert.ok(result.failures.every(failure => failure.requestId === null
      && failure.operation === null && failure.responseType === "document.operationFailed"
      && failure.messageLength === "private source path".length));
    assert.equal(result.pending.length, 0);
    assert.equal(JSON.stringify(result).includes("private-"), false);
    assert.equal(JSON.stringify(result).includes("private source path"), false);
  } finally {
    delete globalThis.window;
  }
});

for (const method of [
  "dashboard.listRequested", "settings.readWorkCalendar", "lookup.query", "gridState.get",
  "table.queryRequested",
  "plugin.catalog.list", "plugin.audit.list", "plugin.audit.page", "plugin.cleanup.listPending",
]) {
test(`retirement only settles ${method} with matching type and epoch`, () => {
  const listeners = new Map();
  const webview = { postMessage() {}, addEventListener(type, listener) { listeners.set(type, listener); } };
  globalThis.window = {
    chrome: { webview },
    addEventListener(type, listener) { listeners.set(type, listener); },
  };
  try {
    installBridgeDiagnosticsInPage();
    webview.postMessage({
      type: method, requestId: "old-list", payload: {},
      scope: { scope: "workspace", workspaceId: "workspace-a", sessionEpoch: 7, sequence: 1 },
    });
    const retire = listeners.get("vibetable:bridge-request-retired");
    const detail = {
      requestId: "old-list", requestType: method,
      workspaceId: "workspace-a", sessionEpoch: 7,
    };
    for (const mismatch of [
      { sessionEpoch: 8 }, { workspaceId: "workspace-b" },
      { requestId: "unknown" }, { requestType: "interface.listRequested" },
    ]) {
      retire({ detail: { ...detail, ...mismatch } });
      assert.equal(readBridgeDiagnosticsInPage().pending.length, 1);
    }
    retire({ detail });
    const result = readBridgeDiagnosticsInPage();
    assert.equal(result.pending.length, 0);
    assert.equal(result.failures.length, 0);
    assert.equal(result.retiredRequests.length, 1);
    assert.equal(result.retiredRequests[0].requestId, "old-list");
    listeners.get("message")({ data: {
      type: "operation.failed", requestId: "old-list", payload: { code: "UNEXPECTED", message: "late failure" },
    } });
    assert.equal(readBridgeDiagnosticsInPage().failures.length, 1);
  } finally {
    delete globalThis.window;
  }
});
}

test("a superseded table read remains an identifiable failure without recording its message", () => {
  const { postScoped, lateFailure } = installRetirementHarness("table.queryRequested");
  try {
    installBridgeDiagnosticsInPage();
    postScoped("reload-143", 1);
    lateFailure("reload-143", "QUERY_CANCELLED", "Table query was cancelled.");
    const result = readBridgeDiagnosticsInPage();
    assert.equal(result.pending.length, 0);
    assert.equal(result.acknowledgedFailures.length, 0);
    assert.deepEqual(result.failures.map(({ requestId, code }) => [requestId, code]), [["reload-143", "QUERY_CANCELLED"]]);
    assert.equal(JSON.stringify(result).includes("Table query was cancelled."), false);
  } finally {
    delete globalThis.window;
  }
});

function installRetirementHarness(method) {
  const listeners = new Map();
  const webview = { postMessage() {}, addEventListener(type, listener) { listeners.set(type, listener); } };
  globalThis.window = {
    chrome: { webview },
    addEventListener(type, listener) { listeners.set(type, listener); },
  };
  const retire = (requestId, sessionEpoch = 7) => {
    listeners.get("vibetable:bridge-request-retired")({ detail: {
      requestId, requestType: method, workspaceId: "workspace-a", sessionEpoch,
    } });
  };
  const postScoped = (requestId, sequence) => {
    webview.postMessage({
      type: method,
      requestId,
      payload: { seed: "private-seed" },
      scope: { scope: "workspace", workspaceId: "workspace-a", sessionEpoch: 7, sequence },
    });
  };
  const lateFailure = (requestId, code, message = "late failure") => {
    listeners.get("message")({ data: {
      type: "operation.failed", requestId, payload: { code, message },
    } });
  };
  return { retire, postScoped, lateFailure };
}

for (const method of [
  "dashboard.listRequested", "dashboard.manifestRequested", "lookup.query", "gridState.get",
  "table.queryRequested",
  "plugin.catalog.list", "plugin.audit.list", "plugin.audit.page", "plugin.cleanup.listPending",
]) {
test(`late BAD_WORKSPACE_SCOPE failure after ${method} retirement keeps code and request identity`, () => {
  const { retire, postScoped, lateFailure } = installRetirementHarness(method);
  try {
    installBridgeDiagnosticsInPage();
    postScoped("old-list", 1);
    retire("old-list");
    lateFailure("old-list", "BAD_WORKSPACE_SCOPE");

    const result = readBridgeDiagnosticsInPage();
    assert.equal(result.failures.length, 1);
    const [failure] = result.failures;
    assert.equal(failure.requestId, "old-list");
    assert.equal(failure.requestType, method);
    assert.equal(failure.code, "BAD_WORKSPACE_SCOPE");
    assert.deepEqual(failure.payloadShape, { seed: { kind: "string", length: 12 } });
    assert.equal(typeof failure.startedAt, "string");
    assert.equal(typeof failure.durationMs, "number");
    assert.equal(result.retiredRequests.length, 1, "retirement evidence stays");
    assert.equal(result.acknowledgedFailures.length, 0);
    assert.equal(result.pending.length, 0);
    assert.equal(JSON.stringify(result).includes("private-seed"), false);
  } finally {
    delete globalThis.window;
  }
});

test(`late failure with unlisted code after ${method} retirement stays codeless and fails closed`, () => {
  const { retire, postScoped, lateFailure } = installRetirementHarness(method);
  try {
    installBridgeDiagnosticsInPage();
    postScoped("old-list", 1);
    retire("old-list");
    lateFailure("old-list", "SECRET_PRIVATE_CODE");

    const result = readBridgeDiagnosticsInPage();
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].code, null);
    assert.equal(result.failures[0].requestType, method);
    assert.equal(JSON.stringify(result).includes("SECRET_PRIVATE_CODE"), false);
  } finally {
    delete globalThis.window;
  }
});
}

test(`retired request receiving another real error still records the failure`, () => {
  const { retire, postScoped, lateFailure } = installRetirementHarness("dashboard.listRequested");
  try {
    installBridgeDiagnosticsInPage();
    postScoped("old-list", 1);
    retire("old-list");
    lateFailure("old-list", "WORKSPACE_ERROR");

    const result = readBridgeDiagnosticsInPage();
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].code, "WORKSPACE_ERROR");
    assert.equal(result.failures[0].requestType, "dashboard.listRequested");
  } finally {
    delete globalThis.window;
  }
});

test(`late workspace.session_stale after lookup.query retirement keeps the real failure and identity`, () => {
  const { retire, postScoped, lateFailure } = installRetirementHarness("lookup.query");
  try {
    installBridgeDiagnosticsInPage();
    postScoped("old-lookup", 1);
    retire("old-lookup");
    lateFailure("old-lookup", "workspace.session_stale", "session stale at close");

    const result = readBridgeDiagnosticsInPage();
    assert.equal(result.pending.length, 0);
    assert.equal(result.retiredRequests.length, 1, "retirement evidence stays");
    assert.equal(result.retiredRequests[0].requestType, "lookup.query");
    // The late real host failure is retained, never auto-swallowed.
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].requestId, "old-lookup");
    assert.equal(result.failures[0].requestType, "lookup.query");
    assert.equal(result.failures[0].code, "workspace.session_stale");
    assert.equal(result.acknowledgedFailures.length, 0);
  } finally {
    delete globalThis.window;
  }
});

test(`failure settled before retirement is not retroactively deleted`, () => {
  const { retire, postScoped, lateFailure } = installRetirementHarness("dashboard.listRequested");
  try {
    installBridgeDiagnosticsInPage();
    postScoped("old-list", 1);
    lateFailure("old-list", "WORKSPACE_ERROR");
    retire("old-list");

    const result = readBridgeDiagnosticsInPage();
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].requestType, "dashboard.listRequested");
    assert.equal(result.failures[0].code, "WORKSPACE_ERROR");
    assert.equal(result.roundTrips.length, 1);
    assert.equal(result.retiredRequests.length, 0);
    assert.equal(result.pending.length, 0);
  } finally {
    delete globalThis.window;
  }
});

test(`retirement association evicts with the bounded ledger and stays fail closed`, () => {
  const { retire, postScoped, lateFailure } = installRetirementHarness("dashboard.listRequested");
  try {
    installBridgeDiagnosticsInPage();
    for (let index = 1; index <= 205; index += 1) {
      const requestId = `ret-${index}`;
      postScoped(requestId, index);
      retire(requestId);
    }
    lateFailure("ret-1", "BAD_WORKSPACE_SCOPE");
    lateFailure("ret-6", "BAD_WORKSPACE_SCOPE");
    lateFailure("ret-205", "BAD_WORKSPACE_SCOPE");

    const result = readBridgeDiagnosticsInPage();
    assert.equal(result.retiredRequests.length, 200);
    assert.equal(result.failures.length, 3);
    assert.equal(result.failures[0].requestId, "ret-1");
    assert.equal(result.failures[0].requestType, null, "evicted association resolves no identity");
    assert.equal(result.failures[0].code, "BAD_WORKSPACE_SCOPE");
    assert.equal(result.failures[1].requestId, "ret-6");
    assert.equal(result.failures[1].requestType, "dashboard.listRequested");
    assert.equal(result.failures[2].requestId, "ret-205");
    assert.equal(result.failures[2].requestType, "dashboard.listRequested");
  } finally {
    delete globalThis.window;
  }
});

test("replica observations retain bounded public state without response contents", () => {
  const listeners = [];
  globalThis.window = { chrome: { webview: {
    postMessage() {},
    addEventListener(type, listener) { if (type === "message") listeners.push(listener); },
  } } };
  try {
    installBridgeDiagnosticsInPage();
    for (let index = 0; index < 205; index += 1) {
      listeners[0]({ data: { type: "workspace.v2.event", payload: {
        topic: "replica.changed", wire: { workspaceId: "workspace-1", sessionEpoch: 5 },
        payload: { syncState: "pending", pendingSync: true, path: "private-path" },
      } } });
    }
    listeners[0]({ data: { type: "workspace.v2.response", payload: {
      method: "replica.status", ok: true,
      wire: { workspaceId: "workspace-1", sessionEpoch: 5 },
      result: { syncState: "replicated", pendingSync: false, secret: "private-value" },
    } } });
    const observations = readBridgeDiagnosticsInPage().replicaObservations;
    assert.equal(observations.length, 200);
    assert.equal(observations[0].source, "replica.changed");
    assert.deepEqual({ ...observations.at(-1), at: null }, {
      at: null, source: "replica.status", workspaceId: "workspace-1", sessionEpoch: 5,
      syncState: "replicated", pendingSync: false,
    });
    assert.equal(JSON.stringify(observations).includes("private"), false);
  } finally { delete globalThis.window; }
});

function installCatalogSupersessionHarness() {
  const listeners = [];
  const webview = { postMessage() {}, addEventListener(type, listener) { if (type === "message") listeners.push(listener); } };
  globalThis.window = { chrome: { webview } };
  installBridgeDiagnosticsInPage();
  const scope = { scope: "workspace", workspaceId: "11111111-1111-4111-8111-111111111111", sessionEpoch: 7 };
  const projectKey = "local:11111111111141118111111111111111";
  return {
    scope, projectKey,
    post(requestId, overrides = {}) {
      webview.postMessage({ type: "plugin.catalog.list", requestId, payload: { projectKey }, scope, ...overrides });
    },
    reply(requestId, overrides = {}) {
      listeners[0]({ data: { type: "plugin.catalog.list", requestId, payload: [], ...overrides } });
    },
    supersede(requestId, overrides = {}) {
      listeners[0]({ data: { type: "operation.failed", requestId,
        payload: { code: "PLUGIN_REQUEST_CANCELLED", message: "Plugin catalog read was superseded." }, ...overrides } });
    },
  };
}

for (const authorityFirst of [false, true]) {
  test(`catalog supersession settles only with a newer same-scope authority read (${authorityFirst})`, () => {
    const probe = installCatalogSupersessionHarness();
    try {
      probe.post("old");
      if (authorityFirst) { probe.post("new"); probe.reply("new"); }
      probe.supersede("old");
      if (!authorityFirst) probe.post("new");
      let result = readBridgeDiagnosticsInPage();
      assert.equal(result.failures.length, 1, "a prior authority reply cannot settle a later supersession");
      if (authorityFirst) {
        probe.post("newest"); probe.reply("newest"); result = readBridgeDiagnosticsInPage();
      } else {
        assert.equal(result.failures.length, 1, "unreconciled cancellation stays fatal");
        assert.equal(result.failures[0].code, "PLUGIN_REQUEST_CANCELLED");
        assert.equal(result.pending.length, 1, "authority read is still pending");
        probe.reply("new");
        result = readBridgeDiagnosticsInPage();
      }
      assert.equal(result.failures.length, 0);
      assert.equal(result.pending.length, 0);
      assert.equal(result.catalogReadSettlements.length, 1);
      assert.equal(result.catalogReadSettlements[0].requestId, "old");
      assert.equal(result.catalogReadSettlements[0].authorityRequestId, authorityFirst ? "newest" : "new");
      assert.deepEqual(result.catalogReadSettlements[0].scope, { workspaceId: probe.scope.workspaceId, sessionEpoch: 7 });
      assert.equal(result.catalogReadSettlements[0].outcome, "superseded-reconciled");
      assert.equal(result.roundTrips.length, authorityFirst ? 3 : 2, "every request terminal remains in the ledger");
    } finally { delete globalThis.window; }
  });
}

test("a previously admitted authority read cannot settle a later supersession even if its reply arrives last", () => {
  const probe = installCatalogSupersessionHarness();
  try {
    probe.post("old"); probe.post("before-change"); probe.supersede("old"); probe.reply("before-change");
    assert.equal(readBridgeDiagnosticsInPage().failures.length, 1);
    probe.post("after-change"); probe.reply("after-change");
    assert.equal(readBridgeDiagnosticsInPage().failures.length, 0);
  } finally { delete globalThis.window; }
});

test("catalog supersession cannot be settled by another workspace, epoch or project", () => {
  const probe = installCatalogSupersessionHarness();
  try {
    probe.post("old"); probe.supersede("old");
    for (const [requestId, overrides] of [
      ["other-workspace", { scope: { ...probe.scope, workspaceId: "22222222-2222-4222-8222-222222222222" } }],
      ["other-epoch", { scope: { ...probe.scope, sessionEpoch: 8 } }],
      ["other-project", { payload: { projectKey: "local:other" } }],
    ]) { probe.post(requestId, overrides); probe.reply(requestId); }
    assert.equal(readBridgeDiagnosticsInPage().failures.length, 1);
    probe.post("same-scope"); probe.reply("same-scope");
    assert.equal(readBridgeDiagnosticsInPage().failures.length, 0);
    assert.equal(readBridgeDiagnosticsInPage().catalogReadSettlements[0].authorityRequestId, "same-scope");
  } finally { delete globalThis.window; }
});

test("other catalog failures, generic cancellation and unowned or duplicate terminals stay fatal", () => {
  const probe = installCatalogSupersessionHarness();
  try {
    probe.post("rpc-error"); probe.supersede("rpc-error", { payload: { code: "PLUGIN_OPERATION_FAILED", message: "Plugin operation failed." } });
    probe.post("generic-cancel"); probe.supersede("generic-cancel", { payload: { code: "PLUGIN_REQUEST_CANCELLED", message: "Plugin request was cancelled." } });
    probe.post("other-method", { type: "plugin.audit.list" }); probe.supersede("other-method");
    probe.supersede("never-admitted");
    probe.post("duplicate"); probe.reply("duplicate"); probe.supersede("duplicate");
    probe.post("unscoped", { scope: undefined }); probe.supersede("unscoped");
    probe.post("authority"); probe.reply("authority");
    const result = readBridgeDiagnosticsInPage();
    assert.equal(result.failures.length, 6);
    assert.equal(result.catalogReadSettlements.length, 0);
    assert.equal(result.pending.length, 0);
  } finally { delete globalThis.window; }
});

test("an authority failure or invalid catalog cannot reconcile a superseded read", () => {
  const probe = installCatalogSupersessionHarness();
  try {
    probe.post("old"); probe.supersede("old");
    probe.post("bad-authority"); probe.reply("bad-authority", { type: "operation.failed", payload: { code: "BAD_PAYLOAD", message: "bad catalog" } });
    probe.post("invalid-catalog"); probe.reply("invalid-catalog", { payload: {} });
    probe.post("foreign-catalog"); probe.reply("foreign-catalog", { payload: [{ projectKey: "local:foreign" }] });
    assert.equal(readBridgeDiagnosticsInPage().failures.length, 2);
  } finally { delete globalThis.window; }
});
