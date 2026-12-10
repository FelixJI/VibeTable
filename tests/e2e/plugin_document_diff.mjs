import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { selectPlugin } from "./plugin_applications.mjs";

const PLUGIN_ID = "com.vibetable.e2e.document-diff";

export async function installDocumentDiffPlugin(page, recorder, runtime) {
  const picker = path.join(runtime.controlsDir, "plugin-source.txt");
  const original = await fs.readFile(picker);
  try {
    await fs.writeFile(picker, path.join(runtime.controlsDir, "document-diff.vtplugin") + "\n");
    await page.getByTestId("nav-plugins").click();
    await page.getByTestId("plugin-install-package").click();
    await page.getByTestId("plugin-install-plan").waitFor({ timeout: 30_000 });
    await page.getByTestId("plugin-install-commit").click();
    await selectPlugin(page, PLUGIN_ID);
    const toggle = page.locator('button[data-testid="plugin-toggle"].enabled:not([disabled])');
    await toggle.waitFor({ timeout: 30_000 });
    recorder.check("the packaged document diff plugin is installed and enabled", await toggle.isVisible());
  } finally {
    await fs.writeFile(picker, original);
  }
}

export async function startDocumentDiffPlugin(page) {
  await selectPlugin(page, PLUGIN_ID);
  await page.locator(".action-row").filter({ hasText: "compare-fixtures" }).locator("button.run-button").click();
  const runner = page.getByTestId("plugin-headless-runner");
  const iframe = await runner.locator("iframe").elementHandle({ timeout: 30_000 });
  const frame = await iframe.contentFrame();
  await frame.waitForFunction(() => Boolean(window.qaDocumentDiff), null, { timeout: 30_000 });
  await runner.getByRole("button", { name: "收起任务，继续使用工作区" }).click();
  return {
    async call(method, input) {
      const receipt = await frame.evaluate(async ({ method, input }) => {
        try {
          return { ok: true, value: await window.qaDocumentDiff[method](input) };
        } catch (error) {
          return { ok: false, code: error.code, message: String(error) };
        }
      }, { method, input });
      if (receipt.ok) return receipt.value;
      if (method === "page" && receipt.code === "plugin_session_stale") return receipt;
      throw new Error("documentDiff." + method + " failed: " + JSON.stringify(receipt));
    },
    async finish() {
      await frame.evaluate(() => window.qaDocumentDiff.finish());
      await page.getByTestId("plugin-headless-close").click();
    },
  };
}

export async function openPluginDiff(page, recorder, plugin, refs) {
  const closed = await page.getByTestId("diff-details").isHidden();
  const session = await plugin.call("open", refs);
  recorder.check("the installed SDK independently compares the real revision pair with the built-in comparison closed",
    closed && session.documentId === refs.documentId
      && session.historicalRevisionId === refs.historicalRevisionId
      && session.effectiveRevisionId === refs.effectiveRevisionId, { refs, session });
  return session;
}

export async function verifyPluginTextDiff(recorder, plugin, session, firstPage, report, originalLines) {
  const sessionId = session.sessionId;
  const changes = [...firstPage.changes];
  let nextCursor = firstPage.nextCursor;
  const cursors = new Set();
  while (nextCursor !== null) {
    recorder.check("installed SDK pagination advances without repeating a cursor",
      typeof nextCursor === "string" && !cursors.has(nextCursor) && changes.length < report.changes.length,
    { nextCursor, changeCount: changes.length });
    cursors.add(nextCursor);
    const next = await plugin.call("page", { sessionId, cursor: nextCursor, limit: 7 });
    recorder.check("the same plugin session serves the next bounded page after the built-in UI closes",
      next.sessionId === sessionId && next.changes.length > 0 && next.changes.length <= 7,
    { expectedSessionId: sessionId, sessionId: next.sessionId, changeCount: next.changes.length });
    changes.push(...next.changes);
    nextCursor = next.nextCursor;
  }
  const { sessionId: uiSessionId, entryHandle, contractVersion, canOpenComparisonArtifact,
    canExportComparisonArtifact, ...uiSession } = report.session;
  const { sessionId: pluginSessionId, documentId, ...pluginSession } = session;
  // Each computation assigns its own change IDs.
  const content = rows => rows.map(({ changeId, ...row }) => row);
  recorder.check("all installed SDK change groups, runs, locations, coverage, and warnings match the complete built-in JSON report",
    isDeepStrictEqual(pluginSession, uiSession) && isDeepStrictEqual(content(changes), content(report.changes))
      && changes.length === new Set(changes.map(change => change.changeId)).size
      && cursors.size > 0 && pluginSessionId !== uiSessionId,
    { documentId, entryHandle, contractVersion, canOpenComparisonArtifact, canExportComparisonArtifact,
      pluginSession, uiSession, changeCount: changes.length, pageCount: cursors.size + 1 });
  const change = changes.find(row => row.location.paragraphIndex === originalLines.before.index);
  for (const [side, revisionId, source] of [
    ["before", session.historicalRevisionId, originalLines.before],
    ["after", session.effectiveRevisionId, originalLines.after],
  ]) {
    const input = { sessionId, changeId: change.changeId, side };
    const context = await plugin.call("context", input);
    const bounded = await plugin.call("context", { ...input, maxCharacters: 128 });
    const snippet = change[side].runs.map(run => run.text).join("");
    recorder.check("the " + side + " context contains locatable revision text beyond the UI snippet",
      context.status === "available" && context.text === source.text
        && source.text.length > 2048 && !snippet.includes(source.text)
        && context.sessionId === sessionId && context.changeId === change.changeId
        && context.side === side && context.documentId === session.documentId && context.revisionId === revisionId
        && context.location?.part === change.location.part && context.location?.paragraphIndex === source.index
        && context.text.length <= 4096 && context.truncated === false && context.reason === null
        && bounded.status === "available" && bounded.truncated === true
        && isDeepStrictEqual(context.sourceRange, { startLine: source.index, lineCount: 1 })
        && isDeepStrictEqual(bounded.sourceRange, context.sourceRange)
        && bounded.text === source.text.slice(0, 127)
        && isDeepStrictEqual(bounded.location, context.location), {
      side, revisionId, source: context.location, snippetLength: snippet.length,
      contextLength: context.text?.length, truncated: context.truncated, boundedLength: bounded.text?.length,
      boundedTruncated: bounded.truncated,
    });
  }
  const closed = await plugin.call("close", { sessionId });
  const expired = await plugin.call("page", { sessionId, limit: 7 });
  recorder.check("the installed SDK releases its own session and cannot read it again",
    closed.released === true && expired.code === "plugin_session_stale", { closed, expired });
}
