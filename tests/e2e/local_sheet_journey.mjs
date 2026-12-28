import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { controlOf, requestNative } from "./feishu_base_file_journey.mjs";
import {
  assertPreSubmissionTerminal, awaitSourceImportEntryReady, awaitSourceImportTargetReady,
  openManagementEntry, verifyMigrationReceipt, withRendererOffline,
} from "./source_import_journey.mjs";

const csv = {
  name: "交接清单", provider: "csv", source: "UTF-8 CSV", headers: ["编号", "备注", "金额", "空列"],
  rows: [["00123", '东区, "一组"\r\n交接', "0", null], ["00004", "=1+1", "000.50", "  甲  "]],
};
const csvText = '\uFEFF编号,备注,金额,空列\r\n00123,"东区, ""一组""\r\n交接",0,\r\n00004,=1+1,000.50,"  甲  "\r\n';
const excel = {
  name: "签收明细", provider: "xlsx", source: "工作表「已签收」", headers: ["凭证", "金额", "完成", "日期", "说明"],
  rows: [["0007", "0", "false", "2026-11-02", null], ["0088", "12.25", "true", null, "中文"]],
};

// The Host TestMode control selects these fixed inputs. The wizard, preflight,
// commits and history are the product UI. The existing CSV/XLSX picker passes
// below this journey still exercise the real OpenFileDialog separately.
export async function runLocalSheetJourney(page, recorder, runtime, helpers) {
  const { rawBridgeRequest, request, workbook, selectImportSource, authority, beginCellEdit,
    waitForQueryPage, fillNInput, openWorkspaceCenterFromSwitcher, replicaUiMethod,
    beginWritableWorkspaceBootstrapCapture, waitForCapturedBridgeMessage } = helpers;
  const fileName = sheet => sheet.name + "." + sheet.provider;
  const sourcePath = sheet => path.join(runtime.controlsDir, fileName(sheet));
  const evidence = name => path.join(runtime.evidenceDir, name);
  const history = () => request("data.importHistory", {});
  const session = await awaitSourceImportEntryReady(page, rawBridgeRequest);
  await fs.writeFile(sourcePath(csv), csvText, "utf8");
  await workbook("active-sheet", sourcePath(excel), {});
  await page.getByTestId("table-empty-import").click();

  const preflight = async (sheet, conflict = false) => {
    await openManagementEntry(page);
    await selectImportSource(sourcePath(sheet));
    await page.getByTestId("import-source-" + sheet.provider).click();
    await page.getByTestId("import-target-new").click();
    const { observation } = await requestNative(runtime,
      { action: "await", textKind: "status", contains: "2 条记录" });
    const value = id => controlOf(observation, id)?.value;
    const status = value("status-text");
    const rules = value("sheet-rules");
    const expected = [sheet.headers, ...sheet.rows].map(row => row.map(cell =>
      (cell ?? "").replaceAll("\r\n", " ↵ ")));
    const sample = expected.map((row, r) => row.map((_, c) => value("sheet-cell-" + r + "-" + (c + 1))));
    recorder.check(sheet.provider + " wizard shows the granted source and literal sample before confirmation",
      status === [fileName(sheet), sheet.source, sheet.headers.length + " 列", "2 条记录"].join(" · ")
        && value("table-target-sheet") === sheet.name && rules?.includes("所有列都按文本导入")
        && (sheet.provider !== "xlsx" || rules.includes("仅读取保存时选中的工作表"))
        && isDeepStrictEqual(sample, expected) && controlOf(observation, "start-button")?.enabled === false,
      { status, rules, sample });
    await requestNative(runtime, { action: "click", target: "preview-button" });
    const preview = await requestNative(runtime,
      { action: "await", textKind: "report", contains: conflict ? "未通过预检" : "预检通过" });
    const report = controlOf(preview.observation, "report-text")?.value;
    recorder.check(sheet.provider + (conflict ? " duplicate name blocks submission" : " preflight enables submission"),
      report.includes(conflict ? "重名" : sheet.name + "：2 条记录")
        && controlOf(preview.observation, "start-button")?.enabled === !conflict, { report });
  };
  const closeWizard = async (button, label) => {
    await requestNative(runtime, { action: "click", target: button, shot: true });
    await fs.copyFile(evidence("source-import-screenshot.png"), evidence("35-sheet-" + label + ".png"));
    await requestNative(runtime, { action: "gone" });
  };

  const before = await history();
  const sidebar = page.getByTestId("sidebar-table-name");
  await preflight(csv);
  await closeWizard("cancel-button", "cancel");
  const cancellation = assertPreSubmissionTerminal(before, await history(), []);
  recorder.check("cancelling a first-table preflight leaves the workspace empty with no new job",
    cancellation.length === 0 && await sidebar.count() === 0, { cancellation });

  const verifyTable = async (sheet, tableId, rows) => {
    const described = await request("schema.describe", {
      collection: tableId, requestGeneration: 0,
      accepts: ["vibetable.relation-capabilities.v1", "vibetable.lookup-query.v1"],
    });
    const fields = described.schema.columns.filter(column => column.kind !== "system");
    const { rows: records } = await authority(tableId);
    const actual = records.map(row => fields.map(field => row[field.name]));
    recorder.check(sheet.provider + " committed fields and exact values match the approved snapshot and edits",
      isDeepStrictEqual(fields.map(field => field.title), sheet.headers)
        && fields.every(field => field.editable && field.dataType === "text")
        && actual.length === rows.length && rows.every(row => actual.some(item => isDeepStrictEqual(item, row))),
      { actual, fields: fields.map(({ title, dataType, editable }) => ({ title, dataType, editable })) });
    return fields;
  };

  const changedCsv = csvText.replace("00123", "99123");
  const committed = [];
  for (const sheet of [csv, excel]) {
    await preflight(sheet);
    // The external writer changes the CSV only AFTER the user saw this plan.
    if (sheet === csv) await fs.writeFile(sourcePath(csv), changedCsv, "utf8");
    await closeWizard("start-button", sheet.provider);
    const receipt = page.locator('[data-testid="source-import-row"][data-state="succeeded"]')
      .filter({ hasText: fileName(sheet) });
    await receipt.waitFor({ state: "visible", timeout: 60_000 });
    const jobId = await receipt.getAttribute("data-job-id");
    const current = await history();
    const entry = current.migrations.find(item => item.jobId === jobId);
    const problems = verifyMigrationReceipt(entry, {
      provider: sheet.provider, sourceName: fileName(sheet), sessionEpoch: session.sessionEpoch,
      tables: [{ id: "sheet", name: sheet.name, records: sheet.rows.length }],
    });
    recorder.check(sheet.provider + " import settles with one new target and no unconfirmed rows",
      problems.length === 0, { problems, jobId });
    const tableId = entry.targets[0].tableId;
    const fields = await verifyTable(sheet, tableId, sheet.rows);
    await sidebar.filter({ hasText: sheet.name }).waitFor({ state: "attached" });
    await receipt.getByTestId("source-import-detail-" + jobId).click();
    await receipt.locator('[data-testid="source-target-open"][data-table-id="' + tableId + '"]').click();
    const codes = sheet.rows.map(row => row[0]);
    const target = { name: sheet.name, codes, codeField: fields[0].name };
    await awaitSourceImportTargetReady(page, target);
    await page.locator('[data-testid="view-query-controls"][aria-busy="false"]').waitFor();
    await fillNInput(page, "view-keyword", codes[0]);
    await awaitSourceImportTargetReady(page, { ...target, codes: [codes[0]] });
    const amountIndex = sheet.headers.indexOf("金额");
    const amount = fields[amountIndex].name;
    const cell = page.locator('.grid-wrapper[aria-busy="false"] .tabulator-cell[tabulator-field="' + amount + '"]');
    if (sheet === csv) {
      const note = fields[sheet.headers.indexOf("备注")].name;
      const noteCell = page.locator('.grid-wrapper[aria-busy="false"] .tabulator-cell[tabulator-field="' + note + '"]');
      const beforeFocus = await authority(tableId);
      const noteEditor = await beginCellEdit(noteCell);
      const shown = await noteEditor.inputValue();
      await cell.click();
      await noteEditor.waitFor({ state: "detached" });
      const afterBlur = await authority(tableId);
      recorder.check("leaving a multiline note unchanged preserves the data revision and original CRLF",
        shown === csv.rows[0][1].replaceAll("\r\n", "\n")
          && beforeFocus.dataRevision === afterBlur.dataRevision
          && afterBlur.rows.some(row => row[target.codeField] === codes[0] && row[note] === csv.rows[0][1]),
        { shown, before: beforeFocus.dataRevision, after: afterBlur.dataRevision });
    }
    const editor = await beginCellEdit(cell);
    await editor.fill("009.50");
    await editor.press("Enter");
    await waitForQueryPage(page, { tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } },
      result => result.rows.some(row => row[target.codeField] === codes[0] && row[amount] === "009.50"));
    await cell.filter({ hasText: "009.50" }).waitFor();
    await page.screenshot({ path: evidence("35-sheet-" + sheet.provider + "-edit.png"), fullPage: true });
    await fillNInput(page, "view-keyword", "");
    await awaitSourceImportTargetReady(page, target);
    const edited = sheet.rows.map(row => [...row]);
    edited[0][amountIndex] = "009.50";
    committed.push({ sheet, tableId, edited, jobId });
  }

  const after = await history();
  const submitted = assertPreSubmissionTerminal(before, after, committed.map(item => item.jobId));
  recorder.check("each confirmation adds exactly one durable receipt", submitted.length === 0, { submitted });
  await preflight({ ...csv, rows: [["99123", ...csv.rows[0].slice(1)], csv.rows[1]] }, true);
  await closeWizard("cancel-button", "conflict");
  const conflict = assertPreSubmissionTerminal(after, await history(), []);
  recorder.check("duplicate preflight creates no job and preserves the external file change",
    conflict.length === 0 && await fs.readFile(sourcePath(csv), "utf8") === changedCsv, { conflict });

  await withRendererOffline(page, async () => {
    await openWorkspaceCenterFromSwitcher(page);
    const closed = await replicaUiMethod(page, recorder, "workspace.close", () =>
      page.getByTestId("workspace-center").getByRole("button", {
        name: /关闭当前工作区|Close current workspace/,
      }).click());
    await beginWritableWorkspaceBootstrapCapture(page, session.sessionEpoch, "workspace.open");
    await page.getByTestId("workspace-center").getByRole("button", { name: /E2E Product Workspace/ }).click();
    const { payload } = await waitForCapturedBridgeMessage(page, 60_000);
    const problems = assertPreSubmissionTerminal(after, await history(), []);
    recorder.check("both first-table receipts survive an offline close and reopen",
      closed.result?.state === "closed" && payload.session.workspaceId === session.workspaceId
        && payload.session.sessionEpoch > session.sessionEpoch && problems.length === 0, { problems });
    for (const { sheet, tableId, edited } of committed) await verifyTable(sheet, tableId, edited);
  });
  await page.getByTestId("nav-tables").click();
}
