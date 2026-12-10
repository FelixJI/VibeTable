import assert from "node:assert/strict";
import test from "node:test";
import { sdk, testing } from "./load-sdk.mjs";

const ids = {
  documentId: "6f1d2c3e-8a1b-4c9d-9e2f-0a1b2c3d4e5f",
  historicalRevisionId: "0e1f2a3b-4c5d-4e6f-8a9b-1c2d3e4f5a6b",
  effectiveRevisionId: "9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d",
};
const location = { part: "body", sectionIndex: null, paragraphIndex: 3, nearestHeading: "Heading", tableIndex: null, rowIndex: null, columnIndex: null, sheetName: null, cellAddress: null };
const run = (text, role) => ({ text, role, bold: null, italic: true, underline: null, strike: null, fontSizePt: 12, fontFamily: null, foreground: null, background: null, styleName: null });
const snippet = (...runs) => ({ runs });
const change = (changeId, kind, before, after) => ({ changeId, kind, location, before, after, confidence: "exact" });
const inserted = change("c1", "insert", null, snippet(run("new ", "context"), run("text", "inserted")));
const deleted = change("c2", "delete", snippet(run("old text", "deleted")), null);
const replaced = change("c3", "replace", snippet(run("old", "deleted")), snippet(run("new", "inserted")));
const changePage = (changes, nextCursor, sessionId = "diff-1") => ({ sessionId, changes, nextCursor });
const context = (overrides = {}) => ({ sessionId: "diff-1", changeId: "c2", side: "before", documentId: ids.documentId, revisionId: ids.historicalRevisionId,
  location, status: "available", text: "old text", truncated: false, reason: null, ...overrides });
function session(overrides = {}) {
  return { sessionId: "diff-1", documentId: ids.documentId, historicalRevisionId: ids.historicalRevisionId, effectiveRevisionId: ids.effectiveRevisionId,
    format: "docx", provider: "builtIn", fidelity: "structural",
    summary: { totalChangeGroups: 3, rawRevisionCount: 3, insertions: 1, deletions: 1, replacements: 1, moves: 0, formattingChanges: 0, tableChanges: 0, commentChanges: 0, otherChanges: 0 },
    coverage: { areas: [{ area: "visibleText", status: "covered" }, { area: "structure", status: "notCovered" }, { area: "formatting", status: "partial" }], truncated: false },
    warnings: ["partialCoverage"], ...overrides };
}

function channel() {
  const calls = [], listeners = new Set();
  return { calls, postMessage: message => calls.push(message), addEventListener: (_, listener) => listeners.add(listener), removeEventListener: (_, listener) => listeners.delete(listener),
    reply(call, result, error) { for (const listener of listeners) listener({ data: { contract: sdk.SURFACE_API_CONTRACT, requestId: call.requestId, ...(error ? { error: { code: error } } : { result }) } }); } };
}
const last = transport => transport.calls.at(-1);
const wire = (transport, method) => transport.calls.filter(call => call.method === method);
async function open(transport, client, reply = session()) {
  const pending = client.documentDiff.open({ ...ids, documentId: ids.documentId.toUpperCase(), extra: "never sent" });
  assert.equal(last(transport).method, "documentDiff.open");
  assert.deepEqual(last(transport).params, ids);
  transport.reply(last(transport), reply);
  return pending;
}
const refuses = code => error => error.code === code;

test("documentDiff open/page/context/close send exactly the wire fields and verify the comparison they reference", async () => {
  const transport = channel(), client = sdk.createSurfaceClient("surface", transport);
  const opened = await open(transport, client, session({ format: "text" }));
  assert.equal(opened.sessionId, "diff-1");
  assert.equal(opened.documentId, ids.documentId);
  assert.equal(opened.historicalRevisionId, ids.historicalRevisionId);
  assert.equal(opened.effectiveRevisionId, ids.effectiveRevisionId);
  assert.deepEqual(opened.warnings, ["partialCoverage"]);
  assert.equal(opened.summary.totalChangeGroups, 3);
  assert.deepEqual(opened.coverage.areas.map(area => [area.area, area.status]), [["visibleText", "covered"], ["structure", "notCovered"], ["formatting", "partial"]]);

  const first = client.documentDiff.page({ sessionId: "diff-1" });
  assert.equal(last(transport).method, "documentDiff.page");
  assert.deepEqual(last(transport).params, { sessionId: "diff-1", cursor: null, limit: 50 });
  transport.reply(last(transport), changePage([inserted, deleted], "cursor-2"));
  const page1 = await first;
  assert.equal(page1.sessionId, "diff-1");
  assert.equal(page1.nextCursor, "cursor-2");
  assert.equal(page1.changes.length, 2);
  assert.equal(page1.changes[0].before, null, "an insert has no before snippet");
  assert.deepEqual(page1.changes[0].after.runs.map(item => [item.text, item.role]), [["new ", "context"], ["text", "inserted"]]);
  assert.equal(page1.changes[0].after.runs[0].italic, true);
  assert.equal(page1.changes[0].after.runs[0].bold, null);
  assert.equal(page1.changes[0].location.paragraphIndex, 3);
  assert.equal(page1.changes[0].location.nearestHeading, "Heading");

  const second = client.documentDiff.page({ sessionId: "diff-1", cursor: "cursor-2", limit: 1 });
  assert.deepEqual(last(transport).params, { sessionId: "diff-1", cursor: "cursor-2", limit: 1 });
  transport.reply(last(transport), changePage([replaced], null));
  const page2 = await second;
  assert.equal(page2.nextCursor, null);
  assert.deepEqual(page2.changes[0].before.runs.map(item => item.text), ["old"]);

  // The historical side names the historical revision; the effective side the effective one.
  const before = client.documentDiff.context({ sessionId: "diff-1", changeId: "c2", side: "before" });
  assert.equal(last(transport).method, "documentDiff.context");
  assert.deepEqual(last(transport).params, { sessionId: "diff-1", changeId: "c2", side: "before", maxCharacters: 4096 });
  transport.reply(last(transport), context());
  const read = await before;
  assert.equal(read.revisionId, ids.historicalRevisionId);
  assert.equal(read.status, "available");
  assert.equal(read.text, "old text");
  assert.equal(read.truncated, false);
  assert.equal(read.reason, null);
  const after = client.documentDiff.context({ sessionId: "diff-1", changeId: "c1", side: "after", maxCharacters: 4 });
  assert.deepEqual(last(transport).params, { sessionId: "diff-1", changeId: "c1", side: "after", maxCharacters: 4 });
  transport.reply(last(transport), context({ changeId: "c1", side: "after", revisionId: ids.effectiveRevisionId, sourceRange: { startLine: 3, lineCount: 4 }, text: "new ", truncated: true }));
  const cut = await after;
  assert.equal(cut.revisionId, ids.effectiveRevisionId);
  assert.equal(cut.truncated, true);
  assert.deepEqual(cut.sourceRange, { startLine: 3, lineCount: 4 });
  // An unsupported location names the cause and carries no text.
  const unsupported = client.documentDiff.context({ sessionId: "diff-1", changeId: "c3", side: "before" });
  transport.reply(last(transport), context({ changeId: "c3", status: "unsupported", text: null, reason: "unsupportedLocation" }));
  assert.deepEqual(await unsupported, { sessionId: "diff-1", changeId: "c3", side: "before", documentId: ids.documentId, revisionId: ids.historicalRevisionId,
    location, sourceRange: null, status: "unsupported", text: null, truncated: false, reason: "unsupportedLocation" });

  const closing = client.documentDiff.close({ sessionId: "diff-1" });
  assert.equal(last(transport).method, "documentDiff.close");
  assert.deepEqual(last(transport).params, { sessionId: "diff-1" });
  transport.reply(last(transport), { released: true });
  assert.deepEqual(await closing, { released: true });
  // Released here and on the Host: nothing else travels for this comparison.
  const sent = transport.calls.length;
  await assert.rejects(client.documentDiff.page({ sessionId: "diff-1" }), refuses("plugin_session_stale"));
  await assert.rejects(client.documentDiff.context({ sessionId: "diff-1", changeId: "c2", side: "before" }), refuses("plugin_session_stale"));
  assert.deepEqual(await client.documentDiff.close({ sessionId: "diff-1" }), { released: true });
  assert.equal(transport.calls.length, sent);
  // A comparison this surface never opened is not this surface's: no round trip.
  await assert.rejects(client.documentDiff.page({ sessionId: "other-plugins-comparison" }), refuses("plugin_session_stale"));
  assert.deepEqual(await client.documentDiff.close({ sessionId: "other-plugins-comparison" }), { released: true });
  assert.equal(transport.calls.length, sent);
  client.dispose();
});

test("old Hosts answer plugin_api_unsupported and nothing is emulated locally", async () => {
  const transport = channel(), client = sdk.createSurfaceClient("surface", transport);
  const pending = client.documentDiff.open(ids);
  transport.reply(last(transport), undefined, "plugin_api_unsupported");
  await assert.rejects(pending, refuses("plugin_api_unsupported"));
  await assert.rejects(client.documentDiff.page({ sessionId: "diff-1" }), refuses("plugin_session_stale"));
  assert.equal(wire(transport, "documentDiff.page").length, 0);
  client.dispose();
  // The synthetic surface host models the same old Host without an explicit authority.
  const plain = testing.createOfflineSurfaceHost({ pluginId: "synthetic", workspaceId: "synthetic", surfaceToken: "surface" });
  const plainClient = sdk.createSurfaceClient("surface", plain.transport);
  await assert.rejects(plainClient.documentDiff.open(ids), refuses("plugin_api_unsupported"));
  plainClient.dispose();
  const seen = [];
  const backed = testing.createOfflineSurfaceHost({ pluginId: "synthetic", workspaceId: "synthetic", surfaceToken: "other", documentDiffAdapter: async (method, params) => {
    seen.push({ method, params });
    return method === "documentDiff.open" ? session() : method === "documentDiff.page" ? changePage([inserted], null) : method === "documentDiff.context" ? context() : { released: true };
  } });
  const other = sdk.createSurfaceClient("other", backed.transport);
  await other.documentDiff.open(ids);
  await other.documentDiff.page({ sessionId: "diff-1" });
  await other.documentDiff.context({ sessionId: "diff-1", changeId: "c2", side: "before" });
  await other.documentDiff.close({ sessionId: "diff-1" });
  assert.deepEqual(seen.map(call => call.method), ["documentDiff.open", "documentDiff.page", "documentDiff.context", "documentDiff.close"]);
  assert.deepEqual(seen[1].params, { sessionId: "diff-1", cursor: null, limit: 50 });
  other.dispose();
});

test("a reply about another document or revision is refused and the comparison it created is released", async () => {
  const transport = channel(), client = sdk.createSurfaceClient("surface", transport);
  for (const [reply, released] of [
    [session({ effectiveRevisionId: "00000000-0000-4000-8000-000000000001" }), "diff-1"],
    [session({ documentId: "another" }), "diff-1"],
    [session({ sessionId: "late-1", historicalRevisionId: "another" }), "late-1"],
    [session({ format: "docx", provider: "xlsxBuiltIn" }), "diff-1"],
    [session({ warnings: [] }), "diff-1"],
    [{ ...session(), extra: "unknown member" }, "diff-1"],
    [session({ summary: { ...session().summary, insertions: 2 } }), "diff-1"],
  ]) {
    await assert.rejects(open(transport, client, reply), refuses("plugin_transport_failed"));
    const closes = wire(transport, "documentDiff.close");
    assert.deepEqual(closes.at(-1).params, { sessionId: released });
    transport.reply(closes.at(-1), { released: true });
    // Nothing was kept: a later read of that id never reaches the wire.
    const sent = transport.calls.length;
    await assert.rejects(client.documentDiff.page({ sessionId: released }), refuses("plugin_session_stale"));
    assert.equal(transport.calls.length, sent);
  }
  // An unusable reply without a confirmable id releases nothing.
  await assert.rejects(open(transport, client, { sessionId: "" }), refuses("plugin_transport_failed"));
  await assert.rejects(open(transport, client, null), refuses("plugin_transport_failed"));
  assert.equal(wire(transport, "documentDiff.close").length, 7);
  client.dispose();
});

test("page replies must be V2-shaped, unique, within the limit and the cursor must advance", async () => {
  const transport = channel(), client = sdk.createSurfaceClient("surface", transport);
  await open(transport, client);
  const sheetLocation = { ...location, part: "worksheet", paragraphIndex: null, nearestHeading: null, sheetName: "Sheet1", cellAddress: "B2" };
  const bad = [
    changePage([inserted], null, "another-session"),
    changePage([{ ...inserted, kind: "rename" }], null),
    changePage([{ ...inserted, before: snippet(run("x", "deleted")) }], null),
    changePage([deleted, deleted], null),
    changePage([inserted, deleted, replaced], null),
    changePage([inserted], "same"),
    changePage([], "next"),
    changePage([inserted], ""),
    changePage([{ ...inserted, location: { ...location, sheetName: "Sheet1" } }], null),
    changePage([{ ...inserted, location: { ...sheetLocation, sectionIndex: 1 } }], null),
    changePage([{ ...inserted, location: { ...sheetLocation, sheetName: null } }], null),
    changePage([{ ...inserted, location: { ...location, rowIndex: 1 } }], null),
    changePage([{ ...inserted, location: { ...location, part: "header" } }], null),
    changePage([{ ...inserted, after: { runs: [] } }], null),
    changePage([{ ...inserted, after: snippet({ ...run("x", "inserted"), fontSizePt: 0 }) }], null),
    changePage([{ ...inserted, after: snippet({ ...run("x", "inserted"), fontFamily: " " }) }], null),
    changePage([{ ...inserted, after: snippet({ ...run("x", "inserted"), bold: "yes" }) }], null),
    { ...changePage([inserted], null), unexpected: true },
  ];
  for (const [index, reply] of bad.entries()) {
    const pending = client.documentDiff.page({ sessionId: "diff-1", cursor: "same", limit: index === 4 ? 2 : 50 });
    transport.reply(last(transport), reply);
    await assert.rejects(pending, error => error.code === "plugin_transport_failed", `case ${index}`);
    // A malformed page is not the comparison's end: it stays owned and close still reaches the Host.
    const closing = client.documentDiff.close({ sessionId: "diff-1" });
    assert.equal(last(transport).method, "documentDiff.close");
    transport.reply(last(transport), { released: true });
    await closing;
    await open(transport, client);
  }
  // A worksheet change and a table change are legitimate shapes.
  const worksheet = { ...replaced, changeId: "c9", kind: "replace", location: sheetLocation };
  const tableRow = { ...deleted, changeId: "c8", location: { ...location, tableIndex: 0, rowIndex: 1, columnIndex: null } };
  const pending = client.documentDiff.page({ sessionId: "diff-1", limit: 2 });
  transport.reply(last(transport), changePage([worksheet, tableRow], null));
  const page = await pending;
  assert.deepEqual(page.changes[0].location, { ...location, part: "worksheet", paragraphIndex: null, nearestHeading: null, sheetName: "Sheet1", cellAddress: "B2" });
  assert.equal(page.changes[1].location.tableIndex, 0);
  // Members the Host omitted are normalized to null.
  const sparse = client.documentDiff.page({ sessionId: "diff-1" });
  transport.reply(last(transport), { sessionId: "diff-1", changes: [{ changeId: "c1", kind: "insert", location: { part: "body" }, after: { runs: [{ text: "x", role: "inserted" }] }, confidence: "exact" }] });
  const normalized = (await sparse).changes[0];
  assert.equal(normalized.before, null);
  assert.deepEqual(normalized.location, { ...location, part: "body", paragraphIndex: null, nearestHeading: null });
  assert.deepEqual(normalized.after.runs[0], { text: "x", role: "inserted", bold: null, italic: null, underline: null, strike: null, fontSizePt: null, fontFamily: null, foreground: null, background: null, styleName: null });
  // Local shape failures never reach the wire.
  const sent = transport.calls.length;
  await assert.rejects(client.documentDiff.page({ sessionId: "diff-1", limit: 201 }), refuses("plugin_capability_invalid"));
  await assert.rejects(client.documentDiff.page({ sessionId: "diff-1", limit: 0 }), refuses("plugin_capability_invalid"));
  await assert.rejects(client.documentDiff.page({ sessionId: "diff-1", cursor: " " }), refuses("plugin_capability_invalid"));
  assert.equal(transport.calls.length, sent);
  client.dispose();
});

test("original-text context is bounded by the requested budget and its status shape", async () => {
  const transport = channel(), client = sdk.createSurfaceClient("surface", transport);
  await open(transport, client);
  const ask = async (request, reply) => {
    const pending = client.documentDiff.context({ sessionId: "diff-1", changeId: "c2", side: "before", ...request });
    transport.reply(last(transport), reply);
    return pending;
  };
  // Text longer than the UI summary budget the caller asked for is never served.
  await assert.rejects(ask({}, context({ text: "x".repeat(4097) })), refuses("plugin_transport_failed"));
  await assert.rejects(ask({ maxCharacters: 8 }, context({ text: "x".repeat(9), truncated: true })), refuses("plugin_transport_failed"));
  await assert.rejects(ask({}, context({ sourceRange: { startLine: 3, lineCount: 1 } })), refuses("plugin_transport_failed"));
  await assert.rejects(ask({}, context({ reason: "unsupportedLocation" })), refuses("plugin_transport_failed"));
  await assert.rejects(ask({}, context({ status: "unavailable", text: "old text" })), refuses("plugin_transport_failed"));
  await assert.rejects(ask({}, context({ status: "unavailable", text: null, reason: null })), refuses("plugin_transport_failed"));
  await assert.rejects(ask({}, context({ status: "pending" })), refuses("plugin_transport_failed"));
  // The text of the other revision is refused: before must quote the historical revision.
  await assert.rejects(ask({}, context({ revisionId: ids.effectiveRevisionId })), refuses("plugin_transport_failed"));
  await assert.rejects(ask({}, context({ changeId: "c3" })), refuses("plugin_transport_failed"));
  await assert.rejects(ask({}, context({ documentId: "another" })), refuses("plugin_transport_failed"));
  await assert.rejects(ask({}, context({ sessionId: "another" })), refuses("plugin_transport_failed"));
  await assert.rejects(ask({}, { ...context(), extra: 1 }), refuses("plugin_transport_failed"));
  // A budget of 8192 code units (the maximum) is honoured; an empty available context is a string.
  const longest = await ask({ maxCharacters: 8192 }, context({ text: "x".repeat(8192) }));
  assert.equal(longest.text.length, 8192);
  assert.equal((await ask({ maxCharacters: 1 }, context({ text: "", truncated: true }))).truncated, true);
  assert.equal((await ask({ maxCharacters: 8192 }, context({ status: "unavailable", text: null, reason: "readBudgetExceeded" }))).reason, "readBudgetExceeded");
  assert.equal(wire(transport, "documentDiff.context").at(-1).params.maxCharacters, 8192);
  // Local shape failures never reach the wire.
  const sent = transport.calls.length;
  await assert.rejects(client.documentDiff.context({ sessionId: "diff-1", changeId: "c2", side: "before", maxCharacters: 8193 }), refuses("plugin_capability_invalid"));
  await assert.rejects(client.documentDiff.context({ sessionId: "diff-1", changeId: "c2", side: "before", maxCharacters: 0 }), refuses("plugin_capability_invalid"));
  await assert.rejects(client.documentDiff.context({ sessionId: "diff-1", changeId: "c2", side: "middle" }), refuses("plugin_capability_invalid"));
  await assert.rejects(client.documentDiff.context({ sessionId: "diff-1", changeId: "", side: "before" }), refuses("plugin_capability_invalid"));
  await assert.rejects(client.documentDiff.context({ sessionId: "diff-1", changeId: "c2", side: "before", maxCharacters: 4096.5 }), refuses("plugin_capability_invalid"));
  await assert.rejects(client.documentDiff.open({ ...ids, documentId: "" }), refuses("plugin_capability_invalid"));
  await assert.rejects(client.documentDiff.open(null), refuses("plugin_capability_invalid"));
  await assert.rejects(client.documentDiff.close({ sessionId: "" }), refuses("plugin_capability_invalid"));
  assert.equal(transport.calls.length, sent);
  // The comparison survived every refused reply above: close still reaches the Host.
  const closing = client.documentDiff.close({ sessionId: "diff-1" });
  assert.equal(last(transport).method, "documentDiff.close");
  transport.reply(last(transport), { released: true });
  await closing;
  client.dispose();
});

test("a cancelled read ends the comparison and a late open reply is released, never kept", async () => {
  const transport = channel(), client = sdk.createSurfaceClient("surface", transport);
  await open(transport, client);
  const abort = new AbortController();
  const reading = client.documentDiff.context({ sessionId: "diff-1", changeId: "c2", side: "before" }, { signal: abort.signal });
  abort.abort();
  assert.equal(last(transport).method, "request.cancel");
  assert.equal(last(transport).params.requestId, wire(transport, "documentDiff.context").at(-1).requestId);
  transport.reply(wire(transport, "documentDiff.context").at(-1), undefined, "plugin_cancel_requested");
  await assert.rejects(reading, refuses("plugin_cancel_requested"));
  // The Host ended the comparison with the cancelled read; nothing is read from it again.
  const sent = transport.calls.length;
  await assert.rejects(client.documentDiff.page({ sessionId: "diff-1" }), refuses("plugin_session_stale"));
  assert.deepEqual(await client.documentDiff.close({ sessionId: "diff-1" }), { released: true });
  assert.equal(transport.calls.length, sent);

  // An open the caller stopped waiting for: a successful reply that still arrives is released.
  const lateAbort = new AbortController();
  const pending = client.documentDiff.open(ids, { signal: lateAbort.signal });
  lateAbort.abort();
  assert.equal(last(transport).method, "request.cancel");
  transport.reply(wire(transport, "documentDiff.open").at(-1), session({ sessionId: "late-2" }));
  await assert.rejects(pending, refuses("plugin_cancel_requested"));
  assert.equal(last(transport).method, "documentDiff.close");
  assert.deepEqual(last(transport).params, { sessionId: "late-2" });
  transport.reply(last(transport), { released: true });
  await assert.rejects(client.documentDiff.page({ sessionId: "late-2" }), refuses("plugin_session_stale"));
  // An already aborted signal never opens anything.
  await assert.rejects(client.documentDiff.open(ids, { signal: lateAbort.signal }), refuses("plugin_cancel_requested"));
  assert.equal(wire(transport, "documentDiff.open").length, 2);
  client.dispose();
});

test("a Host that ended the comparison drops local ownership; a refused cursor keeps it; a failed close is retryable", async () => {
  const transport = channel(), client = sdk.createSurfaceClient("surface", transport);
  for (const code of ["plugin_session_stale", "plugin_timeout"]) {
    await open(transport, client);
    const pending = client.documentDiff.page({ sessionId: "diff-1" });
    transport.reply(last(transport), undefined, code);
    await assert.rejects(pending, refuses(code));
    if (code === "plugin_timeout") {
      assert.equal(last(transport).method, "documentDiff.close");
      transport.reply(last(transport), { released: true });
    }
    const sent = transport.calls.length;
    assert.deepEqual(await client.documentDiff.close({ sessionId: "diff-1" }), { released: true });
    assert.equal(transport.calls.length, sent, `${code}: the Host already released it`);
  }
  await open(transport, client);
  const refused = client.documentDiff.page({ sessionId: "diff-1", cursor: "unknown" });
  transport.reply(last(transport), undefined, "plugin_capability_invalid");
  await assert.rejects(refused, refuses("plugin_capability_invalid"));
  const closing = client.documentDiff.close({ sessionId: "diff-1" });
  transport.reply(last(transport), undefined, "plugin_request_failed");
  await assert.rejects(closing, refuses("plugin_request_failed"));
  // Unconfirmed release: the comparison stays owned and a retry travels again.
  const retry = client.documentDiff.close({ sessionId: "diff-1" });
  assert.equal(last(transport).method, "documentDiff.close");
  transport.reply(last(transport), { released: true });
  await retry;
  // Concurrent closes of one comparison share nothing once the first was acknowledged.
  await open(transport, client);
  const previousCloses = wire(transport, "documentDiff.close").length;
  const [a, b] = [client.documentDiff.close({ sessionId: "diff-1" }), client.documentDiff.close({ sessionId: "diff-1" })];
  assert.equal(wire(transport, "documentDiff.close").length, previousCloses + 2);
  transport.reply(wire(transport, "documentDiff.close").at(-2), { released: true });
  transport.reply(wire(transport, "documentDiff.close").at(-1), undefined, "plugin_session_stale");
  await a;
  await assert.rejects(b, refuses("plugin_session_stale"));
  // A receipt that is not an acknowledgement is not a release.
  await open(transport, client);
  const unconfirmed = client.documentDiff.close({ sessionId: "diff-1" });
  transport.reply(last(transport), { released: false });
  await assert.rejects(unconfirmed, refuses("plugin_transport_failed"));
  const again = client.documentDiff.close({ sessionId: "diff-1" });
  assert.equal(last(transport).method, "documentDiff.close");
  transport.reply(last(transport), { released: true });
  await again;
  client.dispose();
});

test("dispose releases every owned comparison and cancels an open still in flight", async () => {
  const transport = channel(), client = sdk.createSurfaceClient("surface", transport);
  await open(transport, client);
  await open(transport, client, session({ sessionId: "diff-2" }));
  const inFlight = client.documentDiff.open(ids);
  const callsBefore = transport.calls.length;
  client.dispose();
  const afterDispose = transport.calls.slice(callsBefore).map(call => [call.method, call.params]);
  assert.deepEqual(afterDispose, [["documentDiff.close", { sessionId: "diff-1" }], ["documentDiff.close", { sessionId: "diff-2" }], ["request.cancel", { requestId: wire(transport, "documentDiff.open").at(-1).requestId }]]);
  await assert.rejects(inFlight, refuses("plugin_surface_closed"));
  // The replies that still arrive are ignored and nothing is kept.
  transport.reply(wire(transport, "documentDiff.close").at(-1), { released: true });
  await assert.rejects(client.documentDiff.open(ids), refuses("plugin_surface_closed"));
  await assert.rejects(client.documentDiff.page({ sessionId: "diff-1" }), refuses("plugin_surface_closed"));
  assert.deepEqual(await client.documentDiff.close({ sessionId: "diff-1" }), { released: true });
  assert.equal(transport.calls.length, callsBefore + 3);
});

test("open outlasts the Host's 45s deadline and only times out after it, with a cancel", async t => {
  assert.deepEqual({ ...sdk.DOCUMENT_DIFF_LIMITS }, { openTimeoutMs: 60_000, defaultPageSize: 50, maxPageSize: 200, defaultContextCharacters: 4096, maxContextCharacters: 8192 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const transport = channel(), client = sdk.createSurfaceClient("surface", transport);
  const pending = client.documentDiff.open(ids);
  t.mock.timers.tick(45_000);
  assert.equal(wire(transport, "request.cancel").length, 0, "the Host's own deadline answers first");
  t.mock.timers.tick(14_999);
  assert.equal(wire(transport, "request.cancel").length, 0);
  t.mock.timers.tick(1);
  await assert.rejects(pending, refuses("plugin_timeout"));
  assert.equal(last(transport).method, "request.cancel");
  assert.equal(last(transport).params.requestId, wire(transport, "documentDiff.open").at(-1).requestId);
  // Other methods inherit the ordinary 20s deadline, which the Host's 15s deadline precedes.
  await open(transport, client);
  const reading = client.documentDiff.context({ sessionId: "diff-1", changeId: "c2", side: "before" });
  t.mock.timers.tick(20_000);
  await assert.rejects(reading, refuses("plugin_timeout"));
  assert.deepEqual(transport.calls.slice(-2).map(call => call.method), ["request.cancel", "documentDiff.close"]);
  assert.deepEqual(last(transport).params, { sessionId: "diff-1" });
  transport.reply(last(transport), { released: true });
  client.dispose();
});

test("binary changes without snippets and whitespace-only runs are valid V2 data", async () => {
  const transport = channel(), client = sdk.createSurfaceClient("surface", transport);
  await open(transport, client);
  const reading = client.documentDiff.page({ sessionId: "diff-1" });
  transport.reply(last(transport), changePage([
    { ...deleted, before: null, after: null, kind: "other" },
    { ...inserted, after: snippet(run("\n", "context")) },
  ], null));
  const page = await reading;
  assert.equal(page.changes[0].before, null);
  assert.equal(page.changes[1].after.runs[0].text, "\n");
  client.dispose();
});

test("a read cancelled before dispatch preserves ownership; close invalidates a delayed reply", async () => {
  const transport = channel(), client = sdk.createSurfaceClient("surface", transport);
  await open(transport, client);
  const sent = transport.calls.length;
  await assert.rejects(client.documentDiff.page({ sessionId: "diff-1" }, { signal: AbortSignal.abort() }), refuses("plugin_cancel_requested"));
  assert.equal(transport.calls.length, sent);
  const reading = client.documentDiff.page({ sessionId: "diff-1" });
  const readRequest = last(transport);
  const closing = client.documentDiff.close({ sessionId: "diff-1" });
  assert.equal(last(transport).method, "documentDiff.close");
  transport.reply(last(transport), { released: true });
  await closing;
  transport.reply(readRequest, changePage([inserted], null));
  await assert.rejects(reading, refuses("plugin_session_stale"));
  client.dispose();
});
