import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { historyUi } from "./file_document_operations_journey.mjs";
import { installApplication, nativePluginInput, selectPlugin } from "./plugin_applications.mjs";

const PLUGIN = "com.vibetable.document-review";
const NAV = `nav-plugin-app-${PLUGIN}/open-app`;
const DOC = "review-before.docx";
const REPORT = "document-review.json";
const SECRET = "synthetic-dify-document-review-key";
const BEFORE = "合同金额100万元，付款日12月10日，验收后付款。";
const AFTER = "合同金额120万元，付款日12月20日，交货后付款。";
const FORMAT = "仅格式变化的相同正文";
const DETAIL = "检查金额、付款日期及付款条件的变更。";
const stopPath = task => `/v1/workflows/tasks/${task}/stop`;

async function listenDifyFixture() {
  const requests = [];
  const queued = [];
  let finishHeld;
  const server = http.createServer(async (request, response) => {
    const received = {
      path: request.url,
      method: request.method,
      authorized: request.headers.authorization === "Bearer " + SECRET,
      closedEarly: false,
    };
    requests.push(received);
    const started = performance.now();
    response.on("close", () => {
      received.closedEarly = !response.writableEnded;
      received.elapsedMs = Math.round(performance.now() - started);
    });
    try {
      response.setHeader("Content-Type", "application/json");
      function json(value) { response.end(JSON.stringify(value)); }
      let body = "";
      for await (const chunk of request.setEncoding("utf8")) {
        body += chunk;
        if (body.length > 1024 * 1024) {
          response.writeHead(413).end();
          return;
        }
      }
      const payload = JSON.parse(body);
      received.user = payload.user;
      if (request.url === stopPath("cancel-confirmed") || request.url === stopPath("cancel-lost")) {
        if (request.url === stopPath("cancel-lost")) response.destroy();
        else json({ result: "success" });
        return;
      }
      received.mode = payload.response_mode;
      received.input = JSON.parse(payload.inputs.review_input);
      const next = queued.shift();
      if (request.url !== "/v1/workflows/run" || !next) {
        response.writeHead(400).end();
        return;
      }
      received.case = next;
      if (next === "timeout") return;
      if (next === "invalid-json") {
        response.end('{"data":');
        return;
      }
      const source = received.input.sources.find(item => item.after?.text === AFTER);
      const sourceId = next === "invalid-source" ? "unrelated-source" : source?.sourceId;
      const title = next === "late" ? "旧版本迟到建议" : next === "blocking" ? "阻塞审查建议" : "流式审查建议";
      const suggestions = next === "empty" || received.input.batch.index > 1 ? [] : [{ sourceId, title, detail: DETAIL }];
      const runId = "workflow-" + requests.length;
      const taskId = next.startsWith("cancel-") ? next : "task-" + requests.length;
      const data = {
        id: runId,
        workflow_id: "synthetic-workflow",
        status: next === "failed" ? "failed" : "succeeded",
        outputs: { review_json: JSON.stringify({ suggestions }) },
        error: next === "failed" ? "fixture workflow failed" : null,
      };
      if (received.mode === "blocking") {
        if (next === "late") {
          finishHeld = async () => {
            if (response.destroyed) throw new Error("held workflow disconnected before its late result");
            const finished = once(response, "close");
            json({ task_id: taskId, workflow_run_id: runId, data });
            await finished;
            if (!response.writableFinished) throw new Error("held workflow did not deliver its late result");
            received.finished = true;
          };
          return;
        }
        json({ task_id: taskId, workflow_run_id: runId, data });
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      const event = (name, body) => `data: ${JSON.stringify({
        event: name, task_id: taskId, workflow_run_id: runId, data: body,
      })}\r\n\r\n`;
      response.write(event("workflow_started", { id: runId, workflow_id: data.workflow_id }));
      if (next.startsWith("cancel-")) return;
      if (next === "cut-off") {
        response.end();
        return;
      }
      const bytes = Buffer.from(event("workflow_finished", data));
      const split = Math.max(5, bytes.findIndex(byte => byte >= 0xe0) + 1);
      response.write(bytes.subarray(0, 4));
      await delay(10);
      response.write(bytes.subarray(4, split));
      await delay(10);
      response.end(bytes.subarray(split));
    } catch (error) {
      received.fixtureError = error.name;
      response.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    requests,
    enqueue(...outcomes) { queued.push(...outcomes); },
    async finishHeld() {
      if (!finishHeld) throw new Error("no held workflow response");
      await finishHeld();
    },
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

export async function runDocumentReview(page, recorder, runtime, helpers, picker) {
  const {
    beginBridgeMessageCapture, closeDocumentDiffThroughUi, installDocumentDiffReadCaptureInPage,
    rawWorkspaceV2Request, replicaUiMethod, waitForCapturedBridgeMessage,
  } = helpers;
  const control = name => path.join(runtime.controlsDir, name);
  const evidence = name => path.join(runtime.evidenceDir, name);
  const frame = page.frameLocator('[data-testid="plugin-app-viewport"] iframe');
  const review = id => frame.getByTestId("review-" + id);
  const phase = value => frame.locator(`[data-testid="review-status"][data-phase="${value}"]`)
    .waitFor({ timeout: 30000 });
  const uiState = (id, value) => frame.locator(`[data-testid="review-${id}"][data-state="${value}"]`)
    .waitFor({ timeout: 30000 });
  async function goToFiles() {
    await page.getByTestId("nav-files").click();
    await page.getByTestId("file-workspace").waitFor();
  }
  async function openPlugin() {
    await page.getByTestId(NAV).click();
    await review("open").waitFor({ timeout: 30000 });
  }
  async function useMode(mode) {
    await review("mode").selectOption(mode);
    await review("configure").click();
    await uiState("service-status", "ready");
  }
  async function compare(revision) {
    await beginBridgeMessageCapture(page, ["document.diffCompleted"]);
    await revision.getByTestId("compare-revision").click();
    const compared = await waitForCapturedBridgeMessage(page, 30000);
    await page.getByTestId("diff-details").locator("[data-change-id]").first().waitFor({ timeout: 30000 });
    recorder.check("the real file history comparison opened", compared.payload?.outcome === "ready", { compared });
    return compared.payload.session;
  }
  async function assertSuggestion(title, sourceId) {
    const suggestion = review("suggestion").filter({ hasText: title });
    await suggestion.waitFor({ timeout: 30000 });
    const link = suggestion.getByTestId("review-source-link");
    await link.click();
    const source = frame.locator(`[data-testid="review-source"][data-source-id="${sourceId}"]`);
    recorder.check("a suggestion focuses the exact source with the before and after contract terms",
      await source.evaluate(element => element === document.activeElement)
      && (await source.textContent()).includes(BEFORE)
      && (await source.textContent()).includes(AFTER));
  }
  async function assertFormattingSource(sourceId) {
    const source = frame.locator(`[data-testid="review-source"][data-source-id="${sourceId}"]`);
    const formatted = await source.locator('details[data-testid="review-source-format"][open]').allInnerTexts();
    recorder.check("the report displays the 14 pt revision beside its differently styled original",
      formatted.length === 2 && !/14\s*pt/.test(formatted[0]) && /14\s*pt/.test(formatted[1]),
    { formatted });
  }
  async function waitForFixture(predicate, label) {
    const deadline = Date.now() + 5000;
    while (!predicate() && Date.now() < deadline) await delay(50);
    if (!predicate()) throw new Error(`Dify fixture did not observe ${label}`);
  }

  const fixture = await listenDifyFixture();
  try {
    await page.evaluate(installDocumentDiffReadCaptureInPage);
    await fs.writeFile(control("document-source.txt"), control(DOC) + "\n");
    await goToFiles();
    await beginBridgeMessageCapture(page, ["document.workspaceChanged", "document.operationFailed"]);
    await page.getByTestId("document-import").click();
    const imported = await waitForCapturedBridgeMessage(page, 30000);
    recorder.check("the Host imported the synthetic DOCX", imported.payload?.reason === "import", { imported });
    const listed = await rawWorkspaceV2Request(page, "fileHistory.queryDocuments", {
      logic: "and", filters: [{ field: "relativePath", operator: "eq", value: DOC }],
      sort: [{ field: "relativePath", direction: "asc" }], limit: 10, cursor: null,
    });
    const original = listed.result.documents[0];
    const { documentId, effectiveRevisionId: historicalRevisionId } = original;
    const tree = await historyUi(page, DOC, historicalRevisionId);
    const originalRow = tree.locator(`[data-revision-id="${historicalRevisionId}"]`);
    await fs.writeFile(control("file-upgrade-source.txt"), control("review-after.docx") + "\n");
    const upgraded = await replicaUiMethod(page, recorder, "fileHistory.upgrade", () =>
      originalRow.getByRole("button", { name: /^(选择文件建立新版|Add version from file)$/ }).click());
    const effectiveRevisionId = upgraded.result.revisionId;
    await historyUi(page, DOC, effectiveRevisionId);

    const local = await compare(originalRow);
    recorder.check("built-in diff shows content replacements, pure formatting and partial DOCX coverage",
      local.historicalRevisionId === historicalRevisionId && local.effectiveRevisionId === effectiveRevisionId
      && local.summary.replacements === 3 && local.summary.formattingChanges === 2
      && local.warnings.includes("partialCoverage"), { local });
    await closeDocumentDiffThroughUi(page, local.sessionId);
    await originalRow.getByTestId("file-history-copy-version-pair").waitFor();
    const pair = { documentId, historicalRevisionId, effectiveRevisionId };
    const readTree = async () => (await rawWorkspaceV2Request(page, "fileHistory.readTree", { documentId })).result;
    const beforeReview = await readTree();
    const workspaceId = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession.workspaceId);
    const materialized = path.join(runtime.dataRoot, "shell", "workspaces", workspaceId, "files", DOC);

    await installApplication(page, runtime, "document-review", PLUGIN);
    await openPlugin();
    // Enter the actual UI-selected pair without changing the runner's OS clipboard.
    await review("pair-json").fill(JSON.stringify(pair));
    await review("open").click();
    await frame.locator('[data-testid="review-status"]:is([data-phase="ready"], [data-phase="failed"], [data-phase="stale"])')
      .waitFor({ timeout: 30000 }).catch(() => {});
    const initial = await review("status").evaluate(status => ({
      phase: status.dataset.phase,
      message: status.textContent?.trim().slice(0, 300),
      remoteStop: status.dataset.remoteStop,
      hasTask: status.dataset.hasTask,
    }), null, { timeout: 2000 }).catch(() => ({ phase: "missing" }));
    recorder.check("the installed review opens the real revision pair", initial.phase === "ready",
      { initial, outboundRequests: fixture.requests.length });
    recorder.check("installed review loads deterministic evidence with built-in details closed",
      await page.getByTestId("diff-details").isHidden()
      && (await review("report").textContent()).includes(AFTER) && fixture.requests.length === 0);
    if (process.env.GITHUB_ACTIONS !== "true" || process.env.CI !== "true") {
      throw new Error("Initial document review opened. The remaining S52 steps require controlled GitHub CI native input.");
    }
    for (const name of ["attachment-target.txt", "attachment-replacement-source.txt"]) {
      await fs.writeFile(control(name), "native-dialog\n");
    }

    await review("service-config").locator("summary").click();
    await review("origin").fill(fixture.origin);
    await review("api-path").fill("/v1");
    await review("api-key").fill(SECRET);
    await review("mode").selectOption("blocking");
    await review("configure").click();
    const approval = await nativePluginInput(runtime, "click", "plugin-service-approve", "review-network-approved", fixture.origin);
    recorder.check("the review fixture uses exact-origin WPF approval with real SendInput",
      approval.status === "completed" && approval.input === "SendInput"
      && approval.boundOrigin === fixture.origin && approval.boundPlugin === PLUGIN, { approval });
    await uiState("service-status", "ready");

    async function run(outcomes, terminal) {
      const previous = fixture.requests.length;
      fixture.enqueue(...outcomes);
      await review("run").click();
      await phase(terminal);
      const received = fixture.requests.slice(previous);
      recorder.check(`Dify v1 fixture processed ${outcomes.join(", ")} once, in order`,
        received.length === outcomes.length && received.every((request, index) =>
          request.case === outcomes[index] && request.method === "POST" && request.authorized && !request.fixtureError));
      return received;
    }
    const [blocked, blockedLast] = await run(["blocking", "blocking"], "complete");
    const input = blocked.input;
    const terms = input.sources.find(item => item.kind === "replace" && item.after?.text === AFTER);
    const format = input.sources.find(item => item.kind === "format" && item.after?.text === FORMAT);
    const fragments = [blocked, blockedLast].flatMap(request => request.input.sources)
      .filter(source => source.kind === "replace").map(source => source.after.snippet);
    recorder.check("the workflow receives real two-sided evidence for changed terms and pure formatting",
      blocked.mode === "blocking" && Boolean(blocked.user) && isDeepStrictEqual(input.pair, pair)
      && input.diffExhausted && isDeepStrictEqual(input.batch, { index: 1, total: 2 })
      && isDeepStrictEqual(blockedLast.input.batch, { index: 2, total: 2 })
      && isDeepStrictEqual(blockedLast.input.pair, pair) && isDeepStrictEqual(input.summary, local.summary)
      && isDeepStrictEqual(input.coverage, local.coverage)
      && isDeepStrictEqual(input.warnings, local.warnings)
      && isDeepStrictEqual(fragments, ["120万元", "20日", "交货"])
      && terms?.before?.text === BEFORE && terms.before.revisionId === historicalRevisionId
      && terms.after.revisionId === effectiveRevisionId
      && terms.before.location?.part === "body" && Number.isInteger(terms.before.location.paragraphIndex)
      && terms.after.location?.part === "body" && Number.isInteger(terms.after.location.paragraphIndex)
      && format?.before?.text === FORMAT
      && format.before.richRuns?.some(run => run.text === FORMAT && run.fontSizePt === null)
      && format.after.richRuns?.some(run => run.text === FORMAT && run.fontSizePt === 14),
    { input });
    await assertSuggestion("阻塞审查建议", terms.sourceId);
    await assertFormattingSource(format.sourceId);

    await useMode("streaming");
    const [streamed, streamedLast] = await run(["streaming", "streaming"], "complete");
    recorder.check("the same approved credential and source scope work in streaming mode",
      streamed.mode === "streaming" && streamed.user === blocked.user
      && streamedLast.mode === "streaming" && streamedLast.user === blockedLast.user
      && isDeepStrictEqual(streamed.input, blocked.input) && isDeepStrictEqual(streamedLast.input, blockedLast.input));
    await assertSuggestion("流式审查建议", terms.sourceId);
    await page.screenshot({ path: evidence("52-review-sources.png") });
    const [saved] = await Promise.all([picker(runtime, "review-save"), review("save").click()]);
    await uiState("file-status", "saved");
    const reportText = await fs.readFile(control(REPORT), "utf8");
    const report = JSON.parse(reportText);
    recorder.check("the native save preserves evidence and suggestions without credentials",
      saved.input === "SendInput" && !reportText.includes(SECRET)
      && isDeepStrictEqual(report.pair, pair)
      && isDeepStrictEqual(report.sources, [...input.sources, ...blockedLast.input.sources])
      && isDeepStrictEqual(report.coverage, input.coverage) && isDeepStrictEqual(report.warnings, input.warnings)
      && report.outcome === "complete" && report.completedBatches === 2
      && isDeepStrictEqual(report.suggestions, [{ sourceId: terms.sourceId, title: "流式审查建议", detail: DETAIL }]),
    { saved });

    await useMode("blocking");
    for (const outcomes of [["failed"], ["invalid-json"], ["invalid-source"], ["empty", "empty"]]) {
      await run(outcomes, outcomes[0] === "empty" ? "complete" : "failed");
      recorder.check(`${outcomes[0]} leaves only the deterministic local evidence`,
        await review("suggestion").count() === 0 && (await review("report").textContent()).includes(AFTER));
    }
    await run(["blocking", "failed"], "partial");
    await assertSuggestion("阻塞审查建议", terms.sourceId);
    await review("timeout").fill("2");
    await review("configure").click();
    await uiState("service-status", "ready");
    const [timedOut] = await run(["timeout"], "failed");
    await waitForFixture(() => timedOut.closedEarly, "the held request close after timeout");
    recorder.check("a two-second configured timeout closes the request and retains only local evidence",
      timedOut.elapsedMs >= 1000 && fixture.requests.at(-1) === timedOut
      && await review("suggestion").count() === 0
      && (await review("report").textContent()).includes(AFTER));
    await review("timeout").fill("20");
    await useMode("streaming");
    await run(["cut-off"], "failed");
    recorder.check("a stream that ends before workflow_finished still permits local evidence review",
      await review("suggestion").count() === 0 && (await review("report").textContent()).includes(AFTER));
    for (const [task, status] of [["cancel-confirmed", "confirmed"], ["cancel-lost", "failed"]]) {
      const requestCount = fixture.requests.length;
      fixture.enqueue(task);
      await review("run").click();
      await frame.locator('[data-testid="review-status"][data-has-task="true"]').waitFor({ timeout: 15000 });
      await review("cancel").click();
      await phase("cancelled");
      await frame.locator(`[data-testid="review-status"][data-remote-stop="${status}"]`).waitFor({ timeout: 15000 });
      const cancellation = fixture.requests.find(request => request.case === task);
      const stop = fixture.requests.filter(request => request.path === stopPath(task));
      await waitForFixture(() => cancellation?.closedEarly, "the locally cancelled stream close");
      recorder.check(`local cancellation reports the ${status} stop receipt without replaying either request`,
        stop.length === 1 && stop[0].method === "POST" && (status !== "failed" || stop[0].closedEarly)
        && stop[0].authorized && stop[0].user === cancellation.user && cancellation.user === blocked.user
        && fixture.requests.length === requestCount + 2);
      await review("open").click();
      await phase("ready");
    }

    const afterReview = await readTree();
    recorder.check("analysis and native save preserve materialized bytes, the same revision tree and effective pointer",
      isDeepStrictEqual(beforeReview, afterReview)
      && (await fs.readFile(materialized)).equals(await fs.readFile(control("review-after.docx"))),
    { beforeReview, afterReview });
    await useMode("blocking");
    const beforeLate = fixture.requests.length;
    fixture.enqueue("late");
    await review("run").click();
    await waitForFixture(() => fixture.requests.at(-1)?.case === "late", "the held workflow start");
    const late = fixture.requests.at(-1);
    // Use the same public restore command as the version tree while its plugin frame stays mounted.
    const restored = await rawWorkspaceV2Request(page, "fileHistory.restore", {
      documentId, expectedEffectiveRevisionId: effectiveRevisionId, historicalRevisionId,
    });
    const newEffectiveRevisionId = restored.result?.revisionId;
    recorder.check("a real workspace restore advances authority while the old-version request is held",
      Boolean(newEffectiveRevisionId) && newEffectiveRevisionId !== effectiveRevisionId
      && (await readTree()).effectiveRevisionId === newEffectiveRevisionId
      && isDeepStrictEqual(late.input.pair, pair), { restored });
    await phase("running");
    await fixture.finishHeld();
    await phase("stale");
    recorder.check("the same plugin surface rejects a successfully delivered late old-version suggestion",
      late.finished && fixture.requests.length === beforeLate + 1 && await review("suggestion").count() === 0);

    await page.getByTestId("plugin-app-return").click();
    await openPlugin();
    await review("pair-json").fill(JSON.stringify(pair));
    await review("open").click();
    await frame.locator('[data-testid="review-status"]:is([data-phase="failed"], [data-phase="stale"])')
      .waitFor({ timeout: 30000 });
    const [reopened] = await Promise.all([picker(runtime, "review-open"), review("reopen").click()]);
    await uiState("file-status", "opened");
    await phase("historical");
    await assertSuggestion("流式审查建议", terms.sourceId);
    await assertFormattingSource(format.sourceId);
    recorder.check("native reopen after the source revision changes uses the saved evidence without a workflow replay",
      reopened.input === "SendInput" && fixture.requests.length === beforeLate + 1
      && newEffectiveRevisionId !== pair.effectiveRevisionId && isDeepStrictEqual(
        JSON.parse(await fs.readFile(control(REPORT), "utf8")), report), { reopened });

    await page.getByTestId("plugin-app-return").click();
    await selectPlugin(page, PLUGIN);
    await page.locator('button[data-testid="plugin-toggle"].enabled').click();
    await page.getByTestId(NAV).waitFor({ state: "hidden" });
    await goToFiles();
    const updatedTree = await historyUi(page, DOC, newEffectiveRevisionId);
    const disabled = await compare(updatedTree.locator(`[data-revision-id="${effectiveRevisionId}"]`));
    recorder.check("disabling the review plugin leaves local document comparison usable",
      disabled.historicalRevisionId === effectiveRevisionId && disabled.effectiveRevisionId === newEffectiveRevisionId
      && disabled.summary.replacements > 0 && disabled.summary.formattingChanges > 0, { disabled });
    await closeDocumentDiffThroughUi(page, disabled.sessionId);
  } finally {
    await fixture.close();
    await fs.writeFile(evidence("52-document-review.json"), JSON.stringify(fixture.requests, null, 2));
    await page.evaluate(() => window.__vibetableE2EDocumentDiffReads?.release());
  }
}
