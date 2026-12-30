import path from "node:path";
import { drainCorrelatedQueryReloads } from "./table_query_readiness.mjs";

const lookupAmountValue = 1234.56789;

function requireBridgeSuccess(response, type) {
  if (response?.type !== type || response.payload?.error) {
    throw new Error(`common display ${type} failed: ${JSON.stringify(response)}`);
  }
  return response;
}

async function queryCommonDisplay(page, rawBridgeRequest, tableId, timeoutMs) {
  const response = requireBridgeSuccess(await rawBridgeRequest(page, "query.page", {
    tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  }, timeoutMs), "query.page");
  if (!Array.isArray(response.payload?.rows)) {
    throw new Error(`common display query.page returned invalid rows: ${JSON.stringify(response)}`);
  }
  return response;
}

async function captureFieldChange(page, deps, type, buttonId) {
  await deps.beginBridgeMessageCapture(page, [type, "operation.failed"]);
  await page.getByTestId(buttonId).click();
  return requireBridgeSuccess(await deps.waitForCapturedBridgeMessage(page, 60_000), type);
}

function planCommonDisplayChange(page, deps) {
  return captureFieldChange(page, deps, "field.change.plan", "field-plan-button");
}

export async function saveCommonDisplayChange(page, deps) {
  const planned = await planCommonDisplayChange(page, deps);
  if (planned.payload?.canApply !== true) {
    throw new Error(`common display field.change.plan blocked apply: ${JSON.stringify(planned)}`);
  }
  const card = page.getByTestId("field-change-plan"); await card.waitFor();
  for (const checkbox of await card.getByRole("checkbox").all()) if (!await checkbox.isChecked()) await checkbox.check();
  const applied = await captureFieldChange(page, deps, "field.change.apply", "field-apply-button");
  // 成功回执后按产品契约收尾：create 自动关闭等真实关闭，update 重新
  // 描述为干净编辑态后由用户手动关闭，不再与自动关闭竞态点击关闭按钮。
  await deps.settleFieldSettingsAfterApply(page, applied);
  return applied;
}

export async function createCommonDisplayLookups(page, { tableId, rawBridgeRequest, createLookupField, statePayload }) {
  const amountLookup = await createLookupField("合同金额", "金额", "SUM 求和");
  const deadline = Date.now() + 60_000;
  const hasAmount = row => row[amountLookup.identity.physicalName] === lookupAmountValue;
  const waitLookupAuthority = async (label, matches) => {
    let current = null;
    while (Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      current = await queryCommonDisplay(page, rawBridgeRequest, tableId, Math.min(20_000, remainingMs));
      const rows = current.payload.rows;
      if (Date.now() >= deadline) break;
      if (rows.length === 6 && rows.every(matches)) return rows;
      await page.waitForTimeout(Math.min(250, Math.max(0, deadline - Date.now())));
    }
    throw new Error(`lookup backfill did not settle (${label}): ${JSON.stringify(current)}`);
  };

  // The apply receipt precedes backfill. Describe the next field only after
  // the first Lookup's values and data revision are visible through query.page.
  await waitLookupAuthority("合同金额", hasAmount);
  const payloadLookup = await createLookupField("状态负载", "负载", "原值");
  const expectedPayload = JSON.stringify([statePayload]);
  const lookupRows = await waitLookupAuthority("合同金额、状态负载", row => hasAmount(row)
    && JSON.stringify(row[payloadLookup.identity.physicalName]) === expectedPayload);
  return { amountLookup, payloadLookup, lookupRows };
}

/** Real WPF/WebView2 settings journey for the common field display families (scenario 45). */
export async function runCommonFieldDisplayJourney(page, recorder, runtime, deps) {
  const { createEmptyTable, createV2Field, closeFieldSettingsDrawer, selectTable,
    applyProductMutation, rawBridgeRequest, selectVisibleNOption, waitForCapturedBridgeMessage,
    openWorkspaceCenterFromSwitcher, replicaUiMethod, beginWritableWorkspaceBootstrapCapture } = deps;
  const tableName = "E2E Common Field Display";
  const tableId = await createEmptyTable(page, tableName);
  const progress = await createV2Field(page, tableId, "进度", "number");
  await closeFieldSettingsDrawer(page);
  const phone = await createV2Field(page, tableId, "电话", "text");
  const rating = await createV2Field(page, tableId, "评分", "number");
  const calendarDate = await createV2Field(page, tableId, "日期", "date");
  const instant = await createV2Field(page, tableId, "瞬间", "dateTime");
  const clock = await createV2Field(page, tableId, "时刻", "time");
  const bool = await createV2Field(page, tableId, "完成", "bool");
  const rich = await createV2Field(page, tableId, "摘要", "editor");
  const optionDraft = draft => { draft.select = { options: [
    { optionId: "", label: "进行中", color: "#0ea5e9", order: 0, state: "active" },
    { optionId: "", label: "完成", color: "#22c55e", order: 1, state: "active" },
  ] }; return draft; };
  const choice = await createV2Field(page, tableId, "状态", "select", optionDraft);
  const choices = await createV2Field(page, tableId, "标签", "multiSelect", optionDraft);
  const ids = choice.definition.select.options.map(option => option.optionId);
  const manyIds = choices.definition.select.options.map(option => option.optionId);
  const values = [0, 0.125, 1, 1.2, -0.1, 1.5];
  const inserted = await applyProductMutation(page, tableId, values.map((value, index) => ({
    kind: "insert", recordId: null, values: {
      [progress.physicalName]: value, [phone.physicalName]: "+86 010-0012 ext.03",
      [rating.physicalName]: index === 0 ? 0 : index === 1 ? 5 : null,
      [calendarDate.physicalName]: "2026-03-08", [instant.physicalName]: "2026-03-08T07:00:00Z",
      [clock.physicalName]: "09:30:15.125", [bool.physicalName]: index === 0 ? null : index === 1,
      [rich.physicalName]: "<p>你好</p><script>window.__fieldDisplayExecuted=true</script><b>世界</b>",
      [choice.physicalName]: ids[0], [choices.physicalName]: [manyIds[1], manyIds[0]],
    },
  })), "e2e-common-display-seed");
  if (inserted.payload?.status !== "applied") throw new Error(`common field seed failed: ${JSON.stringify(inserted)}`);
  await selectTable(page, tableName);
  const query = () => queryCommonDisplay(page, rawBridgeRequest, tableId);
  const describe = async field => requireBridgeSuccess(await rawBridgeRequest(
    page, "field.settings.describe", { tableId, fieldId: field.fieldId }), "field.settings.describe");
  const open = async field => {
    const header = page.locator(`.tabulator-col[tabulator-field="${field.physicalName}"]`);
    await header.locator(".tabulator-col-title").click({ button: "right" });
    await page.locator(".n-dropdown-option-body:visible").getByText("字段设置", { exact: true }).click();
    await page.getByTestId("field-display-name").waitFor();
  };
  const save = () => saveCommonDisplayChange(page, deps);
  const waitTexts = async (field, expected) => {
    await page.waitForFunction(({ name, wanted }) => {
      const texts = [...document.querySelectorAll(`.tabulator-cell[tabulator-field="${name}"]`)].map(cell => cell.textContent.trim());
      return wanted.every(text => texts.includes(text));
    }, { name: field.physicalName, wanted: expected }, { timeout: 30_000 });
  };
  const before = await query();
  await open(progress); await selectVisibleNOption(page, "field-logical-type", "进度"); await save();
  await waitTexts(progress, ["0%", "12.5%", "100%", "120%", "-10%", "150%"]);
  await open(progress);
  await page.getByTestId("progress-start").locator("input").fill("1");
  await page.getByTestId("progress-target").locator("input").fill("2");
  await page.getByTestId("progress-target").locator("input").press("Enter"); await save();
  await waitTexts(progress, ["150%"]);
  const afterProgress = await query();
  recorder.check("progress menu and changed display bounds keep every raw ratio including 1.5 and display 150%",
    afterProgress.payload.rows.every(row => before.payload.rows.some(original => original.id === row.id && original[progress.physicalName] === row[progress.physicalName]))
      && afterProgress.payload.snapshot.dataRevision === before.payload.snapshot.dataRevision,
    { before, afterProgress, display: (await describe(progress)).payload.definition.display });
  await open(progress); await selectVisibleNOption(page, "number-display-preset", "评分");
  const ratingRejected = await planCommonDisplayChange(page, deps);
  await page.getByTestId("field-change-plan").waitFor();
  const rejectedPlan = ratingRejected.payload ?? {};
  const blockedCard = await page.getByTestId("field-change-plan").textContent();
  recorder.check("real rating preflight explains incompatible fractional/out-of-range samples and prevents apply",
    rejectedPlan.canApply === false
      && (rejectedPlan.errors ?? []).some(error => error.code === "field.constraint.existing_data_invalid")
      && (rejectedPlan.impact?.failures ?? []).length === 4
      && rejectedPlan.impact.failures.every(sample => /integer|range/i.test(sample.reason))
      && await page.getByTestId("field-apply-button").isDisabled()
      && blockedCard.includes("已阻止")
      && blockedCard.includes("value must be an integer"), { ratingRejected });
  await closeFieldSettingsDrawer(page);
  const afterReject = await query();
  recorder.check("rating preflight writes neither schema nor data",
    JSON.stringify(afterReject.payload.rows) === JSON.stringify(afterProgress.payload.rows)
      && afterReject.payload.snapshot.schemaRevision === afterProgress.payload.snapshot.schemaRevision
      && afterReject.payload.snapshot.dataRevision === afterProgress.payload.snapshot.dataRevision, { afterReject });
  await open(rating); await selectVisibleNOption(page, "field-logical-type", "评分"); await save();
  await waitTexts(rating, ["☆☆☆☆☆ 0/5", "★★★★★ 5/5", "—"]);
  await open(phone); await selectVisibleNOption(page, "field-logical-type", "电话号码"); await save();
  await waitTexts(phone, ["+86 010-0012 ext.03"]);
  await open(bool); await selectVisibleNOption(page, "bool-display-mode", "文字");
  await page.getByTestId("bool-true-label").locator("input").fill("已完成");
  await page.getByTestId("bool-false-label").locator("input").fill("未完成"); await save();
  await waitTexts(bool, ["—", "已完成", "未完成"]);
  await waitTexts(calendarDate, ["2026-03-08"]);
  await open(calendarDate);
  const dateFormat = page.getByTestId("field-date-format");
  const defaultLabel = await dateFormat.innerText();
  await selectVisibleNOption(page, "field-date-format", "2026/03/08");
  await save();
  await waitTexts(calendarDate, ["2026/03/08"]);
  await open(calendarDate);
  const savedLabel = await dateFormat.innerText();
  await selectVisibleNOption(page, "field-date-format", "2026/03/08");
  const dateRows = (await query()).payload.rows;
  const rawDates = dateRows.map(row => ({
    id: row.id,
    before: before.payload.rows.find(original => original.id === row.id)?.[calendarDate.physicalName],
    after: row[calendarDate.physicalName],
  }));
  const planDisabled = await page.getByTestId("field-plan-button").isDisabled();
  recorder.check("calendar format changes the grid display, preserves stored dates and keeps same-value reselection ineligible for planning",
    defaultLabel.includes("2026-03-08") && savedLabel.includes("2026/03/08") && planDisabled
      && rawDates.length === values.length && rawDates.every(row => typeof row.before === "string" && row.before === row.after),
    { defaultLabel, savedLabel, planDisabled, expectedCount: values.length, rawDates });
  await closeFieldSettingsDrawer(page);
  await open(clock); await selectVisibleNOption(page, "field-display-precision", "毫秒"); await save();
  // Canonical time storage normalizes to whole seconds; millisecond display pads zero.
  await waitTexts(clock, ["09:30:15.000"]);
  await open(choice);
  const optionRows = page.locator(".option-row");
  await optionRows.first().locator(".n-input input").fill("进行中（已改名）");
  await save(); await waitTexts(choice, ["进行中（已改名）"]);
  await open(choice); await page.getByRole("button", { name: "停用选项", exact: true }).first().click();
  await save(); await waitTexts(choice, ["进行中（已改名）（已停用）"]);
  const afterOptionRename = await query();
  recorder.check("real option label edit and retirement preserve stored stable IDs and multi-value order",
    afterOptionRename.payload.rows.every(row => row[choice.physicalName] === ids[0]
      && JSON.stringify(row[choices.physicalName]) === JSON.stringify([manyIds[1], manyIds[0]])), { afterOptionRename });
  await open(instant); await selectVisibleNOption(page, "field-display-precision", "秒");
  await selectVisibleNOption(page, "field-display-timezone", "UTC"); await save();
  await waitTexts(instant, ["2026-03-08 07:00:00"]);
  await waitTexts(calendarDate, ["2026/03/08"]);
  await waitTexts(rich, ["你好 世界"]); await waitTexts(choice, ["进行中（已改名）（已停用）"]); await waitTexts(choices, ["完成、进行中"]);
  recorder.check("rich text is a bounded inert summary and multi-select original order remains canonical",
    !await page.evaluate(() => window.__fieldDisplayExecuted === true)
      && (await query()).payload.rows.every(row => JSON.stringify(row[choices.physicalName]) === JSON.stringify([manyIds[1], manyIds[0]])), {});
  await page.screenshot({ path: path.join(runtime.evidenceDir, "45-common-field-display.png"), fullPage: true });
  const originalSession = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  await openWorkspaceCenterFromSwitcher(page);
  const closed = await replicaUiMethod(page, recorder, "workspace.close", () => page.getByTestId("workspace-center").getByRole("button", { name: /关闭当前工作区|Close current workspace/ }).click());
  await beginWritableWorkspaceBootstrapCapture(page, originalSession.sessionEpoch, "workspace.open");
  await page.getByTestId("workspace-center").getByRole("button", { name: /E2E Product Workspace/ }).click();
  const reopened = await waitForCapturedBridgeMessage(page, 60_000);
  await selectTable(page, tableName); await waitTexts(progress, ["150%"]);
  const restored = await describe(progress);
  recorder.check("actual offline workspace reopen preserves display parameters, workspace identity and raw values",
    closed.result?.state === "closed" && reopened.payload.session.workspaceId === originalSession.workspaceId
      && reopened.payload.session.sessionEpoch > originalSession.sessionEpoch
      && restored.payload.definition.display.progressStart === 1 && restored.payload.definition.display.progressTarget === 2
      && (await query()).payload.rows.some(row => row[progress.physicalName] === 1.5), { reopened, restored });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "45-common-field-display-reopened.png"), fullPage: true });
  // Current-format Snapshot captures the canonical display JSON, then real
  // restore must recover it after a visible settings change.
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-versions").click();
  const snapshotIds = await page.locator(".snapshot-row").evaluateAll(rows => rows.map(row => row.id));
  await page.getByTestId("snapshot-create").click();
  await page.waitForFunction(existing => [...document.querySelectorAll(".snapshot-row")].some(row => row.id && !existing.includes(row.id)), snapshotIds, { timeout: 60_000 });
  const snapshotId = await page.locator(".snapshot-row").evaluateAll((rows, existing) => rows.find(row => row.id && !existing.includes(row.id))?.id, snapshotIds);
  await page.getByTestId("nav-tables").click(); await selectTable(page, tableName);
  await open(progress); await page.getByTestId("progress-target").locator("input").fill("3");
  await page.getByTestId("progress-target").locator("input").press("Enter"); await save();
  recorder.check("changed progress target is persisted before snapshot restore", (await describe(progress)).payload.definition.display.progressTarget === 3, {});
  await page.getByTestId("nav-settings").click(); await page.getByTestId("settings-nav-versions").click();
  await page.locator(`[id="${snapshotId}"]`).click(); await page.getByTestId("snapshot-restore-open").click();
  const advance = page.getByTestId("snapshot-restore-preview"); await advance.click();
  await page.locator(".snapshot-restore-modal .plan-summary").waitFor({ timeout: 30_000 });
  const sourceEpoch = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession.sessionEpoch);
  await beginWritableWorkspaceBootstrapCapture(page, sourceEpoch); await advance.click();
  await page.locator(".snapshot-restore-modal").waitFor({ state: "hidden" });
  const restoredBootstrap = await waitForCapturedBridgeMessage(page, 60_000);
  // Restoring the same workspace already reselects its table. Clicking it
  // again is a manual refresh and can cancel the recovery query.
  await page.getByTestId("nav-tables").click();
  await page.getByTestId("table-summary").waitFor({ timeout: 30_000 });
  await drainCorrelatedQueryReloads(page, { tableId, sessionEpoch: restoredBootstrap.payload.session.sessionEpoch });
  await waitTexts(progress, ["150%"]);
  const snapshotDisplay = (await describe(progress)).payload.definition.display;
  recorder.check("real current-format snapshot restore recovers the original canonical display configuration and 1.5 raw value",
    restoredBootstrap.payload.session.workspaceId === originalSession.workspaceId
      && restoredBootstrap.payload.session.sessionEpoch > sourceEpoch
      && snapshotDisplay.progressStart === 1 && snapshotDisplay.progressTarget === 2
      && (await query()).payload.rows.some(row => row[progress.physicalName] === 1.5), { snapshotId, restoredBootstrap, snapshotDisplay });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "45-common-field-display-restored.png"), fullPage: true });
  // Verify bare Lookup values before creating any alternative-view preset.
  const lookupSourceName = "E2E Lookup 来源";
  const lookupSourceId = await createEmptyTable(page, lookupSourceName);
  const sourcePhone = await createV2Field(page, lookupSourceId, "电话", "text");
  await closeFieldSettingsDrawer(page);
  const sourceAmount = await createV2Field(page, lookupSourceId, "金额", "number");
  const sourcePayload = await createV2Field(page, lookupSourceId, "负载", "json");
  const statePayload = { state: "updating", value: 42 };
  const sourceSeeded = await applyProductMutation(page, lookupSourceId, [{
    kind: "insert", recordId: null, values: {
      [sourcePhone.physicalName]: "+86 010-0012 ext.03",
      [sourceAmount.physicalName]: lookupAmountValue,
      [sourcePayload.physicalName]: statePayload,
    },
  }], "e2e-lookup-source-seed");
  if (sourceSeeded.payload?.status !== "applied") throw new Error(`lookup source seed failed: ${JSON.stringify(sourceSeeded)}`);
  await selectTable(page, tableName);
  const createLookupField = async (name, targetField, aggregation) => {
    await page.getByTestId("toolbar-field-manager").click();
    await page.getByTestId("field-manager-create").click();
    await page.getByTestId("field-display-name").locator("input").first().fill(name);
    const typeSelect = page.getByTestId("field-logical-type");
    await typeSelect.locator(".n-base-selection").click();
    await typeSelect.locator("input").fill("查找引用");
    await page.locator(".n-base-select-option:visible").filter({ hasText: "查找引用" }).first().click();
    await page.getByTestId("lookup-editor-entry").click();
    await selectVisibleNOption(page, "lookup-mode", "条件筛选（按条件查询来源表）");
    await selectVisibleNOption(page, "lookup-condition-source-table", lookupSourceName);
    await selectVisibleNOption(page, "lookup-target-field", targetField);
    await selectVisibleNOption(page, "lookup-rule-source-field-0", "电话");
    await selectVisibleNOption(page, "lookup-rule-operand-field-0", "电话");
    if (aggregation) await selectVisibleNOption(page, "lookup-aggregation", aggregation);
    await page.getByTestId("lookup-preview-value").waitFor({ timeout: 30_000 });
    await page.getByTestId("lookup-editor-commit").click();
    const applied = await save();
    const defined = await describe({ fieldId: applied.payload?.fieldId });
    if (!defined.payload?.definition?.identity?.physicalName) throw new Error(JSON.stringify(defined));
    return defined.payload.definition;
  };
  const { amountLookup, payloadLookup, lookupRows } = await createCommonDisplayLookups(page, {
    tableId, rawBridgeRequest, createLookupField, statePayload,
  });
  recorder.check("query wire keeps the fresh JSON-state Lookup column as bare authoritative data",
    lookupRows.every(row => JSON.stringify(row[payloadLookup.identity.physicalName]) === JSON.stringify([statePayload])
      && row[amountLookup.identity.physicalName] === lookupAmountValue), { row: lookupRows[0] });
  await page.waitForFunction(fields => fields.every(field => {
    const cells = [...document.querySelectorAll(`.tabulator-cell[tabulator-field="${field.name}"] .vt-lookup-text`)];
    return cells.length === 6 && cells.every(cell => cell.textContent.trim() === field.text);
  }), [
    { name: amountLookup.identity.physicalName, text: "1,234.57" },
    { name: payloadLookup.identity.physicalName, text: '{"state":"updating","value":42}' },
  ], { timeout: 30_000 });
  await page.getByTestId("view-hidden-trigger").click();
  await page.getByTestId("view-hidden-hide-filtered").click();
  for (const summaryField of ["电话", "合同金额", "状态负载"]) {
    await page.getByTestId("view-hidden-search").locator("input").fill(summaryField);
    await page.getByTestId("view-hidden-show-filtered").click();
  }
  await page.getByTestId("view-hidden-search").locator("input").fill("");
  await page.getByTestId("view-hidden-apply").click();
  await page.getByTestId("view-create").click();
  const lookupCardsDialog = page.locator(".view-dialog:visible"); await lookupCardsDialog.waitFor();
  await lookupCardsDialog.locator(".n-input input").fill("E2E Lookup Cards");
  await page.getByTestId("view-kind-gallery").click();
  await selectVisibleNOption(page, "view-gallery-title-field", "电话");
  await page.getByTestId("view-dialog-confirm").click();
  await lookupCardsDialog.waitFor({ state: "hidden", timeout: 30_000 });
  await page.getByTestId("record-gallery-view").waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="gallery-card"]').length === 6);
  await page.waitForFunction(wanted => {
    const texts = [...document.querySelectorAll('[data-testid="gallery-card"]')].map(card => card.textContent ?? "");
    return wanted.every(text => texts.every(card => card.includes(text)));
  }, ["1,234.57", '{"state":"updating","value":42}'], { timeout: 30_000 });
  const lookupCards = await page.getByTestId("gallery-card").allInnerTexts();
  recorder.check("real cards format the numeric Lookup through its definition and keep the JSON state object as data",
    lookupCards.length === 6 && lookupCards.every(text => text.includes("1,234.57")
      && text.includes('{"state":"updating","value":42}') && !text.includes("计算中")), { lookupCards });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "45-common-field-display-lookup-cards.png"), fullPage: true });
  await selectTable(page, tableName);
  await page.getByTestId("view-create").click();
  const lookupKanbanDialog = page.locator(".view-dialog:visible"); await lookupKanbanDialog.waitFor();
  await lookupKanbanDialog.locator(".n-input input").fill("E2E Lookup 看板");
  await page.getByTestId("view-kind-kanban").click();
  await selectVisibleNOption(page, "view-kanban-group-field", "状态");
  await selectVisibleNOption(page, "view-kanban-title-field", "电话");
  await page.getByTestId("view-dialog-confirm").click();
  await lookupKanbanDialog.waitFor({ state: "hidden", timeout: 30_000 });
  await page.getByTestId("record-kanban-view").waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="kanban-card"]').length === 6);
  const kanbanText = await page.getByTestId("record-kanban-view").innerText();
  recorder.check("kanban lane cards keep the authoritative Lookup display without envelope labels",
    kanbanText.includes("1,234.57") && kanbanText.includes('{"state":"updating","value":42}')
      && !kanbanText.includes("计算中"), { kanbanText });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "45-common-field-display-lookup-kanban.png"), fullPage: true });
  // New Gallery views inherit the current visible fields; select the tested summaries.
  await page.getByTestId("view-hidden-trigger").click();
  await page.getByTestId("view-hidden-hide-filtered").click();
  for (const summaryField of ["进度", "评分", "电话"]) {
    await page.getByTestId("view-hidden-search").locator("input").fill(summaryField);
    await page.getByTestId("view-hidden-show-filtered").click();
  }
  await page.getByTestId("view-hidden-search").locator("input").fill("");
  await page.getByTestId("view-hidden-apply").click();

  await page.getByTestId("view-create").click();
  const galleryDialog = page.locator(".view-dialog:visible"); await galleryDialog.waitFor();
  await galleryDialog.locator(".n-input input").fill("E2E Common Cards");
  await page.getByTestId("view-kind-gallery").click();
  await selectVisibleNOption(page, "view-gallery-title-field", "电话");
  await page.getByTestId("view-dialog-confirm").click();
  // Wait out the create-view dialog exit animation so the cards screenshot keeps the settled gallery.
  await galleryDialog.waitFor({ state: "hidden", timeout: 30_000 });
  await page.getByTestId("record-gallery-view").waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="gallery-card"]').length === 6);
  // Wait for the selected summaries to render before capturing the cards.
  await page.waitForFunction(wanted => {
    const texts = [...document.querySelectorAll('[data-testid="gallery-card"]')].map(card => card.textContent ?? "");
    return wanted.every(text => texts.some(card => card.includes(text)));
  }, ["150%", "☆☆☆☆☆ 0/5", "★★★★★ 5/5"], { timeout: 30_000 });
  const cards = await page.getByTestId("gallery-card").allInnerTexts();
  recorder.check("real record cards share progress and rating display with the grid after snapshot restore",
    cards.some(text => text.includes("150%")) && cards.some(text => text.includes("☆☆☆☆☆ 0/5"))
      && cards.some(text => text.includes("★★★★★ 5/5")) && cards.every(text => text.includes("+86 010-0012 ext.03")), { cards });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "45-common-field-display-cards.png"), fullPage: true });


}
