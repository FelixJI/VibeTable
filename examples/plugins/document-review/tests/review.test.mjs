import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const plugin = path => fileURLToPath(new URL(path, import.meta.url));
const bundle = await build({
  entryPoints: [plugin("../src/review.ts")], tsconfig: plugin("../tsconfig.json"),
  bundle: true, format: "esm", platform: "neutral", write: false,
});
const { ReviewController, parseReport, serializeReport, REVIEW_LIMITS } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64")
);

const workspace = "local:" + "a".repeat(32);
const pair = {
  documentId: "bbbbbbbb-0000-0000-0000-000000000001",
  historicalRevisionId: "bbbbbbbb-0000-0000-0000-000000000002",
  effectiveRevisionId: "bbbbbbbb-0000-0000-0000-000000000003",
};
const settings = {
  serviceId: "synthetic-service", secretRef: "synthetic-credential-reference", apiPath: "/v1",
  origin: "https://example.invalid", mode: "blocking", user: "fixture",
};
const location = {
  part: "body", sectionIndex: null, paragraphIndex: 0, nearestHeading: null,
  tableIndex: null, rowIndex: null, columnIndex: null, sheetName: null, cellAddress: null,
};
const run = (text, styles = {}) => ({ text, role: "changed", bold: null, italic: null, underline: null,
  strike: null, fontSizePt: null, fontFamily: null, foreground: null, background: null, styleName: null, ...styles });
const snippet = text => ({ runs: [run(text)] });
function host(size, makeSnippet = snippet) {
  const changes = Array.from({ length: size }, (_, i) => ({
    changeId: "ephemeral-change-" + i, kind: i === 0 ? "format" : "replace", confidence: "exact",
    location, before: makeSnippet(i === 0 ? "排版" : "旧金额", "before"),
    after: makeSnippet(i === 0 ? "排版" : "新金额", "after"),
  }));
  let generation = 0;
  const sessions = new Map();
  return {
    stale: false,
    contexts: [],
    async open(request) {
      const sessionId = "ephemeral-session-" + ++generation;
      sessions.set(sessionId, request);
      return {
        ...request, sessionId, format: "text", provider: "builtIn", fidelity: "structural",
        summary: { totalChangeGroups: size, rawRevisionCount: size, insertions: 0, deletions: 0,
          replacements: Math.max(0, size - 1), moves: 0, formattingChanges: Math.min(1, size),
          tableChanges: 0, commentChanges: 0, otherChanges: 0 },
        coverage: { areas: [{ area: "formatting", status: "partial" }], truncated: false },
        warnings: ["partialCoverage"],
      };
    },
    async page({ sessionId, cursor, limit }) {
      if (this.stale || !sessions.has(sessionId)) throw new Error("expired");
      const offset = Number(cursor ?? 0);
      return { sessionId, changes: changes.slice(offset, offset + limit),
        nextCursor: offset + limit < size ? String(offset + limit) : null };
    },
    async context(request) {
      this.contexts.push(request);
      const { sessionId, changeId, side, maxCharacters } = request;
      const versions = sessions.get(sessionId);
      const change = changes.find(c => c.changeId === changeId);
      const line = side === "before" ? 1 : 3;
      const missing = changeId === "ephemeral-change-3" && side === "before";
      return { documentId: versions.documentId, changeId, sessionId, side,
        revisionId: side === "before" ? versions.historicalRevisionId : versions.effectiveRevisionId,
        location: { ...location, paragraphIndex: line }, sourceRange: { startLine: line, lineCount: 1 },
        status: missing ? "unavailable" : "available", reason: missing ? "synthetic-missing" : null,
        text: missing ? null : change[side].runs[0].text.repeat(maxCharacters).slice(0, maxCharacters),
        truncated: !missing };
    },
    async close({ sessionId }) { sessions.delete(sessionId); return { released: true }; },
  };
}
const response = (result, status = 200) => ({
  status, headers: { "content-type": "application/json" },
  body: [new TextEncoder().encode(JSON.stringify(result))], async close() {},
});
const answer = (sourceId, title = "核对") => response({
  data: { status: "succeeded", outputs: { review_json: JSON.stringify({
    suggestions: sourceId ? [{ sourceId, title, detail: "请核对原位置。" }] : [],
  }) } },
});
const requestInput = request => JSON.parse(JSON.parse(new TextDecoder().decode(request.body)).inputs.review_input);
const deferred = () => Promise.withResolvers();

test("同一比较会话按顺序核验两侧，历史侧失效后不再读当前侧", async () => {
  for (const stale of [false, true]) {
    const diff = host(1);
    const started = deferred();
    const release = deferred();
    const read = diff.context.bind(diff);
    const sides = [];
    diff.context = async request => {
      sides.push(request.side);
      if (request.side === "before") {
        started.resolve();
        await release.promise;
        if (stale) throw Object.assign(new Error("expired"), { code: "plugin_session_stale" });
      }
      return read(request);
    };
    const controller = new ReviewController(diff, {}, () => {});
    const opening = controller.open(workspace, pair);
    await started.promise;
    assert.deepEqual(sides, ["before"]);
    release.resolve();
    await opening;
    assert.deepEqual(sides, stale ? ["before"] : ["before", "after"]);
    assert.equal(controller.state.phase, stale ? "stale" : "ready");
  }
});

test("固定预算和两侧锚点入档，跨批引用不会污染已完成的建议", async () => {
  const diff = host(REVIEW_LIMITS.sources + 1);
  const sent = [];
  const controller = new ReviewController(diff, { async request(request) {
    const input = requestInput(request);
    sent.push(input);
    return answer(input.batch.index === 1 ? input.sources[0].sourceId : "S1");
  } }, () => {});
  await controller.open(workspace, pair);
  assert.equal(controller.state.phase, "ready");
  assert.equal(diff.contexts.length, REVIEW_LIMITS.sources * 2);
  await controller.analyze(settings);
  const { report, phase } = controller.state;
  assert.equal(phase, "partial");
  assert.equal(sent.length, 2);
  assert.equal(report.sources.length, REVIEW_LIMITS.sources);
  assert.equal(report.diffExhausted, false);
  assert.equal(report.completedBatches, 1);
  assert.deepEqual(report.suggestions.map(s => s.sourceId), ["S1"]);
  assert.deepEqual(sent[0].pair, pair);
  assert.deepEqual(sent[0].coverage, report.coverage);
  assert.deepEqual(sent[1].sources, report.sources.slice(4, 8));
  const source = report.sources[0];
  assert.equal(source.kind, "format");
  assert.equal(source.before.revisionId, pair.historicalRevisionId);
  assert.equal(source.after.revisionId, pair.effectiveRevisionId);
  assert.equal(source.before.text, source.after.text);
  assert.equal(source.before.truncated, true);
  assert.notDeepEqual(source.before.sourceRange, source.after.sourceRange);
  assert.equal(report.sources[3].before.text, null);
  assert.equal(report.sources[3].before.reason, "synthetic-missing");
  const saved = serializeReport(report);
  assert.doesNotMatch(saved, /synthetic-(service|credential)|ephemeral-(change|session)/);
  assert.deepEqual(parseReport(saved), report);
  for (const mutate of [
    r => { r.credential = "unexpected"; },
    r => { r.pair.documentId = "unknown"; },
    r => { r.sources[0].after.revisionId = r.pair.historicalRevisionId; },
    r => { r.sources[0].before.sourceRange.startLine = 100; },
    r => { r.sources[0].before.location.sheetName = "invalid"; },
    r => { r.sources[2].sourceId = r.sources[1].sourceId; },
    r => { r.sources[3].before.truncated = true; },
    r => { r.completedBatches = 0; },
    r => { r.suggestions[0].sourceId = "S5"; },
    r => { r.diffExhausted = true; },
    r => { r.warnings = []; },
  ]) {
    const candidate = JSON.parse(saved);
    mutate(candidate);
    assert.throws(() => parseReport(JSON.stringify(candidate)));
  }
});

test("远端响应返回前宿主撤销授权，原会话的结果无法交付", async () => {
  const diff = host(2);
  const controller = new ReviewController(diff, { async request() { diff.stale = true; return answer("S1"); } }, () => {});
  await controller.open(workspace, pair);
  await controller.analyze(settings);
  assert.equal(controller.state.phase, "stale");
  assert.equal(controller.state.report, null);
});

test("换工作区重开同一版本对时迟到的成功响应被丢弃", async () => {
  const diff = host(2);
  const started = deferred(), receipt = deferred();
  const controller = new ReviewController(diff, { async request() { started.resolve(); return receipt.promise; } }, () => {});
  await controller.open(workspace, pair);
  const pending = controller.analyze(settings);
  await started.promise;
  await controller.open("local:" + "b".repeat(32), pair);
  receipt.resolve(answer("S1", "旧工作区结果"));
  await pending;
  assert.equal(controller.state.phase, "ready");
  assert.equal(controller.state.report.workspaceId, "local:" + "b".repeat(32));
  assert.deepEqual(controller.state.report.suggestions, []);
});

test("流式取消只对旧任务发送停止请求，迟到回执不能覆盖新选择", async () => {
  const diff = host(1);
  const delivered = deferred(), receipt = deferred(), stopRequested = deferred(), eof = deferred();
  const calls = [];
  const controller = new ReviewController(diff, { async request(request, options) {
    calls.push({ request, signal: options.signal });
    if (request.url.endsWith("/stop")) { stopRequested.resolve(); return receipt.promise; }
    return { status: 200, headers: { "content-type": "text/event-stream" }, async close() {}, body: (async function* () {
      yield new TextEncoder().encode('data: {"event":"workflow_started","task_id":"task-1"}\n\n');
      await eof.promise;
    })() };
  } }, state => { if (state.hasTask) delivered.resolve(); });
  await controller.open(workspace, pair);
  const run = controller.analyze({ ...settings, mode: "streaming" });
  await delivered.promise;
  const cancel = controller.cancel();
  await stopRequested.promise;
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(controller.state.remoteStop, "pending");
  assert.match(calls[1].request.url, /\/workflows\/tasks\/task-1\/stop$/);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(calls[1].request.body)), { user: settings.user });
  await controller.open(workspace, { ...pair, effectiveRevisionId: "bbbbbbbb-0000-0000-0000-000000000009" });
  receipt.resolve(response({ result: "success" }));
  eof.resolve();
  await Promise.all([run, cancel]);
  assert.equal(controller.state.phase, "ready");
  assert.equal(controller.state.remoteStop, "none");
  assert.deepEqual(controller.state.report.suggestions, []);
});

test("空建议和零变更保留确定性范围；工作流失败后仍可保存本地差异", async () => {
  for (const [size, fail] of [[0, false], [1, false], [1, true]]) {
    const diff = host(size);
    let calls = 0;
    const controller = new ReviewController(diff, { async request() {
      calls++;
      return fail ? response({}, 503) : answer(null);
    } }, () => {});
    await controller.open(workspace, pair);
    await controller.analyze(settings);
    assert.equal(controller.state.phase, fail ? "failed" : "complete");
    assert.equal(calls, size);
    const report = parseReport(serializeReport(controller.state.report));
    assert.equal(report.sources.length, size);
    assert.deepEqual(report.suggestions, []);
    assert.equal(report.completedBatches, fail ? 0 : size);
    assert.deepEqual(report.warnings, ["partialCoverage"]);
  }
});

test("阻塞模式取消后忽略仍然成功结束的工作流", async () => {
  const diff = host(1);
  const started = deferred(), receipt = deferred();
  const requests = [];
  const controller = new ReviewController(diff, { async request(request, { signal }) {
    requests.push(request.url);
    started.resolve(signal);
    return receipt.promise;
  } }, () => {});
  await controller.open(workspace, pair);
  const pending = controller.analyze(settings);
  const signal = await started.promise;
  await controller.cancel();
  assert.equal(signal.aborted, true);
  assert.equal(controller.state.remoteStop, "unsupported");
  receipt.resolve(answer("S1"));
  await pending;
  assert.equal(controller.state.phase, "cancelled");
  assert.deepEqual(controller.state.report.suggestions, []);
  assert.equal(parseReport(serializeReport(controller.state.report)).outcome, "cancelled");
  assert.equal(requests.length, 1);
});

test("文字相同的分段角色和格式变化进入模型输入、保存及重新读回", async () => {
  const before = [run("金额", { role: "context" }), run("120", { role: "deleted", bold: false,
    foreground: "000000", fontFamily: "宋体", fontSizePt: 11, styleName: "正文" })];
  const after = [run("金额", { role: "context" }), run("120", { role: "inserted", bold: true,
    italic: true, underline: false, strike: false, foreground: "AABBCC", background: "EEEEEE",
    fontFamily: "黑体", fontSizePt: 12, styleName: "强调" })];
  const diff = host(1, (_, side) => ({ runs: side === "before" ? before : after }));
  let input;
  const controller = new ReviewController(diff, { async request(request) {
    input = requestInput(request);
    return answer("S1");
  } }, () => {});
  await controller.open(workspace, pair);
  await controller.analyze(settings);
  assert.equal(controller.state.phase, "complete");
  const saved = serializeReport(controller.state.report);
  const [persisted] = parseReport(saved).sources;
  assert.deepEqual(input.sources, [persisted]);
  assert.equal(persisted.kind, "format");
  assert.equal(persisted.before.snippet, persisted.after.snippet);
  assert.deepEqual(persisted.before.richRuns, before);
  assert.deepEqual(persisted.after.richRuns, after);
  assert.equal(persisted.before.richRunsTruncated, false);
  assert.equal(persisted.after.richRunsTruncated, false);
  for (const mutate of [
    s => { delete s.richRuns[0].italic; },
    s => { s.richRuns[0].external = true; },
    s => { s.richRuns[1].bold = "true"; },
    s => { s.richRuns[1].fontSizePt = -1; },
    s => { s.richRuns[1].role = "normal"; },
    s => { s.richRuns[1].styleName = "长".repeat(REVIEW_LIMITS.styleCharacters + 1); },
    s => { s.richRuns[0].text = "编造证据"; },
    s => { s.richRuns.pop(); },
    s => { s.richRuns = null; },
  ]) {
    const candidate = JSON.parse(saved);
    mutate(candidate.sources[0].after);
    assert.throws(() => parseReport(JSON.stringify(candidate)));
  }
});

test("格式段数、样式长度和序列化字节分别受限，整批仍可发送并标示截断", async () => {
  // Short runs exercise the run-count limit even when their plain text still fits.
  const many = Array.from({ length: REVIEW_LIMITS.richRuns + 2 }, () => run("甲"));
  // Control characters grow during JSON encoding, exercising the byte cap independently of UTF-16 length.
  const large = Array.from({ length: 5 }, () => run("\u0001".repeat(50),
    { styleName: "样".repeat(90), fontFamily: "🦊".repeat(40), foreground: "橙".repeat(90) }));
  const diff = host(REVIEW_LIMITS.batchSize, (_, side) => ({ runs: side === "before" ? many : large }));
  let input;
  const controller = new ReviewController(diff, { async request(request) {
    input = requestInput(request);
    return answer("S1");
  } }, () => {});
  await controller.open(workspace, pair);
  await controller.analyze(settings);
  assert.equal(controller.state.phase, "complete");
  assert.equal(input.sources.length, REVIEW_LIMITS.batchSize);
  assert.ok(Buffer.byteLength(JSON.stringify(input)) < REVIEW_LIMITS.inputBytes);
  const source = input.sources[0];
  assert.equal(source.before.richRuns.length, REVIEW_LIMITS.richRuns);
  assert.equal(source.before.richRunsTruncated, true);
  assert.equal(source.before.snippetTruncated, false);
  assert.equal(source.after.richRuns[0].styleName.length, REVIEW_LIMITS.styleCharacters);
  assert.ok(source.after.richRuns[0].fontFamily.isWellFormed());
  assert.equal(source.after.richRunsTruncated, true);
  assert.equal(source.after.snippetTruncated, false);
  assert.ok(source.after.richRuns.map(r => r.text).join("").length < source.after.snippet.length);
  assert.ok(Buffer.byteLength(JSON.stringify(source.after.richRuns)) <= REVIEW_LIMITS.richRunBytes);
  const saved = serializeReport(controller.state.report);
  assert.deepEqual(parseReport(saved).sources, input.sources);
  for (const mutate of [
    s => { s.before.richRuns.push(s.before.richRuns[0]); },
    s => { s.after.richRuns = Array(5).fill(s.after.richRuns[0]); },
    s => { s.after.richRunsTruncated = false; },
  ]) {
    const candidate = JSON.parse(saved);
    mutate(candidate.sources[0]);
    assert.throws(() => parseReport(JSON.stringify(candidate)));
  }
});
