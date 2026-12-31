import { seedLegacyLayoutProduct, resumeLegacyLayoutProduct, rejectLegacyRoutes, runRetiredNativeOutput } from "./legacy_layout_product.mjs";
import { runRecordManagerProduct } from "./record_manager_product.mjs";
import { picker, runCapabilityServices } from "./plugin_capability_services.mjs";
import { runDocumentReview } from "./plugin_document_review.mjs";
import { runPluginModels } from "./plugin_models.mjs";
import { capacityFixture, runPluginTransactions } from "./plugin_transactions.mjs";
import { runPluginDatasets } from "./plugin_datasets.mjs";
import { runPluginIntegration } from "./plugin_integration.mjs";

import { runPluginSurfaceOutputs } from "./plugin_surface_outputs.mjs";
import { runApplicationCommitUnknown } from "./plugin_application_commit_unknown.mjs";
import { runCommonFieldDisplayJourney } from "./common_field_display_journey.mjs";
import { runAutoNumberJourney, prepareAutoNumberSnapshot, verifyAutoNumberSnapshot } from "./auto_number_journey.mjs";
import { seedHostCommands, resumeHostCommands, verifyHostCommandsReopen } from "./host_commands_ui.mjs";
import { exerciseSdkExamples, waitForDurableActionTerminal } from "./plugin_sdk_examples.mjs";
import { runPluginApplications, runHeadlessBudget, commitInspectedApplicationUpgrade, nativePluginInput } from "./plugin_applications.mjs";
import { runApplicationSecurity, selectExpectedPluginSecurityConsoleEntries } from "./plugin_application_security.mjs";
import { runPluginSurfaceApi } from "./plugin_surface_api.mjs";
import { installDocumentDiffPlugin, openPluginDiff, startDocumentDiffPlugin, verifyPluginTextDiff } from "./plugin_document_diff.mjs";
import { seedSnapshotPluginWorkspace, captureImportedSnapshotWorkspace, sourceRetainedSnapshotPackages, resumeWorkspaceSnapshotPackage } from "./workspace_snapshot_package.mjs";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { execFile } from "node:child_process";
import { chromium } from "../../desktop/web-grid/node_modules/playwright-core/index.mjs";
import {
  acknowledgeExpectedSidecarRecoveryFailure,
  acknowledgeRetiredLookupFailuresInPage,
  beginSidecarRecoveryNotificationFailureWindowInPage,
  pythonRecoveryReadinessMethod,
  pythonRecoveryReadinessParams,
  isPythonRecoveryReady,
  releaseSidecarRecoveryNotificationFailureWindowInPage,
  settleSidecarRecoveryNotificationFailureWindowInPage,
  SidecarRecoveryContractError,
  SidecarRecoveryReadWindow,
} from "./bridge_failure_policy.mjs";
import {
  installBridgeDiagnosticsInPage,
  readBridgeDiagnosticsInPage,
} from "./bridge_diagnostics_instrumentation.mjs";
import { beginImportFaultOutcomeCapture, waitForFailedImportUi } from "./import_fault_outcome.mjs";
import {
  captureDialogFocusLeaseInPage,
  hasDialogFocusLeaseRestoredFocusInPage,
  readDialogFocusLeaseEvidenceInPage,
} from "./dialog_focus_terminal.mjs";
import {
  beginRawBridgeRequestInPage,
  isAppliedMutationResponse,
  postRawBridgeNotificationInPage,
  readRawBridgeRequestTerminalInPage,
  releaseRawBridgeRequestInPage,
  requestLifecycleWorkspaceV2InPage,
  requestWorkspaceV2InPage,
} from "./bridge_raw_request.mjs";
import { collectExternalRendererRequests } from "./renderer_diagnostics_policy.mjs";
import {
  beginWorkspaceActivationCapture,
  waitForCapturedBridgeMessage,
} from "./bridge_capture_wait.mjs";
import { runRelationLookupDataIo } from "./relation_lookup_data_io.mjs";
import { runDataIoInteroperability } from "./data_io_interoperability.mjs";
import { runCollectionFormulaJourney } from "./collection_formula_journey.mjs";
import { runCalculationChainJourney } from "./calculation_chain_journey.mjs";
import { runFileHistoryCapacityJourney } from "./file_history_capacity_journey.mjs";
import { runFileDocumentOperationsJourney, runFileRevisionLeavesJourney }
  from "./file_document_operations_journey.mjs";
import { runFileDocumentNativeOperationsJourney } from "./file_document_native_operations_journey.mjs";
import { seedFileRestoreCrash, resumeFileRestoreCrash, requireRestoreCrashCheckpoint }
  from "./file_restore_crash_journey.mjs";
import { COMBINATION_DOCX, COMBINATION_XLSX, FILE_WORKFLOW_FINAL_CALCULATION_ORACLE,
  fileWorkflowCombinationBeforeCorpus, fileWorkflowCombinationSources, fileWorkflowHasCurrentBinding } from "./file_workflow_combination.mjs";
import {
  awaitStaleSearchHitResolution,
  runScenario18RecoveryBoundary,
} from "./scenario18_recovery_boundary.mjs";
import { installTableMutationReceiptCaptureInPage } from "./table_mutation_receipt_capture.mjs";
import { selectSeededReplicaConflict, requireResolvedReplicaConflict }
  from "./directory_replica_conflict_ui.mjs";
import { activateWorkspaceAndWaitForDatabaseOpened } from "./workspace_activation_readiness.mjs";
import { submitWorkspaceSearch } from "./workspace_search_submit.mjs";
import { waitForWorkspaceSearchRebuildTerminal } from "./workspace_search_terminal.mjs";
import { installWorkspaceV2MethodTerminalCaptureInPage } from "./workspace_v2_method_terminal.mjs";
import {
  collectBrowserSurfaceEvidence,
  sampleConnectedThemeSurfaces,
} from "./theme_surface_probe.mjs";
import {
  applyNativeClipboardCleanupResult,
  createIsolatedNativeClipboardGuard,
  createPythonClipboardProbe,
} from "./isolated_native_clipboard_guard.mjs";

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new Error(`invalid argument list near ${key ?? "<end>"}`);
    }
    values[key.slice(2)] = value;
  }
  for (const required of ["cdp-url", "scenario", "evidence-dir", "controls-dir", "data-root"]) {
    if (!values[required]) throw new Error(`missing --${required}`);
  }
  return values;
}

async function locateProductPage(browser, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        if (page.url().startsWith("https://app.vibetable.local/")) return page;
      }
    }
    const context = browser.contexts()[0];
    if (context) {
      const page = context.pages()[0];
      if (page) {
        try {
          await page.waitForURL("https://app.vibetable.local/**", { timeout: 500 });
          return page;
        } catch {
          // WebView2 can expose the target while it is still about:blank.
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("WebView2 CDP target never navigated to app.vibetable.local");
}

function makeRecorder() {
  const assertions = [];
  return {
    assertions,
    check(name, passed, details = {}) {
      assertions.push({ name, passed: Boolean(passed), details });
      if (!passed) {
        let serialized = "";
        try {
          serialized = JSON.stringify(details);
        } catch {
          serialized = "<unserializable details>";
        }
        const suffix = serialized ? `: ${serialized.slice(0, 4_000)}` : "";
        throw new Error(`assertion failed: ${name}${suffix}`);
      }
    },
  };
}

const ALWAYS_FATAL_CONSOLE_PATTERNS = Object.freeze([
  /unknown (?:column definition )?option/i,
  /invalid column definition option/i,
  /tabulator.*unknown/i,
]);

function assertCleanRendererDiagnostics(recorder, consoleEntries, pageErrors, networkEntries) {
  const unexpectedConsole = consoleEntries.filter((entry) => {
    if (!["warning", "error"].includes(entry.type)) return false;
    if (ALWAYS_FATAL_CONSOLE_PATTERNS.some((pattern) => pattern.test(entry.text))) return true;
    return true;
  });
  const externalRequests = collectExternalRendererRequests(networkEntries);
  recorder.check(
    "renderer completed without errors, unexpected diagnostics, or external HTTP traffic",
    pageErrors.length === 0
      && unexpectedConsole.length === 0
      && externalRequests.length === 0,
    { pageErrors, unexpectedConsole, externalRequests },
  );
}

function assertCleanBridgeDiagnostics(recorder, diagnostics) {
  const failures = diagnostics?.failures ?? [];
  const pending = diagnostics?.pending ?? [];
  recorder.check(
    "bridge completed without unexpected operation.failed or pending requests",
    failures.length === 0 && pending.length === 0,
    { failures, pending },
  );
}

async function waitForShell(page, recorder, { requireDatabaseOpened = false } = {}) {
  await page.getByTestId("nav-home").waitFor({ state: "visible", timeout: 60_000 });
  const workspaceCenter = page.getByTestId("workspace-center");
  await workspaceCenter.waitFor({ state: "visible", timeout: 60_000 });
  recorder.check(
    "fresh device starts in Workspace Center before product data services",
    await page.getByTestId("home-view").isHidden(),
  );
  await page.getByTestId("workspace-create").click();
  const createModal = page.getByTestId("workspace-flow-modal");
  await createModal.waitFor({ state: "visible" });
  await createModal.locator("input").first().fill("E2E Product Workspace");
  await page.getByTestId("workspace-flow-confirm").click();
  const openCreatedWorkspace = workspaceCenter.getByRole("button", {
    name: /E2E Product Workspace/,
  });
  const creationOutcome = await Promise.race([
    openCreatedWorkspace.waitFor({ state: "visible", timeout: 60_000 })
      .then(() => ({ kind: "created" })),
    page.getByTestId("workspace-operation-error")
      .waitFor({ state: "visible", timeout: 60_000 })
      .then(async () => ({
        kind: "failed",
        message: await page.getByTestId("workspace-operation-error").innerText(),
        bridgeFailure: await page.evaluate(() => {
          const failures = window.__vibetableE2EBridgeDiagnostics?.failures ?? [];
          return failures.findLast((item) => item.requestType === "workspace.create") ?? null;
        }),
      })),
  ]);
  if (creationOutcome.kind === "failed") {
    throw new Error(`workspace creation failed: ${JSON.stringify(creationOutcome)}`);
  }
  recorder.check(
    "fresh-device workspace creation is projected into Workspace Center",
    await openCreatedWorkspace.isVisible(),
  );
  const waitForActivation = (timeoutMs) => Promise.race([
    workspaceCenter.waitFor({ state: "hidden", timeout: timeoutMs })
      .then(() => ({ kind: "opened" })),
    page.getByTestId("workspace-operation-error")
      .waitFor({ state: "visible", timeout: timeoutMs })
      .then(async () => ({
        kind: "failed",
        message: await page.getByTestId("workspace-operation-error").innerText(),
      })),
  ]);
  let databaseOpened = null;
  if (requireDatabaseOpened) {
    databaseOpened = await activateWorkspaceAndWaitForDatabaseOpened({
      beginCapture: (expectation) => beginWorkspaceActivationCapture(page, expectation),
      activate: () => openCreatedWorkspace.click(),
      waitForActivation,
    });
  } else {
    await openCreatedWorkspace.click();
    const activationOutcome = await waitForActivation(60_000);
    if (activationOutcome.kind === "failed") {
      throw new Error(`workspace activation failed: ${activationOutcome.message}`);
    }
  }
  await page.getByTestId("home-view").waitFor({ state: "visible" });
  await page.getByTestId("workspace-switcher").waitFor({ state: "visible" });
  recorder.check("real WebView2 renderer reached the home workspace",
    page.url().startsWith("https://app.vibetable.local/"), {
    url: page.url(),
  });
  return databaseOpened;
}

async function selectNValue(page, testId, value) {
  const exactLabels = {
    shortText: /^(短文本|Short text)$/u,
    integer: /^(整数（Integer）|Integer)$/u,
    select: /^(单选|Single select)$/u,
    multiSelect: /^(多选|Multi-select)$/u,
    json: /^(结构化数据（JSON）|Structured data \(JSON\))$/u,
    formula: /^(公式|Formula)$/u,
    file: /^(托管附件|Managed attachment)$/u,
    relation: /^(关联|Relation)$/u,
    lookup: /^(查找引用|Lookup)$/u,
    autoDate: /^(系统时间|System time)$/u,
  };
  const localizedSearch = {
    shortText: { zh: "短文本", en: "Short text" },
    integer: { zh: "整数", en: "Integer" },
    select: { zh: "单选", en: "Single select" },
    multiSelect: { zh: "多选", en: "Multi-select" },
    json: { zh: "JSON", en: "Structured data" },
    formula: { zh: "公式", en: "Formula" },
    file: { zh: "托管附件", en: "Managed attachment" },
    relation: { zh: "关联", en: "Relation" },
    lookup: { zh: "查找引用", en: "Lookup" },
    autoDate: { zh: "系统时间", en: "System time" },
  };
  // Keep the selectors ASCII-stable even if a Windows editor rewrites the
  // surrounding legacy fixture text with the wrong code page.
  Object.assign(exactLabels, {
    shortText: /^(?:\u77ed\u6587\u672c|Short text)$/u,
    integer: /^(?:\u6574\u6570\uff08Integer\uff09|Integer)$/u,
    select: /^(?:\u5355\u9009|Single select)$/u,
    multiSelect: /^(?:\u591a\u9009|Multi-select)$/u,
    json: /^(?:\u7ed3\u6784\u5316\u6570\u636e\uff08JSON\uff09|Structured data \(JSON\))$/u,
    formula: /^(?:\u516c\u5f0f|Formula)$/u,
    file: /^(?:\u6258\u7ba1\u9644\u4ef6|Managed attachment)$/u,
    relation: /^(?:\u5173\u8054|Relation)$/u,
    lookup: /^(?:\u67e5\u627e\u5f15\u7528|Lookup)$/u,
    autoDate: /^(?:\u7cfb\u7edf\u65f6\u95f4|System time)$/u,
  });
  Object.assign(localizedSearch, {
    shortText: { zh: "\u77ed\u6587\u672c", en: "Short text" },
    integer: { zh: "\u6574\u6570", en: "Integer" },
    select: { zh: "\u5355\u9009", en: "Single select" },
    multiSelect: { zh: "\u591a\u9009", en: "Multi-select" },
    json: { zh: "JSON", en: "Structured data" },
    formula: { zh: "\u516c\u5f0f", en: "Formula" },
    file: { zh: "\u6258\u7ba1\u9644\u4ef6", en: "Managed attachment" },
    relation: { zh: "\u5173\u8054", en: "Relation" },
    lookup: { zh: "\u67e5\u627e\u5f15\u7528", en: "Lookup" },
    autoDate: { zh: "\u7cfb\u7edf\u65f6\u95f4", en: "System time" },
  });
  const label = exactLabels[value];
  const search = localizedSearch[value];
  if (!label || !search) throw new Error(`missing E2E field-type label mapping: ${value}`);
  const select = page.getByTestId(testId);
  await select.click();
  const language = await page.locator("html").getAttribute("lang");
  await select.locator("input").fill(language?.startsWith("zh") ? search.zh : search.en);
  const option = page.locator(".n-base-select-option:visible")
    .filter({ hasText: label })
    .first();
  await option.waitFor({ state: "visible" });
  await option.click();
  // Filterable NSelect renders the chosen label as an input value rather than
  // a text node, so getByText is not a valid post-selection assertion.
  // The popup closing proves the option click committed; scenario-specific
  // field-editor locators then verify the selected type.
  await option.waitFor({ state: "hidden" });
}

async function fillNInput(page, testId, value) {
  await page.getByTestId(testId).locator("input, textarea").first().fill(value);
}

function documentLinkCards(page, documentId) {
  return page.getByTestId("content-record-links")
    .locator(`.link-card[data-document-id="${documentId}"]`);
}

async function selectVisibleNOption(page, testId, label) {
  const select = page.getByTestId(testId);
  // NSelect disables its div through a class, not a native disabled attribute.
  // Resolve the enabled surface before clicking so a loading list cannot eat
  // the single opening gesture and leave the option wait with no open menu.
  await select.locator(".n-base-selection:not(.n-base-selection--disabled)").click();
  // Field types are virtualized: search before resolving an offscreen option.
  if (testId === "field-logical-type") await select.locator("input").fill(label);
  const option = page.locator(".n-base-select-option:visible")
    .filter({ hasText: label })
    .first();
  await option.waitFor({ state: "visible", timeout: 10_000 });
  await option.click();
  await option.waitFor({ state: "hidden", timeout: 10_000 });
}

async function selectVisibleNOptions(page, testId, labels) {
  const select = page.getByTestId(testId);
  const selection = select.locator(".n-base-selection");
  for (const label of labels) {
    const selectedChip = select.getByText(label, { exact: true }).first();
    if (await selectedChip.isVisible()) {
      continue;
    }

    let openMenu = page.locator(".n-base-select-menu:visible").first();
    if (!(await openMenu.count())) {
      await selection.waitFor({ state: "visible", timeout: 10_000 });
      await selection.click();
      openMenu = page.locator(".n-base-select-menu:visible").first();
      await openMenu.waitFor({ state: "visible", timeout: 10_000 });
    }

    const option = openMenu
      .locator(".n-base-select-option")
      .filter({ hasText: label })
      .first();
    await option.waitFor({ state: "visible", timeout: 10_000 });
    await option.click();
    await selectedChip.waitFor({ state: "visible", timeout: 10_000 });
  }
  const openMenu = page.locator(".n-base-select-menu:visible").first();
  if (await openMenu.count()) {
    await page.keyboard.press("Escape");
    await openMenu.waitFor({ state: "hidden" });
  }
}

async function addVisibleNTagOption(page, testId, label) {
  const select = page.getByTestId(testId);
  const selection = select.locator(".n-base-selection");
  await selection.waitFor({ state: "visible", timeout: 10_000 });
  await selection.click();
  const input = select.locator("input");
  await input.fill(label);
  const option = page.locator(".n-base-select-option:visible")
    .filter({ hasText: label })
    .first();
  await option.waitFor({ state: "visible", timeout: 10_000 });
  await option.click();
  await select.getByText(label, { exact: true }).first()
    .waitFor({ state: "visible", timeout: 10_000 });
}

async function closeVisibleNSelectMenu(page) {
  const visibleMenu = page.locator(".n-base-select-menu:visible").first();
  if (!await visibleMenu.count()) return;
  // A real pointer gesture on the fixed modal header triggers Naive UI's
  // click-outside handler without risking NModal's Escape-to-close behavior.
  const headerBox = await page.locator(".create-table-modal .n-card-header")
    .boundingBox();
  if (!headerBox) throw new Error("create-table modal header is not visible");
  await page.mouse.click(headerBox.x + headerBox.width / 2, headerBox.y + 8);
  await visibleMenu.waitFor({ state: "hidden" });
}

async function selectNOptionsByText(page, testId, labels) {
  const select = page.getByTestId(testId);
  for (const label of labels) {
    // Naive UI teleports every select menu to the document body. Close any
    // previously-open menu before opening this exact control; otherwise an
    // option from the preceding index editor can satisfy a global locator.
    await closeVisibleNSelectMenu(page);
    // The long schema form recalculates its index option list when fields
    // change, briefly replacing the NSelect root. Its selection surface is
    // still the intended target, so bypass animation stability checks while
    // retaining a fresh locator resolution.
    await select.locator(".n-base-selection")
      .evaluate((node) => node.click());
    const option = page.locator(".n-base-select-option:visible")
      .filter({ hasText: label })
      .first();
    await option.waitFor();
    await option.evaluate((node) => node.click());
  }
  await closeVisibleNSelectMenu(page);
}

async function beginCellEdit(cell) {
  // Range selection owns the pointer gesture in the production grid. F2 is
  // the explicit, accessible edit command and deterministically asks
  // Tabulator to open the active cell editor.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if ((await cell.getAttribute("class"))?.includes("tabulator-editable")) break;
    await cell.waitFor({ state: "visible" });
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!(await cell.getAttribute("class"))?.includes("tabulator-editable")) {
    throw new Error("cell did not become editable after the edit schema loaded");
  }
  // The production grid intentionally uses a double-click edit trigger so a
  // single click remains dedicated to spreadsheet-style range selection.
  await cell.dblclick();
  const editor = cell.locator("input, textarea").first();
  await editor.waitFor({ state: "visible", timeout: 10_000 });
  return editor;
}

async function insertRowFromToolbar(page) {
  const button = page.getByTestId("toolbar-insert-row");
  await button.waitFor({ state: "visible", timeout: 30_000 });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (!await button.isDisabled()) {
      await button.click();
      return;
    }
    await page.waitForTimeout(50);
  }
  throw new Error("insert row stayed disabled because the table mutation revision never became ready");
}

async function waitForVisibleRowCount(page, expectedRows, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let observed = -1;
  while (Date.now() < deadline) {
    observed = await page.locator(".tabulator-row:visible").count();
    if (observed === expectedRows) return observed;
    await page.waitForTimeout(50);
  }
  throw new Error(`observed ${observed} visible rows, expected ${expectedRows}`);
}

async function waitForImportSuccess(page, expectedRows, timeoutMs = 60_000) {
  const expectedMessages = [
    `Imported ${expectedRows} row(s).`,
    `已导入 ${expectedRows} 行。`,
  ];
  const deadline = Date.now() + timeoutMs;
  let messages = [];
  const observedMessages = new Set();
  while (Date.now() < deadline) {
    messages = await page.locator(".n-message").allInnerTexts();
    for (const message of messages) observedMessages.add(message);
    const success = messages.find((message) =>
      expectedMessages.some((expected) => message.includes(expected)));
    if (success) return success;
    const failure = messages.find((message) =>
      /failed|error|invalid|cancelled|失败|错误|无效|取消|Imported 0 row|已导入 0 行/iu.test(message));
    if (failure) throw new Error(`import failed in the product UI: ${failure}`);
    await page.waitForTimeout(50);
  }
  throw new Error(
    `import outcome toast did not appear; observed messages: ${JSON.stringify([...observedMessages])}`,
  );
}

async function confirmImportPreview(page, timeoutMs = 60_000) {
  const panel = page.getByTestId("import-preview-panel");
  await panel.waitFor({ state: "visible", timeout: timeoutMs });
  const confirmation = await panel.innerText();
  await page.getByTestId("import-confirm").click();
  return confirmation;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

async function createEmptyTable(page, displayName) {
  await page.getByTestId("sidebar-new-table").click();
  await fillNInput(page, "create-table-name-input", displayName);
  const submit = page.getByTestId("create-table-submit");
  await submit.click();
  await waitForCreateTableSubmission(page, submit);
  const row = page.locator(".table-row").filter({
    has: page.getByTestId("sidebar-table-name").filter({ hasText: displayName }),
  }).last();
  await row.waitFor();
  const tableId = ((await row.getAttribute("data-table-id")) ?? "").trim();
  if (!tableId.startsWith("tbl_")) {
    throw new Error(`host did not expose an opaque table identity for ${displayName}: ${tableId}`);
  }
  await page.getByTestId("field-display-name").waitFor({ timeout: 30_000 });
  return tableId;
}

async function createV2Field(
  page,
  tableId,
  displayName,
  logicalType = "text",
  customize = (draft) => draft,
) {
  const described = await rawBridgeRequest(page, "field.settings.describe", { tableId });
  const capability = described.payload?.capabilities?.find(
    (item) => item.logicalType === logicalType && item.userCreatable,
  );
  if (!capability) {
    throw new Error(`no user-creatable ${logicalType} capability for ${tableId}`);
  }
  const recommended = cloneJson(capability.recommended);
  let draft = {
    displayName,
    help: "",
    logicalType,
    value: recommended.value,
    constraints: recommended.constraints,
    storage: recommended.storage,
    display: recommended.display,
    ...(recommended.file ? { file: recommended.file } : {}),
    ...(recommended.json ? { json: recommended.json } : {}),
    ...(recommended.formula ? { formula: recommended.formula } : {}),
    ...(recommended.lookup ? { lookup: recommended.lookup } : {}),
  };
  if (logicalType === "select" || logicalType === "multiSelect") {
    draft.select = {
      options: [{ optionId: "", label: "Option 1", color: "#64748b", order: 10, state: "active" }],
    };
  }
  if (logicalType === "relation") {
    draft.relation = {
      targetTableId: "",
      cardinality: "one",
      deletePolicy: "setNull",
      displayFieldId: "",
    };
  }
  draft = customize(cloneJson(draft));
  let relationPair;
  if (logicalType === "relation") {
    const sourceSchema = await rawBridgeRequest(page, "schema.describe", {
      collection: tableId,
      requestGeneration: 0,
      accepts: [
        "vibetable.relation-capabilities.v1",
        "vibetable.lookup-query.v1",
      ],
    });
    const sourceDisplayFieldId = sourceSchema.payload?.schema?.primaryDisplayFieldId
      || sourceSchema.payload?.schema?.columns?.find(
        (column) => column.fieldId && column.kind !== "system",
      )?.fieldId;
    if (!sourceDisplayFieldId) {
      throw new Error(`relation source display field is unavailable for ${tableId}`);
    }
    relationPair = {
      reciprocalDisplayName: `${displayName} 来源`,
      reciprocalCardinality: "many",
      sourceDisplayFieldId,
    };
  }
  const intent = {
    action: "create",
    tableId,
    fieldId: described.payload?.fieldId ?? "",
    expectedSchemaRevision: described.payload?.schemaRevision,
    expectedDataRevision: described.payload?.dataRevision ?? null,
    draft,
    actor: { id: "product-e2e", kind: "user" },
    conversionRule: "",
    confirmation: "",
    backupReceipt: "",
    ...(relationPair ? { relationPair } : {}),
  };
  const planned = await rawBridgeRequest(page, "field.change.plan", intent);
  if (planned.type === "operation.failed" || !planned.payload?.canApply) {
    throw new Error(`field plan failed: ${JSON.stringify(planned)}`);
  }
  const operationId = `op_e2e_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const applied = await rawBridgeRequest(page, "field.change.apply", {
    planId: planned.payload.planId,
    planHash: planned.payload.planHash,
    operationId,
    actor: { id: "product-e2e", kind: "user" },
    confirmations: [...(planned.payload.confirmations ?? [])],
  });
  if (applied.type === "operation.failed") {
    throw new Error(`field apply failed: ${JSON.stringify(applied)}`);
  }
  const definition = planned.payload.after;
  return {
    tableId,
    fieldId: applied.payload?.fieldId ?? definition?.identity?.fieldId,
    physicalName: definition?.identity?.physicalName,
    definition,
    receipt: applied.payload,
  };
}

export async function closeFieldSettingsDrawer(page) {
  const close = page.getByTestId("field-close-button");
  if (await close.isVisible()) {
    await close.click();
    const discard = page.getByTestId("field-close-confirm-discard");
    if (await discard.isVisible()) await discard.click();
  }
  await page.getByTestId("field-display-name").waitFor({ state: "hidden" });
  if (await page.getByTestId("field-management-view").isVisible()) {
    await page.getByTestId("view-all-records").click();
  }
}

// 成功的 create/purge apply 回执会让产品自行关闭字段设置抽屉；update 与
// 携带迁移任务的回执会重新描述为干净编辑态并保持打开，等待用户手动关闭。
// 回执 action 是权威判据：不要在自动关闭竞态中点击一个即将消失的按钮。
export function fieldApplyReceiptAutoCloses(receipt) {
  const payload = receipt?.payload;
  return receipt?.type === "field.change.apply" && Boolean(payload)
    && !payload.migrationJobId && ["create", "purge"].includes(payload.action);
}

export async function waitForFieldSettingsAutoClose(page, timeoutMs = 30_000) {
  await page.getByTestId("field-display-name").waitFor({ state: "hidden", timeout: timeoutMs });
}

// Apply 回执已确认成功后，按产品契约收尾：自动关闭的路径等待真实关闭，
// 保持打开的路径走用户手动关闭（含脏草稿的应用内 discard 确认）。
// 两条路径都和手动关闭一样，从字段管理页返回全部记录网格。
export async function settleFieldSettingsAfterApply(page, receipt) {
  if (!fieldApplyReceiptAutoCloses(receipt)) {
    await closeFieldSettingsDrawer(page);
    return;
  }
  await waitForFieldSettingsAutoClose(page);
  if (await page.getByTestId("field-management-view").isVisible()) {
    await page.getByTestId("view-all-records").click();
  }
}
async function applyV2FieldChange(
  page,
  tableId,
  fieldId,
  action,
  {
    mutateDraft = (draft) => draft,
    conversionRule = "",
    confirmation = "",
    backupReceipt = "",
  } = {},
) {
  const described = await rawBridgeRequest(page, "field.settings.describe", { tableId, fieldId });
  const definition = described.payload?.definition;
  let draft = null;
  if (!["retire", "restore", "purge"].includes(action)) {
    if (!definition) throw new Error(`field ${fieldId} is not active`);
    const {
      contract: _contract,
      identity: _identity,
      lifecycle: _lifecycle,
      ...editable
    } = cloneJson(definition);
    draft = mutateDraft(editable);
  }
  const intent = {
    action,
    tableId,
    fieldId,
    expectedSchemaRevision: described.payload?.schemaRevision,
    expectedDataRevision: described.payload?.dataRevision ?? null,
    draft,
    actor: { id: "product-e2e", kind: "user" },
    conversionRule,
    confirmation,
    backupReceipt,
  };
  const planned = await rawBridgeRequest(page, "field.change.plan", intent);
  if (planned.type === "operation.failed" || !planned.payload?.canApply) return { planned, applied: null };
  const applied = await rawBridgeRequest(page, "field.change.apply", {
    planId: planned.payload.planId,
    planHash: planned.payload.planHash,
    operationId: `op_e2e_${Date.now()}_${Math.random().toString(16).slice(2)}`,
    actor: { id: "product-e2e", kind: "user" },
    confirmations: [...(planned.payload.confirmations ?? [])],
  });
  return { planned, applied };
}

async function waitForFieldMigration(page, jobId, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let status = null;
  while (Date.now() < deadline) {
    status = await rawBridgeRequest(page, "field.change.status", { jobId });
    if (["completed", "cancelled", "failed", "rolled_back"].includes(status.payload?.phase)) {
      return status;
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`field migration did not finish: ${jobId}: ${JSON.stringify(status)}`);
}

async function applyProductMutation(page, tableId, operations, label, expectFailure = false) {
  const snapshot = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const token = `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return rawBridgeRequest(page, "mutation.apply", {
    contractVersion: "2.0",
    requestId: token,
    idempotencyKey: token,
    tableId,
    schemaRevision: snapshot.payload.snapshot.schemaRevision,
    operations,
    actor: { type: "user", id: "product-e2e", displayName: "Product E2E" },
    expectedRevision: null,
    expectedDigest: null,
  }, 20_000, expectFailure ? ["mutation.apply", "operation.failed"] : ["mutation.apply"]);
}

async function createSimpleTable(page, displayName, fieldName = "label") {
  const tableId = await createEmptyTable(page, displayName);
  const field = await createV2Field(page, tableId, fieldName, "text");
  await closeFieldSettingsDrawer(page);
  return { tableId, field };
}

async function waitForCreateTableSubmission(
  page,
  submit,
  timeoutMs = 30_000,
) {
  const nameInput = page.getByTestId("create-table-name-input");
  try {
    // A pending receipt replaces the name input before the modal has closed.
    await page.locator(".create-table-modal").waitFor({ state: "hidden", timeout: timeoutMs });
  } catch (error) {
    const evidence = {
      timeoutMs,
      inputVisible: await nameInput.isVisible().catch(() => false),
      alerts: await page.locator(".create-table-modal [role='alert']")
        .allTextContents(),
      errorText: await page.getByTestId("create-table-error")
        .allTextContents(),
      submitVisible: await submit.isVisible().catch(() => false),
      receipt: await page.getByTestId("table-create-receipt").allTextContents(),
      submitDisabled: await submit.evaluateAll(buttons => buttons[0]?.matches(":disabled") ?? null),
      submitText: await submit.allTextContents(),
      cause: error instanceof Error ? error.message : String(error),
    };
    throw new Error(
      `create table submission did not complete before timeout: ${JSON.stringify(evidence)}`,
    );
  }
}

async function waitForJsonFile(filePath, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let value = null;
  while (Date.now() < deadline) {
    try {
      value = JSON.parse(await fs.readFile(filePath, "utf8"));
      if (predicate(value)) return value;
    } catch (error) {
      if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`JSON evidence did not reach expected state: ${filePath}: ${JSON.stringify(value)}`);
}

async function scenario01(page, recorder, network, runtime) {
  await waitForShell(page, recorder);
  const external = network.filter((entry) => {
    try {
      const parsed = new URL(entry.url);
      return !["app.vibetable.local", "plugin.vibetable.local"].includes(parsed.hostname);
    } catch {
      return false;
    }
  });
  recorder.check("page emitted no external HTTP(S) requests", external.length === 0, {
    external,
  });
  const processNetwork = await waitForJsonFile(
    path.join(runtime.evidenceDir, "process-network-observations.json"),
    (value) => value?.samples > 0,
  );
  recorder.check(
    "VibeTable-owned processes used only loopback TCP endpoints",
    ["monitoring", "completed"].includes(processNetwork.status)
      && processNetwork.samples > 0
      && Array.isArray(processNetwork.errors)
      && processNetwork.errors.length === 0
      && Array.isArray(processNetwork.unexpectedProductNonLoopback)
      && processNetwork.unexpectedProductNonLoopback.length === 0,
    { processNetwork },
  );
  recorder.check("startup gate is no longer present", await page.getByTestId("startup-gate").count() === 0);
  await page.getByTestId("nav-tables").click();
  await page.getByTestId("table-empty-import").waitFor();
  await page.screenshot({ path: path.join(runtime.evidenceDir, "01-empty-workspace-import.png"), fullPage: true });
  await page.getByTestId("table-empty-import").click();
  await page.getByTestId("import-management").waitFor();
  recorder.check("an empty workspace offers CSV and Excel without creating an unrelated table",
    await page.getByTestId("import-source-csv").isEnabled()
      && await page.getByTestId("import-source-xlsx").isEnabled());
  recorder.check("an empty workspace can start a Feishu base import without an unrelated table",
    await page.getByTestId("import-source-feishuBase").isEnabled());
}

async function scenario02(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.evaluate(() => {
    window.__vibetableE2eEditSchemaRejections = [];
    window.chrome?.webview?.addEventListener("message", (event) => {
      let value = event.data;
      if (typeof value === "string") {
        try {
          value = JSON.parse(value);
        } catch {
          return;
        }
      }
      if (value?.type === "table.editRejected" && value?.payload?.operation === "editSchema") {
        window.__vibetableE2eEditSchemaRejections.push(value);
      }
    });
  });
  await page.getByTestId("nav-tables").click();
  await page.getByTestId("sidebar-new-table").waitFor();
  const target = await createSimpleTable(page, "E2E Relation Target V2", "Label");
  const tableId = await createEmptyTable(page, "E2E Field Settings V2");
  recorder.check(
    "new table is host-owned, empty, and opens the unified field settings drawer",
    tableId.startsWith("tbl_")
      && await page.getByTestId("field-display-name").isVisible(),
    { tableId },
  );
  await closeFieldSettingsDrawer(page);

  const specifications = [
    ["Title", "text"],
    ["Notes", "editor"],
    ["Amount", "number"],
    ["Enabled", "bool"],
    ["Due date", "date"],
    ["Observed at", "dateTime"],
    ["Local time", "time"],
    ["Email", "email"],
    ["Website", "url"],
    ["Status", "select"],
    ["Tags", "multiSelect"],
    ["Parent", "relation"],
    ["Files", "file"],
    ["Location", "geoPoint"],
    ["Payload", "json"],
    ["Upper title", "formula"],
    ["Parent label", "lookup"],
  ];
  const created = [];
  for (const [displayName, logicalType] of specifications) {
    created.push(await createV2Field(page, tableId, displayName, logicalType, (draft) => {
      if (logicalType === "select" || logicalType === "multiSelect") {
        draft.select.options = [
          { optionId: "", label: "Draft", color: "#64748b", order: 10, state: "active" },
          { optionId: "", label: "Active", color: "#16a34a", order: 20, state: "active" },
          { optionId: "", label: "Obsolete", color: "#dc2626", order: 30, state: "active" },
        ];
      }
      if (logicalType === "relation") {
        draft.relation.targetTableId = target.tableId;
        draft.relation.displayFieldId = target.field.fieldId;
      }
      if (logicalType === "formula") {
        const title = created.find((field) => field.definition?.logicalType === "text");
        draft.formula = {
          language: "cel-v1",
          source: `upper(${title.physicalName})`,
        };
      }
      if (logicalType === "lookup") {
        const relation = created.find((field) => field.definition?.logicalType === "relation");
        draft.lookup = {
          path: [{ relationFieldId: relation.fieldId }],
          targetFieldId: target.field.fieldId,
        };
      }
      return draft;
    }));
  }
  recorder.check(
    "recommended capabilities created every regular field family with opaque stable identities",
    created.length === specifications.length
      && created.every((field) =>
        field.fieldId?.startsWith("fld_")
        && field.physicalName?.startsWith("f_"))
      && new Set(created.map((field) => field.fieldId)).size === created.length,
    { created: created.map(({ fieldId, physicalName, definition }) => ({
      fieldId,
      physicalName,
      logicalType: definition?.logicalType,
    })) },
  );

  const computed = created.filter((field) =>
    field.definition?.logicalType === "formula"
      || field.definition?.logicalType === "lookup");
  recorder.check(
    "formula and lookup are created through the same v2 planner and retain typed specs",
    computed.length === 2
      && computed.every((field) => field.receipt?.definition?.logicalType === field.definition?.logicalType)
      && computed.find((field) => field.definition?.logicalType === "formula")
        ?.definition?.formula?.language === "cel-v1"
      && computed.find((field) => field.definition?.logicalType === "lookup")
        ?.definition?.lookup?.path?.[0]?.relationFieldId
        === created.find((field) => field.definition?.logicalType === "relation")?.fieldId,
    { computed },
  );

  await selectTable(page, "E2E Field Settings V2");
  await page.getByTestId("toolbar-field-manager").click();
  await page.getByRole("button", { name: "设置字段 Files", exact: true }).click();
  await page.locator(".field-settings-drawer").getByText("高级", { exact: true }).click();
  const attachmentSettings = page.locator(".field-settings-drawer .settings-section")
    .filter({ has: page.getByText("附件限制", { exact: true }) });
  await attachmentSettings.waitFor({ timeout: 30_000 });
  const attachmentDefinition = created.find(field => field.definition?.logicalType === "file")?.definition?.file;
  recorder.check("attachment settings retain size and thumbnail limits and omit the retired protected option",
    await attachmentSettings.getByText("单文件最大字节", { exact: true }).isVisible()
      && await attachmentSettings.getByText("缩略图规格", { exact: true }).isVisible()
      && await page.getByText(/受保护附件|读取需要受控 token/u).count() === 0
      && attachmentDefinition && !Object.hasOwn(attachmentDefinition, "protected"),
    { attachmentDefinition });
  await closeFieldSettingsDrawer(page);
  const titleField = created.find((field) => field.definition?.logicalType === "text");
  const undoSeed = await applyProductMutation(page, tableId, [{
    kind: "insert",
    recordId: null,
    values: {},
  }], "e2e-undo-seed");
  if (undoSeed.payload?.status !== "applied") {
    throw new Error(`undo seed row was not committed: ${JSON.stringify(undoSeed)}`);
  }
  await waitForVisibleRowCount(page, 1);
  await page.evaluate(() => {
    window.__vibetableE2eEditCommitted = false;
    window.__vibetableE2eEditOutcome = null;
    window.chrome?.webview?.addEventListener("message", (event) => {
      let value = event.data;
      if (typeof value === "string") {
        try {
          value = JSON.parse(value);
        } catch {
          return;
        }
      }
      if (value?.type === "table.editCommitted") {
        window.__vibetableE2eEditCommitted = true;
      }
      if (["table.editCommitted", "table.editRejected", "operation.failed"].includes(value?.type)) {
        window.__vibetableE2eEditOutcome = value;
      }
    });
  });
  const undoCell = page.locator(
    `.tabulator-cell[tabulator-field="${titleField.physicalName}"]`,
  ).first();
  let undoEditor;
  try {
    undoEditor = await beginCellEdit(undoCell);
  } catch (error) {
    const editSchemaRejections = await page.evaluate(
      () => window.__vibetableE2eEditSchemaRejections,
    );
    throw new Error(
      `${error.message}; editSchemaRejections=${JSON.stringify(editSchemaRejections)}`,
    );
  }
  await undoEditor.fill("undo-this-data-edit");
  await undoEditor.press("Enter");
  try {
    await waitForQueryPage(
      page,
      {
        tableId,
        query: { filters: [], sorts: [], offset: 0, limit: 100 },
      },
      (payload) => payload?.rows?.length === 1
        && payload.rows[0]?.[titleField.physicalName] === "undo-this-data-edit",
    );
  } catch (error) {
    const editOutcome = await page.evaluate(() => window.__vibetableE2eEditOutcome);
    throw new Error(`${error.message}; editOutcome=${JSON.stringify(editOutcome)}`);
  }
  await page.waitForFunction(
    ({ field, value }) => document.querySelector(
      `.tabulator-cell[tabulator-field="${field}"]`,
    )?.textContent?.includes(value),
    { field: titleField.physicalName, value: "undo-this-data-edit" },
    { timeout: 30_000 },
  );
  // QueryPort and the optimistic grid can both expose the new value before
  // the host's commit notification creates the renderer history entry. Wait
  // for that public transport boundary before exercising Ctrl+Z.
  await page.waitForFunction(() => window.__vibetableE2eEditCommitted === true);
  // Enter can leave the detached editor as document.activeElement for one
  // renderer turn. Clicking the committed cell would start a contenteditable
  // Tabulator editor again, and the product intentionally ignores global
  // shortcuts while an editor owns focus. Move focus outside the grid first.
  await page.getByTestId("toolbar-table-title").click();
  await page.waitForFunction(() => {
    const active = document.activeElement;
    const tag = active?.tagName.toLowerCase();
    return tag !== "input"
      && tag !== "textarea"
      && tag !== "select"
      && !(active instanceof HTMLElement && active.isContentEditable);
  });
  const undoCapture = await page.evaluate(installTableMutationReceiptCaptureInPage, {
    requestType: "table.updateCellRequested",
  });
  const undoShortcutHandled = await page.evaluate(() => {
    const event = new KeyboardEvent("keydown", {
      key: "z",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(event);
    return event.defaultPrevented;
  });
  recorder.check("Ctrl+Z is accepted by the table shortcut layer", undoShortcutHandled);
  // Storage can expose the undo before its receipt makes renderer history ready for redo.
  const undoTerminal = await waitForCapturedBridgeMessage(page, 30_000, undoCapture);
  recorder.check("Ctrl+Z consumes its correlated native commit",
    undoTerminal.type === "table.editCommitted"
      && typeof undoTerminal.requestId === "string",
    { undoTerminal });
  // A data/relation refresh can briefly rebuild the Tabulator DOM. Waiting
  // for the cell text to disappear first would mistake that transient absence
  // for a committed undo. Poll the authoritative QueryPort boundary first;
  // only after the value is gone from storage may the renderer assertion pass.
  const rowsAfterUndoResponse = await waitForQueryPage(
    page,
    {
      tableId,
      query: { filters: [], sorts: [], offset: 0, limit: 100 },
    },
    (payload) => payload?.rows?.length === 1
      && payload.rows[0]?.[titleField.physicalName] !== "undo-this-data-edit",
  );
  const rowsAfterUndo = rowsAfterUndoResponse.payload;
  await page.waitForFunction(
    ({ field, value }) => !document.querySelector(
      `.tabulator-cell[tabulator-field="${field}"]`,
    )?.textContent?.includes(value),
    { field: titleField.physicalName, value: "undo-this-data-edit" },
    { timeout: 30_000 },
  );
  const computedAfterUndo = await rawBridgeRequest(page, "field.settings.describe", {
    tableId,
    fieldId: computed[0].fieldId,
  });
  recorder.check(
    "Ctrl+Z reverses the data edit but never reverses a committed schema change",
    rowsAfterUndo?.rows?.length === 1
      && rowsAfterUndo.rows[0]?.[titleField.physicalName] !== "undo-this-data-edit"
      && isDeepStrictEqual(undoTerminal.payload?.storedValue,
        rowsAfterUndo.rows[0]?.[titleField.physicalName])
      && computedAfterUndo.payload?.definition?.identity?.fieldId === computed[0].fieldId,
    { rowsAfterUndo, computedAfterUndo },
  );

  for (const [shiftKey, expectedValue, action] of [
    [true, "undo-this-data-edit", "redo"],
    [false, rowsAfterUndo.rows[0][titleField.physicalName], "undo again"],
  ]) {
    const capture = await page.evaluate(installTableMutationReceiptCaptureInPage, {
      requestType: "table.updateCellRequested",
    });
    const handled = await page.evaluate((shift) => {
      const event = new KeyboardEvent("keydown", {
        key: "z", ctrlKey: true, shiftKey: shift, bubbles: true, cancelable: true,
      });
      document.dispatchEvent(event);
      return event.defaultPrevented;
    }, shiftKey);
    recorder.check(`history ${action} shortcut is accepted`, handled);
    const terminal = await waitForCapturedBridgeMessage(page, 30_000, capture);
    recorder.check(`history ${action} consumes its correlated native commit`,
      terminal.type === "table.editCommitted"
        && typeof terminal.requestId === "string"
        && terminal.payload?.storedValue === expectedValue,
      { terminal });
    const authoritative = await waitForQueryPage(page, {
      tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
    }, (payload) => payload?.rows?.length === 1
      && payload.rows[0]?.[titleField.physicalName] === expectedValue);
    recorder.check(`history ${action} agrees with the authoritative row`,
      authoritative.payload.rows[0][titleField.physicalName] === expectedValue,
      { authoritative });
  }
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "02-edit-undo-redo.png"), fullPage: true,
  });
  // The formula workbench must run its draft validation, error feedback, and
  // sample preview against the Go owner. Drive the real editor and prove the
  // failing drafts never touch the committed schema or business rows.
  const formulaField = created.find((field) => field.definition?.logicalType === "formula");
  const amountField = created.find((field) => field.definition?.logicalType === "number");
  const amountSeed = await applyProductMutation(page, tableId, [{
    kind: "update",
    recordId: rowsAfterUndo.rows[0].id,
    values: { [amountField.physicalName]: 21 },
  }], "e2e-formula-preview-seed");
  if (amountSeed.payload?.status !== "applied") {
    throw new Error(`formula preview seed was not committed: ${JSON.stringify(amountSeed)}`);
  }
  await waitForQueryPage(
    page,
    { tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } },
    (payload) => payload?.rows?.length === 1 && String(payload.rows[0]?.[amountField.physicalName]) === "21",
  );
  // The editor preview samples the renderer's first row, not the authority:
  // wait until the grid itself shows the seeded value.
  await page.waitForFunction(
    ({ field }) => document.querySelector(
      `.tabulator-cell[tabulator-field="${field}"]`,
    )?.textContent?.includes("21"),
    { field: amountField.physicalName },
    { timeout: 30_000 },
  );
  const formulaHeader = page.locator(`.tabulator-col[tabulator-field="${formulaField.physicalName}"]`);
  await formulaHeader.waitFor({ state: "visible" });
  await formulaHeader.locator(".tabulator-col-title").click({ button: "right" });
  await page.locator(".n-dropdown-option-body:visible").getByText("字段设置", { exact: true }).click();
  await page.getByTestId("field-display-name").waitFor();
  const formulaWorkbench = page.getByTestId("formula-field-editor");
  await formulaWorkbench.waitFor({ state: "visible" });
  await page.getByTestId("formula-editor-entry").click();
  const editorError = formulaWorkbench.getByRole("alert").filter({
    hasText: "formula could not be parsed",
  });
  const editorSuccess = formulaWorkbench.getByRole("alert").filter({ hasText: "公式有效" });
  await fillNInput(page, "formula-source", "upper({Title}");
  await editorError.first().waitFor({ timeout: 30_000 });
  recorder.check(
    "an invalid draft reports the Go validation error in the editor",
    (await editorError.first().innerText()).length > 0,
  );
  await fillNInput(page, "formula-source", "{Amount} * 2");
  await editorSuccess.first().waitFor({ timeout: 30_000 });
  const samplePreview = page.getByTestId("formula-preview-value");
  await samplePreview.filter({ hasText: "样例结果：42" }).waitFor({ timeout: 30_000 });
  recorder.check(
    "a valid draft shows the inferred type and a real sample preview row",
    /公式有效/u.test(await editorSuccess.first().innerText())
      && (await samplePreview.innerText()).includes("42"),
  );
  await fillNInput(page, "formula-source", "{不存在的字段}");
  await formulaWorkbench.getByRole("alert").filter({
    hasText: "field display name was not found",
  }).waitFor({ timeout: 30_000 });
  const afterFailedDrafts = await rawBridgeRequest(page, "field.settings.describe", {
    tableId,
    fieldId: formulaField.fieldId,
  });
  const rowsAfterDrafts = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  recorder.check(
    "failed drafts keep the committed formula source and business data intact",
    afterFailedDrafts.payload?.definition?.formula?.source
      === formulaField.definition?.formula?.source
      && String(rowsAfterDrafts.payload?.rows?.[0]?.[amountField.physicalName]) === "21",
    {
      committedSource: afterFailedDrafts.payload?.definition?.formula?.source,
      previewSource: formulaField.definition?.formula?.source,
    },
  );
  await page.getByTestId("formula-editor-cancel").click();
  await closeFieldSettingsDrawer(page);

  // 数字显示贯通：权威 Schema 保存货币/百分比显示后，列投影携带完整
  // DisplaySpec，网格按显示渲染，且显示位数不再约束输入（AC1/AC2/AC3）。
  // 与后续断言一样：脱离可见网格做 schema/值变更，避免 UI 刷新前触发 Lookup 读。
  await selectTable(page, "E2E Relation Target V2");
  const amountDisplayCurrency = await applyV2FieldChange(
    page,
    tableId,
    amountField.fieldId,
    "update",
    {
      mutateDraft: (draft) => {
        draft.display = {
          ...draft.display,
          preset: "currency",
          displayScale: 2,
          scaleMode: "fixed",
          trimTrailingZeros: false,
          useGrouping: true,
          currency: "CNY",
        };
        return draft;
      },
    },
  );
  const currencySeed = await applyProductMutation(page, tableId, [{
    kind: "update",
    recordId: rowsAfterUndo.rows[0].id,
    values: { [amountField.physicalName]: 1234.56789 },
  }], "e2e-number-display-currency");
  if (currencySeed.payload?.status !== "applied"
    || amountDisplayCurrency.applied?.type === "operation.failed") {
    throw new Error(`currency display change was not committed: ${JSON.stringify([amountDisplayCurrency, currencySeed])}`);
  }
  await selectTable(page, "E2E Field Settings V2");
  const describedDisplay = await rawBridgeRequest(page, "schema.describe", {
    collection: tableId,
    requestGeneration: 1,
    accepts: ["vibetable.relation-capabilities.v1", "vibetable.lookup-query.v1"],
  });
  const describedAmountColumn = describedDisplay.payload?.schema?.columns
    ?.find((column) => column.fieldId === amountField.fieldId);
  recorder.check(
    "schema.describe projects the complete DisplaySpec for the number column",
    describedAmountColumn?.display?.preset === "currency"
      && describedAmountColumn?.display?.displayScale === 2
      && describedAmountColumn?.display?.scaleMode === "fixed"
      && describedAmountColumn?.display?.currency === "CNY",
    { describedAmountColumn },
  );
  await page.waitForFunction(
    ({ field }) => document.querySelector(`.tabulator-cell[tabulator-field="${field}"]`)?.textContent?.includes("¥1,234.57"),
    { field: amountField.physicalName },
    { timeout: 30_000 },
  );
  recorder.check(
    "grid renders the stored 1234.56789 as ¥1,234.57 under currency display",
    true,
  );
  // 显示 2 位不得拒绝 1.234567：真实编辑路径提交原值（旧实现把
  // displayScale 注入编辑器 scale 会在本地拒绝该输入）。
  const amountCell = page.locator(`.tabulator-cell[tabulator-field="${amountField.physicalName}"]`).first();
  const amountEditor = await beginCellEdit(amountCell);
  await amountEditor.fill("1.234567");
  await amountEditor.press("Enter");
  await waitForQueryPage(
    page,
    { tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } },
    (payload) => payload?.rows?.length === 1
      && payload.rows[0]?.[amountField.physicalName] === 1.234567,
  );
  await page.waitForFunction(
    ({ field }) => document.querySelector(`.tabulator-cell[tabulator-field="${field}"]`)?.textContent?.includes("¥1.23"),
    { field: amountField.physicalName },
    { timeout: 30_000 },
  );
  const editRejectionsAfterDisplay = await page.evaluate(
    () => window.__vibetableE2eEditSchemaRejections,
  );
  recorder.check(
    "display scale never rejects raw input 1.234567 (¥1.23 shown, raw value preserved)",
    editRejectionsAfterDisplay.length === 0,
    { editRejectionsAfterDisplay },
  );

  // 百分比：ratio 存储 0.125 显示 12.5%，原值不被缩放改写。
  await selectTable(page, "E2E Relation Target V2");
  const amountDisplayPercent = await applyV2FieldChange(
    page,
    tableId,
    amountField.fieldId,
    "update",
    {
      mutateDraft: (draft) => {
        draft.display = {
          ...draft.display,
          preset: "percent",
          percentStorage: "ratio",
          displayScale: 1,
          scaleMode: "max",
        };
        return draft;
      },
    },
  );
  const percentSeed = await applyProductMutation(page, tableId, [{
    kind: "update",
    recordId: rowsAfterUndo.rows[0].id,
    values: { [amountField.physicalName]: 0.125 },
  }], "e2e-number-display-percent");
  if (percentSeed.payload?.status !== "applied"
    || amountDisplayPercent.applied?.type === "operation.failed") {
    throw new Error(`percent display change was not committed: ${JSON.stringify([amountDisplayPercent, percentSeed])}`);
  }
  await selectTable(page, "E2E Field Settings V2");
  await page.waitForFunction(
    ({ field }) => document.querySelector(`.tabulator-cell[tabulator-field="${field}"]`)?.textContent?.includes("12.5%"),
    { field: amountField.physicalName },
    { timeout: 30_000 },
  );
  recorder.check(
    "ratio 0.125 renders as 12.5% without rescaling the stored value",
    true,
  );

  // 以下原始 bridge 修改从恢复数字配置开始。先切离可见网格，避免
  // schema apply 与尚未刷新上下文的 Lookup 读取并发；保留所有错误断言。
  await selectTable(page, "E2E Relation Target V2");
  const amountRestore = await applyV2FieldChange(
    page,
    tableId,
    amountField.fieldId,
    "update",
    {
      mutateDraft: (draft) => {
        draft.display = {
          ...draft.display,
          preset: "number",
          displayScale: 2,
          scaleMode: "max",
          trimTrailingZeros: true,
          useGrouping: true,
          percentStorage: "ratio",
          unit: null,
        };
        return draft;
      },
    },
  );
  const amountRestoreSeed = await applyProductMutation(page, tableId, [{
    kind: "update",
    recordId: rowsAfterUndo.rows[0].id,
    values: { [amountField.physicalName]: 21 },
  }], "e2e-number-display-restore");
  if (amountRestoreSeed.payload?.status !== "applied"
    || amountRestore.applied?.type === "operation.failed") {
    throw new Error(`amount restore failed: ${JSON.stringify([amountRestore, amountRestoreSeed])}`);
  }

  const status = created.find((field) => field.definition?.logicalType === "select");
  const draftOption = status.definition.select.options.find((option) => option.label === "Draft");
  const activeOption = status.definition.select.options.find((option) => option.label === "Active");
  const obsoleteOption = status.definition.select.options.find((option) => option.label === "Obsolete");
  const selectSnapshot = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const selectMutation = await rawBridgeRequest(page, "mutation.apply", {
    contractVersion: "2.0",
    requestId: `e2e-select-seed-${Date.now()}`,
    idempotencyKey: `e2e-select-seed-${Date.now()}`,
    tableId,
    schemaRevision: selectSnapshot.payload.snapshot.schemaRevision,
    operations: [
      { kind: "insert", recordId: null, values: { [status.physicalName]: draftOption.optionId } },
      { kind: "insert", recordId: null, values: { [status.physicalName]: activeOption.optionId } },
      { kind: "insert", recordId: null, values: { [status.physicalName]: obsoleteOption.optionId } },
    ],
    actor: { type: "user", id: "product-e2e", displayName: "Product E2E" },
    expectedRevision: null,
    expectedDigest: null,
  });
  const relabelled = await applyV2FieldChange(page, tableId, status.fieldId, "update", {
    mutateDraft: (draft) => {
      const option = draft.select.options.find(
        (candidate) => candidate.optionId === activeOption.optionId,
      );
      option.label = "In progress";
      option.color = "#0ea5e9";
      return draft;
    },
  });
  const relabelledRows = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  recorder.check(
    "changing a select option label and color preserves stored stable option IDs",
    relabelled.applied?.type === "field.change.apply"
      && relabelled.planned?.payload?.after?.select?.options?.some(
        (option) => option.optionId === activeOption.optionId
          && option.label === "In progress",
      )
      && relabelledRows.payload?.rows?.some(
        (row) => row[status.physicalName] === activeOption.optionId,
      ),
    { relabelled, relabelledRows },
  );
  const replaced = await applyV2FieldChange(page, tableId, status.fieldId, "update", {
    mutateDraft: (draft) => {
      draft.select.options = draft.select.options.filter(
        (option) => option.optionId !== draftOption.optionId,
      );
      return draft;
    },
    conversionRule: `selectOption:${draftOption.optionId}:replace:${activeOption.optionId}`,
  });
  const replacedStatus = replaced.applied?.payload?.migrationJobId
    ? await waitForFieldMigration(page, replaced.applied.payload.migrationJobId)
    : null;
  const cleared = await applyV2FieldChange(page, tableId, status.fieldId, "update", {
    mutateDraft: (draft) => {
      draft.select.options = draft.select.options.filter(
        (option) => option.optionId !== obsoleteOption.optionId,
      );
      return draft;
    },
    conversionRule: `selectOption:${obsoleteOption.optionId}:clear`,
  });
  const clearedStatus = cleared.applied?.payload?.migrationJobId
    ? await waitForFieldMigration(page, cleared.applied.payload.migrationJobId)
    : null;
  const selectRows = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const selectValues = (selectRows.payload?.rows ?? []).map(
    (row) => row[status.physicalName],
  );
  recorder.check(
    "select option deletion explicitly replaces referenced values or clears them",
    selectMutation.payload?.status === "applied"
      && (!replacedStatus || replacedStatus.payload?.phase === "completed")
      && (!clearedStatus || clearedStatus.payload?.phase === "completed")
      && selectValues.includes(activeOption.optionId)
      && selectValues.some((value) => value === null || value === undefined || value === ""),
    { replaced, replacedStatus, cleared, clearedStatus, selectValues },
  );

  const amount = created.find((field) => field.definition?.logicalType === "number");
  const beforeIdentity = cloneJson(amount.definition.identity);
  const updated = await applyV2FieldChange(page, tableId, amount.fieldId, "update", {
    mutateDraft: (draft) => {
      draft.displayName = "Total amount";
      draft.display.displayScale = 4;
      return draft;
    },
  });
  recorder.check(
    "same-type display update keeps field and physical identities stable",
    updated.applied?.type === "field.change.apply"
      && updated.planned?.payload?.classes?.every((item) => item === "display" || item === "metadata")
      && updated.planned?.payload?.after?.identity?.fieldId === beforeIdentity.fieldId
      && updated.planned?.payload?.after?.identity?.physicalName === beforeIdentity.physicalName,
    { beforeIdentity, updated },
  );

  const retired = await applyV2FieldChange(page, tableId, amount.fieldId, "retire");
  const recycle = await rawBridgeRequest(page, "field.recycleBin.list", { tableId });
  const restored = await applyV2FieldChange(page, tableId, amount.fieldId, "restore");
  const restoredDescribe = await rawBridgeRequest(page, "field.settings.describe", {
    tableId,
    fieldId: amount.fieldId,
  });
  const describedRoundTrip = await page.evaluate((requestId) => (
    window.__vibetableE2EBridgeDiagnostics?.roundTrips?.find((item) => (
      item.requestId === requestId
      && item.requestType === "field.settings.describe"
      && item.responseType === "field.settings.describe"
      && item.code == null
    )) ?? null
  ), restoredDescribe.requestId);
  recorder.check(
    "Go-owned field settings read returns the complete restored definition and capabilities",
    describedRoundTrip !== null
      && restoredDescribe.payload?.definition?.identity?.fieldId === amount.fieldId
      && Array.isArray(restoredDescribe.payload?.capabilities)
      && restoredDescribe.payload.capabilities.length > 0,
    { describedRoundTrip, restoredDescribe },
  );
  recorder.check(
    "retire and restore preserve field identity through the recycle bin",
    retired.applied?.type === "field.change.apply"
      && recycle.payload?.fields?.some((field) => field.identity?.fieldId === amount.fieldId)
      && restored.applied?.type === "field.change.apply"
      && restoredDescribe.payload?.definition?.identity?.fieldId === beforeIdentity.fieldId
      && restoredDescribe.payload?.definition?.identity?.physicalName === beforeIdentity.physicalName,
    { retired, recycle, restored, restoredDescribe },
  );

  const legacyWrite = await rawBridgeRequest(
    page,
    "schema.apply",
    { definition: { tableId }, expectedRevision: 0 },
    20_000,
    ["operation.failed"],
  );
  recorder.check(
    "renderer cannot reach the retired generic schema write route",
    legacyWrite.type === "operation.failed",
    { legacyWrite },
  );
  await acknowledgeExpectedBridgeFailure(page, legacyWrite);

  // AC1/AC2/AC3/AC5（UI 驱动）：独立合成表，经真实抽屉控件设置/保存/重开，
  // 覆盖 0/2/9/12/15 持久化、固定/最多、千分位、货币/单位、百分比两种存储、
  // 显示-only 不变量与默认 CSV 原值导出；不污染上面的共享旅程。
  const numberUiTableId = await createEmptyTable(page, "E2E Number Display UI");
  // createEmptyTable 的建表流程会打开统一字段设置抽屉；下面这次 close 关闭它。
  const uiAmount = await createV2Field(page, numberUiTableId, "金额", "number");
  await closeFieldSettingsDrawer(page);
  // createV2Field 是纯 raw RPC（describe/plan/apply），不打开抽屉；此处不能
  // 再关一次不存在的抽屉（field-close-button 会等到超时）。
  const uiFormula = await createV2Field(page, numberUiTableId, "翻倍", "formula", (draft) => {
    draft.formula = { language: "cel-v1", source: `${uiAmount.physicalName} * 2.0` };
    return draft;
  });
  const uiSeed = await applyProductMutation(page, numberUiTableId, [{
    kind: "insert",
    recordId: null,
    values: { [uiAmount.physicalName]: 1234.56789 },
  }], "e2e-number-display-ui-seed");
  if (uiSeed.payload?.status !== "applied") {
    throw new Error(`number display UI seed was not committed: ${JSON.stringify(uiSeed)}`);
  }
  await selectTable(page, "E2E Number Display UI");
  await waitForVisibleRowCount(page, 1);

  const uiQuery = () => rawBridgeRequest(page, "query.page", {
    tableId: numberUiTableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const uiDescribeDisplay = async () => {
    const described = await rawBridgeRequest(page, "field.settings.describe", {
      tableId: numberUiTableId,
      fieldId: uiAmount.fieldId,
    });
    return described.payload?.definition?.display ?? null;
  };
  const waitAmountCellText = async (expectedText, field = uiAmount.physicalName) => {
    // 金额 formatter 只输出 span 文本（无辅助 DOM），用 trim() 全等断言，
    // 避免子串匹配掩盖残留单位/币符。
    await page.waitForFunction(
      ({ field, expected }) => document.querySelector(`.tabulator-cell[tabulator-field="${field}"]`)?.textContent?.trim() === expected,
      { field, expected: expectedText },
      { timeout: 30_000 },
    );
  };
  const openAmountSettings = async () => {
    const header = page.locator(`.tabulator-col[tabulator-field="${uiAmount.physicalName}"]`);
    await header.waitFor({ state: "visible" });
    await header.locator(".tabulator-col-title").click({ button: "right" });
    await page.locator(".n-dropdown-option-body:visible").getByText("字段设置", { exact: true }).click();
    await page.getByTestId("field-display-name").waitFor();
  };
  const saveNumberSettings = async () => {
    await page.getByTestId("field-plan-button").click();
    const planCard = page.getByTestId("field-change-plan");
    await planCard.waitFor({ state: "visible", timeout: 30_000 });
    for (const checkbox of await planCard.getByRole("checkbox").all()) {
      if (!await checkbox.isChecked()) await checkbox.check();
    }
    await beginBridgeMessageCapture(page, ["field.change.apply", "operation.failed"]);
    await page.getByTestId("field-apply-button").click();
    const applied = await waitForCapturedBridgeMessage(page, 60_000);
    if (applied.type !== "field.change.apply" || applied.payload?.error) {
      throw new Error(`number display UI apply failed: ${JSON.stringify(applied)}`);
    }
    await settleFieldSettingsAfterApply(page, applied);
    return applied;
  };
  const setDisplayScaleInput = async (value) => {
    const input = page.getByTestId("number-display-scale").locator("input");
    await input.fill(String(value));
    await input.press("Enter");
  };
  const readPersistedScale = async () => {
    await openAmountSettings();
    const value = Number(await page.getByTestId("number-display-scale").locator("input").inputValue());
    await closeFieldSettingsDrawer(page);
    return value;
  };
  const previewTexts = async () => (await page
    .locator('[data-testid="number-display-preview"] code')
    .allTextContents());

  // 基准：record id + 业务 data revision（后续显示-only 变更的不变量基准）。
  const beforeDisplayOnly = await uiQuery();
  const beforeRowId = beforeDisplayOnly.payload?.rows?.[0]?.id;
  const beforeDataRevision = beforeDisplayOnly.payload?.snapshot?.dataRevision;
  const beforeSchemaRevision = beforeDisplayOnly.payload?.snapshot?.schemaRevision;

  // A) 真实抽屉：预设“数字”+固定 2 位，保存前实时预览已生效。
  await openAmountSettings();
  await selectVisibleNOption(page, "number-display-preset", "数字");
  await setDisplayScaleInput(2);
  await selectVisibleNOption(page, "number-display-scale-mode", "固定（保留指定位尾零）");
  recorder.check(
    "drawer preview shows fixed two digits before saving",
    (await previewTexts()).join("|") === "1,234.57|12.00",
    { previews: await previewTexts() },
  );
  await saveNumberSettings();
  await waitAmountCellText("1,234.57");
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "02-number-display-fixed.png"),
    fullPage: true,
  });
  const afterFirstDisplayChange = await uiQuery();
  const fixedDisplay = await uiDescribeDisplay();
  recorder.check(
    "display-only change keeps record id and business data revision while schema revision advances",
    afterFirstDisplayChange.payload?.rows?.[0]?.id === beforeRowId
      && afterFirstDisplayChange.payload?.snapshot?.dataRevision === beforeDataRevision
      && afterFirstDisplayChange.payload?.snapshot?.schemaRevision !== beforeSchemaRevision,
    {
      before: { beforeRowId, beforeDataRevision, beforeSchemaRevision },
      after: {
        rowId: afterFirstDisplayChange.payload?.rows?.[0]?.id,
        dataRevision: afterFirstDisplayChange.payload?.snapshot?.dataRevision,
        schemaRevision: afterFirstDisplayChange.payload?.snapshot?.schemaRevision,
      },
    },
  );
  recorder.check(
    "saved fixed-2 display persists through drawer reopen and authority describe",
    await readPersistedScale() === 2
      && fixedDisplay?.scaleMode === "fixed"
      && fixedDisplay?.displayScale === 2,
    { fixedDisplay },
  );

  // B) 最多 9 位：全精度显示并持久化。
  await openAmountSettings();
  await selectVisibleNOption(page, "number-display-scale-mode", "最多（不超过指定位）");
  await setDisplayScaleInput(9);
  await saveNumberSettings();
  await waitAmountCellText("1,234.56789");
  recorder.check("max-9 display persists", await readPersistedScale() === 9, {});

  // C) 0 位：四舍五入到整数显示，持久化。
  await openAmountSettings();
  await setDisplayScaleInput(0);
  await saveNumberSettings();
  await waitAmountCellText("1,235");
  recorder.check("scale-0 display persists", await readPersistedScale() === 0, {});

  // D) 关闭千分位 + 2 位：无分隔符。
  await openAmountSettings();
  await setDisplayScaleInput(2);
  await page.getByTestId("number-display-grouping").click();
  await saveNumberSettings();
  await waitAmountCellText("1234.57");

  // E) 货币预设：币符附着并持久化（重新打开千分位）。
  await openAmountSettings();
  await page.getByTestId("number-display-grouping").click();
  await selectVisibleNOption(page, "number-display-preset", "货币");
  await saveNumberSettings();
  await waitAmountCellText("¥1,234.57");
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "02-number-display-currency.png"),
    fullPage: true,
  });
  const currencyDisplay = await uiDescribeDisplay();
  recorder.check(
    "currency preset persists with code and fixed scale",
    currencyDisplay?.preset === "currency"
      && currencyDisplay?.currency === "CNY"
      && currencyDisplay?.displayScale === 2,
    { currencyDisplay },
  );

  // F) 单位预设：单位直接附着。
  await openAmountSettings();
  await selectVisibleNOption(page, "number-display-preset", "单位");
  await fillNInput(page, "number-display-unit", "kg");
  await saveNumberSettings();
  await waitAmountCellText("1,234.57kg");

  // G) 百分比：ratio 0.125 与 percent 12.5 同显 12.5%，编辑/粘贴/重开不改原值。
  await openAmountSettings();
  await selectVisibleNOption(page, "number-display-preset", "百分比");
  await selectVisibleNOption(page, "number-display-scale-mode", "最多（不超过指定位）");
  await saveNumberSettings();
  const percentEdit = await beginCellEdit(
    page.locator(`.tabulator-cell[tabulator-field="${uiAmount.physicalName}"]`).first(),
  );
  await percentEdit.fill("0.125");
  await percentEdit.press("Enter");
  await waitForQueryPage(
    page,
    { tableId: numberUiTableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } },
    (payload) => payload?.rows?.[0]?.[uiAmount.physicalName] === 0.125,
  );
  await waitAmountCellText("12.5%");
  await openAmountSettings();
  await selectVisibleNOption(page, "number-display-percent-storage", "百分数（12.5 显示 12.5%）");
  await saveNumberSettings();
  // 切换存储解释后、编辑前：原值仍是 0.125，显示语义从不缩放已存值。
  const rawBeforePercentEdit = (await uiQuery()).payload?.rows?.[0]?.[uiAmount.physicalName];
  recorder.check(
    "switching percentStorage never rescales the stored 0.125 before editing",
    rawBeforePercentEdit === 0.125,
    { rawBeforePercentEdit },
  );
  const percentStorageEdit = await beginCellEdit(
    page.locator(`.tabulator-cell[tabulator-field="${uiAmount.physicalName}"]`).first(),
  );
  await seedIsolatedNativeClipboard(page, "12.5", runtime);
  await percentStorageEdit.press("Control+a");
  await percentStorageEdit.press("Control+V");
  await percentStorageEdit.press("Enter");
  await waitForQueryPage(
    page,
    { tableId: numberUiTableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } },
    (payload) => payload?.rows?.[0]?.[uiAmount.physicalName] === 12.5,
  );
  await waitAmountCellText("12.5%");
  await openAmountSettings();
  const rawAfterReopen = (await uiQuery()).payload?.rows?.[0]?.[uiAmount.physicalName];
  await closeFieldSettingsDrawer(page);
  recorder.check(
    "real clipboard paste of 12.5 into percent storage keeps the raw value while ratio 0.125 shows the same 12.5%",
    rawAfterReopen === 12.5,
    { rawAfterReopen },
  );
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "02-number-display-percent.png"),
    fullPage: true,
  });

  // H) 小数位 5→2→5：原值与同一 Go 公式结果不变。逐轮直接查询权威
  // query.page 的公式裸值（Go query 端口对 ready 公式结果直接返回裸值，
  // computed_envelope_test 固定 12.5 裸值），断言 === 2469.13578，
  // 不用 2 位显示文本掩盖计算变化。
  const amountReset = await applyProductMutation(page, numberUiTableId, [{
    kind: "update",
    recordId: beforeRowId,
    values: { [uiAmount.physicalName]: 1234.56789 },
  }], "e2e-number-display-formula-invariance");
  if (amountReset.payload?.status !== "applied") {
    throw new Error(`formula invariance seed failed: ${JSON.stringify(amountReset)}`);
  }
  const formulaRawValue = async () => (await uiQuery()).payload?.rows?.[0]?.[uiFormula.physicalName];
  const waitFormulaRawValue = async () => {
    const deadline = Date.now() + 30_000;
    let value = await formulaRawValue();
    while (Date.now() < deadline && value !== 2469.13578) {
      await page.waitForTimeout(100);
      value = await formulaRawValue();
    }
    return value;
  };
  await openAmountSettings();
  await selectVisibleNOption(page, "number-display-preset", "数字");
  await selectVisibleNOption(page, "number-display-scale-mode", "最多（不超过指定位）");
  await setDisplayScaleInput(5);
  await saveNumberSettings();
  await waitAmountCellText("1,234.56789");
  const formulaAtScale5 = await waitFormulaRawValue();
  await page.waitForFunction(
    (field) => document.querySelector(`.tabulator-cell[tabulator-field="${field}"]`)?.textContent?.trim() === "2,469.14",
    uiFormula.physicalName,
    { timeout: 30_000 },
  );
  await openAmountSettings();
  await setDisplayScaleInput(2);
  await saveNumberSettings();
  await waitAmountCellText("1,234.57");
  const formulaAtScale2 = await waitFormulaRawValue();
  await openAmountSettings();
  await setDisplayScaleInput(5);
  await saveNumberSettings();
  await waitAmountCellText("1,234.56789");
  const formulaBackAtScale5 = await waitFormulaRawValue();
  const rawAfterScaleCycle = (await uiQuery()).payload?.rows?.[0]?.[uiAmount.physicalName];
  recorder.check(
    "displayScale 5→2→5 never changes the raw value or the Go formula result (bare ready value 2469.13578)",
    rawAfterScaleCycle === 1234.56789
      && formulaAtScale5 === 2469.13578
      && formulaAtScale2 === 2469.13578
      && formulaBackAtScale5 === 2469.13578,
    { formulaAtScale5, formulaAtScale2, formulaBackAtScale5, rawAfterScaleCycle },
  );

  // I) 高位持久化：12 与 15 均为有效保存值（重开回读，不逐格截图）。
  await openAmountSettings();
  await setDisplayScaleInput(12);
  await saveNumberSettings();
  const scale12Readback = await readPersistedScale();
  await openAmountSettings();
  await setDisplayScaleInput(15);
  await saveNumberSettings();
  const scale15Readback = await readPersistedScale();
  recorder.check(
    "displayScale 12 and 15 both persist through the authoritative schema",
    scale12Readback === 12 && scale15Readback === 15,
    { scale12Readback, scale15Readback },
  );

  // 全部 ordinary 业务（含分组 UI 旅程）完成后、首次导出前：同一闭合契约的
  // zero-worker 断言仍在 scenario02 流内执行；02 因刻意唤醒 Python 不再列入
  // ORDINARY_WORKER_FREE_SCENARIOS 的公共 dispatch 断言（集合注释的既定规则）。
  await verifyQueryViewGroupingUI(page, recorder);
  await assertOrdinaryWorkerFreeTopology(recorder, runtime, "02-all-field-schema");

  // 分组旅程把可见网格留在它自己的表上；导出前显式切回数字显示合成表，
  // 核实抽屉保持关闭且选中表正确（I 结束态：最多 15 位渲染原值）。
  await selectTable(page, "E2E Number Display UI");
  await waitForVisibleRowCount(page, 1);
  await waitAmountCellText("1,234.56789");
  recorder.check(
    "field settings drawer stays closed and the display table is selected before export",
    !(await page.getByTestId("field-display-name").isVisible()),
    {},
  );

  // J) 默认 CSV 导出：数值列保持原值文本，不携带币符/百分号/千分位。
  await chooseTableAction(page, "export-csv");
  await page.getByTestId("export-lookup-panel").waitFor({ state: "visible", timeout: 60_000 });
  await page.getByTestId("export-lookup-confirm").click();
  const csvTarget = path.join(runtime.controlsDir, "export-result.csv");
  const csvDeadline = Date.now() + 60_000;
  let exportedCsv = "";
  while (Date.now() < csvDeadline) {
    try {
      exportedCsv = await fs.readFile(csvTarget, "utf8");
      if (exportedCsv.includes("1234.56789")) break;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const csvRows = parseCsv(exportedCsv);
  const csvAmountIndex = csvRows[0]?.indexOf(uiAmount.physicalName) ?? -1;
  const csvAmountValue = csvAmountIndex >= 0 ? csvRows[1]?.[csvAmountIndex] : undefined;
  recorder.check(
    "default CSV export keeps the raw numeric value without currency/percent/grouping decorations",
    csvAmountValue === "1234.56789"
      && !exportedCsv.includes("¥")
      && !exportedCsv.includes("%"),
    { csvAmountIndex, csvAmountValue, exportedCsvHead: exportedCsv.slice(0, 400) },
  );

  // J2) 同一合成表真实 export-xlsx：经 export-target.txt 指定唯一路径与既有 UI
  // 确认流程，用仓库 data_io_workbook.py 的 verify-values CLI 证明数值单元格
  // 原样（1234.56789 的 double 原值），而非币符/百分号文本。
  const executeFile = promisify(execFile);
  const workbookHelper = fileURLToPath(new URL("./data_io_workbook.py", import.meta.url));
  const xlsxTarget = path.join(runtime.controlsDir, "export-result.xlsx");
  await fs.rm(xlsxTarget, { force: true });
  await fs.writeFile(
    path.join(runtime.controlsDir, "export-target.txt"),
    `${xlsxTarget}\r\n`,
    "utf8",
  );
  await chooseTableAction(page, "export-xlsx");
  await page.getByTestId("export-lookup-panel").waitFor({ state: "visible", timeout: 60_000 });
  await page.getByTestId("export-lookup-confirm").click();
  const xlsxDeadline = Date.now() + 60_000;
  while (Date.now() < xlsxDeadline) {
    try {
      await fs.readFile(xlsxTarget);
      break;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!runtime.pythonExecutable) throw new Error("The runner's locked Python is required.");
  const xlsxVerification = await executeFile(
    runtime.pythonExecutable,
    [
      workbookHelper,
      "verify-values",
      xlsxTarget,
      JSON.stringify({ columns: [uiAmount.physicalName], rows: [[1234.56789]] }),
    ],
    {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, PYTHONUTF8: "1" },
    },
  );
  const xlsxResult = JSON.parse(xlsxVerification.stdout);
  recorder.check(
    "default XLSX export stores the raw numeric cell (verified by data_io_workbook verify-values)",
    xlsxResult?.format === "xlsx"
      && xlsxResult?.rows === 1
      && xlsxResult?.columns?.[0] === uiAmount.physicalName,
    { xlsxResult },
  );

  // 导出后沿用真实 dataIO 拓扑：惰性 Python backend 恰好驻留一个，
  // Host/sidecar 唯一；observePackagedPythonCount 不约束 Node，复用同一成员
  // 快照断言导出不产生 Node worker（不新建框架，fail-closed 契约不变）。
  const postExportProcesses = await observePackagedPythonCount(runtime, 1);
  recorder.check(
    "exports lazily start exactly one Python backend and zero Node workers",
    countProcessMembers(postExportProcesses.members, "vibetable.next.exe") === 1
      && countProcessMembers(postExportProcesses.members, "vibetable-pb.exe") === 1
      && countProcessMembers(postExportProcesses.members, "vibetable-backend.exe") === 1
      && countProcessMembers(postExportProcesses.members, "node.exe") === 0,
    { postExportProcesses },
  );
  // GAC1：复用同一原值与 Formula，Lookup 只读本表金额，不新增记录或重开。
  const uiLookup = await createV2Field(page, numberUiTableId, "金额列表", "lookup", draft => {
    draft.lookup = {
      path: [], targetFieldId: uiAmount.fieldId, aggregation: "values",
      condition: { sourceTableId: numberUiTableId, match: "all", distinct: false,
        rules: [{ sourceFieldId: uiAmount.fieldId, operator: "eq",
          operand: { kind: "field", fieldId: uiAmount.fieldId } }] },
    };
    return draft;
  });
  await waitForQueryPage(page, {
    tableId: numberUiTableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  }, payload => payload?.rows?.[0]?.[uiFormula.physicalName] === 2469.13578
    && isDeepStrictEqual(payload?.rows?.[0]?.[uiLookup.physicalName], [1234.56789]));
  const beforeComputedDisplay = (await uiQuery()).payload;
  await chooseTableAction(page, "refresh");
  await waitForVisibleRowCount(page, 1);
  await openFieldSettingsFromHeader(page, uiFormula.physicalName);
  await selectVisibleNOption(page, "number-display-preset", "数字");
  await setDisplayScaleInput(3);
  await selectVisibleNOption(page, "number-display-scale-mode", "固定（保留指定位尾零）");
  await saveNumberSettings();
  await waitAmountCellText("2,469.136", uiFormula.physicalName);
  await openFieldSettingsFromHeader(page, uiLookup.physicalName);
  await page.getByTestId("number-display-preset").waitFor({ state: "visible" });
  await selectVisibleNOption(page, "number-display-preset", "货币");
  await setDisplayScaleInput(2);
  await selectVisibleNOption(page, "number-display-scale-mode", "固定（保留指定位尾零）");
  await saveNumberSettings();
  await waitForLookupCellText(page, uiLookup.physicalName, "¥1,234.57");
  await page.screenshot({ path: path.join(runtime.evidenceDir, "02-computed-display-grid.png"), fullPage: true });
  // 卡片只展示两个被验证的计算字段，避免前三个摘要字段截断 Lookup。
  await page.getByTestId("view-hidden-trigger").click();
  await page.getByTestId("view-hidden-hide-filtered").click();
  for (const label of ["翻倍", "金额列表"]) {
    await page.getByTestId("view-hidden-search").locator("input").fill(label);
    await page.getByTestId("view-hidden-show-filtered").click();
  }
  await page.getByTestId("view-hidden-search").locator("input").fill("");
  await page.getByTestId("view-hidden-apply").click();
  const createComputedView = async (name, kind) => {
    await page.getByTestId("view-create").click();
    const dialog = page.locator(".view-dialog:visible");
    await dialog.waitFor();
    await dialog.locator(".n-input input").fill(name);
    await page.getByTestId(`view-kind-${kind}`).click();
    await page.getByTestId("view-dialog-confirm").click();
    await dialog.waitFor({ state: "hidden" });
  };
  await createComputedView("E2E Computed Grid", "table");
  await createComputedView("E2E Computed Cards", "gallery");
  const waitComputedCard = async formulaText => {
    await waitForGalleryProjection(page, 1);
    await page.waitForFunction(formulaText => {
      const card = document.querySelector('[data-testid="gallery-card"]');
      const values = [...(card?.querySelectorAll("dd") ?? [])].map(node => node.textContent.trim());
      return values.length === 2 && values.includes(formulaText) && values.includes("¥1,234.57");
    }, formulaText, { timeout: 30_000 });
    recorder.check(`computed card shares exact grid display: ${formulaText} and ¥1,234.57`, true);
  };
  await waitComputedCard("2,469.136");
  await page.screenshot({ path: path.join(runtime.evidenceDir, "02-computed-display-cards.png"), fullPage: true });
  // 默认视图按钮含“默认”标签；沿用持久 preset ID，避免完整可访问名称匹配。
  const computedViews = await rawBridgeRequest(page, "preset.list", { collection: numberUiTableId });
  const computedGridId = computedViews.payload?.presets?.find(item => item.name === "E2E Computed Grid")?.id;
  const computedCardsId = computedViews.payload?.presets?.find(item => item.name === "E2E Computed Cards")?.id;
  if (!computedGridId || !computedCardsId) throw new Error(`computed presets are unavailable: ${JSON.stringify(computedViews)}`);
  const computedGridTab = page.getByTestId(`view-tab-${computedGridId}`);
  const computedCardsTab = page.getByTestId(`view-tab-${computedCardsId}`);
  await computedGridTab.click();
  await waitForVisibleRowCount(page, 1);
  await openFieldSettingsFromHeader(page, uiFormula.physicalName);
  await selectVisibleNOption(page, "number-display-preset", "百分比");
  await selectVisibleNOption(page, "number-display-percent-storage", "小数（0.125 显示 12.5%）");
  await saveNumberSettings();
  await waitAmountCellText("246,913.578%", uiFormula.physicalName);
  await waitForLookupCellText(page, uiLookup.physicalName, "¥1,234.57");
  await computedCardsTab.click();
  await waitComputedCard("246,913.578%");
  await page.screenshot({ path: path.join(runtime.evidenceDir, "02-computed-display-percent-cards.png"), fullPage: true });
  const computedDefinitions = async () => Promise.all([uiFormula, uiLookup].map(field =>
    rawBridgeRequest(page, "field.settings.describe", { tableId: numberUiTableId, fieldId: field.fieldId })));
  const savedComputedDefinitions = await computedDefinitions();
  const savedComputedValues = (await uiQuery()).payload;
  recorder.check("computed display-only settings preserve raw Formula, numeric Lookup list, record ID and business revision",
    savedComputedValues.rows[0].id === beforeComputedDisplay.rows[0].id
      && savedComputedValues.rows[0][uiAmount.physicalName] === 1234.56789
      && savedComputedValues.rows[0][uiFormula.physicalName] === 2469.13578
      && isDeepStrictEqual(savedComputedValues.rows[0][uiLookup.physicalName], [1234.56789])
      && savedComputedValues.snapshot.dataRevision === beforeComputedDisplay.snapshot.dataRevision
      && savedComputedDefinitions[0].payload.definition.display.preset === "percent"
      && savedComputedDefinitions[0].payload.definition.display.percentStorage === "ratio"
      && savedComputedDefinitions[0].payload.definition.display.displayScale === 3
      && savedComputedDefinitions[0].payload.definition.display.scaleMode === "fixed"
      && savedComputedDefinitions[1].payload.definition.display.preset === "currency"
      && savedComputedDefinitions[1].payload.definition.display.currency === "CNY"
      && savedComputedDefinitions[1].payload.definition.display.displayScale === 2
      && savedComputedDefinitions[1].payload.definition.display.scaleMode === "fixed",
    { savedComputedValues, savedComputedDefinitions });
  const computedSession = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  await runAutoNumberJourney(page, recorder, runtime, {
    createEmptyTable, createSimpleTable, closeFieldSettingsDrawer, settleFieldSettingsAfterApply,
    selectVisibleNOption, beginBridgeMessageCapture, openFieldSettingsFromHeader,
    rawBridgeRequest, applyProductMutation, selectTable, waitForVisibleRowCount,
    openWorkspaceCenterFromSwitcher, replicaUiMethod, beginWritableWorkspaceBootstrapCapture,
    waitForCapturedBridgeMessage, acknowledgeExpectedBridgeFailure, insertRowFromToolbar,
    applyV2FieldChange, chooseTableAction, parseCsv, seedIsolatedNativeClipboard,
    adoptIsolatedNativeClipboardText, beginIsolatedNativeClipboardWrite,
  });
  // 复用 AutoNumber 已执行的真实工作区重开，保留相同字段/记录身份和格式。
  await selectTable(page, "E2E Number Display UI");
  await computedCardsTab.click();
  await waitComputedCard("246,913.578%");
  const reopenedComputedValues = (await uiQuery()).payload;
  const reopenedComputedDefinitions = await computedDefinitions();
  const reopenedComputedSession = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  recorder.check("real offline reopen keeps computed displays, raw values and field identities without recomputing business data",
    reopenedComputedSession.workspaceId === computedSession.workspaceId
      && reopenedComputedSession.sessionEpoch > computedSession.sessionEpoch
      && isDeepStrictEqual(reopenedComputedValues.rows, savedComputedValues.rows)
      && reopenedComputedValues.snapshot.dataRevision === savedComputedValues.snapshot.dataRevision
      && reopenedComputedDefinitions.every((item, index) =>
        isDeepStrictEqual(item.payload.definition, savedComputedDefinitions[index].payload.definition)),
    { reopenedComputedValues, reopenedComputedDefinitions, reopenedComputedSession });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "02-computed-display-reopened.png"), fullPage: true });

  // 真实 UI 删除数据表路径（#509 AC4 缺口）：独立合成一张空表，只验证
  // 删除生命周期本身：确认前取消保持表、确认后关联响应与无 requestId
  // 广播都移除该表、剩余 table/view/displayNames 与删除前权威目录一致、
  // 真实重开后在新活动 session 下删除持久且剩余表可选。
  const deletableName = "E2E Delete Journey QA";
  const sameIdSet = (left, right) => Array.isArray(left) && Array.isArray(right)
    && left.length === right.length
    && [...left].sort().join("\u0000") === [...right].sort().join("\u0000");
  const sidebarRows = async () => page
    .locator('[data-testid="sidebar-table-list"] .table-row')
    .evaluateAll(rows => rows.map(row => ({
      name: row.querySelector('[data-testid="sidebar-table-name"]')?.textContent?.trim() ?? "",
      id: row.dataset.tableId ?? "",
    })));
  const deleteRow = (displayName) => page
    .locator('[data-testid="sidebar-table-list"] .table-row')
    .filter({ has: page.getByTestId("sidebar-table-name").filter({ hasText: displayName }) });

  // 权威目录基线：建表本身产生的无 requestId 广播携带完整权威目录
  // （tables/views/displayNames 分类），作为删除前对照，而非仅 sidebar DOM。
  await page.evaluate(installTableDeleteCatalogLogInPage,
    { inboundTypes: ["database.collectionsChanged"] });
  let deletableId;
  let beforeCatalog;
  try {
    deletableId = await createEmptyTable(page, deletableName);
    await closeFieldSettingsDrawer(page);
    await page.waitForFunction((tableId) => {
      const log = window.__e2eTableDeleteCatalogLog;
      return Boolean(log && log.inbound.some(message =>
        message.type === "database.collectionsChanged"
        && message.requestId == null
        && Array.isArray(message.payload?.tables)
        && message.payload.tables.includes(tableId)));
    }, deletableId, { timeout: 30_000 });
    const createObservation = await page.evaluate(readTableDeleteCatalogLogInPage);
    const createBroadcasts = createObservation.inbound.filter(message =>
      message.type === "database.collectionsChanged" && message.requestId == null);
    beforeCatalog = createBroadcasts[createBroadcasts.length - 1]?.payload;
  } finally {
    await page.evaluate(releaseTableDeleteCatalogLogInPage);
  }
  const beforeTables = beforeCatalog?.tables;
  const beforeViews = beforeCatalog?.views;
  const beforeDisplayNames = beforeCatalog?.displayNames;
  const baselineRows = await sidebarRows();
  const baselineWithoutDeletable = baselineRows.filter(row => row.id !== deletableId);
  if (!Array.isArray(beforeTables) || !beforeTables.includes(deletableId)
    || !Array.isArray(beforeViews) || !beforeDisplayNames
    || typeof beforeDisplayNames !== "object"
    || !baselineRows.some(row => row.id === deletableId)
    || baselineWithoutDeletable.length === 0) {
    throw new Error(`delete journey baseline is invalid: ${JSON.stringify({
      beforeCatalog, baselineRows, deletableId })}`);
  }
  const remainingBeforeIds = [...beforeTables, ...beforeViews]
    .filter(id => id !== deletableId);

  // 取消路径：真实点击侧栏删除与取消按钮，不得发出任何删除请求。
  await page.evaluate(installTableDeleteCatalogLogInPage,
    { inboundTypes: ["database.collectionsChanged"],
      outboundTypes: ["tableAdmin.deleteRequested"] });
  let cancelObservation;
  try {
    await deleteRow(deletableName).hover();
    await deleteRow(deletableName).getByTestId("sidebar-request-delete").click();
    await page.getByTestId("delete-confirm-cancel").click();
    await page.getByTestId("delete-confirm-ok").waitFor({ state: "hidden", timeout: 10_000 });
    cancelObservation = await page.evaluate(readTableDeleteCatalogLogInPage);
  } finally {
    await page.evaluate(releaseTableDeleteCatalogLogInPage);
  }
  recorder.check("02 delete dialog cancel keeps the table without any delete request",
    cancelObservation.outbound.length === 0
      && cancelObservation.inbound.length === 0
      && JSON.stringify(await sidebarRows()) === JSON.stringify(baselineRows),
    { cancelObservation, baselineRows });
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "02-table-delete-cancelled.png"),
    fullPage: true,
  });

  // 确认路径：等待与 UI 唯一删除请求 requestId 匹配的关联响应，以及至少
  // 一条无 requestId 目录广播；两者的 tables 数组必须真实存在且不含删表，
  // 关联响应携带正确 deletedTableId。不把不相关事件当作本次广播。
  await page.evaluate(installTableDeleteCatalogLogInPage,
    { inboundTypes: ["database.collectionsChanged"],
      outboundTypes: ["tableAdmin.deleteRequested"] });
  let deleteObservation;
  try {
    await deleteRow(deletableName).hover();
    await deleteRow(deletableName).getByTestId("sidebar-request-delete").click();
    await page.getByTestId("delete-confirm-ok").click();
    await page.waitForFunction((tableId) => {
      const log = window.__e2eTableDeleteCatalogLog;
      if (!log) return false;
      const request = log.outbound
        .find(message => message.type === "tableAdmin.deleteRequested");
      if (!request || typeof request.requestId !== "string") return false;
      const correlated = log.inbound.find(message =>
        message.type === "database.collectionsChanged"
        && message.requestId === request.requestId);
      if (!correlated || correlated.payload?.deletedTableId !== tableId
        || !Array.isArray(correlated.payload?.tables)
        || correlated.payload.tables.includes(tableId)) return false;
      return log.inbound.some(message =>
        message.type === "database.collectionsChanged"
        && message.requestId == null
        && Array.isArray(message.payload?.tables)
        && !message.payload.tables.includes(tableId));
    }, deletableId, { timeout: 30_000 });
    await deleteRow(deletableName).waitFor({ state: "detached", timeout: 10_000 });
    deleteObservation = await page.evaluate(readTableDeleteCatalogLogInPage);
  } finally {
    await page.evaluate(releaseTableDeleteCatalogLogInPage);
  }
  const deleteRequests = deleteObservation.outbound
    .filter(message => message.type === "tableAdmin.deleteRequested");
  const correlatedResponse = deleteObservation.inbound.find(message =>
    message.type === "database.collectionsChanged"
    && typeof message.requestId === "string"
    && message.requestId === deleteRequests[0]?.requestId);
  const catalogBroadcasts = deleteObservation.inbound.filter(message =>
    message.type === "database.collectionsChanged" && message.requestId == null);
  const deleteBroadcast = catalogBroadcasts[catalogBroadcasts.length - 1];
  const afterCatalog = deleteBroadcast?.payload;
  recorder.check("02 confirmed UI delete returns one correlated removal response and one uncorrelated catalog broadcast",
    deleteRequests.length === 1
      && typeof deleteRequests[0].requestId === "string"
      && deleteRequests[0].requestId.length > 0
      && deleteRequests[0].payload?.collection === deletableId
      && correlatedResponse != null
      && correlatedResponse.payload?.deletedTableId === deletableId
      && Array.isArray(correlatedResponse.payload?.tables)
      && !correlatedResponse.payload.tables.includes(deletableId)
      && deleteBroadcast != null
      && Array.isArray(afterCatalog?.tables)
      && !("deletedTableId" in afterCatalog)
      && !afterCatalog.tables.includes(deletableId),
    { deleteRequests, correlatedResponse, deleteBroadcast });
  recorder.check(
    "02 delete removes exactly the target table while the authoritative views list and display names stay unchanged",
    afterCatalog != null
      && sameIdSet(afterCatalog.tables,
        beforeTables.filter(id => id !== deletableId))
      && sameIdSet(afterCatalog.views, beforeViews)
      && typeof afterCatalog.displayNames === "object"
      && afterCatalog.displayNames !== null
      && !Object.hasOwn(afterCatalog.displayNames, deletableId)
      && remainingBeforeIds
        .every(id => afterCatalog.displayNames[id] === beforeDisplayNames[id])
      && JSON.stringify(await sidebarRows()) === JSON.stringify(baselineWithoutDeletable),
    {
      beforeCatalog,
      afterCatalog,
      fixtureViewCount: beforeViews.length,
      baselineWithoutDeletable,
    });
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "02-table-deleted.png"),
    fullPage: true,
  });

  // 闭合 bridge 的权威读：已删除表不可查，剩余表仍可读。
  const deletedProbe = await rawBridgeRequest(page, "query.page", {
    tableId: deletableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const survivorProbe = await rawBridgeRequest(page, "query.page", {
    tableId: target.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  recorder.check("02 the deleted table is no longer queryable while the survivor stays readable",
    deletedProbe.type === "query.page"
      && deletedProbe.payload?.error?.code === "query.table.not_found"
      && deletedProbe.payload.error.path === "table"
      && deletedProbe.payload.error.retryable === false
      && !Array.isArray(deletedProbe.payload.rows)
      && survivorProbe.type === "query.page"
      && !survivorProbe.payload?.error
      && Array.isArray(survivorProbe.payload?.rows),
    { deletedProbe, survivorProbe });

  // 真实重开：同一 workspace UUID 的新活动 session 下删除持久且剩余表可选。
  const deleteSession = await page.evaluate(
    () => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  await openWorkspaceCenterFromSwitcher(page);
  const deleteClose = await replicaUiMethod(page, recorder, "workspace.close", () =>
    page.getByTestId("workspace-center").getByRole("button", { name: /关闭当前工作区|Close current workspace/ }).click());
  recorder.check("02 delete journey closes the actual workspace through the UI",
    deleteClose.result?.state === "closed", { deleteClose });
  await page.evaluate(installTableDeleteCatalogLogInPage,
    { inboundTypes: ["database.opened"] });
  let reopenObservation;
  let deleteReopenBootstrap;
  try {
    await beginWritableWorkspaceBootstrapCapture(page, deleteSession.sessionEpoch, "workspace.open");
    await page.getByTestId("workspace-center").getByRole("button", { name: /E2E Product Workspace/ }).click();
    deleteReopenBootstrap = await waitForCapturedBridgeMessage(page, 60_000);
    await page.getByTestId("nav-tables").click();
    await page.getByTestId("sidebar-new-table").waitFor();
    await page.waitForFunction(() => Boolean(window.__e2eTableDeleteCatalogLog?.inbound
      .some(message => message.type === "database.opened")), null, { timeout: 30_000 });
    reopenObservation = await page.evaluate(readTableDeleteCatalogLogInPage);
  } finally {
    await page.evaluate(releaseTableDeleteCatalogLogInPage);
  }
  const reopenedOpened = reopenObservation.inbound
    .find(message => message.type === "database.opened");
  const openedCatalog = reopenedOpened?.payload;
  const reopenRows = await sidebarRows();
  const deleteReopenSession = await page.evaluate(
    () => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  recorder.check(
    "02 workspace reopen on the fresh active session keeps the UI deletion durable in the authoritative catalog",
    deleteReopenBootstrap.payload?.session?.workspaceId === deleteSession.workspaceId
      && deleteReopenSession.workspaceId === deleteSession.workspaceId
      && deleteReopenSession.sessionEpoch > deleteSession.sessionEpoch
      && deleteReopenBootstrap.payload.session.sessionEpoch === deleteReopenSession.sessionEpoch
      && openedCatalog != null
      && Array.isArray(openedCatalog.tables)
      && Array.isArray(openedCatalog.views)
      && !openedCatalog.tables.includes(deletableId)
      && !openedCatalog.views.includes(deletableId)
      && !Object.hasOwn(openedCatalog.displayNames ?? {}, deletableId)
      && sameIdSet(openedCatalog.tables, afterCatalog.tables)
      && sameIdSet(openedCatalog.views, beforeViews)
      && remainingBeforeIds
        .every(id => openedCatalog.displayNames?.[id] === beforeDisplayNames[id])
      && sameIdSet(reopenRows.map(row => row.id),
        [...afterCatalog.tables, ...beforeViews]),
    {
      deleteReopenBootstrap,
      deleteReopenSession,
      deleteSession,
      openedCatalog,
      reopenRows,
    });
  await selectTable(page, "E2E Relation Target V2");
  const activeRowIds = await page
    .locator('[data-testid="sidebar-table-list"] .table-item--active')
    .evaluateAll(rows => rows.map(row => row.dataset.tableId ?? ""));
  recorder.check("02 a remaining table stays selectable through the real sidebar after reopen",
    activeRowIds.includes(target.tableId), { activeRowIds });
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "02-table-delete-reopened.png"),
    fullPage: true,
  });
  return;
}

async function verifyQueryViewGroupingUI(page, recorder) {
  const displayName = "E2E Query View Groups";
  const grouped = await createSimpleTable(page, displayName, "Group");
  const amount = await createV2Field(page, grouped.tableId, "Amount", "number");
  const values = [["中文组", 0], ["中文组", 7], ["Cafe\u0301", 3]];
  const seeded = await applyProductMutation(page, grouped.tableId, values.map(([group, value]) => ({
    kind: "insert",
    recordId: null,
    values: { [grouped.field.physicalName]: group, [amount.physicalName]: value },
  })), "e2e-query-view-groups");
  if (seeded.payload?.status !== "applied") {
    throw new Error(`query.view grouping seed was not committed: ${JSON.stringify(seeded)}`);
  }
  await selectTable(page, displayName);
  await waitForVisibleRowCount(page, 3);
  await page.evaluate((tableId) => {
    const capture = { message: null };
    const listener = (event) => {
      let message = event.data;
      if (typeof message === "string") {
        try { message = JSON.parse(message); } catch { return; }
      }
      if (message?.type === "table.datasetReady" && message.payload?.table === tableId) {
        capture.message = message;
      }
    };
    capture.release = () => window.chrome.webview.removeEventListener("message", listener);
    window.__vibetableE2EQueryViewGroups = capture;
    window.chrome.webview.addEventListener("message", listener);
  }, grouped.tableId);
  let primaryError = null;
  try {
    await page.getByTestId("view-group-trigger").click();
    const groupCard = page.locator(".control-card:visible")
      .filter({ has: page.getByTestId("view-group-apply") });
    await groupCard.getByRole("button", { name: "＋ 分组字段", exact: true }).click();
    await selectVisibleNOption(page, "view-group-field-0", "Group");
    await page.getByTestId("view-group-apply").click();
    await page.getByTestId("view-group-results").waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("toolbar-table-title").click();
    await page.getByTestId("view-summary-trigger").click();
    const summaryCard = page.locator(".control-card:visible")
      .filter({ has: page.getByTestId("view-summary-apply") });
    await summaryCard.getByRole("button", { name: "＋ 汇总字段", exact: true }).click();
    const summarySelects = summaryCard.locator(".config-row--summary .n-base-selection");
    for (const [index, label] of [[0, "Amount"], [1, "求和"]]) {
      await summarySelects.nth(index).click();
      const option = page.locator(".n-base-select-option:visible").filter({ hasText: label }).first();
      await option.click();
      await option.waitFor({ state: "hidden", timeout: 10_000 });
    }
    await page.getByTestId("view-summary-apply").click();
    await page.getByTestId("toolbar-table-title").click();
    await page.waitForFunction((tableId) => {
      const payload = window.__vibetableE2EQueryViewGroups?.message?.payload;
      if (payload?.table !== tableId || payload.groupRows?.length !== 2) return false;
      const expected = new Map([["中文组", [2, 7]], ["Cafe\u0301", [1, 3]]]);
      const groupsMatch = new Set(payload.groupRows.map((row) => row.key?.[0])).size === expected.size
        && payload.groupRows.every((row) => {
          const match = expected.get(row.key?.[0]);
          return row.key?.length === 1 && match && row.count === match[0]
            && row.summaries?.length === 1 && row.summaries[0] === match[1];
        });
      const entries = [...document.querySelectorAll('[data-testid="view-group-results"] > ol > li')];
      return groupsMatch && entries.length === 2
        && new Set(entries.map((entry) => entry.querySelector(".group-key")?.textContent?.trim())).size === 2
        && entries.every((entry) => {
          const label = entry.querySelector(".group-key")?.textContent?.trim();
          const name = [...expected.keys()].find((key) => label === `Group: ${key}`);
          if (!name) return false;
          const [count, sum] = expected.get(name);
          return entry.querySelector("b")?.textContent?.trim() === String(count)
            && entry.querySelector(".group-summary")?.textContent?.trim() === `Amount 合计: ${sum}`;
        });
    }, grouped.tableId, { timeout: 30_000 });
    const dataset = await page.evaluate(() => window.__vibetableE2EQueryViewGroups.message.payload);
    recorder.check("query.view group controls render authoritative counts and sums including zero and Unicode",
      dataset.rows?.length === 3 && dataset.groupRows?.length === 2 && dataset.hasMoreGroups === false
        && dataset.rows.some((row) => row[grouped.field.physicalName] === "中文组"
          && row[amount.physicalName] === 0),
      { tableId: grouped.tableId, seededValues: values, groupRows: dataset.groupRows,
        rendered: await page.getByTestId("view-group-results").innerText() });
    recorder.check("group datasetReady retains the selection window schema and data revision",
      dataset.querySnapshot?.table === grouped.tableId
        && typeof dataset.revision?.schemaRevision === "string"
        && dataset.revision.schemaRevision.length > 0
        && Number.isInteger(dataset.revision?.dataRevision)
        && dataset.querySnapshot.schemaRevision === dataset.revision.schemaRevision
        && dataset.querySnapshot.dataRevision === dataset.revision.dataRevision,
      { tableId: grouped.tableId, revision: dataset.revision, querySnapshot: dataset.querySnapshot });
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await page.evaluate(() => {
        window.__vibetableE2EQueryViewGroups?.release();
        delete window.__vibetableE2EQueryViewGroups;
      });
    } catch (cleanupError) {
      if (!attachCleanupFailure(primaryError, cleanupError, "query.view notification capture cleanup failed")) {
        throw cleanupError;
      }
    }
  }
}

// Native clipboard writes are only allowed on an isolated test desktop whose
// clipboard is completely empty across every format: the ephemeral
// GitHub-hosted runner, or an explicitly opted-in dedicated machine via
// VIBETABLE_NATIVE_CLIPBOARD_TESTS=1 (the same switch the isolated C#
// clipboard tests use). Every other environment fails closed here, before any
// probe or bridge request, so a default local run never touches the real
// clipboard. The guard proves all-format emptiness before the first write,
// re-verifies this run's confirmed clipboard state before every later write
// (GetClipboardSequenceNumber), and main()'s finally clears only that
// confirmed state. A timed-out or failed Host write may have landed or still
// be in flight (the probe and the Host write are not a transaction), so
// unconfirmed writes are never settled by observing an empty clipboard:
// cleanup preserves everything and records an indeterminate failure.
// Foreign or externally changed content is likewise preserved and fails the
// run honestly.
let isolatedNativeClipboardGuard = null;

function ensureIsolatedNativeClipboardGuard(runtime) {
  if (!isolatedNativeClipboardGuard) {
    if (!runtime?.pythonExecutable) {
      throw new Error("The runner's locked Python is required for isolated native clipboard E2E.");
    }
    isolatedNativeClipboardGuard = createIsolatedNativeClipboardGuard({
      env: process.env,
      runProbe: createPythonClipboardProbe(runtime.pythonExecutable, {
        probePath: fileURLToPath(new URL("./native_clipboard_probe.py", import.meta.url)),
      }),
    });
  }
  return isolatedNativeClipboardGuard;
}

async function seedIsolatedNativeClipboard(page, text, runtime) {
  const guard = ensureIsolatedNativeClipboardGuard(runtime);
  await guard.seed(page, text, { bridgeRequest: rawBridgeRequest });
}

async function adoptIsolatedNativeClipboardText(page, expectedTexts, runtime) {
  const guard = ensureIsolatedNativeClipboardGuard(runtime);
  await guard.adopt(page, expectedTexts, { bridgeRequest: rawBridgeRequest });
}

async function beginIsolatedNativeClipboardWrite(runtime) {
  await ensureIsolatedNativeClipboardGuard(runtime).beginUnconfirmedNativeWrite();
}

async function releaseIsolatedNativeClipboardGuard() {
  if (!isolatedNativeClipboardGuard) return { status: "unused" };
  return isolatedNativeClipboardGuard.release();
}

async function rawBridgeRequest(
  page,
  type,
  payload,
  timeoutMs = 20_000,
  expectedResponseTypes = [type],
) {
  return page.evaluate(
    ({ type: requestType, payload: requestPayload, timeout, responseTypes }) =>
      new Promise((resolve, reject) => {
        const operationId = crypto.randomUUID();
        const requestId = `e2e-${operationId}`;
        const wirePort = window.__vibetableE2EWorkspaceWirePort;
        if (!wirePort) {
          reject(new Error(`workspace wire E2E port unavailable for ${requestType}`));
          return;
        }
        let scope;
        try {
          scope = wirePort.reserve(operationId);
        } catch (error) {
          reject(error);
          return;
        }
        const envelope = {
          type: requestType,
          requestId,
          payload: requestPayload,
          scope,
        };
        const timer = setTimeout(() => {
          window.chrome.webview.removeEventListener("message", handler);
          reject(new Error(`bridge timeout for ${requestType}`));
        }, timeout);
        const handler = (event) => {
          let message = event.data;
          if (typeof message === "string") {
            try { message = JSON.parse(message); } catch { return; }
          }
          if (!message || message.requestId !== requestId) return;
          if (!responseTypes.includes(message.type) && message.type !== "operation.failed") return;
          clearTimeout(timer);
          window.chrome.webview.removeEventListener("message", handler);
          resolve(message);
        };
        window.chrome.webview.addEventListener("message", handler);
        window.chrome.webview.postMessage(envelope);
      }),
    { type, payload, timeout: timeoutMs, responseTypes: expectedResponseTypes },
  );
}

async function rawWorkspaceV2Request(
  page,
  method,
  params,
) {
  return page.evaluate(
    requestWorkspaceV2InPage,
    { method, params },
  );
}

async function rawLifecycleWorkspaceV2Request(
  page,
  method,
  params,
  timeoutMs = 20_000,
) {
  return page.evaluate(
    requestLifecycleWorkspaceV2InPage,
    { method, params, timeoutMs },
  );
}

async function installBridgeDiagnostics(page) {
  await page.evaluate(installBridgeDiagnosticsInPage);
}

async function readBridgeDiagnostics(page) {
  return page.evaluate(readBridgeDiagnosticsInPage);
}

async function waitForBridgeDiagnosticsToSettle(
  page,
  { timeoutMs = 10_000, quietMs = 250 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let quietSince = null;
  let diagnostics = null;
  while (Date.now() < deadline) {
    diagnostics = await readBridgeDiagnostics(page);
    const failures = diagnostics?.failures ?? [];
    const pending = diagnostics?.pending ?? [];
    if (failures.length > 0) return diagnostics;
    if (pending.length === 0) {
      quietSince ??= Date.now();
      if (Date.now() - quietSince >= quietMs) return diagnostics;
    } else {
      quietSince = null;
    }
    await page.waitForTimeout(50);
  }
  return diagnostics ?? await readBridgeDiagnostics(page);
}

async function acknowledgeExpectedBridgeFailure(page, response) {
  const requestId = response?.requestId;
  if (typeof requestId !== "string") {
    throw new Error(`expected bridge failure has no requestId: ${JSON.stringify(response)}`);
  }
  const acknowledged = await page.evaluate((id) => {
    const diagnostics = window.__vibetableE2EBridgeDiagnostics;
    if (!diagnostics) return false;
    const index = diagnostics.failures.findIndex((failure) => failure.requestId === id);
    if (index < 0) return false;
    diagnostics.acknowledgedFailures ??= [];
    diagnostics.acknowledgedFailures.push(...diagnostics.failures.splice(index, 1));
    return true;
  }, requestId);
  if (!acknowledged) {
    throw new Error(`expected bridge failure was not recorded: ${requestId}`);
  }
}

async function acknowledgeExpectedBridgeFailureByCodeIfPresent(page, code) {
  const failure = await page.evaluate((expectedCode) => {
    const diagnostics = window.__vibetableE2EBridgeDiagnostics;
    return diagnostics?.failures.find((item) => item.code === expectedCode) ?? null;
  }, code);
  if (failure) await acknowledgeExpectedBridgeFailure(page, failure);
  return failure;
}

async function beginBridgeMessageCapture(page, responseTypes) {
  await page.evaluate((types) => {
    window.__vibetableE2EBridgeCapture = { types, message: null };
    window.chrome.webview.addEventListener("message", function handler(event) {
      let message = event.data;
      if (typeof message === "string") {
        try { message = JSON.parse(message); } catch { return; }
      }
      if (!message || !types.includes(message.type)) return;
      window.__vibetableE2EBridgeCapture.message = message;
      window.chrome.webview.removeEventListener("message", handler);
    });
  }, responseTypes);
}

async function beginWorkspaceV2MethodCapture(page, method) {
  await page.evaluate(installWorkspaceV2MethodTerminalCaptureInPage, method);
}

// 真实 UI 删除数据表流程的追加式观察通道：记录入站目录广播
// （database.collectionsChanged / database.opened）与出站
// tableAdmin.deleteRequested。与 __vibetableE2EBridgeCapture 的单消息捕获
// 互不冲突：只追加记录，不改写任何消息。install 幂等替换旧实例；
// 调用方必须在 finally 中 release，失败也不留全局 monkeypatch。
function installTableDeleteCatalogLogInPage(configuration) {
  const webview = window.chrome?.webview;
  const previous = window.__e2eTableDeleteCatalogLog;
  if (previous) {
    window.__e2eTableDeleteCatalogLog = null;
    webview?.removeEventListener("message", previous.handler);
    if (webview && webview.postMessage === previous.wrapper) {
      webview.postMessage = previous.original;
    }
  }
  const log = {
    inboundTypes: configuration.inboundTypes,
    outboundTypes: configuration.outboundTypes ?? [],
    inbound: [],
    outbound: [],
  };
  log.handler = (event) => {
    let message = event.data;
    if (typeof message === "string") {
      try { message = JSON.parse(message); } catch { return; }
    }
    if (message && log.inboundTypes.includes(message.type)) {
      log.inbound.push(message);
    }
  };
  log.wrapper = function (message) {
    let value = message;
    if (typeof value === "string") {
      try { value = JSON.parse(value); } catch { value = null; }
    }
    if (value && log.outboundTypes.includes(value.type)) {
      log.outbound.push(structuredClone(value));
    }
    return log.original.apply(this, arguments);
  };
  log.original = webview.postMessage;
  webview.addEventListener("message", log.handler);
  webview.postMessage = log.wrapper;
  window.__e2eTableDeleteCatalogLog = log;
}

function readTableDeleteCatalogLogInPage() {
  const log = window.__e2eTableDeleteCatalogLog;
  if (!log) return { inbound: [], outbound: [] };
  return { inbound: log.inbound, outbound: log.outbound };
}

function releaseTableDeleteCatalogLogInPage() {
  const log = window.__e2eTableDeleteCatalogLog;
  if (!log) return;
  window.__e2eTableDeleteCatalogLog = null;
  const webview = window.chrome?.webview;
  webview?.removeEventListener("message", log.handler);
  if (webview && webview.postMessage === log.wrapper) {
    webview.postMessage = log.original;
  }
}

async function beginWritableWorkspaceBootstrapCapture(
  page,
  minimumExclusiveEpoch,
  failureMethod = null,
) {
  await page.evaluate(({ minimumEpoch, expectedFailureMethod }) => {
    window.__vibetableE2EBridgeCapture = {
      types: ["workspace.v2.bootstrap"],
      message: null,
      error: null,
    };
    window.chrome.webview.addEventListener("message", function handler(event) {
      let message = event.data;
      if (typeof message === "string") {
        try { message = JSON.parse(message); } catch { return; }
      }
      if (expectedFailureMethod
        && message?.type === "workspace.v2.response"
        && message.payload?.method === expectedFailureMethod
        && message.payload?.ok === false) {
        window.__vibetableE2EBridgeCapture.error = {
          method: expectedFailureMethod,
          code: message.payload?.error?.code ?? "unknown",
          message: message.payload?.error?.message ?? "workspace operation failed",
        };
        window.chrome.webview.removeEventListener("message", handler);
        return;
      }
      const session = message?.payload?.session;
      if (
        message?.type !== "workspace.v2.bootstrap"
        || session?.state !== "openedWritable"
        || session?.writable !== true
        || !Number.isInteger(session?.sessionEpoch)
        || session.sessionEpoch <= minimumEpoch
      ) {
        return;
      }
      window.__vibetableE2EBridgeCapture.message = message;
      window.chrome.webview.removeEventListener("message", handler);
    });
  }, { minimumEpoch: minimumExclusiveEpoch, expectedFailureMethod: failureMethod });
}

async function beginRawBridgeRequest(
  page,
  type,
  payload,
) {
  return page.evaluate(
    beginRawBridgeRequestInPage,
    {
      requestType: type,
      requestPayload: payload,
    },
  );
}

async function postRawBridgeNotification(page, type, payload) {
  await page.evaluate(
    postRawBridgeNotificationInPage,
    {
      requestType: type,
      requestPayload: payload,
    },
  );
}

async function observeRawBridgeRequest(page, requestId, timeoutMs) {
  // Observation expiry must not cancel the in-page request listener. Recovery
  // ownership later settles the same requestId against its real terminal.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await page.evaluate(
      readRawBridgeRequestTerminalInPage,
      { requestId },
    );
    if (result) return result;
    await page.waitForTimeout(25);
  }
  return null;
}

async function releaseRawBridgeRequest(page, requestId) {
  await page.evaluate(releaseRawBridgeRequestInPage, { requestId });
}

function attachCleanupFailure(primaryError, cleanupError, message) {
  if (!(primaryError instanceof Error)) return false;
  primaryError.cause = primaryError.cause === undefined
    ? cleanupError
    : new AggregateError([primaryError.cause, cleanupError], message);
  return true;
}

async function waitForRawBridgeRequest(page, requestId, timeoutMs = 20_000) {
  let primaryError = null;
  try {
    const result = await observeRawBridgeRequest(page, requestId, timeoutMs);
    if (result) return result;
    throw new Error(`bridge response timeout for ${requestId}`);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await releaseRawBridgeRequest(page, requestId);
    } catch (cleanupError) {
      if (!attachCleanupFailure(
        primaryError,
        cleanupError,
        `bridge request cleanup also failed: ${requestId}`,
      )) {
        throw cleanupError;
      }
    }
  }
}

async function waitForQueryPage(page, payload, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let response = null;
  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    response = await rawBridgeRequest(page, "query.page", payload, Math.min(20_000, remainingMs));
    if (Date.now() >= deadline) break;
    if (response.type === "query.page" && predicate(response.payload)) return response;
    await page.waitForTimeout(Math.min(50, Math.max(0, deadline - Date.now())));
  }
  throw new Error(`query.page did not reach the expected state: ${JSON.stringify(response)}`);
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalJson(value[key])]),
    );
  }
  return value;
}

function canonicalJsonText(value) {
  return JSON.stringify(canonicalJson(value));
}

function canonicalJsonSet(values) {
  return values.map(canonicalJsonText).sort();
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (quoted) {
      if (character === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"') {
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n") {
      row.push(field.replace(/\r$/u, ""));
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += character;
    }
  }
  if (quoted) throw new Error("export CSV ended inside a quoted field");
  if (field.length > 0 || row.length > 0) {
    row.push(field.replace(/\r$/u, ""));
    rows.push(row);
  }
  return rows;
}

async function setProductLocale(page, locale) {
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-general").click();
  const language = page.getByTestId("language-select");
  await language.waitFor({ state: "visible" });
  await language.click();
  const label = locale === "en-US" ? "English" : "简体中文";
  await page.locator(".n-base-select-option:visible").filter({ hasText: label }).click();
  await page.locator("html").waitFor({ state: "attached" });
  await page.waitForFunction(
    (expected) => document.documentElement.lang === expected,
    locale,
  );
  await page.getByTestId("nav-tables").click();
}

async function listFilesRecursively(root) {
  const discovered = [];
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return discovered;
    throw error;
  }
  for (const entry of entries) {
    const candidate = path.join(root, entry.name);
    if (entry.isDirectory()) discovered.push(...await listFilesRecursively(candidate));
    else if (entry.isFile()) discovered.push(candidate);
  }
  return discovered;
}

async function waitForPreviewArtifact(runtime, expectedHash, expectedSize, timeoutMs = 30_000) {
  const previewRoot = path.join(runtime.dataRoot, "shell", "attachment-preview");
  const deadline = Date.now() + timeoutMs;
  let observed = [];
  while (Date.now() < deadline) {
    observed = [];
    for (const candidate of await listFilesRecursively(previewRoot)) {
      if (/^\.vibetable-attachment-.*\.part$/u.test(path.basename(candidate))) continue;
      const bytes = await fs.readFile(candidate);
      const evidence = {
        path: path.relative(runtime.evidenceDir, candidate),
        size: bytes.length,
        sha256: sha256(bytes),
      };
      observed.push(evidence);
      if (evidence.sha256 === expectedHash && evidence.size === expectedSize) {
        return { ...evidence, absolutePath: candidate, bytes };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`attachment preview artifact was not materialized: ${JSON.stringify(observed)}`);
}

async function waitForPublishedPreviewArtifact(runtime, expectedHash, expectedSize, page) {
  const previewResult = await waitForCapturedBridgeMessage(page, 30_000);
  const previewArtifact = await waitForPreviewArtifact(runtime, expectedHash, expectedSize);
  return { previewArtifact, previewResult };
}

async function requestStorageProof(runtime, tableId, timeoutMs = 30_000, legacyLayoutProof = false) {
  const requestPath = path.join(runtime.evidenceDir, "storage-proof-request.json");
  const resultPath = path.join(runtime.evidenceDir, "storage-proof-result.json");
  const requestId = crypto.randomUUID();
  await fs.writeFile(
    requestPath,
    `${JSON.stringify({
      requestId,
      tableId,
      legacyLayoutProof,
      requestedAt: new Date().toISOString(),
    }, null, 2)}\n`,
    "utf8",
  );
  const deadline = Date.now() + timeoutMs;
  let result = null;
  while (Date.now() < deadline) {
    try {
      result = JSON.parse(await fs.readFile(resultPath, "utf8"));
      if (result.requestId !== requestId) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      if (result.status === "completed") return result;
      if (result.status === "failed") {
        throw new Error(`storage proof failed: ${JSON.stringify(result)}`);
      }
    } catch (error) {
      if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`storage proof timed out: ${JSON.stringify(result)}`);
}

async function waitForAttachmentList(page, params, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastResponse;
  while (Date.now() < deadline) {
    lastResponse = await rawBridgeRequest(page, "file.list", params);
    if (
      lastResponse.type === "file.list"
      && Array.isArray(lastResponse.payload?.attachments)
      && predicate(lastResponse.payload.attachments)
    ) {
      return lastResponse;
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`attachment list did not reach the expected state: ${JSON.stringify(lastResponse)}`);
}

function invalidFormulaDefinition() {
  return {
    contractVersion: "2.0",
    tableId: "tbl_e2e_invalid_formula",
    physicalName: "e2e_invalid_formula",
    displayName: "E2E Invalid Formula",
    kind: "base",
    schemaRevision: "schema_0000",
    archivePolicy: { mode: "none", fieldId: null, archivedValue: null },
    fields: [{
      fieldId: "fld_total",
      physicalName: "total",
      displayName: "total",
      kind: "formula",
      dataType: "formula",
      storageType: "number",
      nullable: true,
      defaultValue: null,
      constraints: [],
      editor: { kind: "formula", config: {} },
      readOnly: true,
      formula: {
        language: "cel-v1",
        source: "",
        resultType: "float",
        version: 1,
        status: "ready",
      },
      relation: null,
      lookup: null,
      attachmentPolicy: null,
    }],
    indexes: [],
  };
}

async function scenario03(page, recorder) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const tableId = await createEmptyTable(page, "E2E Typed Field Error");
  await fillNInput(page, "field-display-name", "");
  recorder.check(
    "unified drawer blocks an unnamed field before planning",
    await page.getByTestId("field-plan-button").isDisabled(),
  );
  await closeFieldSettingsDrawer(page);

  const described = await rawBridgeRequest(page, "field.settings.describe", { tableId });
  const capability = described.payload.capabilities.find(
    (item) => item.logicalType === "file" && item.userCreatable,
  );
  const recommended = cloneJson(capability.recommended);
  const invalidDraft = {
    displayName: "Broken files",
    help: "",
    logicalType: "file",
    value: recommended.value,
    constraints: recommended.constraints,
    storage: recommended.storage,
    display: recommended.display,
    file: { ...recommended.file, maxFiles: 0 },
  };
  const v2Response = await rawBridgeRequest(page, "field.change.plan", {
    action: "create",
    tableId,
    fieldId: described.payload.fieldId,
    expectedSchemaRevision: described.payload.schemaRevision,
    expectedDataRevision: described.payload.dataRevision,
    draft: invalidDraft,
    actor: { id: "product-e2e", kind: "user" },
    conversionRule: "",
    confirmation: "",
    backupReceipt: "",
  }, 20_000);
  recorder.check(
    "server rejects invalid v2 field intent with a typed stable diagnostic",
    v2Response.type === "field.change.plan"
      && v2Response.payload?.error?.code === "field.contract.invalid"
      && v2Response.payload?.error?.path === "file",
    { response: v2Response },
  );
  const legacy = await rawBridgeRequest(
    page,
    "schema.validate",
    { definition: invalidFormulaDefinition(), expectedRevision: 0 },
    20_000,
    ["operation.failed"],
  );
  recorder.check(
    "retired generic schema validation route is absent from the renderer boundary",
    legacy.type === "operation.failed",
    { legacy },
  );
  await acknowledgeExpectedBridgeFailure(page, legacy);

  const defaultsTable = await createSimpleTable(
    page,
    "E2E Defaults Future Inserts",
    "Marker",
  );
  const oldInsert = await applyProductMutation(page, defaultsTable.tableId, [{
    kind: "insert",
    recordId: null,
    values: { [defaultsTable.field.physicalName]: "old" },
  }], "e2e-default-old");
  const futureDefault = await createV2Field(
    page,
    defaultsTable.tableId,
    "Future default",
    "text",
    (draft) => {
      draft.value.default = {
        enabled: true,
        value: "future-only",
        source: "user",
        defaultsVersion: 1,
      };
      return draft;
    },
  );
  const newInsert = await applyProductMutation(page, defaultsTable.tableId, [{
    kind: "insert",
    recordId: null,
    values: { [defaultsTable.field.physicalName]: "new" },
  }], "e2e-default-new");
  const defaultRows = await rawBridgeRequest(page, "query.page", {
    tableId: defaultsTable.tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const oldRow = defaultRows.payload?.rows?.find(
    (row) => row[defaultsTable.field.physicalName] === "old",
  );
  const newRow = defaultRows.payload?.rows?.find(
    (row) => row[defaultsTable.field.physicalName] === "new",
  );
  recorder.check(
    "enabled defaults affect only future inserts and never backfill existing rows",
    oldInsert.payload?.status === "applied"
      && newInsert.payload?.status === "applied"
      && oldRow?.[futureDefault.physicalName] == null
      && newRow?.[futureDefault.physicalName] === "future-only",
    { oldRow, newRow, futureDefault },
  );

  const constrainedTableId = await createEmptyTable(page, "E2E Required Unique");
  const constrained = await createV2Field(
    page,
    constrainedTableId,
    "External key",
    "text",
    (draft) => {
      draft.value.required = true;
      draft.constraints.unique.enabled = true;
      return draft;
    },
  );
  await closeFieldSettingsDrawer(page);
  const uniqueInsert = await applyProductMutation(page, constrainedTableId, [{
    kind: "insert",
    recordId: null,
    values: { [constrained.physicalName]: "only-once" },
  }], "e2e-unique-first");
  const duplicateInsert = await applyProductMutation(page, constrainedTableId, [{
    kind: "insert",
    recordId: null,
    values: { [constrained.physicalName]: "only-once" },
  }], "e2e-unique-duplicate", true);
  const missingRequired = await applyProductMutation(page, constrainedTableId, [{
    kind: "insert",
    recordId: null,
    values: {},
  }], "e2e-required-missing", true);
  const constrainedRows = await rawBridgeRequest(page, "query.page", {
    tableId: constrainedTableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  recorder.check(
    "required and unique constraints reject missing and duplicate writes atomically",
    uniqueInsert.payload?.status === "applied"
      && duplicateInsert.payload?.error?.code === "mutation.validation.failed"
      && missingRequired.payload?.error?.code === "mutation.field.invalid_value"
      && constrainedRows.payload?.rows?.length === 1,
    { uniqueInsert, duplicateInsert, missingRequired, constrainedRows },
  );

  const presenceTable = await createSimpleTable(page, "E2E Presence Matrix", "Marker");
  const presenceFields = {};
  for (const [name, type] of [
    ["Empty text", "text"],
    ["False boolean", "bool"],
    ["Zero number", "number"],
    ["Origin", "geoPoint"],
    ["Null JSON", "json"],
    ["Empty tags", "multiSelect"],
  ]) {
    presenceFields[type] = await createV2Field(
      page,
      presenceTable.tableId,
      name,
      type,
    );
  }
  const matrixInsert = await applyProductMutation(page, presenceTable.tableId, [{
    kind: "insert",
    recordId: null,
    values: {
      [presenceTable.field.physicalName]: "explicit",
      [presenceFields.text.physicalName]: "",
      [presenceFields.bool.physicalName]: false,
      [presenceFields.number.physicalName]: 0,
      [presenceFields.geoPoint.physicalName]: { lat: 0, lon: 0 },
      [presenceFields.json.physicalName]: null,
      [presenceFields.multiSelect.physicalName]: [],
    },
  }], "e2e-presence-matrix");
  const matrixRows = await rawBridgeRequest(page, "query.page", {
    tableId: presenceTable.tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const matrix = matrixRows.payload?.rows?.find(
    (row) => row[presenceTable.field.physicalName] === "explicit",
  );
  recorder.check(
    "mutation and query preserve explicit blank, false, zero, origin, JSON null, and empty collection",
    matrixInsert.payload?.status === "applied"
      && Object.hasOwn(matrix ?? {}, presenceFields.text.physicalName)
      && matrix[presenceFields.text.physicalName] === ""
      && matrix[presenceFields.bool.physicalName] === false
      && matrix[presenceFields.number.physicalName] === 0
      && matrix[presenceFields.geoPoint.physicalName]?.lat === 0
      && matrix[presenceFields.geoPoint.physicalName]?.lon === 0
      && Object.hasOwn(matrix, presenceFields.json.physicalName)
      && matrix[presenceFields.json.physicalName] === null
      && Array.isArray(matrix[presenceFields.multiSelect.physicalName])
      && matrix[presenceFields.multiSelect.physicalName].length === 0,
    { matrixInsert, matrix },
  );
  return;
}

function controlOwnJsonReconcileInPage({ operation, tableId, field }) {
  const key = "__vibetableE2EOwnJsonReconcile";
  if (operation !== "start") return window[key]?.[operation]() ?? null;
  const webview = window.chrome.webview;
  const originalPostMessage = webview.postMessage;
  const state = { heldRequestId: null, forwards: 0, released: null, error: null };
  let held = null;
  let deadline = null;
  let rowKey = null;
  let revision = null;
  let schemaRevision = null;
  let reconciled = false;
  let refreshes = 0;
  let datasetReady = false;
  let schemaReady = false;
  const parse = (value) => {
    if (typeof value !== "string") return value;
    try { return JSON.parse(value); } catch { return null; }
  };
  const forward = (reason) => {
    if (!held) return;
    const pending = held;
    held = null;
    clearTimeout(deadline);
    state.released = reason;
    state.forwards += 1;
    return originalPostMessage.apply(pending.receiver, pending.args);
  };
  function postMessage(...args) {
    const message = parse(args[0]);
    if (rowKey === null && message?.type === "table.updateCellRequested"
      && message.payload?.table === tableId && message.payload?.column === field) {
      rowKey = message.payload.rowKey;
    }
    if (rowKey !== null && message?.type === "events.reconcile"
      && message.payload?.tableId === tableId) {
      if (held) {
        state.error ??= "controlled reconcile received a competing request";
      } else if (state.heldRequestId === null) {
        state.heldRequestId = message.requestId;
        held = { receiver: this, args };
        deadline = setTimeout(() => {
          state.error ??= "controlled reconcile hold exceeded 8 seconds";
          forward("deadline");
        }, 8_000);
        return;
      } else {
        state.error ??= "controlled reconcile received a competing request";
      }
    }
    if (rowKey !== null && message?.type === "table.selected" && message.payload?.table === tableId) {
      refreshes += 1;
      if (state.released !== "after-selection" || refreshes !== 1) {
        state.error ??= "controlled reconcile observed an unexpected table refresh";
      }
    }
    return originalPostMessage.apply(this, args);
  }
  const receive = (event) => {
    const message = parse(event.data);
    const payload = message?.payload;
    if (message?.type === "table.editCommitted" && payload?.rowKey === rowKey
      && payload.column === field && payload.storedValue?.nested?.value === 7) {
      revision = payload.revision;
    }
    if (message?.type === "events.reconcile" && message.requestId === state.heldRequestId) {
      reconciled = payload?.action === "refresh-data";
      if (!reconciled) state.error ??= "controlled reconcile did not return refresh-data";
    }
    if (state.released === "after-selection" && refreshes === 1 && payload?.table === tableId) {
      if (message?.type === "table.datasetReady" && payload.revision?.dataRevision >= revision?.dataRevision
        && payload.rows?.some((row) => row.rowKey === rowKey && row[field]?.nested?.value === 7)) {
        datasetReady = true;
        schemaRevision = payload.revision.schemaRevision;
      }
      if (message?.type === "table.editSchemaLoaded" && payload.schemaRevision === schemaRevision) {
        schemaReady = true;
      }
    }
  };
  const ready = (afterRefresh) => {
    if (state.error) throw new Error(state.error);
    const cell = document.querySelector(
      `.grid-wrapper[aria-busy="false"] .tabulator-cell[tabulator-field="${field}"]`,
    );
    return Boolean(cell && revision && (afterRefresh
      ? reconciled && refreshes === 1 && datasetReady && schemaReady
      : held));
  };
  webview.postMessage = postMessage;
  webview.addEventListener("message", receive);
  window[key] = {
    "selection-ready": () => ready(false),
    "refresh-ready": () => ready(true),
    release: () => {
      if (!held || state.error) throw new Error(state.error ?? "controlled reconcile was not held");
      forward("after-selection");
    },
    stop: () => {
      try { forward("cleanup"); } finally {
        clearTimeout(deadline);
        webview.removeEventListener("message", receive);
        if (webview.postMessage === postMessage) webview.postMessage = originalPostMessage;
        else state.error ??= "controlled reconcile postMessage owner changed";
        delete window[key];
      }
      return { ...state, reconciled, refreshes, datasetReady, schemaReady };
    },
  };
}

async function scenario04(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const jsonTable = await createSingleFieldTable(
    page,
    "E2E JSON Round Trip",
    "Payload",
    "json",
  );
  const tableId = jsonTable.tableId;
  const jsonField = jsonTable.field.physicalName;
  await selectTable(page, "E2E JSON Round Trip");
  await insertRowFromToolbar(page);
  let jsonCell = page.locator('.grid-wrapper[aria-busy="false"] .grid-host > .tabulator-mount.tabulator')
    .locator(`.tabulator-row .tabulator-cell[tabulator-field="${jsonField}"][aria-haspopup="dialog"]`)
    .first();
  await jsonCell.waitFor({ timeout: 30_000 });

  const keyboardContract = await jsonCell.evaluate((element) => ({
    focusableByKeyboard: element.tabIndex === 0,
    tabIndex: element.tabIndex,
    ariaLabel: element.getAttribute("aria-label"),
    shortcuts: element.getAttribute("aria-keyshortcuts"),
    hasPopup: element.getAttribute("aria-haspopup"),
  }));
  await jsonCell.press("Enter");
  await page.getByTestId("json-editor-modal").waitFor();
  recorder.check(
    "structured JSON cell is keyboard-focusable and Enter opens its trapped modal",
    keyboardContract.focusableByKeyboard
      && keyboardContract.hasPopup === "dialog"
      && keyboardContract.shortcuts === "Enter Space Shift+F10"
      && typeof keyboardContract.ariaLabel === "string"
      && keyboardContract.ariaLabel.length > 0,
    { keyboardContract },
  );
  const focusLease = await page.evaluate(captureDialogFocusLeaseInPage, {
    operation: "capture",
    target: "json",
  });
  await page.keyboard.press("Escape");
  await page.getByTestId("json-editor-modal").waitFor({ state: "hidden" });
  let focusRestorationObserved = false;
  let focusRestoration = null;
  let focusRestorationWaitError = null;
  try {
    const restoredFocus = await page.waitForFunction(
      hasDialogFocusLeaseRestoredFocusInPage,
      {
        operation: "has-restored-focus",
        capture: focusLease,
        field: jsonField,
        occurrence: 0,
      },
      { timeout: 10_000 },
    );
    try {
      focusRestoration = await restoredFocus.jsonValue();
    } finally {
      await restoredFocus.dispose();
    }
    focusRestorationObserved = focusRestoration?.restored === true;
  } catch (error) {
    focusRestorationWaitError = error instanceof Error
      ? { name: error.name, message: error.message }
      : { name: "UnknownError", message: String(error) };
  }
  const focusLeaseEvidence = await page.evaluate(
    readDialogFocusLeaseEvidenceInPage,
    { operation: "read-evidence", capture: focusLease },
  );
  if (focusRestoration === null) {
    focusRestoration = await page.evaluate(() => ({
      documentHasFocus: document.hasFocus(),
      restored: false,
      activeTag: document.activeElement?.tagName ?? null,
      activeClass: document.activeElement instanceof HTMLElement
        ? document.activeElement.className
        : null,
      activeField: document.activeElement instanceof HTMLElement
        ? document.activeElement.getAttribute("tabulator-field")
        : null,
      activeRole: document.activeElement instanceof HTMLElement
        ? document.activeElement.getAttribute("role")
        : null,
      activeTestId: document.activeElement instanceof HTMLElement
        ? document.activeElement.getAttribute("data-testid")
        : null,
    }));
  }
  await jsonCell.waitFor({ timeout: 10_000 });
  recorder.check(
    "Escape closes the structured modal and restores focus when the renderer owns OS focus",
    focusRestorationObserved
      && focusRestoration.documentHasFocus
      && focusLeaseEvidence.terminal?.state === "restored"
      && focusRestoration.restored,
    { focusLeaseEvidence, focusRestoration, focusRestorationWaitError },
  );
  await jsonCell.press("Shift+F10");
  const keyboardContextMenu = page.locator(".n-dropdown-menu:visible").last();
  await keyboardContextMenu.waitFor();
  recorder.check(
    "Shift+F10 opens the structured cell context menu without pointer input",
    await keyboardContextMenu.isVisible(),
  );
  await page.keyboard.press("Escape");

  await jsonCell.click();
  await jsonCell.press("Enter");
  await page.getByTestId("json-editor-modal").waitFor();
  const expectedEditorValue = {
    nested: { value: 7 },
    items: [1, 2, 3],
    enabled: true,
  };
  await page.getByTestId("json-editor-input").fill(JSON.stringify(expectedEditorValue));
  await page.evaluate(controlOwnJsonReconcileInPage, { operation: "start", tableId, field: jsonField });
  try {
    await page.getByTestId("json-editor-save").click();
    await page.getByTestId("json-editor-modal").waitFor({ state: "hidden", timeout: 30_000 });
    const editorQuery = await waitForQueryPage(page, {
      tableId,
      query: { filters: [], sorts: [], offset: 0, limit: 100 },
    }, (payload) => payload?.rows?.[0]?.[jsonField]?.nested?.value === 7);
    const editorValue = editorQuery.payload?.rows?.[0]?.[jsonField];
    recorder.check("structured JSON editor committed a typed object through the UI",
      editorQuery.type === "query.page"
        && canonicalJsonText(editorValue) === canonicalJsonText(expectedEditorValue),
    {
      editorValue,
      expectedEditorValue,
      normalizedEditorValue: canonicalJsonText(editorValue),
    });

    await seedIsolatedNativeClipboard(page,
      '{"nested":{"value":8},"items":[4,5],"enabled":false}', runtime);
    await page.waitForFunction(
      controlOwnJsonReconcileInPage,
      { operation: "selection-ready" },
      { timeout: 30_000 },
    );
    jsonCell = page.locator(`.tabulator-cell[tabulator-field="${jsonField}"]`).first();
    await jsonCell.click();
    const selectedBeforeRefresh = await jsonCell.evaluate((cell) => ({
      range: cell.getAttribute("data-range"),
      selected: cell.getAttribute("aria-selected"),
    }));
    recorder.check("JSON Payload range selection is active before its reconcile refresh",
      selectedBeforeRefresh.range === "0" && selectedBeforeRefresh.selected === "true",
      { selectedBeforeRefresh },
    );
    await page.evaluate(controlOwnJsonReconcileInPage, { operation: "release" });
    await page.waitForFunction(
      controlOwnJsonReconcileInPage,
      { operation: "refresh-ready" },
      { timeout: 30_000 },
    );
    const rangeSelection = await jsonCell.evaluate((cell) => ({
      range: cell.getAttribute("data-range"),
      selected: cell.getAttribute("aria-selected"),
    }));
    recorder.check("JSON Payload range selection survives its own reconcile refresh",
      rangeSelection.range === "0" && rangeSelection.selected === "true",
      { rangeSelection },
    );
    await page.keyboard.press("Control+V");
    await page.getByTestId("paste-panel").waitFor({ timeout: 30_000 });
  } finally {
    const controlledReconcile = await page.evaluate(
      controlOwnJsonReconcileInPage,
      { operation: "stop" },
    );
    recorder.check("JSON reconcile control forwarded exactly one original request and restored the bridge",
      controlledReconcile?.error === null
        && controlledReconcile.forwards === 1
        && controlledReconcile.released === "after-selection"
        && controlledReconcile.reconciled
        && controlledReconcile.refreshes === 1
        && controlledReconcile.datasetReady
        && controlledReconcile.schemaReady,
      { controlledReconcile },
    );
  }
  const ack = page.getByTestId("paste-ack");
  if (await ack.isVisible().catch(() => false)) await ack.click();
  await page.getByTestId("paste-confirm").click();
  await page.locator('[data-testid="paste-panel"][data-phase="applied"]').waitFor({
    timeout: 30_000,
  });
  const pasteSummary = page.getByTestId("paste-summary").filter({ hasText: /1/ });
  await pasteSummary.waitFor({ timeout: 30_000 });
  const pasteSummaryText = await pasteSummary.innerText();
  recorder.check("committed overwrite advertises one keyboard undo",
    /Ctrl\+Z/u.test(await page.getByTestId("paste-undo-hint").innerText()));
  await page.getByTestId("paste-close").click();
  await page.getByTestId("paste-panel").waitFor({ state: "hidden", timeout: 30_000 });
  recorder.check("JSON paste completed through preview and confirmation",
    /1/u.test(pasteSummaryText), { pasteSummaryText });

  // A query alone can pass while the visible grid is stale. Wait for the
  // committed typed value in both surfaces before the next keyboard action.
  const jsonCellAt = (value) => page.locator(
    `.grid-wrapper[aria-busy="false"] .tabulator-cell[tabulator-field="${jsonField}"]`,
  ).filter({ has: page.locator(`.vt-json-value[title*='"value":${value}']`) });
  const readJsonValue = async (value) => {
    const result = await waitForQueryPage(page, {
      tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
    }, payload => payload?.rows?.[0]?.[jsonField]?.nested?.value === value);
    await jsonCellAt(value).waitFor({ timeout: 30_000 });
    return result.payload;
  };
  const pasted = await readJsonValue(8);
  await page.keyboard.press("Control+z");
  const undone = await readJsonValue(7);
  recorder.check("one keyboard undo restored the typed pre-paste object in the same record",
    undone.rows.length === 1 && undone.rows[0].id === pasted.rows[0].id
      && canonicalJsonText(undone.rows[0][jsonField]) === canonicalJsonText(expectedEditorValue)
      && undone.snapshot.dataRevision === pasted.snapshot.dataRevision + 1,
    { restored: undone.rows[0][jsonField], before: pasted.snapshot.dataRevision, after: undone.snapshot.dataRevision });

  // Keep the existing import, filtering and export assertions on their original
  // data set using a fresh preview from the same isolated native clipboard.
  await jsonCellAt(7).click();
  await page.keyboard.press("Control+v");
  await page.getByTestId("paste-changes").waitFor({ timeout: 30_000 });
  if (await ack.isVisible()) await ack.click();
  await page.getByTestId("paste-confirm").click();
  await page.locator('[data-testid="paste-panel"][data-phase="applied"]').waitFor({ timeout: 30_000 });
  await page.getByTestId("paste-cancel").click();
  await page.getByTestId("paste-panel").waitFor({ state: "hidden", timeout: 30_000 });
  const repasted = await readJsonValue(8);
  recorder.check("pasting again created one new commit after undo",
    repasted.snapshot.dataRevision === undone.snapshot.dataRevision + 1
      && canonicalJsonText(repasted.rows[0][jsonField]) === canonicalJsonText(pasted.rows[0][jsonField]));

  const expectedImportedValue = {
    nested: { value: 9, label: "import" },
    items: [1, { code: "A" }],
    enabled: true,
  };
  const importedJson = JSON.stringify(expectedImportedValue).replaceAll('"', '""');
  await fs.writeFile(
    path.join(runtime.controlsDir, "import-source.csv"),
    `${jsonField}\n"${importedJson}"\n`,
    "utf8",
  );
  await page.getByTestId("table-import-data").click();
  const importConfirmation = await confirmImportPreview(page);
  const importOutcome = await waitForImportSuccess(page, 1);
  recorder.check("JSON import completed with one explicitly reported committed row",
    importOutcome === "Imported 1 row(s)." || importOutcome === "已导入 1 行。",
    { importConfirmation, importOutcome });
  await waitForVisibleRowCount(page, 2, 60_000);

  const headerFilter = page.locator(`.tabulator-col[tabulator-field="${jsonField}"] .vt-header-menu-trigger`);
  await headerFilter.click();
  const quickFilter = page.getByTestId("json-text-filter");
  await quickFilter.fill("8");
  await quickFilter.press("Enter");
  await waitForVisibleRowCount(page, 1);
  recorder.check("JSON filter narrowed two rows to the unique matching object",
    await page.locator(".tabulator-row:visible").count() === 1);
  await headerFilter.click();
  await quickFilter.fill("");
  await quickFilter.press("Enter");
  await waitForVisibleRowCount(page, 2);
  recorder.check("clearing the JSON filter restored both rows",
    await page.locator(".tabulator-row:visible").count() === 2);

  const expectedPastedValue = {
    nested: { value: 8 },
    items: [4, 5],
    enabled: false,
  };
  const expectedFinalValues = canonicalJsonSet([
    expectedPastedValue,
    expectedImportedValue,
  ]);
  const authoritative = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const authoritativeValues = (authoritative.payload?.rows ?? []).map((row) => row[jsonField]);
  recorder.check(
    "editor, paste, and native-picker import produced the exact normalized JSON values",
    authoritative.type === "query.page"
      && JSON.stringify(canonicalJsonSet(authoritativeValues))
        === JSON.stringify(expectedFinalValues),
    {
      expectedFinalValues,
      authoritativeValues,
      normalizedAuthoritativeValues: canonicalJsonSet(authoritativeValues),
    },
  );

  await setProductLocale(page, "en-US");
  jsonCell = page.locator(`.tabulator-cell[tabulator-field="${jsonField}"]`).first();
  const localizedFilter = page.locator(`.tabulator-col[tabulator-field="${jsonField}"]`);
  await localizedFilter.getByRole("button", { name: "Filter the Payload column" }).waitFor();
  const englishLabel = await jsonCell.getAttribute("aria-label");
  await setProductLocale(page, "zh-CN");
  await localizedFilter.getByRole("button", { name: "筛选“Payload”列" }).waitFor();
  const chineseLabel = await jsonCell.getAttribute("aria-label");
  recorder.check(
    "an open table rebuilds filter and structured-cell labels immediately in both languages",
    englishLabel?.startsWith("Edit the structured value") && chineseLabel?.startsWith("编辑“"),
    { englishLabel, chineseLabel },
  );

  await chooseTableAction(page, "export-csv");
  await page.getByTestId("export-lookup-panel").waitFor({ state: "visible", timeout: 60_000 });
  await page.getByTestId("export-lookup-confirm").click();
  const exportTarget = path.join(runtime.controlsDir, "export-result.csv");
  const deadline = Date.now() + 60_000;
  let exported = "";
  while (Date.now() < deadline) {
    try {
      exported = await fs.readFile(exportTarget, "utf8");
      if (exported.includes("nested")) break;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const exportedRows = parseCsv(exported);
  const payloadIndex = exportedRows[0]?.indexOf(jsonField) ?? -1;
  const exportedValues = payloadIndex < 0
    ? []
    : exportedRows.slice(1)
      .filter((row) => row.some((field) => field.length > 0))
      .map((row) => JSON.parse(row[payloadIndex]));
  recorder.check(
    "native-picker export deep-matches authoritative normalized JSON",
    JSON.stringify(canonicalJsonSet(exportedValues))
      === JSON.stringify(expectedFinalValues),
    {
      expectedFinalValues,
      exportedValues,
      normalizedExportedValues: canonicalJsonSet(exportedValues),
      exported,
    },
  );

  const queried = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const values = (queried.payload?.rows ?? []).map((row) => row[jsonField]);
  recorder.check("authoritative query returned JSON values as objects, not strings",
    values.length === 2
      && values.every((value) =>
        value && typeof value === "object" && Array.isArray(value.items))
      && JSON.stringify(canonicalJsonSet(values)) === JSON.stringify(expectedFinalValues),
  { values, expectedFinalValues });
}

async function commonFormulaUiJourney(page, recorder, runtime) {
  const tableName = "E2E 常用公式";
  const tableId = await createEmptyTable(page, tableName);
  const price = await createV2Field(page, tableId, "单价", "number");
  const quantity = await createV2Field(page, tableId, "数量", "number");
  const material = await createV2Field(page, tableId, "物料😀", "text");
  await closeFieldSettingsDrawer(page);
  await applyProductMutation(page, tableId, [{
    kind: "insert", recordId: "formulaorder001",
    values: { [price.physicalName]: 12.5, [quantity.physicalName]: 2, [material.physicalName]: " abC-01 " },
  }], "common-formula-ui-seed");
  await selectTable(page, tableName);
  await chooseTableAction(page, "refresh");
  await waitForVisibleRowCount(page, 1);
  const cases = [
    { name: "金额", source: "{单价} * {数量}", before: 25, after: 50 },
    { name: "分类", source: 'IF({数量} >= 2.0, "批量", "零售")', before: "批量", after: "批量" },
    { name: "编码", source: "UPPER(LEFT(TRIM({物料😀}), 3))", before: "ABC", after: "ABC" },
    { name: "错误提示", source: 'IFERROR(string(1.0 / ({数量} - 2.0)), "计算错误")', before: "计算错误", after: "0.5" },
    { name: "到期日期", source: 'DATEADD(DATE(2024, 1, 31), 1, "month")', before: "2024-02-29T00:00:00Z", after: "2024-02-29T00:00:00Z" },
    { name: "距到期天数", source: 'DATEDIFF(DATE(2024, 2, 1), {到期日期}, "day")', before: 28, after: 28 },
    { name: "到期状态", source: 'IF({距到期天数} > 0, "未到期", "已到期")', before: "未到期", after: "未到期" },
    { name: "日期文本", source: 'TEXT({到期日期}, "YYYY/MM/DD")', before: "2024/02/29", after: "2024/02/29" },
    { name: "今天", source: 'TODAY("UTC")', preview: /\d{4}-\d{2}-\d{2}T00:00:00Z/u,
      matches: value => typeof value === "string" && [Date.now(), Date.now() - 120_000]
        .some(instant => value === `${new Date(instant).toISOString().slice(0, 10)}T00:00:00Z`) },
    { name: "当前分钟", source: "NOW()", preview: /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z/u,
      matches: value => typeof value === "string" && /:00Z$/u.test(value)
        && Date.parse(value) <= Date.now() && Date.now() - Date.parse(value) < 120_000 },
  ];
  async function saveFormulaCase(item) {
    await page.getByTestId("toolbar-field-manager").click();
    await page.getByTestId("field-manager-create").click();
    await page.getByTestId("field-display-name").locator("input").fill(item.name);
    const typeSelect = page.getByTestId("field-logical-type");
    await typeSelect.locator(".n-base-selection").click();
    await typeSelect.locator("input").fill("公式");
    await page.locator(".n-base-select-option:visible").getByText("公式", { exact: true }).click();
    await page.getByTestId("formula-editor-entry").click();
    recorder.check("function catalog keeps a readable grid layout",
      await page.getByTestId("formula-function-list").evaluate(element =>
        getComputedStyle(element).display === "grid"
        && element.firstElementChild.getBoundingClientRect().width >= 200));
    await fillNInput(page, "formula-source", item.source);
    await page.getByTestId("formula-field-editor").getByRole("alert")
      .filter({ hasText: "公式有效" }).waitFor({ timeout: 30_000 });
    await page.getByTestId("formula-preview-value").filter({ hasText: item.preview ?? String(item.before) })
      .waitFor({ timeout: 30_000 });
    await page.getByTestId("formula-preview-value").scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(runtime.evidenceDir, `05-formula-${item.name}.png`), fullPage: true });
    await page.getByTestId("formula-editor-commit").click();
    await page.getByTestId("field-plan-button").click();
    const planCard = page.getByTestId("field-change-plan");
    await planCard.waitFor({ state: "visible", timeout: 30_000 });
    for (const checkbox of await planCard.getByRole("checkbox").all()) {
      if (!await checkbox.isChecked()) await checkbox.check();
    }
    await beginBridgeMessageCapture(page, ["field.change.apply", "operation.failed"]);
    await page.getByTestId("field-apply-button").click();
    const applied = await waitForCapturedBridgeMessage(page, 60_000);
    if (applied.type !== "field.change.apply" || applied.payload?.error) {
      throw new Error(`formula UI apply failed: ${JSON.stringify(applied)}`);
    }
    if (applied.payload?.migrationJobId) {
      const migration = await waitForFieldMigration(page, applied.payload.migrationJobId);
      if (migration.payload?.phase !== "completed") throw new Error(JSON.stringify(migration));
    }
    await settleFieldSettingsAfterApply(page, applied);
    const described = await rawBridgeRequest(page, "field.settings.describe", {
      tableId, fieldId: applied.payload.fieldId,
    });
    item.fieldId = described.payload.definition.identity.fieldId;
    item.physicalName = described.payload.definition.identity.physicalName;
    await waitForQueryPage(page, { tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } },
      result => item.matches ? item.matches(result?.rows?.[0]?.[item.physicalName])
        : result?.rows?.[0]?.[item.physicalName] === item.before);
    recorder.check(`${item.name} is saved through the real formula editor`,
      described.payload.definition.logicalType === "formula", { source: described.payload.definition.formula.source });
  }
  // Keep the successful CSV snapshot free of clock-driven backfills; pending
  // computed cells must still fail closed when export crosses a minute boundary.
  const deterministicCases = cases.filter(item => !item.matches);
  for (const item of deterministicCases) await saveFormulaCase(item);
  await chooseTableAction(page, "refresh");
  const cell = page.locator(
    `.grid-wrapper[aria-busy="false"] .tabulator-cell[tabulator-field="${quantity.physicalName}"].tabulator-editable`,
  ).first();
  // Refresh and clock reconciliation can render consecutive grid snapshots.
  await waitForStableGridState(page, {
    expectedRows: 1, matchingCell: cell, expectedMatchingCells: 1,
  });
  const editor = await beginCellEdit(cell);
  await editor.fill("4");
  await editor.press("Enter");
  const expected = await waitForQueryPage(page,
    { tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } },
    result => deterministicCases.every(item => result?.rows?.[0]?.[item.physicalName] === item.after));
  recorder.check("editing quantity recomputes all common formula columns", !!expected.payload?.rows?.length);
  const deadlineField = cases.find(item => item.name === "到期日期");
  const textField = cases.find(item => item.name === "日期文本");
  const filtered = await rawBridgeRequest(page, "query.page", {
    tableId, query: { filters: [{ field: textField.physicalName, operator: "eq", value: "2024/02/29" }],
      sorts: [{ field: deadlineField.physicalName, direction: "asc" }], offset: 0, limit: 100 },
  });
  recorder.check("date-chain sorting and filtering share the grid clock snapshot",
    filtered.payload.rows.length === 1 && typeof filtered.payload.snapshot.clockPeriod === "string"
      && filtered.payload.rows[0][deadlineField.physicalName] === "2024-02-29T00:00:00Z");
  await chooseTableAction(page, "refresh");
  await page.screenshot({ path: path.join(runtime.evidenceDir, "05-formula-date-grid.png"), fullPage: true });
  await chooseTableAction(page, "export-csv");
  await page.getByTestId("export-lookup-panel").waitFor({ state: "visible", timeout: 60_000 });
  await page.getByTestId("export-lookup-confirm").click();
  const exportTarget = path.join(runtime.controlsDir, "export-result.csv");
  let exported = "";
  const exportDeadline = Date.now() + 60_000;
  while (Date.now() < exportDeadline) {
    try { exported = await fs.readFile(exportTarget, "utf8"); if (exported.includes("2024/02/29")) break; }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const csv = parseCsv(exported);
  recorder.check("date-chain CSV matches preview and authoritative grid values", deterministicCases.every(item => {
    const index = csv[0]?.indexOf(item.physicalName) ?? -1;
    return index >= 0 && csv[1]?.[index] === String(item.after);
  }), { exported });
  for (const item of cases.filter(item => item.matches)) await saveFormulaCase(item);
  return { tableId, tableName, cases };
}

async function scenario05(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.context().setOffline(true);
  recorder.check("common formula UI is exercised offline", await page.evaluate(() => !navigator.onLine));
  await page.getByTestId("nav-tables").click();
  const commonFormulas = await commonFormulaUiJourney(page, recorder, runtime);
  const conversionTable = await createSingleFieldTable(
    page,
    "E2E Empty Conversion",
    "Amount",
    "integer",
  );
  const described = await rawBridgeRequest(page, "field.settings.describe", {
    tableId: conversionTable.tableId,
    fieldId: conversionTable.field.fieldId,
  });
  const textCapability = described.payload.capabilities.find(
    (item) => item.logicalType === "text" && item.userCreatable,
  );
  const recommended = cloneJson(textCapability.recommended);
  const textDraft = {
    displayName: "Amount as text",
    help: "",
    logicalType: "text",
    value: recommended.value,
    constraints: recommended.constraints,
    storage: recommended.storage,
    display: recommended.display,
  };
  const intent = {
    action: "convert",
    tableId: conversionTable.tableId,
    fieldId: conversionTable.field.fieldId,
    expectedSchemaRevision: described.payload.schemaRevision,
    expectedDataRevision: described.payload.dataRevision,
    draft: textDraft,
    actor: { id: "product-e2e", kind: "user" },
    conversionRule: "block",
    confirmation: "",
    backupReceipt: "",
  };
  const planned = await rawBridgeRequest(page, "field.change.plan", intent);
  const applied = await rawBridgeRequest(page, "field.change.apply", {
    planId: planned.payload.planId,
    planHash: planned.payload.planHash,
    operationId: `op_e2e_convert_${Date.now()}`,
    actor: { id: "product-e2e", kind: "user" },
    confirmations: [...(planned.payload.confirmations ?? [])],
  });
  const after = await rawBridgeRequest(page, "field.settings.describe", {
    tableId: conversionTable.tableId,
    fieldId: conversionTable.field.fieldId,
  });
  recorder.check(
    "empty-table type conversion completes directly while preserving public identity",
    applied.type === "field.change.apply"
      && !applied.payload?.migrationJobId
      && after.payload?.definition?.logicalType === "text"
      && after.payload?.definition?.identity?.fieldId === conversionTable.field.fieldId
      && after.payload?.definition?.identity?.physicalName === conversionTable.field.physicalName,
    { planned, applied, after },
  );

  const rollbackTable = await createSimpleTable(
    page,
    "E2E Migration Rollback",
    "Raw number",
  );
  const validSeed = await applyProductMutation(page, rollbackTable.tableId, [{
    kind: "insert",
    recordId: null,
    values: { [rollbackTable.field.physicalName]: "42" },
  }], "e2e-migration-valid-seed");
  const rollbackDescribe = await rawBridgeRequest(page, "field.settings.describe", {
    tableId: rollbackTable.tableId,
    fieldId: rollbackTable.field.fieldId,
  });
  const numberCapability = rollbackDescribe.payload.capabilities.find(
    (item) => item.logicalType === "number" && item.userCreatable,
  );
  const numberRecommended = cloneJson(numberCapability.recommended);
  const rollbackPlan = await rawBridgeRequest(page, "field.change.plan", {
    action: "convert",
    tableId: rollbackTable.tableId,
    fieldId: rollbackTable.field.fieldId,
    expectedSchemaRevision: rollbackDescribe.payload.schemaRevision,
    expectedDataRevision: rollbackDescribe.payload.dataRevision,
    draft: {
      displayName: "Parsed number",
      help: "",
      logicalType: "number",
      value: numberRecommended.value,
      constraints: numberRecommended.constraints,
      storage: numberRecommended.storage,
      display: numberRecommended.display,
    },
    actor: { id: "product-e2e", kind: "user" },
    conversionRule: "block",
    confirmation: "",
    backupReceipt: "",
  });
  await fs.writeFile(
    path.join(runtime.controlsDir, "migration-fault.phase"),
    "copying\n",
    "utf8",
  );
  const faultedApply = await rawBridgeRequest(page, "field.change.apply", {
    planId: rollbackPlan.payload.planId,
    planHash: rollbackPlan.payload.planHash,
    operationId: `op_e2e_rollback_${Date.now()}`,
    actor: { id: "product-e2e", kind: "user" },
    confirmations: [...(rollbackPlan.payload.confirmations ?? [])],
  });
  const rollbackStatus = await waitForFieldMigration(
    page,
    faultedApply.payload.migrationJobId,
  );
  const rollbackAfter = await rawBridgeRequest(page, "field.settings.describe", {
    tableId: rollbackTable.tableId,
    fieldId: rollbackTable.field.fieldId,
  });
  const rollbackRows = await rawBridgeRequest(page, "query.page", {
    tableId: rollbackTable.tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  recorder.check(
    "a fault during a real non-empty migration rolls back schema and data authority",
    validSeed.payload?.status === "applied"
      && rollbackPlan.payload?.createsMigration === true
      && rollbackPlan.payload?.canApply === true
      && faultedApply.payload?.migrationJobId
      && rollbackStatus.payload?.phase === "rolled_back"
      && rollbackAfter.payload?.definition?.logicalType === "text"
      && rollbackAfter.payload?.definition?.identity?.fieldId === rollbackTable.field.fieldId
      && rollbackRows.payload?.rows?.[0]?.[rollbackTable.field.physicalName] === "42",
    { rollbackPlan, faultedApply, rollbackStatus, rollbackAfter, rollbackRows },
  );

  const cancellationPlan = await rawBridgeRequest(page, "field.change.plan", {
    ...rollbackPlan.payload.intent,
    expectedSchemaRevision: rollbackAfter.payload.schemaRevision,
    expectedDataRevision: rollbackAfter.payload.dataRevision,
  });
  const holdFile = path.join(runtime.controlsDir, "migration-fault.phase");
  await fs.writeFile(holdFile, "hold:copying\n", "utf8");
  let cancellationApply;
  try {
    cancellationApply = await rawBridgeRequest(page, "field.change.apply", {
      planId: cancellationPlan.payload.planId,
      planHash: cancellationPlan.payload.planHash,
      operationId: `op_e2e_cancel_${Date.now()}`,
      actor: { id: "product-e2e", kind: "user" },
      confirmations: [...(cancellationPlan.payload.confirmations ?? [])],
    });
    const jobId = cancellationApply.payload.migrationJobId;
    let running;
    const deadline = performance.now() + 15_000;
    do {
      running = await rawBridgeRequest(page, "field.change.status", { jobId });
      if (running.payload?.phase === "copying") break;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (performance.now() < deadline);
    recorder.check("the real packaged migration pauses in a cancellable phase",
      running?.payload?.phase === "copying" && running.payload.canCancel === true,
      { cancellationApply, running });
    const cancelled = await rawBridgeRequest(page, "field.change.cancel", { jobId });
    recorder.check("Host routes a running migration cancellation to the Go authority",
      cancelled.type === "field.change.cancel" && cancelled.payload?.jobId === jobId
        && cancelled.payload.canCancel === false, { cancelled });
  } finally {
    await fs.rm(holdFile, { force: true });
  }
  const cancelledStatus = await waitForFieldMigration(page, cancellationApply.payload.migrationJobId);
  recorder.check("the packaged migration persists cancellation before switching authority",
    cancelledStatus.payload?.phase === "cancelled", { cancelledStatus });

  const originalSession = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  await openWorkspaceCenterFromSwitcher(page);
  const closed = await replicaUiMethod(page, recorder, "workspace.close", () =>
    page.getByTestId("workspace-center").getByRole("button", {
      name: /关闭当前工作区|Close current workspace/,
    }).click());
  recorder.check("schema lifecycle closes the actual workspace", closed.result?.state === "closed", { closed });
  await beginWritableWorkspaceBootstrapCapture(page, originalSession.sessionEpoch, "workspace.open");
  await page.getByTestId("workspace-center").getByRole("button", { name: /E2E Product Workspace/ }).click();
  const reopened = await waitForCapturedBridgeMessage(page, 60_000);
  const persistedStatus = await rawBridgeRequest(page, "field.change.status", {
    jobId: cancellationApply.payload.migrationJobId,
  });
  const persistedDefinition = await rawBridgeRequest(page, "field.settings.describe", {
    tableId: rollbackTable.tableId, fieldId: rollbackTable.field.fieldId,
  });
  const persistedRows = await rawBridgeRequest(page, "query.page", {
    tableId: rollbackTable.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  recorder.check("workspace reopen retains the cancelled job, schema and original data in a new epoch",
    reopened.payload.session.workspaceId === originalSession.workspaceId
      && reopened.payload.session.sessionEpoch > originalSession.sessionEpoch
      && persistedStatus.payload?.phase === "cancelled"
      && persistedDefinition.payload?.definition?.logicalType === "text"
      && persistedDefinition.payload?.definition?.identity?.fieldId === rollbackTable.field.fieldId
      && persistedRows.payload?.rows?.[0]?.[rollbackTable.field.physicalName] === "42",
    { originalSession, reopened, persistedStatus, persistedDefinition, persistedRows });
  await selectTable(page, commonFormulas.tableName);
  const formulaRows = await waitForQueryPage(page, {
    tableId: commonFormulas.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  }, result => commonFormulas.cases.every(item => item.matches ? item.matches(result?.rows?.[0]?.[item.physicalName])
      : result?.rows?.[0]?.[item.physicalName] === item.after));
  recorder.check("common formulas survive actual workspace close and reopen", formulaRows.payload.rows.length === 1);
  const formulaHeader = page.locator(`.tabulator-col[tabulator-field="${commonFormulas.cases[0].physicalName}"]`);
  await formulaHeader.locator(".tabulator-col-title").click({ button: "right" });
  await page.locator(".n-dropdown-option-body:visible").getByText("字段设置", { exact: true }).click();
  await page.getByTestId("formula-editor-entry").click();
  await page.getByTestId("formula-field-editor").getByRole("alert")
    .filter({ hasText: "公式有效" }).waitFor({ timeout: 30_000 });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "05-formula-reopened.png"), fullPage: true });
  await page.getByTestId("formula-editor-cancel").click();
  await closeFieldSettingsDrawer(page);
  return;
}

async function scenario06(page, recorder) {
  await runRelationScenario(page, recorder, false);
}

async function scenario27(page, recorder) {
  await runRelationScenario(page, recorder, true);
}

async function readRelationPairAuthority(page, tableId, fieldId) {
  const source = await rawBridgeRequest(page, "field.settings.describe", { tableId, fieldId });
  const definition = source.payload?.definition;
  if (!definition?.relation?.pairId || !definition.relation.reciprocalFieldId) {
    throw new Error(`paired relation definition unavailable: ${JSON.stringify(source)}`);
  }
  const reciprocal = await rawBridgeRequest(page, "field.settings.describe", {
    tableId: definition.relation.targetTableId,
    fieldId: definition.relation.reciprocalFieldId,
  });
  const endpoints = [];
  for (const described of [source, reciprocal]) {
    if (!described.payload?.definition) throw new Error("relation endpoint is missing");
    const rows = await rawBridgeRequest(page, "query.page", {
      tableId: described.payload.tableId,
      query: { filters: [], sorts: [], offset: 0, limit: 100 },
    });
    if (!Array.isArray(rows.payload?.rows) || rows.payload.totalRows > 100) {
      throw new Error(`relation authority fixture is incomplete: ${JSON.stringify(rows)}`);
    }
    endpoints.push({
      tableId: described.payload.tableId,
      definition: described.payload.definition,
      schemaRevision: described.payload.schemaRevision,
      dataRevision: described.payload.dataRevision,
      rows: [...rows.payload.rows].sort((left, right) => String(left.id).localeCompare(String(right.id))),
    });
  }
  return endpoints;
}

function relationPairIdentitiesAndLinks(endpoints) {
  return endpoints.map(({ tableId, definition, rows }) => ({
    tableId,
    identity: definition.identity,
    pairId: definition.relation.pairId,
    reciprocalFieldId: definition.relation.reciprocalFieldId,
    targetTableId: definition.relation.targetTableId,
    rows: rows.map((row) => {
      const value = row[definition.identity.physicalName];
      const links = value == null || value === "" ? [] : Array.isArray(value) ? value : [value];
      return { id: row.id, links: [...links].sort() };
    }),
  }));
}

async function rejectPublicRelationCascade(page, recorder, tableId, fieldId) {
  const before = await readRelationPairAuthority(page, tableId, fieldId);
  const rejected = await rawBridgeRequest(page, "field.change.plan", {
    action: "update", tableId, fieldId,
    expectedSchemaRevision: before[0].schemaRevision,
    expectedDataRevision: before[0].dataRevision,
    draft: null,
    relationPairPatch: { deletePolicy: "cascade" },
    actor: { id: "product-e2e", kind: "user" },
    conversionRule: "", confirmation: "", backupReceipt: "",
  });
  recorder.check("public cascade is explicitly rejected without changing either relation endpoint",
    rejected.payload?.error?.code === "field.contract.invalid"
      && rejected.payload?.canApply !== true
      && canonicalJsonText(before) === canonicalJsonText(
        await readRelationPairAuthority(page, tableId, fieldId),
      ), { rejected });
  if (rejected.type === "operation.failed") await acknowledgeExpectedBridgeFailure(page, rejected);
}

async function openRelationPairEditor(page, physicalName, reciprocalName) {
  const header = page.locator(`.tabulator-col[tabulator-field="${physicalName}"]`);
  try {
    await header.waitFor({ state: "visible", timeout: 30_000 });
  } catch (error) {
    // Bounded DOM probe so a header timeout reports which columns actually
    // rendered instead of only the absent locator.
    const probe = await page.evaluate((field) => ({
      expectedField: field,
      headerFields: [...document.querySelectorAll(".tabulator-col[tabulator-field]")]
        .map((el) => el.getAttribute("tabulator-field")),
      headerCount: document.querySelectorAll(".tabulator-col").length,
      cellFields: [...new Set([...document.querySelectorAll(".tabulator-cell[tabulator-field]")]
        .map((el) => el.getAttribute("tabulator-field")))],
      activeTables: [...document.querySelectorAll('[data-testid="sidebar-table-name"]')]
        .filter((el) => el.getAttribute("aria-selected") === "true"
          || el.classList.contains("active"))
        .map((el) => el.textContent),
      bannerText: [...document.querySelectorAll(".n-alert, .n-result, [role='alert'], .n-drawer")]
        .map((el) => el.textContent?.slice(0, 120))
        .filter(Boolean),
      inboundRevisions: (window.__vibetableE2EBridgeDiagnostics?.inboundRevisions ?? [])
        .slice(-15),
    }), physicalName);
    throw new Error(`relation column header not visible: ${JSON.stringify(probe)}`);
  }
  await header.locator(".tabulator-col-title").click({ button: "right" });
  await page.locator(".n-dropdown-option-body:visible").getByText("字段设置", { exact: true }).click();
  await page.getByTestId("relation-reciprocal-name").waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForFunction((name) => (
    document.querySelector('[data-testid="relation-reciprocal-name"] input')?.value === name
  ), reciprocalName, { timeout: 30_000 });
}

async function planRelationPairThroughUi(page) {
  await beginBridgeMessageCapture(page, ["field.change.plan", "operation.failed"]);
  await page.getByTestId("field-plan-button").click();
  await page.waitForFunction(() => !!window.__vibetableE2EBridgeCapture?.message,
    undefined, { timeout: 30_000 });
  const response = await page.evaluate(() => window.__vibetableE2EBridgeCapture.message);
  if (response.type !== "field.change.plan" || response.payload?.error) {
    throw new Error(`relation UI planning failed: ${JSON.stringify(response)}`);
  }
  await page.getByTestId("field-change-plan").waitFor({ state: "visible", timeout: 30_000 });
  return response.payload;
}

async function applyRelationPairThroughUi(page) {
  const planCard = page.getByTestId("field-change-plan");
  for (const checkbox of await planCard.getByRole("checkbox").all()) {
    if (!await checkbox.isChecked()) await checkbox.check();
  }
  await beginBridgeMessageCapture(page, ["field.change.apply", "operation.failed"]);
  await page.getByTestId("field-apply-button").click();
  await page.waitForFunction(() => !!window.__vibetableE2EBridgeCapture?.message,
    undefined, { timeout: 30_000 });
  const response = await page.evaluate(() => window.__vibetableE2EBridgeCapture.message);
  if (response.type !== "field.change.apply" || response.payload?.error || response.payload?.migrationJobId) {
    throw new Error(`relation UI apply did not complete atomically: ${JSON.stringify(response)}`);
  }
  await planCard.waitFor({ state: "hidden", timeout: 30_000 });
  return response;
}

async function editRelationPairScenario(page, recorder, authors, articleTableId, title, relation) {
  const targetDisplay = await createV2Field(page, authors.tableId, "Author code", "text");
  const sourceDisplay = await createV2Field(page, articleTableId, "Article code", "text");
  const targetId = "pairtarget00001";
  const sourceId = "pairsource00001";
  const target = await applyProductMutation(page, authors.tableId, [{
    kind: "insert", recordId: targetId,
    values: { [authors.field.physicalName]: "原作者", [targetDisplay.physicalName]: "A-01" },
  }], "pair-edit-target");
  const source = await applyProductMutation(page, articleTableId, [{
    kind: "insert", recordId: sourceId,
    values: { [title.physicalName]: "原文章", [sourceDisplay.physicalName]: "P-01", [relation.physicalName]: targetId },
  }], "pair-edit-source");
  if (target.payload?.status !== "applied" || source.payload?.status !== "applied") {
    throw new Error(`relation pair fixture did not commit: ${JSON.stringify({ target, source })}`);
  }
  const before = await readRelationPairAuthority(page, articleTableId, relation.fieldId);
  const identitiesAndLinks = relationPairIdentitiesAndLinks(before);
  recorder.check("relation pair fixture has reciprocal links before editing",
    canonicalJsonText(identitiesAndLinks.map(endpoint => endpoint.rows)) === canonicalJsonText([
      [{ id: sourceId, links: [targetId] }], [{ id: targetId, links: [sourceId] }],
    ]), { identitiesAndLinks });
  await selectTable(page, "E2E Articles V2");
  await waitForVisibleRowCount(page, 1);
  await openRelationPairEditor(page, relation.physicalName, before[1].definition.displayName);
  await fillNInput(page, "field-display-name", "文章作者");
  await fillNInput(page, "relation-reciprocal-name", "作者文章");
  await selectVisibleNOption(page, "relation-source-cardinality", "多条");
  await selectVisibleNOption(page, "relation-reciprocal-cardinality", "单条");
  await selectVisibleNOption(page, "relation-target-display-field", "Author code");
  await selectVisibleNOption(page, "relation-source-display-field", "Article code");
  await selectVisibleNOption(page, "relation-delete-policy", "阻止删除");
  const planned = await planRelationPairThroughUi(page);
  const related = planned.relatedChanges?.[0];
  recorder.check("frozen pair plan contains both endpoint settings and preserves their identities",
    planned.canApply === true && planned.createsMigration === false
      && planned.relatedChanges?.length === 1 && related.tableId === authors.tableId
      && planned.after?.displayName === "文章作者" && related.after?.displayName === "作者文章"
      && planned.after?.relation?.cardinality === "many" && related.after?.relation?.cardinality === "one"
      && planned.after?.relation?.displayFieldId === targetDisplay.fieldId
      && related.after?.relation?.displayFieldId === sourceDisplay.fieldId
      && planned.after?.relation?.deletePolicy === "restrict" && related.after?.relation?.deletePolicy === "restrict"
      && canonicalJsonText(planned.after.identity) === canonicalJsonText(before[0].definition.identity)
      && canonicalJsonText(related.after.identity) === canonicalJsonText(before[1].definition.identity), { planned });
  const sourceSummary = page.getByTestId("field-plan-source-change");
  const reciprocalSummary = page.getByTestId("field-plan-reciprocal-change");
  await sourceSummary.waitFor({ state: "visible" });
  await reciprocalSummary.waitFor({ state: "visible" });
  const sourceSummaryText = await sourceSummary.innerText();
  const reciprocalSummaryText = await reciprocalSummary.innerText();
  recorder.check("frozen plan visibly presents both relation endpoints before apply",
    sourceSummaryText.includes("文章作者 · 多条")
      && sourceSummaryText.includes("显示字段：Author code")
      && sourceSummaryText.includes("共享删除策略：阻止删除")
      && reciprocalSummaryText.includes("作者文章 · 单条")
      && reciprocalSummaryText.includes("显示字段：Article code")
      && reciprocalSummaryText.includes("共享删除策略：阻止删除"),
    { sourceSummaryText, reciprocalSummaryText });
  recorder.check("planning preserves both authoritative definitions and links",
    canonicalJsonText(before) === canonicalJsonText(
      await readRelationPairAuthority(page, articleTableId, relation.fieldId),
    ));
  const pairApplied = await applyRelationPairThroughUi(page);
  const committed = await readRelationPairAuthority(page, articleTableId, relation.fieldId);
  recorder.check("UI apply atomically saves both planned definitions without replacing pair or links",
    canonicalJsonText(committed.map(endpoint => endpoint.definition))
      === canonicalJsonText([planned.after, related.after])
      && canonicalJsonText(relationPairIdentitiesAndLinks(committed)) === canonicalJsonText(identitiesAndLinks),
    { committed });
  await settleFieldSettingsAfterApply(page, pairApplied);
  await page.waitForFunction(({ field, label }) => (
    document.querySelector(`.tabulator-cell[tabulator-field="${field}"] .vt-relation-token`)
      ?.textContent === label
  ), { field: relation.physicalName, label: "A-01" });
  recorder.check("pair source Grid consumes the newly selected target display field",
    await page.locator(`.tabulator-cell[tabulator-field="${relation.physicalName}"] .vt-relation-token`)
      .innerText() === "A-01");
  await selectTable(page, "E2E Authors V2");
  const reciprocalPhysicalName = committed[1].definition.identity.physicalName;
  await page.waitForFunction(({ field, label }) => (
    document.querySelector(`.tabulator-cell[tabulator-field="${field}"] .vt-relation-token`)
      ?.textContent === label
  ), { field: reciprocalPhysicalName, label: "P-01" });
  recorder.check("pair reciprocal Grid consumes the newly selected source display field",
    await page.locator(`.tabulator-cell[tabulator-field="${reciprocalPhysicalName}"] .vt-relation-token`)
      .innerText() === "P-01");
  await selectTable(page, "E2E Articles V2");
  await waitForVisibleRowCount(page, 1);
  await openRelationPairEditor(page, relation.physicalName, "作者文章");
  recorder.check("reopened relation editor reads the committed names and cardinalities",
    await page.getByTestId("field-display-name").locator("input").inputValue() === "文章作者"
      && (await page.getByTestId("relation-source-cardinality").innerText()).includes("多条")
      && (await page.getByTestId("relation-reciprocal-cardinality").innerText()).includes("单条")
      && (await page.getByTestId("relation-target-display-field").innerText()).includes("Author code")
      && (await page.getByTestId("relation-source-display-field").innerText()).includes("Article code")
      && (await page.getByTestId("relation-delete-policy").innerText()).includes("阻止删除"));
  await selectVisibleNOption(page, "relation-delete-policy", "置空");
  const setNull = await planRelationPairThroughUi(page);
  recorder.check("public setNull plans the same shared policy on both endpoints",
    setNull.canApply === true && setNull.after?.relation?.deletePolicy === "setNull"
      && setNull.relatedChanges?.[0]?.after?.relation?.deletePolicy === "setNull");
  const policyApplied = await applyRelationPairThroughUi(page);
  const clearedPolicy = await readRelationPairAuthority(page, articleTableId, relation.fieldId);
  recorder.check("setNull apply preserves pair and links while saving both endpoint policies",
    clearedPolicy.every(endpoint => endpoint.definition.relation.deletePolicy === "setNull")
      && canonicalJsonText(relationPairIdentitiesAndLinks(clearedPolicy)) === canonicalJsonText(identitiesAndLinks));
  await settleFieldSettingsAfterApply(page, policyApplied);

  const secondTargetId = "pairtarget00002";
  const second = await applyProductMutation(page, authors.tableId, [{
    kind: "insert", recordId: secondTargetId,
    values: { [authors.field.physicalName]: "第二作者", [targetDisplay.physicalName]: "A-02" },
  }], "pair-edit-second-target");
  const multiple = await applyProductMutation(page, articleTableId, [{
    kind: "update", recordId: sourceId, values: { [relation.physicalName]: [targetId, secondTargetId] },
  }], "pair-edit-multiple-links");
  if (second.payload?.status !== "applied" || multiple.payload?.status !== "applied") {
    throw new Error(`multi-link fixture failed: ${JSON.stringify({ second, multiple })}`);
  }
  const conflictBefore = await readRelationPairAuthority(page, articleTableId, relation.fieldId);
  await openRelationPairEditor(page, relation.physicalName, "作者文章");
  await selectVisibleNOption(page, "relation-source-cardinality", "单条");
  const blocked = await planRelationPairThroughUi(page);
  const conflictMessage = blocked.errors
    ?.find(error => error.code === "relation.cardinality.conflict")?.message;
  recorder.check("many-to-one conflict is visible and cannot discard existing links",
    blocked.canApply === false && Boolean(conflictMessage)
      // 抽屉未收录该 code 的友好提示，回退展示后端原始 message。
      && (await page.getByTestId("field-change-plan").innerText()).includes(conflictMessage)
      && await page.getByTestId("field-apply-button").isDisabled()
      && canonicalJsonText(conflictBefore) === canonicalJsonText(
        await readRelationPairAuthority(page, articleTableId, relation.fieldId),
      ), { blocked });
  await closeFieldSettingsDrawer(page);
  await rejectPublicRelationCascade(page, recorder, articleTableId, relation.fieldId);
}

async function runRelationScenario(page, recorder, searchTargets) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const authors = await createSimpleTable(page, "E2E Authors V2", "Name");
  const articleTableId = await createEmptyTable(page, "E2E Articles V2");
  await closeFieldSettingsDrawer(page);
  const title = await createV2Field(page, articleTableId, "Title", "text");
  const relation = await createV2Field(
    page,
    articleTableId,
    "Author",
    "relation",
    (draft) => {
      draft.relation.targetTableId = authors.tableId;
      draft.relation.displayFieldId = authors.field.fieldId;
      return draft;
    },
  );
  if (!searchTargets) {
    await editRelationPairScenario(page, recorder, authors, articleTableId, title, relation);
    return;
  }
  await rejectPublicRelationCascade(page, recorder, articleTableId, relation.fieldId);
  const unicodeLabel = "中文 Cafe\u0301 👩🏽‍💻";
  const labels = Array.from({ length: 51 }, (_, index) => (
    index === 0 ? unicodeLabel : `Search author ${String(index).padStart(2, "0")}`
  ));
  const targets = await applyProductMutation(page, authors.tableId, labels.map((label) => ({
    kind: "insert", recordId: null, values: { [authors.field.physicalName]: label },
  })), "relation-search-targets");
  const source = await applyProductMutation(page, articleTableId, [{
    kind: "insert", recordId: null, values: { [title.physicalName]: "Search candidates" },
  }], "relation-search-source");
  if (targets.payload?.status !== "applied" || source.payload?.status !== "applied") {
    throw new Error(`relation search fixture did not commit: ${JSON.stringify({ targets, source })}`);
  }
  await selectTable(page, "E2E Articles V2");
  await waitForVisibleRowCount(page, 1);
  await page.locator(
    `.grid-wrapper[aria-busy="false"] .tabulator-cell.vt-relation-cell--editable[tabulator-field="${relation.physicalName}"]`,
  ).first().dblclick();
  const panel = page.locator(".relation-editor:visible");
  await panel.waitFor();
  const candidates = panel.locator(".relation-editor__candidate-label");
  const loadMore = panel.getByTestId("relation-load-more");
  await loadMore.waitFor();
  recorder.check("relation search opens the default 50 of 51 candidates",
    await candidates.count() === 50 && /50 \/ 51/u.test(await loadMore.innerText()));
  await loadMore.click();
  await page.waitForFunction(() => (
    document.querySelectorAll(".relation-editor .relation-editor__candidate-label").length === 51
  ));
  await loadMore.waitFor({ state: "hidden" });
  const allLabels = await candidates.allTextContents();
  recorder.check("relation search next page preserves all targets without duplicates",
    new Set(allLabels).size === 51
      && JSON.stringify([...allLabels].sort()) === JSON.stringify([...labels].sort()),
    { allLabels });
  const search = panel.getByRole("textbox", { name: /^(搜索目标记录|Search target records)$/u });
  await search.fill("中文 Cafe\u0301");
  await page.waitForFunction((expected) => {
    const rows = document.querySelectorAll(".relation-editor .relation-editor__candidate-label");
    return rows.length === 1 && rows[0].textContent === expected;
  }, unicodeLabel);
  recorder.check("relation search preserves the matching Unicode label",
    await candidates.first().innerText() === unicodeLabel);
  await search.fill("no-relation-target-unique-absent");
  await panel.getByText(/^(没有匹配记录|No matching records)$/u).waitFor();
  recorder.check("relation search empty result does not expose an error or another page",
    await candidates.count() === 0 && !await loadMore.isVisible()
      && await panel.locator(".relation-editor__error").count() === 0);
  await search.fill("");
  await loadMore.waitFor();
  recorder.check("clearing relation search restores the default first page",
    await candidates.count() === 50 && /50 \/ 51/u.test(await loadMore.innerText()));
  await panel.getByRole("button", { name: /^(取消|Cancel)$/u }).click();
  await panel.waitFor({ state: "hidden" });
  return;
}

async function relationContractDisplayJourney(page, recorder, runtime) {
  await page.getByTestId("nav-tables").click();
  const contracts = await createSimpleTable(page, "合同显示案例", "合同编号");
  const name = await createV2Field(page, contracts.tableId, "合同名称", "text");
  const lines = await createSimpleTable(page, "合同明细案例", "明细");
  await createV2Field(page, lines.tableId, "封面", "file");
  const byName = await createV2Field(page, lines.tableId, "关联名称", "relation", draft => {
    draft.relation = { ...draft.relation, targetTableId: contracts.tableId, displayFieldId: name.fieldId, cardinality: "many" };
    return draft;
  });
  const byCode = await createV2Field(page, lines.tableId, "关联编号", "relation", draft => {
    draft.relation = { ...draft.relation, targetTableId: contracts.tableId, displayFieldId: contracts.field.fieldId };
    return draft;
  });
  const firstId = "contractcase001", secondId = "contractcase002", sourceId = "contractline001";
  const seeded = await applyProductMutation(page, contracts.tableId, [
    { kind: "insert", recordId: firstId, values: { [contracts.field.physicalName]: "CT-001", [name.physicalName]: "城轨一期" } },
    { kind: "insert", recordId: secondId, values: { [contracts.field.physicalName]: "CT-002", [name.physicalName]: "城轨一期" } },
  ], "contract-case-targets");
  const source = await applyProductMutation(page, lines.tableId, [{
    kind: "insert", recordId: sourceId,
    values: { [lines.field.physicalName]: "合成合同明细", [byCode.physicalName]: firstId },
  }], "contract-case-source");
  if (seeded.payload?.status !== "applied" || source.payload?.status !== "applied") throw new Error("contract display fixture did not commit");
  const read = async tableId => {
    const result = await rawBridgeRequest(page, "query.page", { tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } });
    if (!result.payload?.snapshot || !Array.isArray(result.payload.rows)) throw new Error(`contract read failed: ${JSON.stringify(result)}`);
    return result.payload;
  };
  await selectTable(page, "合同明细案例");
  await waitForVisibleRowCount(page, 1);
  const cell = page.locator(`.grid-wrapper[aria-busy="false"] .tabulator-cell[tabulator-field="${byName.physicalName}"]`).first();
  const panel = page.locator(".relation-editor:visible");
  await cell.dblclick();
  await panel.waitFor();
  const search = panel.getByRole("textbox", { name: /^(搜索目标记录|Search target records)$/u });
  const candidates = panel.locator(".relation-editor__candidate");
  for (const query of ["CT-001", "城轨一期"]) {
    await search.fill(query);
    await page.waitForFunction(({ query }) => {
      const rows = [...document.querySelectorAll(".relation-editor .relation-editor__candidate")];
      return rows.length === (query === "CT-001" ? 1 : 2) && rows.every(row => row.textContent.includes("城轨一期"));
    }, { query });
    recorder.check(`contract search ${query} keeps identity with configured name and auxiliary code`,
      await candidates.filter({ hasText: "CT-001" }).count() === 1);
  }
  await candidates.filter({ hasText: "CT-001" }).click();
  await candidates.filter({ hasText: "CT-002" }).click();
  const sameNameTokens = panel.locator(".relation-editor__token");
  recorder.check("same-name contract candidates select two distinct IDs disambiguated by their codes",
    await sameNameTokens.count() === 2
      && await sameNameTokens.filter({ hasText: "CT-001" }).getAttribute("title") === `${contracts.tableId} · ${firstId}`
      && await sameNameTokens.filter({ hasText: "CT-002" }).getAttribute("title") === `${contracts.tableId} · ${secondId}`);
  await panel.getByRole("button", { name: /^(应用 2 项|Apply 2 items)$/u }).click();
  await panel.waitFor({ state: "hidden" });
  const waitLabels = async expected => page.waitForFunction(({ field, codeField, expected }) =>
    document.querySelector(`.tabulator-cell[tabulator-field="${field}"] .vt-relation-token`)?.textContent === expected
      && document.querySelector(`.tabulator-cell[tabulator-field="${codeField}"] .vt-relation-token`)?.textContent === "CT-001",
  { field: byName.physicalName, codeField: byCode.physicalName, expected });
  await waitLabels("城轨一期");
  const committed = await read(lines.tableId);
  recorder.check("committing same-name contracts keeps both original IDs and the independent code relation",
    JSON.stringify(committed.rows[0][byName.physicalName]) === JSON.stringify([firstId, secondId])
      && committed.rows[0][byCode.physicalName] === firstId);
  await page.screenshot({ path: path.join(runtime.evidenceDir, "28-contract-grid.png"), fullPage: true });
  await cell.dblclick();
  await panel.waitFor();
  await search.fill("CT-002");
  await candidates.filter({ hasText: "CT-002" }).waitFor();
  await candidates.filter({ hasText: "CT-002" }).click();
  const targetBefore = (await read(contracts.tableId)).rows.find(row => row.id === firstId);
  const renamed = await applyProductMutation(page, contracts.tableId, [{
    kind: "update", recordId: firstId, values: { [name.physicalName]: "城轨一期更新" }, expectedDigest: targetBefore.__vibetableDigest,
  }], "contract-case-rename");
  if (renamed.payload?.status !== "applied") throw new Error("contract rename failed");
  await panel.locator(".relation-editor__token").filter({ hasText: "城轨一期更新" }).waitFor();
  recorder.check("target rename refreshes selected outside search while keeping the uncommitted second removal",
    await panel.locator(".relation-editor__token").count() === 1 && await search.inputValue() === "CT-002");
  await page.screenshot({ path: path.join(runtime.evidenceDir, "28-contract-picker-refresh.png"), fullPage: true });
  await panel.getByRole("button", { name: /^(取消|Cancel)$/u }).click();
  await panel.waitFor({ state: "hidden" });
  await waitLabels("城轨一期更新");
  const afterRename = await read(lines.tableId);
  recorder.check("label refresh and cancelled draft preserve source value, digest and data revision",
    afterRename.rows[0].__vibetableDigest === committed.rows[0].__vibetableDigest
      && afterRename.snapshot.dataRevision === committed.snapshot.dataRevision
      && JSON.stringify(afterRename.rows[0][byName.physicalName]) === JSON.stringify([firstId, secondId]));
  const pairBefore = await readRelationPairAuthority(page, lines.tableId, byName.fieldId);
  await openRelationPairEditor(page, byName.physicalName, pairBefore[1].definition.displayName);
  await selectVisibleNOption(page, "relation-target-display-field", "合同编号");
  await planRelationPairThroughUi(page);
  const pairApplied = await applyRelationPairThroughUi(page);
  await settleFieldSettingsAfterApply(page, pairApplied);
  await waitLabels("CT-001");
  const pairAfter = await readRelationPairAuthority(page, lines.tableId, byName.fieldId);
  recorder.check("changing source display advances metadata while keeping both pair identities and links",
    pairAfter[0].schemaRevision !== pairBefore[0].schemaRevision
      && pairAfter[0].dataRevision === pairBefore[0].dataRevision
      && canonicalJsonText(relationPairIdentitiesAndLinks(pairBefore)) === canonicalJsonText(relationPairIdentitiesAndLinks(pairAfter))
      && pairAfter[1].definition.relation.displayFieldId === pairBefore[1].definition.relation.displayFieldId);
  await openRelationPairEditor(page, byName.physicalName, pairAfter[1].definition.displayName);
  await selectVisibleNOption(page, "relation-target-display-field", "合同名称");
  await planRelationPairThroughUi(page);
  const renamedApplied = await applyRelationPairThroughUi(page);
  await settleFieldSettingsAfterApply(page, renamedApplied);
  await waitLabels("城轨一期更新");
  await page.getByTestId("view-create").click();
  const dialog = page.locator(".view-dialog:visible");
  await dialog.waitFor();
  await dialog.locator(".n-input input").fill("合同卡片");
  await page.getByTestId("view-kind-gallery").click();
  await selectVisibleNOption(page, "view-gallery-cover-field", "封面");
  await selectVisibleNOption(page, "view-gallery-title-field", "明细");
  await page.getByTestId("view-dialog-confirm").click();
  await waitForGalleryProjection(page, 1);
  const card = page.getByTestId("gallery-card");
  await card.filter({ hasText: "城轨一期更新" }).waitFor();
  recorder.check("contract card shares configured name and independent code with the grid",
    (await card.innerText()).includes("CT-001") && !(await card.innerText()).includes(firstId));
  await page.screenshot({ path: path.join(runtime.evidenceDir, "28-contract-cards.png"), fullPage: true });
  // 两个合同在真实重开时仍同名，避免改名后的不同标签掩盖按名称合并的回归。
  const secondTarget = (await read(contracts.tableId)).rows.find(row => row.id === secondId);
  const sameNameAgain = await applyProductMutation(page, contracts.tableId, [{
    kind: "update", recordId: secondId, values: { [name.physicalName]: "城轨一期更新" },
    expectedDigest: secondTarget.__vibetableDigest,
  }], "contract-case-same-name-reopen");
  if (sameNameAgain.payload?.status !== "applied") throw new Error("contract same-name reopen fixture failed");
  const session = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  await openWorkspaceCenterFromSwitcher(page);
  const closed = await replicaUiMethod(page, recorder, "workspace.close", () => page.getByTestId("workspace-center")
    .getByRole("button", { name: /关闭当前工作区|Close current workspace/ }).click());
  if (closed.result?.state !== "closed") throw new Error("contract offline workspace close failed");
  await beginWritableWorkspaceBootstrapCapture(page, session.sessionEpoch, "workspace.open");
  await page.getByTestId("workspace-center").getByRole("button", { name: /E2E Product Workspace/ }).click();
  const reopened = await waitForCapturedBridgeMessage(page, 60_000);
  await selectTable(page, "合同明细案例");
  const persisted = await read(lines.tableId);
  const savedPair = await readRelationPairAuthority(page, lines.tableId, byName.fieldId);
  const reopenedContracts = await read(contracts.tableId);
  recorder.check("offline reopen keeps both same-name contract IDs distinct, independent displays and renamed values in a fresh epoch",
    reopened.payload.session.workspaceId === session.workspaceId && reopened.payload.session.sessionEpoch > session.sessionEpoch
      && JSON.stringify(persisted.rows[0][byName.physicalName]) === JSON.stringify([firstId, secondId])
      && persisted.rows[0][byCode.physicalName] === firstId
      && savedPair[0].definition.relation.displayFieldId === name.fieldId
      && savedPair[1].definition.relation.displayFieldId === pairBefore[1].definition.relation.displayFieldId
      && [firstId, secondId].every(id => reopenedContracts.rows.find(row => row.id === id)?.[name.physicalName] === "城轨一期更新"));
  await page.evaluate(acknowledgeRetiredLookupFailuresInPage, session);
  await page.screenshot({ path: path.join(runtime.evidenceDir, "28-contract-offline-reopened.png"), fullPage: true });
}

async function scenario28(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const authors = await createSimpleTable(page, "Preview Authors", "Name");
  const authorCode = await createV2Field(page, authors.tableId, "Author code", "text");
  const articleTableId = await createEmptyTable(page, "Preview Articles");
  await closeFieldSettingsDrawer(page);
  const title = await createV2Field(page, articleTableId, "Title", "text");
  const relation = await createV2Field(page, articleTableId, "Authors", "relation", (draft) => {
    draft.relation.targetTableId = authors.tableId;
    draft.relation.displayFieldId = authorCode.fieldId;
    draft.relation.cardinality = "many";
    return draft;
  });
  const targetId = "previewtarget01";
  const extraId = "previewtarget02";
  const sourceId = "previewsource01";
  const targets = await applyProductMutation(page, authors.tableId, [
    { kind: "insert", recordId: targetId, values: { [authors.field.physicalName]: "已有作者", [authorCode.physicalName]: "AUTHOR-001" } },
    { kind: "insert", recordId: extraId, values: { [authors.field.physicalName]: "候选作者", [authorCode.physicalName]: "AUTHOR-002" } },
  ], "preview-targets");
  const source = await applyProductMutation(page, articleTableId, [{
    kind: "insert", recordId: sourceId,
    values: { [title.physicalName]: "Preview only", [relation.physicalName]: [targetId] },
  }], "preview-source");
  if (targets.payload?.status !== "applied" || source.payload?.status !== "applied") {
    throw new Error(`relation preview fixture did not commit: ${JSON.stringify({ targets, source })}`);
  }
  const read = async (tableId) => {
    const response = await rawBridgeRequest(page, "query.page", {
      tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
    });
    if (response.type !== "query.page" || !response.payload?.snapshot) {
      throw new Error(`preview authority read failed: ${JSON.stringify(response)}`);
    }
    return {
      rows: response.payload.rows,
      schemaRevision: response.payload.snapshot.schemaRevision,
      dataRevision: response.payload.snapshot.dataRevision,
    };
  };
  const beforeSource = await read(articleTableId);
  const beforeTargets = await read(authors.tableId);
  await selectTable(page, "Preview Articles");
  await waitForVisibleRowCount(page, 1);
  const relationCell = page.locator(
    `.grid-wrapper[aria-busy="false"] .tabulator-cell[tabulator-field="${relation.physicalName}"]`,
  ).first();
  await page.waitForFunction(({ field, label }) => (
    document.querySelector(`.tabulator-cell[tabulator-field="${field}"] .vt-relation-token`)
      ?.textContent === label
  ), { field: relation.physicalName, label: "AUTHOR-001" });
  recorder.check("relation grid uses its configured display field while retaining raw target IDs",
    (await relationCell.locator(".vt-relation-token").innerText()) === "AUTHOR-001"
      && JSON.stringify(beforeSource.rows[0][relation.physicalName]) === JSON.stringify([targetId]));
  await page.locator(
    `.grid-wrapper[aria-busy="false"] .tabulator-cell.vt-relation-cell--editable[tabulator-field="${relation.physicalName}"]`,
  ).first().dblclick();
  const panel = page.locator(".relation-editor:visible");
  await panel.waitFor();
  const selected = panel.locator(".relation-editor__token");
  await selected.filter({ hasText: "AUTHOR-001" }).waitFor();
  const selectedMainLabel = await selected.first().evaluate(token => Array.from(token.childNodes)
    .filter(node => node.nodeType === Node.TEXT_NODE)
    .map(node => node.textContent).join("").trim());
  recorder.check("many relation preview hydrates the authority's existing target",
    await selected.count() === 1 && selectedMainLabel === "AUTHOR-001"
      && (await selected.first().locator(".relation-editor__token-secondary").innerText()).trim() === "已有作者");
  await panel.locator(".relation-editor__candidate").filter({ hasText: "候选作者" }).click();
  await panel.locator(".relation-editor__token").filter({ hasText: "AUTHOR-002" }).waitFor();
  recorder.check("many relation editor holds a second selection as an uncommitted draft",
    await selected.count() === 2 && await panel.locator(".relation-editor__error").count() === 0);
  await panel.getByRole("button", { name: /^(取消|Cancel)$/u }).click();
  await panel.waitFor({ state: "hidden" });
  const afterSource = await read(articleTableId);
  const afterTargets = await read(authors.tableId);
  recorder.check("preview and cancelled draft preserve both authority tables and revisions",
    JSON.stringify(afterSource) === JSON.stringify(beforeSource)
      && JSON.stringify(afterTargets) === JSON.stringify(beforeTargets),
    { beforeSource, afterSource, beforeTargets, afterTargets });

  const targetRow = afterTargets.rows.find((row) => row.id === targetId);
  if (!targetRow?.__vibetableDigest) throw new Error("relation label update has no target CAS digest");
  const changed = await applyProductMutation(page, authors.tableId, [{
    kind: "update", recordId: targetId,
    values: { [authorCode.physicalName]: "AUTHOR-UPDATED" },
    expectedDigest: targetRow.__vibetableDigest,
  }], "relation-display-label-update");
  if (changed.payload?.status !== "applied") throw new Error("relation label update did not commit");
  await page.waitForFunction(({ field, label }) => (
    document.querySelector(`.tabulator-cell[tabulator-field="${field}"] .vt-relation-token`)
      ?.textContent === label
  ), { field: relation.physicalName, label: "AUTHOR-UPDATED" });
  const refreshedSource = await read(articleTableId);
  recorder.check("target display changes refresh grid labels without changing source links or revision",
    (await relationCell.locator(".vt-relation-token").innerText()) === "AUTHOR-UPDATED"
      && refreshedSource.dataRevision === afterSource.dataRevision
      && JSON.stringify(refreshedSource.rows[0][relation.physicalName]) === JSON.stringify([targetId]));

  // Commit through the real picker after proving the cancelled draft was read-only.
  await relationCell.dblclick();
  await panel.waitFor();
  await panel.locator(".relation-editor__selected-row").getByRole("button", { name: /^(移除关系|Remove relation)$/u }).click();
  await panel.locator(".relation-editor__candidate").filter({ hasText: "候选作者" }).click();
  await panel.getByRole("button", { name: /^(应用 1 项|Apply 1 items)$/u }).click();
  await panel.waitFor({ state: "hidden" });
  const manyCommitted = await read(articleTableId);
  recorder.check("many relation picker commits adds and removes using stable target IDs",
    JSON.stringify(manyCommitted.rows[0][relation.physicalName]) === JSON.stringify([extraId]),
    { manyCommitted });

  const single = await createV2Field(page, articleTableId, "Primary author", "relation", (draft) => {
    draft.relation.targetTableId = authors.tableId;
    draft.relation.displayFieldId = authors.field.fieldId;
    draft.relation.cardinality = "one";
    return draft;
  });
  const singleLookup = await createV2Field(page, articleTableId, "Primary author name", "lookup", (draft) => {
    draft.lookup = { path: [{ relationFieldId: single.fieldId }], targetFieldId: authors.field.fieldId };
    return draft;
  });
  await selectTable(page, "Preview Articles");
  await waitForVisibleRowCount(page, 1);
  const openSingle = async () => {
    await page.locator(`.grid-wrapper[aria-busy="false"] .tabulator-cell.vt-relation-cell--editable[tabulator-field="${single.physicalName}"]`).first().dblclick();
    await panel.waitFor();
  };
  for (const [label, expectedId] of [["候选作者", extraId], ["已有作者", targetId]]) {
    await openSingle();
    await panel.locator(".relation-editor__candidate").filter({ hasText: label }).click();
    await panel.waitFor({ state: "hidden" });
    const changed = await read(articleTableId);
    recorder.check(`single relation picker selects ${expectedId} without using its label as identity`,
      changed.rows[0][single.physicalName] === expectedId, { changed });
  }
  await openSingle();
  await panel.locator(".relation-editor__selected-row").getByRole("button", { name: /^(移除关系|Remove relation)$/u }).click();
  await panel.waitFor({ state: "hidden" });
  const cleared = await read(articleTableId);
  recorder.check("single relation picker clears the authoritative target",
    cleared.rows[0][single.physicalName] === null || cleared.rows[0][single.physicalName] === "", { cleared });
  await openSingle();
  const createdLabel = "新建关系目标 中文";
  await panel.getByRole("textbox", { name: /^(搜索目标记录|Search target records)$/u }).fill(createdLabel);
  await panel.getByTestId("relation-create-target").click();
  await panel.waitFor({ state: "hidden" });
  const createdTargets = await read(authors.tableId);
  const newTarget = createdTargets.rows.find(row => row[authors.field.physicalName] === createdLabel);
  const linked = await read(articleTableId);
  recorder.check("picker creates and attaches exactly one canonical target",
    newTarget?.id && createdTargets.rows.filter(row => row[authors.field.physicalName] === createdLabel).length === 1
      && linked.rows[0][single.physicalName] === newTarget.id, { createdTargets, linked });
  await page.waitForFunction(({ field, label }) => (
    document.querySelector(`.tabulator-cell[tabulator-field="${field}"]`)?.textContent?.includes(label)
  ), { field: singleLookup.physicalName, label: createdLabel });
  recorder.check("Lookup renders the committed target through the live refresh path", true);

  const session = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  await openWorkspaceCenterFromSwitcher(page);
  const closed = await replicaUiMethod(page, recorder, "workspace.close", () =>
    page.getByTestId("workspace-center").getByRole("button", {
      name: /关闭当前工作区|Close current workspace/,
    }).click());
  if (closed.result?.state !== "closed") throw new Error(`relation workspace close failed: ${JSON.stringify(closed)}`);
  await beginWritableWorkspaceBootstrapCapture(page, session.sessionEpoch, "workspace.open");
  await page.getByTestId("workspace-center").getByRole("button", { name: /E2E Product Workspace/ }).click();
  const reopened = await waitForCapturedBridgeMessage(page, 60_000);
  const persisted = await read(articleTableId);
  const persistedTargets = await read(authors.tableId);
  recorder.check("workspace reopen preserves relation IDs and target values in a fresh epoch",
    reopened.payload.session.workspaceId === session.workspaceId
      && reopened.payload.session.sessionEpoch > session.sessionEpoch
      && persisted.rows[0][single.physicalName] === newTarget.id
      && JSON.stringify(persisted.rows[0][relation.physicalName]) === JSON.stringify([extraId])
      && persistedTargets.rows.some(row => row.id === newTarget.id && row[authors.field.physicalName] === createdLabel),
    { reopened, persisted, persistedTargets });
  await page.evaluate(acknowledgeRetiredLookupFailuresInPage, session);
  await relationContractDisplayJourney(page, recorder, runtime);
}

async function scenario29(page, recorder) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const targets = await createSimpleTable(page, "Paged Lookup Targets", "Name");
  const tableId = await createEmptyTable(page, "Paged Lookup Sources");
  await closeFieldSettingsDrawer(page);
  const title = await createV2Field(page, tableId, "Title", "text");
  const relation = await createV2Field(page, tableId, "Targets", "relation", (draft) => {
    draft.relation.targetTableId = targets.tableId;
    draft.relation.displayFieldId = targets.field.fieldId;
    draft.relation.cardinality = "many";
    return draft;
  });
  const lookup = await createV2Field(page, tableId, "Target names", "lookup", (draft) => {
    draft.lookup = {
      path: [{ relationFieldId: relation.fieldId }],
      targetFieldId: targets.field.fieldId,
    };
    return draft;
  });
  const ids = Array.from({ length: 101 }, (_, index) => `lookuptarget${String(index).padStart(3, "0")}`);
  const labels = ids.map((_, index) => `来源 ${String(index).padStart(3, "0")} 雪`);
  const inserted = await applyProductMutation(page, targets.tableId, ids.map((recordId, index) => ({
    kind: "insert", recordId, values: { [targets.field.physicalName]: labels[index] },
  })), "lookup-page-targets");
  const source = await applyProductMutation(page, tableId, [{
    kind: "insert", recordId: "lookupsource001",
    values: { [title.physicalName]: "Paged sources", [relation.physicalName]: ids },
  }], "lookup-page-source");
  if (inserted.payload?.status !== "applied" || source.payload?.status !== "applied") {
    throw new Error(`lookup page fixture did not commit: ${JSON.stringify({ inserted, source })}`);
  }
  const read = async (collection) => {
    const response = await rawBridgeRequest(page, "query.page", {
      tableId: collection, query: { filters: [], sorts: [], offset: 0, limit: 500 },
    });
    if (response.type !== "query.page" || !response.payload?.snapshot) {
      throw new Error(`lookup page authority read failed: ${JSON.stringify(response)}`);
    }
    return {
      rows: response.payload.rows,
      schemaRevision: response.payload.snapshot.schemaRevision,
      dataRevision: response.payload.snapshot.dataRevision,
    };
  };
  const before = [await read(tableId), await read(targets.tableId)];
  const queryDiagnosticsBefore = await readBridgeDiagnostics(page);
  const priorQueryRequestIds = new Set([
    ...queryDiagnosticsBefore.requests,
    ...queryDiagnosticsBefore.roundTrips,
    ...queryDiagnosticsBefore.pending,
  ].map(item => item.requestId));
  await selectTable(page, "Paged Lookup Sources");
  await waitForVisibleRowCount(page, 1);
  await page.locator(
    `.grid-wrapper[aria-busy="false"] .tabulator-cell[tabulator-field="${lookup.physicalName}"] .vt-lookup-source-more`,
  ).click();
  const panel = page.getByTestId("lookup-sources-panel");
  await panel.waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="lookup-sources-panel"] ol > li').length === 100);
  recorder.check("lookup source dialog starts with the first 100 of 101 sources",
    await panel.locator("ol > li").count() === 100
      && (await panel.locator("header small").innerText()).trim() === "100 / 101");
  const lookupQueryRoundTrip = (await readBridgeDiagnostics(page)).roundTrips
    .find(item => !priorQueryRequestIds.has(item.requestId)
      && item.requestType === "lookup.query"
      && item.responseType === "lookup.query" && item.code === null);
  recorder.check("lookup grid rendering completes a successful lookup.query round trip",
    lookupQueryRoundTrip !== undefined, { lookupQueryRoundTrip });
  await panel.locator("footer button").click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="lookup-sources-panel"] ol > li').length === 101);
  const actual = await panel.locator("ol > li small").allTextContents();
  recorder.check("loading more appends every Unicode source once and exhausts the page",
    actual.length === 101 && new Set(actual).size === 101
      && labels.every(label => actual.some(text => text.endsWith(` · ${label}`)))
      && await panel.locator("footer").count() === 0
      && await panel.locator('[role="alert"]').count() === 0
      && (await panel.locator("header small").innerText()).trim() === "101 / 101",
    { actual });
  await panel.getByRole("button", { name: /^(关闭|Close)$/u }).click();
  await panel.waitFor({ state: "hidden" });
  const after = [await read(tableId), await read(targets.tableId)];
  recorder.check("lookup source paging preserves authority rows and revisions",
    JSON.stringify(after) === JSON.stringify(before), { before, after });
}

async function scenario30(page, recorder) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const { tableId, field } = await createSimpleTable(page, "Snapshot validation", "Name");
  const recordId = "snapshotrow0001";
  const inserted = await applyProductMutation(page, tableId, [{
    kind: "insert", recordId, values: { [field.physicalName]: "快照 雪" },
  }], "snapshot-seed");
  if (inserted.payload?.status !== "applied") {
    throw new Error(`snapshot fixture did not commit: ${JSON.stringify(inserted)}`);
  }
  const query = { filters: [], sorts: [], offset: 0, limit: 100 };
  const read = async () => {
    const response = await rawBridgeRequest(page, "query.page", { tableId, query });
    if (response.type !== "query.page" || !response.payload?.snapshot) {
      throw new Error(`snapshot authority read failed: ${JSON.stringify(response)}`);
    }
    return response.payload;
  };
  const validate = async (snapshot, currentQuery, reason, expected) => {
    const before = await read();
    const response = await rawBridgeRequest(page, "query.validateSnapshot", {
      snapshot, ...(currentQuery === undefined ? {} : { currentQuery }),
    });
    const after = await read();
    recorder.check(`snapshot validation returns ${reason ?? "valid"} with authoritative revisions`,
      response.type === "query.validateSnapshot"
        && typeof response.requestId === "string"
        && response.payload?.valid === (reason === undefined)
        && (reason === undefined ? !Object.hasOwn(response.payload, "reason")
          : response.payload.reason === reason)
        && response.payload.currentDataRevision === expected.snapshot.dataRevision
        && response.payload.currentSchemaRevision === expected.snapshot.schemaRevision,
      { response });
    const state = (result) => ({ rows: result.rows,
      dataRevision: result.snapshot.dataRevision, schemaRevision: result.snapshot.schemaRevision });
    recorder.check("snapshot validation preserves authority rows and revisions",
      JSON.stringify(state(before)) === JSON.stringify(state(after)), { before: state(before), after: state(after) });
  };
  const initial = await read();
  recorder.check("snapshot fixture contains the committed Unicode row",
    initial.rows.length === 1 && initial.rows[0][field.physicalName] === "快照 雪", { rows: initial.rows });
  await validate(initial.snapshot, undefined, undefined, initial);
  await validate(initial.snapshot, query, undefined, initial);
  await validate(initial.snapshot, { ...query, limit: 1 }, "query_changed", initial);
  const updated = await applyProductMutation(page, tableId, [{
    kind: "update", recordId, values: { [field.physicalName]: "已更新 雪" },
  }], "snapshot-update");
  if (updated.payload?.status !== "applied") {
    throw new Error(`snapshot update did not commit: ${JSON.stringify(updated)}`);
  }
  const afterWrite = await read();
  recorder.check("the product mutation advances the snapshot data revision",
    afterWrite.snapshot.dataRevision > initial.snapshot.dataRevision
      && afterWrite.rows[0][field.physicalName] === "已更新 雪");
  await validate(initial.snapshot, undefined, "application_write", afterWrite);
  await createV2Field(page, tableId, "Extra", "text");
  const afterSchema = await read();
  recorder.check("field creation advances the snapshot schema revision",
    afterSchema.snapshot.schemaRevision !== afterWrite.snapshot.schemaRevision);
  await validate(afterWrite.snapshot, undefined, "schema_changed", afterSchema);
}

async function scenario31(page, recorder) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const targets = await createSimpleTable(page, "Inspection Targets", "Name");
  const sources = await createSimpleTable(page, "Inspection Sources", "Name");
  const link = await createV2Field(page, sources.tableId, "Related targets", "relation", (draft) => {
    draft.relation.targetTableId = targets.tableId;
    draft.relation.displayFieldId = targets.field.fieldId;
    draft.relation.cardinality = "many";
    return draft;
  });
  const targetId = "inspecttarget01";
  const target = await applyProductMutation(page, targets.tableId, [{
    kind: "insert", recordId: targetId, values: { [targets.field.physicalName]: "诊断目标 雪" },
  }], "inspection-target");
  const inserted = await applyProductMutation(page, sources.tableId,
    Array.from({ length: 101 }, (_, index) => ({
      kind: "insert", recordId: `inspectrow${String(index).padStart(5, "0")}`,
      values: { [sources.field.physicalName]: `来源 ${index}`, [link.physicalName]: [targetId] },
    })), "inspection-sources");
  if (target.payload?.status !== "applied" || inserted.payload?.status !== "applied") {
    throw new Error(`inspection fixture did not commit: ${JSON.stringify({ target, inserted })}`);
  }
  const read = async (tableId) => {
    const response = await rawBridgeRequest(page, "query.page", {
      tableId, query: { filters: [], sorts: [], offset: 0, limit: 200 },
    });
    if (response.type !== "query.page" || !response.payload?.snapshot) {
      throw new Error(`inspection authority read failed: ${JSON.stringify(response)}`);
    }
    return { rows: response.payload.rows, schemaRevision: response.payload.snapshot.schemaRevision,
      dataRevision: response.payload.snapshot.dataRevision };
  };
  const state = async () => [await read(sources.tableId), await read(targets.tableId)];
  const before = await state();
  recorder.check("inspection fixture has 101 source rows and one target", before[0].rows.length === 101 && before[1].rows.length === 1);
  await selectTable(page, "Inspection Sources");
  const header = page.locator(`.tabulator-col[tabulator-field="${link.physicalName}"]`);
  await header.waitFor({ state: "visible" });
  await header.locator(".tabulator-col-title").click({ button: "right" });
  await page.locator(".n-dropdown-option-body:visible").getByText("字段设置", { exact: true }).click();
  const panel = page.locator(".relation-inspection");
  await panel.waitFor({ state: "visible" });
  const firstPage = async (button) => {
    await panel.getByRole("button", { name: button, exact: true }).click();
    await panel.getByRole("status").filter({ hasText: "尚有后续页" }).waitFor();
  };
  const finish = async () => {
    await panel.getByRole("button", { name: "继续检查", exact: true }).click();
    await panel.getByRole("status").filter({ hasText: /^扫描覆盖完整。/u }).waitFor();
  };
  await firstPage("检查关系完整性");
  recorder.check("inspection first page retains both endpoint progress without claiming completion",
    /已检查 100 行/u.test(await panel.locator(".inspection-endpoints li").first().innerText())
      && await panel.getByRole("button", { name: "继续检查", exact: true }).isVisible());
  await finish();
  recorder.check("inspection completes both endpoints after the second page",
    /已检查 101 行/u.test(await panel.locator(".inspection-endpoints li").first().innerText())
      && /已检查 1 行/u.test(await panel.locator(".inspection-endpoints li").nth(1).innerText())
      && await panel.locator("[data-finding]").count() === 0
      && await panel.getByRole("button", { name: "继续检查", exact: true }).count() === 0
      && await panel.getByRole("alert").count() === 0);
  const after = await state();
  recorder.check("inspection paging preserves authority rows and revisions", JSON.stringify(before) === JSON.stringify(after), { before, after });
  await firstPage("重新检查");
  const changed = await applyProductMutation(page, sources.tableId, [{
    kind: "update", recordId: "inspectrow00000", values: { [sources.field.physicalName]: "并发更新 雪" },
  }], "inspection-revision-change");
  if (changed.payload?.status !== "applied") throw new Error(`inspection concurrent edit failed: ${JSON.stringify(changed)}`);
  const afterWrite = await state();
  await panel.getByRole("button", { name: "继续检查", exact: true }).click();
  await panel.getByRole("alert").filter({ hasText: "检查期间数据或字段已变化" }).waitFor();
  recorder.check("a changed revision rejects continuation and requires restarting",
    await panel.getByRole("button", { name: "继续检查", exact: true }).count() === 0
      && /此前发现仅供参考/u.test(await panel.getByRole("alert").innerText()));
  const afterRejected = await state();
  recorder.check("rejected inspection continuation performs no authority writes",
    JSON.stringify(afterWrite) === JSON.stringify(afterRejected), { afterWrite, afterRejected });
  await firstPage("重新检查");
  await finish();
  recorder.check("inspection restarts against the updated revisions without a stale error", await panel.getByRole("alert").count() === 0);
}
async function openFieldSettingsFromHeader(page, physicalName) {
  const header = page.locator(`.tabulator-col[tabulator-field="${physicalName}"]`);
  await header.waitFor({ state: "visible", timeout: 30_000 });
  await header.locator(".tabulator-col-title").click({ button: "right" });
  await page.locator(".n-dropdown-option-body:visible").getByText("字段设置", { exact: true }).click();
  await page.getByTestId("field-display-name").waitFor({ timeout: 30_000 });
}

export async function waitForLookupCellText(
  page, physicalName, expected, timeoutMs = 30_000, expectedSourceCount = null,
) {
  const observe = ({ field, text, sourceCount, readyOnly = true }) => {
    const cell = document.querySelector(
      `.grid-wrapper[aria-busy="false"] .tabulator-cell[tabulator-field="${field}"]`,
    );
    const actual = {
      text: cell?.querySelector(".vt-lookup-text")?.textContent ?? null,
      textCount: cell?.querySelectorAll(".vt-lookup-text").length ?? 0,
      sourceCount: cell?.querySelectorAll(".vt-lookup-source").length ?? 0,
    };
    if (!readyOnly) return actual;
    return actual.text === text && (sourceCount === null || actual.sourceCount === sourceCount)
      ? actual : false;
  };
  const args = { field: physicalName, text: expected, sourceCount: expectedSourceCount };
  try {
    const snapshot = await page.waitForFunction(observe, args, { timeout: timeoutMs });
    try {
      return await snapshot.jsonValue();
    } finally {
      await snapshot.dispose();
    }
  } catch (error) {
    const actual = await page.evaluate(observe, { ...args, readyOnly: false }).catch(() => null);
    throw new Error(`lookup cell did not become ready: ${JSON.stringify({ ...args, actual })}`, {
      cause: error,
    });
  }
}

async function scenario26(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.context().setOffline(true);
  recorder.check("conditional lookup UI is exercised offline", await page.evaluate(() => !navigator.onLine));
  await page.getByTestId("nav-tables").click();
  const authors = await createSimpleTable(page, "Lookup Authors", "Name");
  const articleTableId = await createEmptyTable(page, "Lookup Articles");
  await closeFieldSettingsDrawer(page);
  await createV2Field(page, articleTableId, "Title", "text");
  const relation = await createV2Field(
    page,
    articleTableId,
    "Author",
    "relation",
    (draft) => {
      draft.relation.targetTableId = authors.tableId;
      draft.relation.displayFieldId = authors.field.fieldId;
      return draft;
    },
  );
  const lookup = await createV2Field(
    page,
    articleTableId,
    "Author name",
    "lookup",
    (draft) => {
      draft.lookup = {
        path: [{ relationFieldId: relation.fieldId }],
        targetFieldId: authors.field.fieldId,
      };
      return draft;
    },
  );
  const listed = await rawBridgeRequest(page, "lookup.list", { collection: articleTableId });
  const definition = listed.payload?.definitions?.find(
    (item) => item.fieldKey === lookup.physicalName,
  );
  const described = await rawBridgeRequest(page, "schema.describe", {
    collection: articleTableId,
    requestGeneration: 7006,
    accepts: ["vibetable.relation-capabilities.v1", "vibetable.lookup-query.v1"],
  });
  recorder.check(
    "lookup list reads the persisted definition through the packaged Product bridge",
    listed.type === "lookup.list"
      && listed.payload?.collection === articleTableId
      && listed.payload?.definitions?.length === 1
      && definition?.displayName === "Author name"
      && definition?.source?.kind === "target_field"
      && definition?.source?.fieldRef === authors.field.fieldId
      && definition?.path?.length === 1
      && definition?.path?.[0]?.relationId === `${articleTableId}.${relation.fieldId}`
      && definition?.outputType === "text"
      && definition?.state === "valid"
      && described.type === "schema.describe"
      && typeof listed.payload?.lookupRevision === "string"
      && listed.payload.lookupRevision.length > 0
      && listed.payload.lookupRevision === described.payload?.schema?.lookupRevision,
    { listed, described },
  );

  // ---- #391 conditional lookup closed loop (relation-free) ----
  const sourceTableId = await createEmptyTable(page, "Lookup 条件源");
  await closeFieldSettingsDrawer(page);
  const sourceCode = await createV2Field(page, sourceTableId, "code", "text");
  const sourceTitle = await createV2Field(page, sourceTableId, "title", "text");
  const sourceEnabled = await createV2Field(page, sourceTableId, "enabled", "bool");
  const currentTableId = await createEmptyTable(page, "Lookup 条件当前");
  await closeFieldSettingsDrawer(page);
  const currentCode = await createV2Field(page, currentTableId, "code", "text");
  const seededCurrent = await applyProductMutation(page, currentTableId, [{
    kind: "insert", recordId: "condrow00000001",
    values: { [currentCode.physicalName]: "SKU-9" },
  }], "condition-current-seed");
  if (seededCurrent.payload?.status !== "applied") {
    throw new Error(`condition current seed did not commit: ${JSON.stringify(seededCurrent)}`);
  }
  const readRows = async (tableId) => {
    const response = await rawBridgeRequest(page, "query.page", {
      tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
    });
    return response.payload?.rows ?? [];
  };
  await selectTable(page, "Lookup 条件当前");
  await waitForVisibleRowCount(page, 1);

  const configureConditionEditor = async () => {
    await page.getByTestId("lookup-editor-entry").click();
    await selectVisibleNOption(page, "lookup-mode", "条件筛选（按条件查询来源表）");
    await selectVisibleNOption(page, "lookup-condition-source-table", "Lookup 条件源");
    await selectVisibleNOption(page, "lookup-target-field", "title");
    await selectVisibleNOption(page, "lookup-rule-source-field-0", "code");
    await selectVisibleNOption(page, "lookup-rule-operand-field-0", "code");
    await page.getByTestId("lookup-condition-add-rule").click();
    await selectVisibleNOption(page, "lookup-rule-source-field-1", "enabled");
    await selectVisibleNOption(page, "lookup-rule-operand-kind-1", "类型化常量");
    await selectVisibleNOption(page, "lookup-rule-constant-bool-1", "真（true）");
    await selectVisibleNOption(page, "lookup-condition-match", "满足全部（ALL）");
    await selectVisibleNOption(page, "lookup-aggregation", "去重");
  };

  // 取消必须回到保存的定义：创建中途取消后摘要回到路径模式。
  await page.getByTestId("toolbar-field-manager").click();
  await page.getByTestId("field-manager-create").click();
  await page.getByTestId("field-display-name").waitFor({ timeout: 30_000 });
  await page.getByTestId("field-display-name").locator("input").fill("条件标题");
  const typeSelect = page.getByTestId("field-logical-type");
  await typeSelect.locator(".n-base-selection").click();
  await typeSelect.locator("input").fill("查找引用");
  await page.locator(".n-base-select-option:visible").filter({ hasText: "查找引用" }).first().click();
  await page.getByTestId("lookup-editor-entry").click();
  await selectVisibleNOption(page, "lookup-mode", "条件筛选（按条件查询来源表）");
  await selectVisibleNOption(page, "lookup-condition-source-table", "Lookup 条件源");
  await page.getByTestId("lookup-editor-cancel").click();
  const cancelledSummary = await page.getByTestId("lookup-field-editor").innerText();
  recorder.check("取消条件编辑返回路径模式摘要且不改变草稿定义",
    cancelledSummary.includes("引用路径") && !cancelledSummary.includes("条件筛选"),
    { cancelledSummary });

  await configureConditionEditor();
  const preview = page.getByTestId("lookup-preview-value");
  await preview.waitFor({ state: "visible", timeout: 30_000 });
  const zeroMatchPreview = (await preview.innerText()).trim();
  recorder.check("条件草稿预览显示权威 0 匹配空列表",
    zeroMatchPreview.includes("[]"), { zeroMatchPreview });

  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="lookup-editor-commit"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  }, undefined, { timeout: 30_000 });
  await page.getByTestId("lookup-editor-commit").click();
  await page.getByTestId("field-plan-button").click();
  await page.getByTestId("field-change-plan").waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="field-apply-button"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  }, undefined, { timeout: 30_000 });
  await beginBridgeMessageCapture(page, ["field.change.apply", "operation.failed"]);
  await page.getByTestId("field-apply-button").click();
  const applied = await waitForCapturedBridgeMessage(page, 60_000);
  if (applied.type !== "field.change.apply" || applied.payload?.error) {
    throw new Error(`lookup UI apply failed: ${JSON.stringify(applied)}`);
  }
  await settleFieldSettingsAfterApply(page, applied);

  const listedCondition = await rawBridgeRequest(page, "lookup.list", { collection: currentTableId });
  const conditionDef = listedCondition.payload?.definitions?.find(
    (item) => item.displayName === "条件标题",
  );
  const describedCondition = await rawBridgeRequest(page, "schema.describe", {
    collection: currentTableId,
    requestGeneration: 7026,
    accepts: ["vibetable.relation-capabilities.v1", "vibetable.lookup-query.v1"],
  });
  recorder.check("条件 Lookup 经真实 drawer UI 保存为互斥契约且双 schema revision 一致",
    listedCondition.type === "lookup.list"
      && conditionDef?.path?.length === 0
      && conditionDef?.source?.fieldRef === sourceTitle.fieldId
      && conditionDef?.condition?.sourceTableId === sourceTableId
      && conditionDef?.condition?.match === "all"
      && conditionDef?.condition?.distinct === false
      && conditionDef?.aggregation === "distinct"
      && conditionDef?.condition?.rules?.length === 2
      && conditionDef.condition.rules[0]?.sourceFieldId === sourceCode.fieldId
      && conditionDef.condition.rules[0]?.operator === "eq"
      && conditionDef.condition.rules[0]?.operand?.kind === "field"
      && conditionDef.condition.rules[0]?.operand?.fieldId === currentCode.fieldId
      && conditionDef.condition.rules[1]?.sourceFieldId === sourceEnabled.fieldId
      && conditionDef.condition.rules[1]?.operand?.kind === "constant"
      && conditionDef.condition.rules[1]?.operand?.value === true
      && conditionDef?.state === "valid"
      && conditionDef?.outputType === "text"
      && listedCondition.payload?.lookupRevision
        === describedCondition.payload?.schema?.lookupRevision,
    { conditionDef });
  if (!conditionDef?.fieldKey) throw new Error("conditional lookup fieldKey is unavailable");
  const lookupFieldKey = conditionDef.fieldKey;
  const lookupCell = () => page.locator(
    `.grid-wrapper[aria-busy="false"] .tabulator-cell[tabulator-field="${lookupFieldKey}"]`,
  ).first();

  const diagnosticsBefore = await readBridgeDiagnostics(page);
  const priorRequestIds = new Set([
    ...diagnosticsBefore.requests,
    ...diagnosticsBefore.roundTrips,
    ...diagnosticsBefore.pending,
  ].map((item) => item.requestId));
  await chooseTableAction(page, "refresh");
  // The empty renderer can still belong to the snapshot before refresh.
  await page.waitForFunction((priorIds) => (
    window.__vibetableE2EBridgeDiagnostics?.roundTrips.some((item) =>
      !priorIds.includes(item.requestId) && item.requestType === "lookup.query"
      && item.responseType === "lookup.query" && item.code === null)
  ), [...priorRequestIds], { timeout: 30_000 });
  await page.waitForFunction((field) => (
    !!document.querySelector(`.tabulator-cell[tabulator-field="${field}"] .vt-cell-empty`)
  ), lookupFieldKey, { timeout: 30_000 });
  const lookupQueryRoundTrip = (await readBridgeDiagnostics(page)).roundTrips
    .find((item) => !priorRequestIds.has(item.requestId)
      && item.requestType === "lookup.query"
      && item.responseType === "lookup.query" && item.code === null);
  recorder.check("0 匹配时网格经 lookup.query 权威渲染空列表",
    lookupQueryRoundTrip !== undefined, { lookupQueryRoundTrip });

  const matchedSources = await applyProductMutation(page, sourceTableId, [
    { kind: "insert", recordId: "condsrc00000001",
      values: { [sourceCode.physicalName]: "SKU-9", [sourceTitle.physicalName]: "重值 甲", [sourceEnabled.physicalName]: true } },
    { kind: "insert", recordId: "condsrc00000002",
      values: { [sourceCode.physicalName]: "SKU-9", [sourceTitle.physicalName]: "重值 甲", [sourceEnabled.physicalName]: true } },
    { kind: "insert", recordId: "condsrc00000003",
      values: { [sourceCode.physicalName]: "SKU-8", [sourceTitle.physicalName]: "唯一 乙", [sourceEnabled.physicalName]: true } },
  ], "condition-source-rows");
  if (matchedSources.payload?.status !== "applied") {
    throw new Error(`condition source rows did not commit: ${JSON.stringify(matchedSources)}`);
  }
  const deduplicatedLookup = await waitForLookupCellText(page, lookupFieldKey, "重值 甲", 30_000, 2);
  recorder.check("按值保序去重后单一值与双来源计数并存",
    deduplicatedLookup.text === "重值 甲"
      && deduplicatedLookup.textCount === 1
      && deduplicatedLookup.sourceCount === 2,
    { actual: deduplicatedLookup });
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "26-conditional-lookup-dedup.png"),
    fullPage: true,
  });

  // Read the CAS digest only after the persisted Lookup fanout, not its live UI projection.
  const persistedLookup = await waitForQueryPage(page, {
    tableId: currentTableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  }, (payload) => {
    const row = payload.rows?.find(item => item.id === "condrow00000001");
    const value = row?.[lookupFieldKey];
    return row?.[currentCode.physicalName] === "SKU-9"
      && Array.isArray(value) && value.length === 1 && value[0] === "重值 甲";
  });
  const currentRow = persistedLookup.payload.rows.find(row => row.id === "condrow00000001");
  const currentShifted = await applyProductMutation(page, currentTableId, [{
    kind: "update", recordId: "condrow00000001",
    values: { [currentCode.physicalName]: "SKU-8" },
    expectedDigest: currentRow?.__vibetableDigest,
  }], "condition-current-update");
  if (currentShifted.payload?.status !== "applied") {
    throw new Error(`condition current update did not commit: ${JSON.stringify(currentShifted)}`);
  }
  const shiftedLookup = await waitForLookupCellText(page, lookupFieldKey, "唯一 乙", 30_000, 1);
  recorder.check("当前行字段变更触发条件重算",
    shiftedLookup.text === "唯一 乙" && shiftedLookup.sourceCount === 1,
    { actual: shiftedLookup });

  const sourceRow = (await readRows(sourceTableId)).find((row) => row.id === "condsrc00000003");
  const sourceShifted = await applyProductMutation(page, sourceTableId, [{
    kind: "update", recordId: "condsrc00000003",
    values: { [sourceTitle.physicalName]: "唯一 乙改" },
    expectedDigest: sourceRow?.__vibetableDigest,
  }], "condition-source-update");
  if (sourceShifted.payload?.status !== "applied") {
    throw new Error(`condition source update did not commit: ${JSON.stringify(sourceShifted)}`);
  }
  await waitForLookupCellText(page, lookupFieldKey, "唯一 乙改");
  recorder.check("来源值变更触发条件重算",
    (await lookupCell().locator(".vt-lookup-text").innerText()) === "唯一 乙改",
    {});

  const session = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  await openWorkspaceCenterFromSwitcher(page);
  const closed = await replicaUiMethod(page, recorder, "workspace.close", () =>
    page.getByTestId("workspace-center").getByRole("button", {
      name: /关闭当前工作区|Close current workspace/,
    }).click());
  if (closed.result?.state !== "closed") {
    throw new Error(`condition workspace close failed: ${JSON.stringify(closed)}`);
  }
  await beginWritableWorkspaceBootstrapCapture(page, session.sessionEpoch, "workspace.open");
  await page.getByTestId("workspace-center").getByRole("button", { name: /E2E Product Workspace/ }).click();
  const reopened = await waitForCapturedBridgeMessage(page, 60_000);
  const persistedList = await rawBridgeRequest(page, "lookup.list", { collection: currentTableId });
  const persistedDef = persistedList.payload?.definitions?.find(
    (item) => item.displayName === "条件标题",
  );
  await page.getByTestId("nav-tables").click();
  await selectTable(page, "Lookup 条件当前");
  await waitForVisibleRowCount(page, 1);
  await waitForLookupCellText(page, lookupFieldKey, "唯一 乙改");
  recorder.check("同一 workspace UUID 重开后条件定义与计算值持久",
    reopened.payload.session.workspaceId === session.workspaceId
      && reopened.payload.session.sessionEpoch > session.sessionEpoch
      && canonicalJsonText(persistedDef) === canonicalJsonText(conditionDef)
      && (await lookupCell().locator(".vt-lookup-text").innerText()) === "唯一 乙改",
    { reopened });
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "26-conditional-lookup-reopened.png"),
    fullPage: true,
  });

  await openFieldSettingsFromHeader(page, lookupFieldKey);
  await page.getByTestId("lookup-editor-entry").click();
  const savedPreview = page.getByTestId("lookup-preview-value");
  await savedPreview.waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("重新打开的预览直接使用当前保存定义的真实值",
    (await savedPreview.innerText()).includes("唯一 乙改"),
    { savedPreview: (await savedPreview.innerText()).trim() });
  await page.getByTestId("lookup-field-editor").screenshot({
    path: path.join(runtime.evidenceDir, "26-conditional-lookup-editor.png"),
  });
  await selectVisibleNOption(page, "lookup-aggregation", "原值");
  await page.getByTestId("lookup-editor-cancel").click();
  await closeFieldSettingsDrawer(page);
  const afterCancelList = await rawBridgeRequest(page, "lookup.list", { collection: currentTableId });
  const afterCancelDef = afterCancelList.payload?.definitions?.find(
    (item) => item.displayName === "条件标题",
  );
  recorder.check("取消编辑不改变已保存条件定义",
    canonicalJsonText(afterCancelDef) === canonicalJsonText(conditionDef),
    { distinct: afterCancelDef?.condition?.distinct });

  const amount = await createV2Field(page, sourceTableId, "amount", "number");
  const sourceBeforeAggregation = (await readRows(sourceTableId)).find(row => row.id === "condsrc00000003");
  const aggregationSeed = await applyProductMutation(page, sourceTableId, [
    { kind: "update", recordId: "condsrc00000003", values: { [amount.physicalName]: 10 },
      expectedDigest: sourceBeforeAggregation.__vibetableDigest },
    ...[20, 0, null, 10].map((value, index) => ({
      kind: "insert", recordId: `aggrsrc0000000${index}`,
      values: { [sourceCode.physicalName]: "SKU-8", [sourceEnabled.physicalName]: true,
        [amount.physicalName]: value },
    })),
  ], "aggregation-source-seed");
  if (aggregationSeed.payload?.status !== "applied") throw new Error(JSON.stringify(aggregationSeed));
  // The source receipt precedes the persisted Lookup fanout. Open the editor
  // only after that write, so its frozen data revision includes the new matches.
  await waitForQueryPage(page, {
    tableId: currentTableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  }, (payload) => {
    const value = payload.rows?.find(row => row.id === "condrow00000001")?.[lookupFieldKey];
    return Array.isArray(value) && value.length === 2
      && value.includes("唯一 乙改") && value.includes(null);
  });
  await selectTable(page, "Lookup 条件当前");
  await openFieldSettingsFromHeader(page, lookupFieldKey);
  await page.getByTestId("lookup-editor-entry").click();
  await selectVisibleNOption(page, "lookup-target-field", "amount");
  for (const [label, expected] of [
    ["命中记录数", "5"], ["非空值数", "4"], ["去重非空值数", "3"],
    ["AVERAGE 平均值", "10"], ["MIN 最小值", "0"], ["MAX 最大值", "20"], ["SUM 求和", "40"],
  ]) {
    await selectVisibleNOption(page, "lookup-aggregation", label);
    await page.getByTestId("lookup-preview-value").locator("code").filter({ hasText: new RegExp(`^${expected}$`) })
      .waitFor({ timeout: 30_000 });
    recorder.check(`完整集合 ${label} 预览为 ${expected}`, true);
  }
  await page.getByTestId("lookup-field-editor").screenshot({
    path: path.join(runtime.evidenceDir, "26-lookup-aggregation-editor.png"),
  });
  await page.getByTestId("lookup-editor-commit").click();
  await page.getByTestId("field-plan-button").click();
  await page.getByTestId("field-change-plan").waitFor({ timeout: 30_000 });
  await beginBridgeMessageCapture(page, ["field.change.apply", "operation.failed"]);
  await page.getByTestId("field-apply-button").click();
  const aggregationApplied = await waitForCapturedBridgeMessage(page, 60_000);
  if (aggregationApplied.type !== "field.change.apply" || aggregationApplied.payload?.error) {
    throw new Error(`lookup aggregation apply failed: ${JSON.stringify(aggregationApplied)}`);
  }
  await settleFieldSettingsAfterApply(page, aggregationApplied);
  await chooseTableAction(page, "refresh");
  await waitForLookupCellText(page, lookupFieldKey, "40");
  const savedAggregation = await rawBridgeRequest(page, "lookup.list", { collection: currentTableId });
  const sumDefinition = savedAggregation.payload.definitions.find(item => item.fieldKey === lookupFieldKey);
  recorder.check("保存汇总保持数字类型与规范 aggregation", sumDefinition.aggregation === "sum"
    && sumDefinition.outputType === "decimal" && sumDefinition.condition.distinct === false, { sumDefinition });
  await openFieldSettingsFromHeader(page, lookupFieldKey);
  await page.getByTestId("lookup-editor-entry").click();
  await page.getByTestId("lookup-preview-value").locator("code").filter({ hasText: /^40$/ })
    .waitFor({ timeout: 30_000 });
  recorder.check("重开编辑器保留 SUM 与权威预览", (await page.getByTestId("lookup-aggregation").innerText()).includes("SUM"));
  await page.getByTestId("lookup-editor-cancel").click();
  await closeFieldSettingsDrawer(page);

  const downstream = await createV2Field(page, currentTableId, "汇总翻倍", "formula", draft => {
    draft.formula = { language: "cel-v1", source: `${lookupFieldKey} * 2.0` };
    return draft;
  });
  const deadline = Date.now() + 30_000;
  let aggregateRows;
  do {
    aggregateRows = await rawBridgeRequest(page, "query.page", { tableId: currentTableId,
      query: { filters: [{ field: lookupFieldKey, operator: "gte", value: 40 }],
        sorts: [{ field: lookupFieldKey, direction: "desc" }], offset: 0, limit: 10 } });
    if (aggregateRows.payload?.rows?.[0]?.[downstream.physicalName] === 80) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  recorder.check("数值汇总可参与数字筛选排序与下游公式", aggregateRows.payload?.rows?.length === 1
    && aggregateRows.payload.rows[0][lookupFieldKey] === 40
    && aggregateRows.payload.rows[0][downstream.physicalName] === 80, { aggregateRows });
  await chooseTableAction(page, "refresh");
  await waitForLookupCellText(page, lookupFieldKey, "40");
  await page.screenshot({ path: path.join(runtime.evidenceDir, "26-lookup-aggregation-grid.png"), fullPage: true });
  await chooseTableAction(page, "export-csv");
  await page.getByTestId("export-lookup-panel").waitFor({ timeout: 60_000 });
  await page.getByTestId("export-lookup-confirm").click();
  let exportedRows = [];
  const exportDeadline = Date.now() + 60_000;
  do {
    try { exportedRows = parseCsv(await fs.readFile(path.join(runtime.controlsDir, "export-result.csv"), "utf8")); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
    if (exportedRows[0]?.includes(lookupFieldKey) && exportedRows.length > 1) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < exportDeadline);
  recorder.check("导出与网格及下游公式使用相同聚合值", exportedRows[1]?.[exportedRows[0]?.indexOf(lookupFieldKey)] === "40"
    && exportedRows[1]?.[exportedRows[0]?.indexOf(downstream.physicalName)] === "80", { exportedRows });
  await page.evaluate(acknowledgeRetiredLookupFailuresInPage, session);
}

async function selectTable(page, displayName) {
  const name = page.getByTestId("sidebar-table-name").filter({ hasText: displayName });
  await name.waitFor();
  await name.locator("xpath=ancestor::button").click();
  await page.getByTestId("table-summary").waitFor({ timeout: 30_000 });
}

async function createSingleFieldTable(page, displayName, fieldName, type) {
  const tableId = await createEmptyTable(page, displayName);
  const logicalType = type === "integer" ? "number" : type === "shortText" ? "text" : type;
  const field = await createV2Field(page, tableId, fieldName, logicalType, (draft) => {
    if (type === "integer") {
      draft.storage.options.onlyInt = true;
      draft.display.displayScale = 0;
    }
    return draft;
  });
  await closeFieldSettingsDrawer(page);
  return { tableId, field };
}

async function scenario07(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const attachmentTable = await createSingleFieldTable(
    page,
    "E2E Attachments",
    "Attachments",
    "file",
  );
  const tableId = attachmentTable.tableId;
  const attachmentField = attachmentTable.field.physicalName;
  await selectTable(page, "E2E Attachments");
  await insertRowFromToolbar(page);
  const cell = page.locator(`.tabulator-cell[tabulator-field="${attachmentField}"]`).first();
  await cell.waitFor({ timeout: 30_000 });
  const schema = await rawBridgeRequest(page, "schema.describe", {
    collection: tableId,
    requestGeneration: 7007,
    accepts: [
      "vibetable.relation-capabilities.v1",
      "vibetable.lookup-query.v1",
    ],
  });
  const attachmentColumn = schema.payload?.schema?.columns?.find(
    (column) => column.name === attachmentField,
  );
  const queried = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const recordId = queried.payload?.rows?.[0]?.id;
  if (
    schema.type !== "schema.describe"
    || attachmentColumn?.kind !== "attachment"
    || !attachmentColumn.fieldId
    || !recordId
  ) {
    throw new Error(`attachment schema or record identity was unavailable: ${JSON.stringify({
      schema,
      queried,
    })}`);
  }
  const attachmentParams = {
    tableId,
    recordId,
    fieldId: attachmentColumn.fieldId,
  };
  await cell.dblclick();
  const panel = page.getByTestId("attachment-panel");
  await panel.waitFor();

  const original = (await fs.readFile(
    path.join(runtime.controlsDir, "attachment-source.txt"),
    "utf8",
  )).trim();
  const replacement = (await fs.readFile(
    path.join(runtime.controlsDir, "attachment-replacement-source.txt"),
    "utf8",
  )).trim();
  await fs.copyFile(
    original,
    path.join(runtime.evidenceDir, "attachment-original.txt"),
  );
  await fs.copyFile(
    replacement,
    path.join(runtime.evidenceDir, "attachment-replacement.txt"),
  );
  const originalBytes = await fs.readFile(original);
  const replacementBytes = await fs.readFile(replacement);
  const expectedOriginalHash = sha256(originalBytes);
  const expectedReplacementHash = sha256(replacementBytes);
  await page.getByTestId("attachment-upload").click();
  await panel.waitFor({ state: "hidden", timeout: 30_000 });
  const uploaded = await waitForAttachmentList(
    page,
    attachmentParams,
    (attachments) => attachments.length === 1,
  );
  const uploadedFile = uploaded.payload.attachments[0];
  recorder.check("native attachment metadata exposes a logical file locator without per-file tickets",
    uploadedFile.tableId === tableId && uploadedFile.recordId === recordId
      && uploadedFile.fieldId === attachmentColumn.fieldId && typeof uploadedFile.storedName === "string"
      && !Object.hasOwn(uploadedFile, "downloadCapability") && !Object.hasOwn(uploadedFile, "protected"),
    { uploadedFile });
  recorder.check("uploaded attachment metadata matches the native file bytes",
    uploadedFile.originalName === path.basename(original)
      && uploadedFile.sha256 === expectedOriginalHash
      && uploadedFile.size === originalBytes.length,
  {
    uploadedFile,
    expectedOriginalHash,
    expectedSize: originalBytes.length,
  });
  const bridgeBeforeSidecarRestart = await waitForBridgeDiagnosticsToSettle(page);
  const failuresBeforeSidecarRestart = bridgeBeforeSidecarRestart?.failures ?? [];
  const pendingBeforeSidecarRestart = bridgeBeforeSidecarRestart?.pending ?? [];
  recorder.check(
    "attachment sidecar restart begins from a quiescent bridge",
    bridgeBeforeSidecarRestart !== null
      && failuresBeforeSidecarRestart.length === 0
      && pendingBeforeSidecarRestart.length === 0,
    {
      failures: failuresBeforeSidecarRestart,
      pending: pendingBeforeSidecarRestart,
    },
  );
  const recoveryFailureOwnerToken = `attachment-recovery-${crypto.randomUUID()}`;
  await page.evaluate(beginSidecarRecoveryNotificationFailureWindowInPage, {
    ownerToken: recoveryFailureOwnerToken,
    tableId,
  });
  let recoveryPrimaryError = null;
  try {
    const restart = await requestSidecarKill(runtime, "verify attachment survives sidecar restart");
    recorder.check("attachment restart terminated only the exact sidecar child",
      restart.processName === "vibetable-pb.exe", { restart });
    await waitForTableRecovery(
      page,
      "E2E Attachments",
      tableId,
      1,
      60_000,
      recoveryFailureOwnerToken,
    );
  } catch (error) {
    recoveryPrimaryError = error;
    throw error;
  } finally {
    try {
      await page.evaluate(releaseSidecarRecoveryNotificationFailureWindowInPage, {
        ownerToken: recoveryFailureOwnerToken,
      });
    } catch (cleanupError) {
      if (!attachCleanupFailure(
        recoveryPrimaryError,
        cleanupError,
        "sidecar recovery notification failure window cleanup also failed",
      )) {
        throw cleanupError;
      }
    }
  }
  const recovered = await waitForAttachmentList(
    page,
    attachmentParams,
    (attachments) => attachments.length === 1,
    60_000,
  );
  const recoveredFile = recovered.payload.attachments[0];
  recorder.check("attachment name, hash, and content length survived sidecar restart",
    recoveredFile.originalName === uploadedFile.originalName
      && recoveredFile.storedName === uploadedFile.storedName
      && recoveredFile.sha256 === expectedOriginalHash
      && recoveredFile.size === originalBytes.length,
  {
    uploadedFile,
    recoveredFile,
    expectedOriginalHash,
    expectedSize: originalBytes.length,
  });
  await cell.dblclick();
  await panel.waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("attachment-preview-0").waitFor({ timeout: 30_000 });
  await beginBridgeMessageCapture(page, ["file.previewRequested"]);
  await page.getByTestId("attachment-preview-0").click();
  const { previewArtifact, previewResult } = await waitForPublishedPreviewArtifact(
    runtime,
    expectedOriginalHash,
    originalBytes.length,
    page,
  );
  const preservedPreviewPath = path.join(
    runtime.evidenceDir,
    "attachment-preview-verified.txt",
  );
  await fs.writeFile(preservedPreviewPath, previewArtifact.bytes);
  recorder.check(
    "native attachment preview materialized the exact managed bytes",
    previewArtifact.sha256 === expectedOriginalHash
      && previewArtifact.size === originalBytes.length
      && sha256(await fs.readFile(preservedPreviewPath)) === expectedOriginalHash,
    {
      previewArtifact: {
        path: previewArtifact.path,
        size: previewArtifact.size,
        sha256: previewArtifact.sha256,
      },
      preservedPreviewPath: path.basename(preservedPreviewPath),
      expectedOriginalHash,
      expectedSize: originalBytes.length,
    },
  );
  recorder.check(
    "native attachment preview reaches one correlated capability outcome",
    previewResult.type === "file.previewRequested"
      && typeof previewResult.requestId === "string"
      && (previewResult.payload?.outcome === "opened"
        || (previewResult.payload?.outcome === "unavailable"
          && previewResult.payload?.reason === "PREVIEW_HANDLER_UNAVAILABLE")),
    { previewResult },
  );
  const savedAttachment = path.join(runtime.evidenceDir, "attachment-saved.txt");
  await fs.writeFile(path.join(runtime.controlsDir, "attachment-target.txt"), savedAttachment);
  await beginBridgeMessageCapture(page, ["file.downloadRequested", "operation.failed"]);
  await page.getByTestId("attachment-download-0").click();
  const savedReply = await waitForCapturedBridgeMessage(page);
  recorder.check("native attachment save reports completion after the exact bytes are committed",
    savedReply.type === "file.downloadRequested" && savedReply.payload?.outcome === "saved"
      && (await fs.readFile(savedAttachment)).equals(originalBytes), { savedReply });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "07-attachment-saved.png"), fullPage: true });
  await page.getByTestId("attachment-replace-0").click();
  await panel.waitFor({ state: "hidden", timeout: 30_000 });
  const replaced = await waitForAttachmentList(
    page,
    attachmentParams,
    (attachments) => attachments.length === 1
      && attachments[0]?.sha256 === expectedReplacementHash,
  );
  recorder.check("attachment replacement committed the replacement bytes",
    replaced.payload.attachments[0]?.originalName === path.basename(replacement)
      && replaced.payload.attachments[0]?.sha256 === expectedReplacementHash
      && replaced.payload.attachments[0]?.size === replacementBytes.length,
  {
    replacement: replaced.payload.attachments[0],
    expectedReplacementHash,
    expectedSize: replacementBytes.length,
  });

  // Closing the modal restores its trigger, but Tabulator may retain the
  // neighbouring identity cell as the active range after realtime refresh.
  // Select the attachment field explicitly so history is scoped correctly.
  await cell.click();
  const attachmentHistoryReply = await rawWorkspaceV2Request(
    page,
    "history.query",
    {
      collection: tableId,
      scope: "cell",
      itemId: recordId,
      field: attachmentField,
      search: "",
      dateFrom: null,
      dateTo: null,
      actorId: null,
      recordId: null,
      limit: 50,
      offset: 0,
      actions: [],
    },
  );
  const attachmentHistoryProbe = attachmentHistoryReply.result;
  const originalRevision = attachmentHistoryProbe.changeSets.find((changeSet) =>
    changeSet.scalarChanges?.some((change) =>
      change.field === attachmentField
        && String(change.after ?? "").includes(uploadedFile.storedName)),
  )?.rootRevisionId;
  if (!originalRevision) {
    throw new Error(
      `original attachment revision was not returned: ${JSON.stringify(attachmentHistoryProbe)}`,
    );
  }
  const replacementFile = replaced.payload.attachments[0];
  const replacementRevision = attachmentHistoryProbe.changeSets.find((changeSet) =>
    changeSet.scalarChanges?.some((change) =>
      change.field === attachmentField
        && String(change.after ?? "").includes(replacementFile.storedName)),
  )?.rootRevisionId;
  if (!replacementRevision || replacementRevision === originalRevision) {
    throw new Error(
      `replacement attachment revision was not returned: ${JSON.stringify(attachmentHistoryProbe)}`,
    );
  }
  const attachmentProductHistoryReply = await rawBridgeRequest(
    page,
    "history.queryRequested",
    {
      collection: tableId,
      scope: "cell",
      itemId: recordId,
      field: attachmentField,
      limit: 50,
      offset: 0,
      actions: [],
    },
    20_000,
    ["history.pageLoaded"],
  );
  const attachmentProductHistory = attachmentProductHistoryReply.payload;
  recorder.check(
    "host Product history query returns the same attachment revision",
    attachmentProductHistoryReply.type === "history.pageLoaded"
      && attachmentProductHistory?.collection === tableId
      && attachmentProductHistory?.scope === "cell"
      && attachmentProductHistory?.itemId === recordId
      && attachmentProductHistory?.field === attachmentField
      && attachmentProductHistory?.changeSets?.some((changeSet) =>
        changeSet.rootRevisionId === originalRevision),
    { attachmentProductHistoryReply, originalRevision },
  );
  const historyDrawerStartedAt = performance.now();
  await page.getByTestId("toolbar-history").click();
  await page.getByTestId("history-timeline").waitFor({ timeout: 30_000 });
  runtime.recordUiTiming(
    "history.drawer.initialLoad",
    performance.now() - historyDrawerStartedAt,
    { scope: "cell", scenario: "07-attachment-history" },
  );
  await page.getByTestId(`history-entry-${originalRevision}`).click();
  const restore = page.getByTestId(`history-preview-${originalRevision}`);
  await restore.waitFor();
  await restore.click();
  const restorePreview = page.getByTestId("restore-preview");
  await restorePreview.waitFor();
  const attachmentDiff = restorePreview.locator(".diff-row").filter({
    has: page.getByText("Attachments", { exact: true }),
  });
  const currentFile = await attachmentDiff.locator(".diff-value.before").innerText();
  const targetFile = await attachmentDiff.locator(".diff-value.after").innerText();
  recorder.check(
    "attachment restore preview identifies the original managed file through the product UI",
    currentFile === replacementFile.storedName && targetFile === uploadedFile.storedName
      && await page.getByTestId("restore-confirm").isEnabled(),
    { originalRevision, currentFile, targetFile, replacement: replacementFile.storedName, original: uploadedFile.storedName },
  );
  await beginBridgeMessageCapture(
    page,
    ["workspace.v2.response", "operation.failed"],
  );
  await page.getByTestId("restore-confirm").click();
  const appliedMessage = await waitForCapturedBridgeMessage(page);
  recorder.check(
    "attachment restore UI receives a coordinated Workspace V2 mutation receipt",
    appliedMessage.type === "workspace.v2.response"
      && appliedMessage.payload?.method === "history.applyRestore"
      && appliedMessage.payload?.ok === true
      && appliedMessage.payload?.result?.restoredToRevision === originalRevision
      && typeof appliedMessage.payload?.result?.newRevisionId === "string"
      && Number.isInteger(appliedMessage.payload?.result?.mutationRevision)
      && appliedMessage.payload.result.mutationRevision > 0,
    { appliedMessage, originalRevision },
  );
  await page.getByTestId("restore-preview").waitFor({ state: "hidden", timeout: 30_000 });
  const restored = await waitForAttachmentList(
    page,
    attachmentParams,
    (attachments) => attachments.length === 1
      && attachments[0]?.sha256 === expectedOriginalHash,
  );
  recorder.check("attachment revision restored the original name, hash, and content length",
    restored.payload.attachments[0]?.originalName === path.basename(original)
      && restored.payload.attachments[0]?.sha256 === expectedOriginalHash
      && restored.payload.attachments[0]?.size === originalBytes.length,
  {
    restored: restored.payload.attachments[0],
    expectedOriginalHash,
    expectedSize: originalBytes.length,
  });

  // The drawer uses the Workspace endpoint above. These existing public Host
  // events independently qualify the Go Product owner and its five-field result.
  const productPreviewReply = await rawBridgeRequest(
    page,
    "history.previewRestoreRequested",
    {
      collection: tableId,
      itemId: recordId,
      targetRevision: replacementRevision,
      scope: "cell",
      field: attachmentField,
    },
    20_000,
    ["history.restorePreviewReady"],
  );
  const productPreview = productPreviewReply.payload;
  recorder.check(
    "public Product restore preview targets the replacement attachment revision",
    productPreviewReply.type === "history.restorePreviewReady"
      && productPreview?.collection === tableId
      && productPreview?.itemId === recordId
      && productPreview?.targetRevision === replacementRevision
      && productPreview?.scope === "cell"
      && productPreview?.field === attachmentField
      && productPreview?.canApply === true
      && typeof productPreview?.token === "string"
      && productPreview.token.length > 0,
    { productPreviewReply, replacementRevision },
  );
  const afterProductPreview = await rawBridgeRequest(page, "file.list", attachmentParams);
  const unchangedFile = afterProductPreview.payload?.attachments?.[0];
  recorder.check(
    "public Product restore preview leaves the current attachment unchanged",
    afterProductPreview.payload?.attachments?.length === 1
      && unchangedFile?.storedName === restored.payload.attachments[0].storedName
      && unchangedFile?.sha256 === expectedOriginalHash
      && unchangedFile?.size === originalBytes.length,
    { afterProductPreview, current: restored.payload.attachments[0] },
  );
  const productAppliedReply = await rawBridgeRequest(
    page,
    "history.applyRestoreRequested",
    { collection: tableId, itemId: recordId, token: productPreview.token },
    20_000,
    ["history.restoreApplied"],
  );
  const productApplied = productAppliedReply.payload;
  recorder.check(
    "public Product restore returns its typed result without a Workspace receipt field",
    productAppliedReply.type === "history.restoreApplied"
      && productApplied?.collection === tableId
      && productApplied?.itemId === recordId
      && productApplied?.restoredToRevision === replacementRevision
      && typeof productApplied?.newRevisionId === "string"
      && productApplied.newRevisionId.length > 0
      && productApplied.newRevisionId !== replacementRevision
      && !Object.hasOwn(productApplied, "mutationRevision")
      && typeof productApplied.item?.[attachmentField] === "string"
      && productApplied.item[attachmentField].length > 0,
    { productAppliedReply, replacementRevision, replacementFile },
  );
  // Restoring stages a fresh managed file. Its current stored name comes from
  // the committed Product row, while table/record/field and content stay bound.
  const productStoredName = productApplied.item[attachmentField];
  const productRestored = await waitForAttachmentList(
    page,
    attachmentParams,
    (attachments) => attachments.length === 1
      && attachments[0]?.storedName === productStoredName,
  );
  const productRestoredFile = productRestored.payload.attachments[0];
  recorder.check(
    "public Product restore binds its committed row to authoritative attachment metadata",
    productRestoredFile.tableId === tableId
      && productRestoredFile.recordId === recordId
      && productRestoredFile.fieldId === attachmentColumn.fieldId
      && productRestoredFile.storedName === productStoredName
      && productRestoredFile.originalName === replacementFile.originalName
      && productRestoredFile.sha256 === expectedReplacementHash
      && productRestoredFile.size === replacementBytes.length,
    { productRestoredFile, replacementFile, expectedSize: replacementBytes.length },
  );
  await page.locator(".n-drawer-header__close").last().click();
  await cell.dblclick();
  await panel.waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("attachment-remove-0").click();
  await beginBridgeMessageCapture(page, ["file.removeRequested", "operation.failed"]);
  await page.locator(".n-popconfirm").getByRole("button", { name: /^(移除|Remove)$/ }).click();
  const removedReply = await waitForCapturedBridgeMessage(page);
  recorder.check("attachment removal reaches its correlated native mutation receipt",
    removedReply.type === "file.removeRequested" && !removedReply.payload?.error, { removedReply });
  await page.getByTestId("attachment-remove-0").waitFor({ state: "hidden", timeout: 30_000 });
  await panel.getByRole("button", { name: /^(关闭|Close)$/ }).click();
  await panel.waitFor({ state: "hidden", timeout: 30_000 });
  const removed = await waitForAttachmentList(page, attachmentParams, (attachments) => attachments.length === 0);
  recorder.check("attachment removal leaves the authoritative field empty and the saved copy intact",
    removed.payload.attachments.length === 0
      && (await fs.readFile(savedAttachment)).equals(originalBytes), { removed });
  await cell.click();
  await page.getByTestId("toolbar-history").click();
  await page.getByTestId("history-timeline").waitFor({ timeout: 30_000 });
  await namedRevisionJourney(page, recorder, runtime);
}

async function namedRevisionJourney(page, recorder, runtime) {
  await page.locator(".n-drawer-header__close").last().click();
  const table = await createSingleFieldTable(page, "E2E Named Revisions", "Title", "text");
  await selectTable(page, "E2E Named Revisions");
  // The first insert replaces the empty-table UI. A completed click alone
  // does not mean the write or that transition has finished.
  for (const expectedRows of [1, 2]) {
    const capture = await page.evaluate(installTableMutationReceiptCaptureInPage,
      { requestType: "table.insertRowRequested" });
    await insertRowFromToolbar(page);
    const receipt = await waitForCapturedBridgeMessage(page, 30_000, capture);
    recorder.check(`named revision seed row ${expectedRows} has a committed native receipt`,
      receipt.type === "table.rowsInserted" && receipt.payload?.rowKey !== undefined,
      { receipt });
    await waitForVisibleRowCount(page, expectedRows);
  }
  const cell = page.locator(`.tabulator-cell[tabulator-field="${table.field.physicalName}"]`).first();
  const edit = async (value) => {
    const editor = await beginCellEdit(cell);
    await editor.fill(value);
    const capture = await page.evaluate(installTableMutationReceiptCaptureInPage, { requestType: "table.updateCellRequested" });
    await editor.press("Enter");
    const terminal = await waitForCapturedBridgeMessage(page, 30_000, capture);
    if (terminal.type !== "table.editCommitted" || terminal.payload?.storedValue !== value) {
      throw new Error(`named revision edit failed: ${JSON.stringify(terminal)}`);
    }
  };
  const openNamed = async () => {
    await cell.click({ button: "right" });
    await page.getByText("查看此行历史", { exact: true }).click();
    await page.getByTestId("named-revisions").waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("named-reload").waitFor({ state: "visible" });
  };
  const clickTerminal = async (method, trigger) => {
    await beginBridgeMessageCapture(page, [method, "operation.failed"]);
    await trigger();
    const reply = await waitForCapturedBridgeMessage(page);
    if (reply.type !== method || reply.payload?.error) throw new Error(`named revision ${method}: ${JSON.stringify(reply)}`);
    return reply.payload;
  };
  await edit("Named original");
  await openNamed();
  await page.getByTestId("named-name").locator("input").fill("Release candidate");
  const created = await clickTerminal("version.create", () => page.getByTestId("named-create").click());
  recorder.check("single-record UI names the actual audited record", typeof created.id === "string"
    && created.name === "Release candidate" && created.revision.length > 0, { created });
  await page.locator(".n-drawer-header__close").last().click();
  await edit("Changed after naming");
  await openNamed();
  await selectVisibleNOption(page, "named-select", "Release candidate");
  const compared = await clickTerminal("version.compare", () => page.getByTestId("named-compare").click());
  recorder.check("named UI comparison binds both CAS revisions and original record value",
    compared.versionId === created.id && compared.versionRevision === created.revision
      && compared.differences?.[table.field.physicalName]?.main === "Changed after naming"
      && compared.differences?.[table.field.physicalName]?.version === "Named original", { compared });
  const scopedRows = await rawBridgeRequest(page, "query.page", {
    tableId: table.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const other = scopedRows.payload?.rows?.find((row) => row.id !== compared.itemId);
  if (!other?.id) {
    throw new Error(`named revision isolation requires a second actual record: ${JSON.stringify(scopedRows)}`);
  }
  const otherList = await rawBridgeRequest(page, "version.list", { collection: table.tableId, itemId: other.id });
  const otherCompare = await rawBridgeRequest(page, "version.compare", {
    collection: table.tableId, itemId: other.id, versionId: created.id,
  });
  recorder.check("another actual record cannot list or compare this named revision",
    otherList.payload?.versions?.length === 0 && otherCompare.payload?.error?.code === "version_not_found",
    { otherId: other.id, otherList, otherCompare });
  await page.locator(".n-drawer-header__close").last().click();
  await edit("Changed after comparison");
  const stalePromote = await rawBridgeRequest(page, "version.promote", {
    collection: table.tableId, itemId: compared.itemId, versionId: created.id,
    expectedRevision: compared.versionRevision, mainHash: compared.mainHash, operationId: crypto.randomUUID(),
  });
  const afterRejected = await rawBridgeRequest(page, "query.page", {
    tableId: table.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  recorder.check("main record CAS rejects an old named comparison without overwriting the later edit",
    stalePromote.payload?.error?.code === "version_main_conflict"
      && afterRejected.payload?.rows?.find((row) => row.id === compared.itemId)?.[table.field.physicalName] === "Changed after comparison",
    { stalePromote, afterRejected });
  await openNamed();
  await selectVisibleNOption(page, "named-select", "Release candidate");
  await clickTerminal("version.compare", () => page.getByTestId("named-compare").click());
  await page.screenshot({ path: path.join(runtime.evidenceDir, "07-named-comparison.png"), fullPage: true });
  const promoted = await clickTerminal("version.promote", async () => {
    await page.getByTestId("named-promote").click();
    await page.locator(".n-popconfirm").getByRole("button", { name: "恢复此修订", exact: true }).click();
  });
  recorder.check("named UI restore returns the committed audited row", promoted.promoted === created.id
    && promoted.result?.item?.[table.field.physicalName] === "Named original"
    && typeof promoted.result?.newRevisionId === "string", { promoted });
  const saved = await clickTerminal("version.save", () => page.getByTestId("named-save").click());
  const before = await rawBridgeRequest(page, "version.list", { collection: table.tableId, itemId: compared.itemId });
  const persisted = before.payload?.versions?.find((item) => item.id === created.id);
  recorder.check("named UI refresh preserves key/name and advances the audit pointer revision",
    saved.saved === created.id && persisted?.key === created.key && persisted?.name === created.name
      && persisted?.revision === saved.metadataRevision, { saved, persisted });
  await page.locator(".n-drawer-header__close").last().click();
  await waitForBridgeDiagnosticsToSettle(page);
  const session = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  await openWorkspaceCenterFromSwitcher(page);
  const center = page.getByTestId("workspace-center");
  const closed = await replicaUiMethod(page, recorder, "workspace.close", () =>
    center.getByRole("button", { name: /关闭当前工作区|Close current workspace/ }).click());
  recorder.check("named revision workspace closes through the UI", closed.result.state === "closed", { closed });
  const opened = await activateWorkspaceThroughUi(page, {
    method: "workspace.open",
    activate: () => center.getByRole("button", { name: /E2E Product Workspace/ }).click(),
  });
  recorder.check("named revision UI reopens the same workspace in a fresh session",
    opened.session.workspaceId === session.workspaceId && opened.session.sessionEpoch > session.sessionEpoch,
    { opened, session });
  await selectTable(page, "E2E Named Revisions");
  await openNamed();
  const reopened = await clickTerminal("version.list", () => page.getByTestId("named-reload").click());
  recorder.check("fresh named UI list preserves complete entries after workspace reopen",
    JSON.stringify(reopened.versions) === JSON.stringify(before.payload.versions), { before: before.payload, reopened });
  await selectVisibleNOption(page, "named-select", "Release candidate");
  const freshCompare = await clickTerminal("version.compare", () => page.getByTestId("named-compare").click());
  recorder.check("fresh named UI compare verifies persisted record data and revision",
    freshCompare.versionRevision === saved.metadataRevision && Object.keys(freshCompare.differences).length === 0, { freshCompare });
  await clickTerminal("version.delete", async () => {
    await page.getByTestId("named-delete").click();
    await page.locator(".n-popconfirm").getByRole("button", { name: "删除", exact: true }).click();
  });
  const final = await clickTerminal("version.list", () => page.getByTestId("named-reload").click());
  recorder.check("named UI deletion is absent from a fresh authority list", final.versions.length === 0, { final });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "07-named-revisions.png"), fullPage: true });
}

async function scenario08(page, recorder) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const staleTable = await createSingleFieldTable(page, "E2E Stale Conflict", "Value", "json");
  const tableId = staleTable.tableId;
  const valueField = staleTable.field.physicalName;
  await selectTable(page, "E2E Stale Conflict");
  await insertRowFromToolbar(page);
  const cell = page.locator(`.tabulator-cell[tabulator-field="${valueField}"]`).first();
  await cell.waitFor({ timeout: 30_000 });
  await page.waitForFunction(
    field => document.querySelector(
      `.tabulator-cell[tabulator-field="${field}"]`,
    )?.getAttribute("aria-haspopup") === "dialog",
    valueField,
    { timeout: 30_000 },
  );

  const queried = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const pageResult = queried.payload;
  const row = pageResult?.rows?.[0];
  if (!row?.id || !row.__vibetableDigest || !pageResult?.snapshot?.schemaRevision) {
    throw new Error(`query.page omitted stale-edit guards: ${JSON.stringify(queried)}`);
  }
  // The real JSON editor captures the original value/digest when opened. Its
  // modal draft survives a same-table realtime refresh, so Save can exercise
  // a stale user edit without racing Tabulator's inline-editor teardown.
  const staleValue = { value: "stale-user-write" };
  const competitorValue = { value: "competitor-write" };
  await cell.press("Enter");
  await page.getByTestId("json-editor-modal").waitFor();
  await page.getByTestId("json-editor-input").fill(JSON.stringify(staleValue));
  const competitorRequestId = await beginRawBridgeRequest(page, "mutation.apply", {
    contractVersion: "2.0",
    requestId: "e2e-stale-competitor",
    idempotencyKey: "e2e-stale-competitor",
    tableId,
    schemaRevision: pageResult.snapshot.schemaRevision,
    operations: [{
      kind: "update",
      recordId: row.id,
      values: { [valueField]: competitorValue },
      expectedDigest: row.__vibetableDigest,
    }],
    actor: { type: "user", id: "e2e-competitor", displayName: "E2E competitor" },
    expectedRevision: null,
    expectedDigest: null,
  });
  const competitor = await waitForRawBridgeRequest(page, competitorRequestId);
  recorder.check("competing edit committed from the same closed product bridge",
    isAppliedMutationResponse(competitor), { competitor });
  // Let the competitor's realtime invalidation finish its authoritative table
  // refresh before starting the deliberately stale request. Otherwise the
  // workspace generation can change while UpdateCellAsync is in flight and
  // correctly discard an old in-flight request, making this conflict
  // assertion race the refresh rather than exercise the conflict boundary.
  await page.waitForFunction(
    ({ field, value }) => Array.from(
      document.querySelectorAll(`.tabulator-cell[tabulator-field="${field}"]`),
    ).some((node) => node.querySelector(".vt-json-value")?.getAttribute("title") === JSON.stringify(value)),
    { field: valueField, value: competitorValue },
    { timeout: 30_000 },
  );
  await page.getByTestId("json-editor-modal").waitFor();
  recorder.check("the stale user draft survives the competing authoritative refresh",
    isDeepStrictEqual(
      JSON.parse(await page.getByTestId("json-editor-input").inputValue()), staleValue,
    ));
  await beginBridgeMessageCapture(page, ["table.editRejected"]);
  await page.getByTestId("json-editor-save").click();
  const rejected = await waitForCapturedBridgeMessage(page);
  const owner = await page.evaluate(requestId => (
    window.__vibetableE2EBridgeDiagnostics?.requests?.find(item => (
      item.requestId === requestId && item.requestType === "table.updateCellRequested"
    )) ?? null
  ), rejected.requestId);
  recorder.check(
    "stale renderer mutation was rejected by the product table boundary",
    rejected.type === "table.editRejected"
      && typeof rejected.requestId === "string"
      && rejected.requestId.length > 0
      && owner !== null
      && rejected.payload?.kind === "edit_conflict",
    { rejected, owner },
  );
  const conflict = page.getByTestId("edit-rejection-notice");
  await conflict.waitFor({ timeout: 30_000 });
  const conflictText = await conflict.innerText();
  const localizedConflictVisible = conflictText.trim().length > 0
    && await page.getByTestId("edit-rejection-reload").isVisible()
    && !(await page.getByTestId("table-error-overlay").isVisible().catch(() => false));
  recorder.check("stale UI edit produced an explicit, user-visible conflict",
    localizedConflictVisible
      && /changed|conflict|stale|digest|更新|变更|冲突/i.test(conflictText), { conflictText });
  const authoritative = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  recorder.check("the authoritative competing value survives the rejected user edit",
    isDeepStrictEqual(
      authoritative.payload?.rows?.find(item => item.id === row.id)?.[valueField], competitorValue,
    ), { authoritative });
}

async function requestPackagedProcessKill(runtime, action, reason) {
  const requestPath = path.join(runtime.evidenceDir, "fault-request.json");
  const resultPath = path.join(runtime.evidenceDir, "fault-result.json");
  const requestId = crypto.randomUUID();
  await fs.writeFile(requestPath, `${JSON.stringify({
    requestId,
    action,
    reason,
    requestedAt: new Date().toISOString(),
  }, null, 2)}\n`, "utf8");
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const result = JSON.parse(await fs.readFile(resultPath, "utf8"));
      if (result.requestId !== requestId) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      if (result.status !== "completed") {
        throw new Error(`${action} fault request failed: ${JSON.stringify(result)}`);
      }
      return result;
    } catch (error) {
      if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Python orchestrator did not acknowledge the ${action} fault request`);
}

async function observePackagedPythonCount(runtime, expected) {
  const observed = await requestPackagedProcessKill(runtime, "observe-processes", "verify lazy Python topology");
  const members = observed.members;
  const count = name => members.filter(member => member.processName.toLowerCase() === name).length;
  if (!Array.isArray(members) || members.some(member => member.identityVerified !== true)
    || count("vibetable.next.exe") !== 1 || count("vibetable-pb.exe") !== 1
    || count("vibetable-backend.exe") !== expected) {
    throw new Error(`unexpected lazy Python Job topology: ${JSON.stringify(observed)}`);
  }
  return observed;
}

function verifiedProcessMembers(members) {
  if (!Array.isArray(members)
    || members.some(member => member?.identityVerified !== true
      || typeof member?.processName !== "string" || !member.processName)) {
    throw new Error(
      `process member observation is not a verified legal snapshot: ${JSON.stringify(members)}`,
    );
  }
  return members;
}

// Fail closed like observePackagedPythonCount: counting requires a verified
// legal snapshot, so missing evidence can never read as zero processes.
function countProcessMembers(members, processName) {
  const lowered = processName.toLowerCase();
  return verifiedProcessMembers(members)
    .filter(member => member.processName.toLowerCase() === lowered).length;
}

// Wait until one exact Job-scoped PID disappears. The bounded poll observes
// that transition without inventing retries:
// an observation failure or an unverifiable snapshot is an evidence gap that
// propagates immediately, and a missing members list is never read as exit.
async function waitForPackagedMemberExit(runtime, pid, timeoutMs = 10_000) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`packaged member pid must be a positive integer: ${pid}`);
  }
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastObserved = null;
  while (Date.now() < deadline) {
    const observed = await requestPackagedProcessKill(
      runtime,
      "observe-processes",
      `verify member ${pid} exited`,
    );
    if (!Array.isArray(observed.members)
      || observed.members.some(member => member.identityVerified !== true)) {
      throw new Error(
        `packaged member observation is not a verified legal snapshot: ${JSON.stringify(observed)}`,
      );
    }
    if (!observed.members.some(member => member.pid === pid)) {
      return { pid, elapsedMs: Date.now() - startedAt, snapshot: observed };
    }
    lastObserved = observed;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(
    `packaged member ${pid} did not exit within ${timeoutMs}ms: ${JSON.stringify(lastObserved)}`,
  );
}

async function listRetainedPluginPackages(workspaceRoot) {
  // VIBETABLE_STATE_DIR is <workspace>/.vibetable/data/state, so the retained
  // package cache is that state root's plugin-packages directory.
  const cacheDirectory = path.join(
    String(workspaceRoot), ".vibetable", "data", "state", "plugin-packages",
  );
  const entries = await fs.readdir(cacheDirectory);
  return {
    cacheDirectory,
    packages: entries.filter(name => name.endsWith(".vtplugin")).sort(),
    entries: entries.sort(),
  };
}

function findCatalogEntry(catalogPayload, pluginId) {
  return (Array.isArray(catalogPayload) ? catalogPayload : [])
    .find(entry => entry?.pluginId === pluginId) ?? null;
}

// Ordinary-business scenarios whose real product flows must complete without
// ever starting an on-demand Worker. Scenarios that deliberately wake Python
// (import/export/data IO/plugin actions/explicit probes) must never be listed
// here; their topology is asserted inside their own flows instead.
const ORDINARY_WORKER_FREE_SCENARIOS = new Set([
  "01-offline-first-start",
  // 02-all-field-schema 在流内（首次导出前）执行同一 zero-worker 契约；
  // 它的导出段刻意唤醒 Python，按本集合规则不得列入公共 dispatch 断言。
  "03-schema-errors",
  "05-formula-lifecycle",
  "06-relation-fanout",
  "08-stale-conflict",
  "45-common-field-display",
]);

// One closed-set topology observation at the common dispatch entry: after a
// listed scenario's real business completes, the packaged Job must hold
// exactly one Host and one Go sidecar, and zero Python backend / plugin Node
// processes. Reuses the fail-closed observe-processes member contract.
async function assertOrdinaryWorkerFreeTopology(recorder, runtime, scenarioId) {
  const observed = await requestPackagedProcessKill(
    runtime,
    "observe-processes",
    `verify ${scenarioId} completed without worker processes`,
  );
  recorder.check(
    `${scenarioId} finished with one Host, one sidecar and zero worker processes`,
    countProcessMembers(observed.members, "vibetable.next.exe") === 1
      && countProcessMembers(observed.members, "vibetable-pb.exe") === 1
      && countProcessMembers(observed.members, "vibetable-backend.exe") === 0
      && countProcessMembers(observed.members, "node.exe") === 0,
    { observed },
  );
}

async function requestSidecarKill(runtime, reason) {
  return requestPackagedProcessKill(runtime, "kill-sidecar", reason);
}

async function waitForMutationBarrier(runtime, timeoutMs = 60_000) {
  const readyPath = path.join(runtime.controlsDir, "mutation-barrier.ready.json");
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const ready = JSON.parse(await fs.readFile(readyPath, "utf8"));
      if (
        Number.isInteger(ready.pid)
        && ready.pid > 0
        && ready.point === "after_record"
      ) {
        return ready;
      }
      lastError = new Error(`invalid mutation barrier payload: ${JSON.stringify(ready)}`);
    } catch (error) {
      if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`mutation barrier was not reached after the first transactional record write: ${lastError}`);
}

async function chooseTableAction(page, key) {
  const labels = {
    "export-csv": /\(\.csv\)$/i,
    "export-xlsx": /\(\.xlsx\)$/i,
    refresh: /刷新|Refresh/i,
  };
  if (!labels[key]) throw new Error(`missing table action mapping: ${key}`);
  const trigger = key.startsWith("export-") ? "table-export-data" : "toolbar-more";
  await page.getByTestId(trigger).click();
  const option = page.locator(".n-dropdown-option-body:visible")
    .filter({ hasText: labels[key] })
    .last();
  await option.waitFor();
  // Toolbar commands stay disabled while the grid schema context is still
  // loading; naive-ui silently swallows clicks on disabled option bodies and
  // keeps the menu open, so wait for the option to become actionable.
  await page.waitForFunction(
    (element) => !element.className.includes("n-dropdown-option-body--disabled"),
    await option.elementHandle(),
    { timeout: 30_000 },
  );
  await option.click();
}

async function waitForTableRecovery(
  page,
  displayName,
  tableId,
  expectedRows,
  timeoutMs = 60_000,
  recoveryFailureOwnerToken = null,
) {
  const deadline = Date.now() + timeoutMs;
  const recoveryReads = new SidecarRecoveryReadWindow({
    deadlineAt: deadline,
    observeTerminal: (requestId, observationMs) =>
      observeRawBridgeRequest(page, requestId, observationMs),
    releaseRequest: requestId => releaseRawBridgeRequest(page, requestId),
    acknowledge: response => acknowledgeExpectedBridgeFailure(page, response),
  });
  let lastError;
  let primaryError = null;
  try {
    while (Date.now() < deadline) {
      try {
        const retry = page.getByTestId("connection-retry");
        if (await retry.isVisible().catch(() => false)) await retry.click();
        const name = page.getByTestId("sidebar-table-name").filter({ hasText: displayName });
        if (await name.isVisible().catch(() => false)) {
          const tableButton = name.locator("xpath=ancestor::button");
          if (await tableButton.getAttribute("aria-current") !== "page") {
            await tableButton.click();
          }
        }
        await page.waitForTimeout(750);
        const count = await page.locator(".tabulator-row").count();
        const requestId = await beginRawBridgeRequest(page, "query.page", {
          tableId,
          query: { filters: [], sorts: [], offset: 0, limit: 100 },
        });
        recoveryReads.own(requestId);
        const backend = await recoveryReads.observe(requestId);
        if (backend === null) {
          lastError = new Error(
            `query.page observation expired during sidecar recovery: ${requestId}`,
          );
          continue;
        }
        const backendRows = backend.type === "query.page"
          && Array.isArray(backend.payload?.rows)
          ? backend.payload.rows.length
          : null;
        if (
          count === expectedRows
          && backendRows === expectedRows
          && typeof backend.payload?.snapshot?.schemaRevision === "string"
        ) {
          const errorOverlay = page.getByTestId("table-error-overlay");
          if (await errorOverlay.isVisible().catch(() => false)) {
            await name.locator("xpath=ancestor::button").click();
            await errorOverlay.waitFor({ state: "hidden", timeout: 10_000 });
            await page.waitForTimeout(250);
          }
          const recoveredCount = await page.locator(".tabulator-row").count();
          if (recoveredCount === expectedRows) {
            // Go page/schema reads can recover before the fixed Host/Python binding.
            // Keep this read under the same deadline and terminal ownership window.
            if (Date.now() >= deadline) {
              throw new SidecarRecoveryContractError("sidecar recovery deadline expired");
            }
            const fieldRequestId = await beginRawBridgeRequest(
              page, "field.recycleBin.list", { tableId },
            );
            recoveryReads.own(fieldRequestId, "field.recycleBin.list");
            const fields = await recoveryReads.observe(fieldRequestId);
            if (fields?.type !== "field.recycleBin.list") {
              lastError = new Error("Go field recycle-bin read did not recover");
              continue;
            }
            // Recycle-bin moved to Go in #343, so it no longer proves that
            // the rotated Python client and native Host gateways are current.
            // The import preview refreshes Python/PB schema, then rejects an
            // impossible revision before any file or preview plan is created.
            const pythonRequestId = await beginRawBridgeRequest(
              page, pythonRecoveryReadinessMethod, pythonRecoveryReadinessParams(tableId),
            );
            recoveryReads.own(pythonRequestId, pythonRecoveryReadinessMethod);
            const pythonReady = await recoveryReads.observe(pythonRequestId);
            if (!isPythonRecoveryReady(pythonReady)) {
              lastError = new Error("Host/Python binding did not recover");
              continue;
            }
            await recoveryReads.settle();
            if (recoveryFailureOwnerToken !== null) {
              const failureWindow = await page.evaluate(
                settleSidecarRecoveryNotificationFailureWindowInPage,
                { ownerToken: recoveryFailureOwnerToken, deadlineAt: deadline },
              );
              if (failureWindow.state !== "settled") {
                throw new SidecarRecoveryContractError(
                  `sidecar recovery notification failure window did not settle: ${failureWindow.state}`,
                );
              }
            }
            return recoveredCount;
          }
        }
        lastError = new Error(`table did not recover: ${JSON.stringify({
          tableId,
          observedUiRows: count,
          observedBackendRows: backendRows,
          expectedRows,
          backendType: backend.type,
        })}`);
      } catch (error) {
        if (error instanceof SidecarRecoveryContractError) throw error;
        lastError = error;
      }
    }
    throw lastError ?? new Error("table did not recover");
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await recoveryReads.close();
    } catch (cleanupError) {
      if (!attachCleanupFailure(
        primaryError,
        cleanupError,
        "sidecar recovery cleanup also failed",
      )) {
        throw cleanupError;
      }
    }
  }
}

async function waitForStableGridState(
  page,
  {
    expectedRows,
    matchingCell = null,
    expectedMatchingCells = null,
    timeoutMs = 30_000,
    stableForMs = 1_000,
  },
) {
  const deadline = Date.now() + timeoutMs;
  let stableSince = null;
  let lastEvidence = null;
  const recentSamples = [];
  while (Date.now() < deadline) {
    const observedAt = Date.now();
    const rowCount = await page.locator(".tabulator-row").count();
    const matchingCellCount = matchingCell === null
      ? null
      : await matchingCell.count();
    lastEvidence = {
      observedAt,
      rowCount,
      matchingCellCount,
    };
    recentSamples.push(lastEvidence);
    if (recentSamples.length > 20) recentSamples.shift();
    const reachedExpectedState = rowCount === expectedRows
      && (
        expectedMatchingCells === null
        || matchingCellCount === expectedMatchingCells
      );
    if (reachedExpectedState) {
      stableSince ??= observedAt;
      if (observedAt - stableSince >= stableForMs) {
        return {
          ...lastEvidence,
          stableForMs,
          recentSamples,
        };
      }
    } else {
      stableSince = null;
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`grid did not reach a stable expected state: ${JSON.stringify({
    expectedRows,
    expectedMatchingCells,
    timeoutMs,
    stableForMs,
    lastEvidence,
    recentSamples,
  })}`);
}

async function waitForStableGridRowCount(page, expectedRows, timeoutMs = 30_000) {
  const evidence = await waitForStableGridState(page, {
    expectedRows,
    timeoutMs,
  });
  return evidence.rowCount;
}

async function waitForActiveTableBackend(page, tableId, expectedRows, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastResponse;
  while (Date.now() < deadline) {
    try {
      lastResponse = await rawBridgeRequest(page, "query.page", {
        tableId,
        query: { filters: [], sorts: [], offset: 0, limit: 100 },
      });
    } catch {
      // The host is intentionally restarting. Keep the selected table intact
      // and retry only the closed read contract; never click/reselect the UI.
      await page.waitForTimeout(250);
      continue;
    }
    if (
      lastResponse.type === "query.page"
      && lastResponse.payload?.rows?.length === expectedRows
      && lastResponse.payload?.snapshot?.schemaRevision
    ) {
      return lastResponse.payload;
    }
    if (!await acknowledgeExpectedSidecarRecoveryFailure(
      lastResponse,
      response => acknowledgeExpectedBridgeFailure(page, response),
    )) {
      throw new SidecarRecoveryContractError(`unexpected recovery terminal: ${JSON.stringify(lastResponse)}`);
    }
    await page.waitForTimeout(250);
  }
  throw new Error(`active table backend did not recover: ${JSON.stringify(lastResponse)}`);
}

async function scenario09(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const importTable = await createSimpleTable(page, "E2E Atomic Import", "Value");
  const tableId = importTable.tableId;
  const valueField = importTable.field.physicalName;
  await selectTable(page, "E2E Atomic Import");

  const rows = [valueField];
  // The release criterion is a 1k-row atomic paste/import. MutationKernel
  // deliberately caps one transaction at 1000 operations, so exercise that
  // boundary instead of an unsupported request rejected before the barrier.
  for (let index = 0; index < 1_000; index += 1) rows.push(`row-${index}`);
  await fs.writeFile(
    path.join(runtime.controlsDir, "import-source.csv"),
    `${rows.join("\n")}\n`,
    "utf8",
  );
  await page.getByTestId("table-import-data").click();
  const importFaultCapture = await beginImportFaultOutcomeCapture(page);
  let importFaultPrimaryError = null;
  let confirmation;
  let barrier;
  let fault;
  let rowCount;
  try {
    confirmation = await confirmImportPreview(page);
    const importTask = await importFaultCapture.waitForCreatedTask();
    barrier = await waitForMutationBarrier(runtime);
    const faultDeadline = Date.now() + 60_000;
    await importFaultCapture.openFaultWindow({ deadlineAt: faultDeadline });
    fault = await requestSidecarKill(runtime, "interrupt active 1k-row import");
    const verifiedFault = fault.status === "completed"
      && fault.processName === "vibetable-pb.exe"
      && fault.pid === barrier.pid
      && barrier.point === "after_record";
    recorder.check("the exact sidecar was killed after its first uncommitted transactional record write",
      verifiedFault,
    { fault, barrier, confirmation, importTask });
    const failedUi = await waitForFailedImportUi(page, faultDeadline);
    recorder.check("faulted import reports a non-busy, dismissible failure and enables a new import",
      failedUi.errorLength > 0
        && failedUi.confirmEnabled
        && failedUi.cancelEnabled
        && failedUi.newImportAvailable
        && failedUi.cancelTaskAvailable === false,
      failedUi,
    );
    rowCount = await waitForTableRecovery(
      page,
      "E2E Atomic Import",
      tableId,
      0,
      Math.max(1, faultDeadline - Date.now()),
    );
    const outcome = await importFaultCapture.settle({
      deadlineAt: faultDeadline,
      fault,
      barrier,
    });
    if (outcome.kind === "expected-bridge-failure") {
      await acknowledgeExpectedBridgeFailure(page, outcome.failure);
    }
  } catch (error) {
    importFaultPrimaryError = error;
    throw error;
  } finally {
    try {
      await importFaultCapture.release();
    } catch (cleanupError) {
      if (!attachCleanupFailure(
        importFaultPrimaryError,
        cleanupError,
        "import fault outcome capture cleanup also failed",
      )) throw cleanupError;
    }
  }
  recorder.check("failed import exposed no partially committed records in the UI", rowCount === 0);
  const historyDeadline = Date.now() + 30_000;
  let history;
  do {
    try {
      history = await rawWorkspaceV2Request(page, "history.query", {
        collection: tableId,
        scope: "table",
        itemId: null,
        field: null,
        search: "",
        dateFrom: null,
        dateTo: null,
        actorId: null,
        actions: [],
        recordId: null,
        limit: 100,
        offset: 0,
      });
      break;
    } catch {
      history = null;
    }
    await page.waitForTimeout(250);
  } while (Date.now() < historyDeadline);
  const historyPage = history?.result;
  recorder.check("failed import exposed no partially committed audit entries",
    history !== null
      && historyPage?.collection === tableId
      && historyPage?.scope === "table"
      && historyPage?.total === 0
      && Array.isArray(historyPage?.changeSets)
      && historyPage.changeSets.length === 0
      && typeof historyPage?.capabilityHash === "string"
      && historyPage.capabilityHash.length > 0
      && typeof historyPage?.schemaRevision === "string"
      && historyPage.schemaRevision.length > 0,
  { history });
  const storageProof = await requestStorageProof(
    runtime,
    tableId,
  );
  recorder.check(
    "read-only database proof found zero records, audit, idempotency, and outbox rows",
    storageProof.database?.readOnly === true
      && storageProof.counts?.records === 0
      && storageProof.counts?.audit === 0
      && storageProof.counts?.idempotency === 0
      && storageProof.counts?.outbox === 0,
    { storageProof },
  );
}

async function pasteBridgeRequest(page, type, payload, responseType) {
  return page.evaluate(({ type, payload, responseType }) => new Promise((resolve, reject) => {
    const operationId = crypto.randomUUID();
    // Match pasteService's notify protocol: success is an uncorrelated event.
    // Giving it a requestId would leave a request the Host never promises to reply to.
    const scope = window.__vibetableE2EWorkspaceWirePort.reserve(operationId);
    const webview = window.chrome.webview;
    const finish = (error, message) => {
      clearTimeout(timer);
      webview.removeEventListener("message", handler);
      if (error) reject(error); else resolve(message.payload);
    };
    const handler = (event) => {
      let message = event.data;
      if (typeof message === "string") {
        try { message = JSON.parse(message); } catch { return; }
      }
      if (message?.type === "operation.failed" && message.requestId == null) {
        finish(new Error(`${type} failed: ${JSON.stringify(message.payload)}`));
      } else if (message?.type === responseType && message.payload?.collection === payload.collection) {
        finish(null, message);
      }
    };
    const timer = setTimeout(() => finish(new Error(`${type} timed out`)), 20_000);
    webview.addEventListener("message", handler);
    webview.postMessage({ type, payload, scope });
  }), { type, payload, responseType });
}

async function scenario10(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const realtimeTable = await createSimpleTable(page, "E2E Realtime Recovery", "Value");
  const tableId = realtimeTable.tableId;
  const valueField = realtimeTable.field.physicalName;
  await selectTable(page, "E2E Realtime Recovery");
  await insertRowFromToolbar(page);
  await page.locator(".tabulator-row").first().waitFor({ timeout: 30_000 });
  const baselineRowCount = await waitForStableGridRowCount(page, 1);
  recorder.check(
    "baseline row is visible exactly once",
    baselineRowCount === 1,
    { baselineRowCount },
  );
  recorder.check("ordinary workspace open, query and edit keep zero Python children", true,
    await observePackagedPythonCount(runtime, 0));
  const sidecarRecoveryStarted = performance.now();
  const fault = await requestPackagedProcessKill(
    runtime,
    "kill-sidecar",
    "exercise realtime disconnect and catch-up",
  );
  recorder.check("only the exact child PocketBase process was terminated", fault.processName === "vibetable-pb.exe", {
    fault,
  });
  const recovered = await waitForActiveTableBackend(
    page,
    tableId,
    1,
  );
  runtime.recordUiTiming(
    "recovery.sidecar.killToReadableTable", performance.now() - sidecarRecoveryStarted,
  );
  const activeSidebarTable = page
    .getByTestId("sidebar-table-name")
    .filter({ hasText: "E2E Realtime Recovery" })
    .locator("xpath=ancestor::button");
  recorder.check(
    "the original table selection stayed active through sidecar restart",
    await activeSidebarTable.getAttribute("aria-current") === "page"
      && (await page.getByTestId("toolbar-table-title").innerText())
        .includes("E2E Realtime Recovery"),
  );
  const mutation = await rawBridgeRequest(page, "mutation.apply", {
    contractVersion: "2.0",
    requestId: "e2e-realtime-after-restart",
    idempotencyKey: "e2e-realtime-after-restart",
    tableId,
    schemaRevision: recovered.snapshot.schemaRevision,
    operations: [{
      kind: "insert",
      recordId: null,
      values: { [valueField]: "after-reconnect" },
    }],
    actor: { type: "user", id: "e2e-realtime", displayName: "E2E realtime" },
    expectedRevision: null,
    expectedDigest: null,
  });
  recorder.check(
    "post-restart mutation committed through the closed product bridge",
    mutation.type === "mutation.apply" && mutation.payload?.status === "applied",
    { mutation },
  );
  const newCell = page.locator(`.tabulator-cell[tabulator-field="${valueField}"]`)
    .filter({ hasText: "after-reconnect" });
  await newCell.waitFor({ timeout: 30_000 });
  const stableGrid = await waitForStableGridState(page, {
    expectedRows: 2,
    matchingCell: newCell,
    expectedMatchingCells: 1,
    stableForMs: 1_500,
  });
  recorder.check(
    "reconnected SSE refreshed the still-active grid exactly once without table re-selection",
    stableGrid.rowCount === 2 && stableGrid.matchingCellCount === 1,
    { stableGrid },
  );

  recorder.check("Go recovery and editing keep zero Python children", true,
    await observePackagedPythonCount(runtime, 0));
  const lazySession = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  await fs.writeFile(path.join(runtime.controlsDir, "python-start-fail-once.request"), "fail before spawn\n", "utf8");
  const firstPython = await rawBridgeRequest(page, pythonRecoveryReadinessMethod, pythonRecoveryReadinessParams(tableId));
  recorder.check("first explicit Python request reports the injected pre-spawn failure",
    firstPython.type === "operation.failed" && firstPython.payload?.code === "PRODUCT_DATA_FAILED", { firstPython });
  await acknowledgeExpectedBridgeFailure(page, firstPython);
  const afterFailure = await waitForActiveTableBackend(page, tableId, 2);
  const unchangedSession = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  recorder.check("failed lazy start leaves Go and workspace identity usable",
    afterFailure.rows.length === 2 && unchangedSession.workspaceId === lazySession.workspaceId
      && unchangedSession.sessionEpoch === lazySession.sessionEpoch,
    { lazySession, unchangedSession, processes: await observePackagedPythonCount(runtime, 0) });
  const pythonReady = await rawBridgeRequest(page, pythonRecoveryReadinessMethod, pythonRecoveryReadinessParams(tableId));
  recorder.check("a new explicit request starts Python and returns the exact schema rejection",
    isPythonRecoveryReady(pythonReady), { pythonReady, processes: await observePackagedPythonCount(runtime, 1) });

  const pasteRowId = mutation.payload.affectedRows[0].recordId;
  const pasteRequest = {
    collection: tableId,
    schemaRevision: recovered.snapshot.schemaRevision,
    selection: { rowKeys: [pasteRowId] },
    startCell: { rowKey: pasteRowId, column: valueField },
    cells: [[{ rowIndex: 0, columnIndex: 0, column: valueField,
      rawValue: "paste-after-python-exit", parsedValue: null }]],
  };
  const retainedPaste = await pasteBridgeRequest(
    page, "table.previewPasteRequested", pasteRequest, "table.pastePreviewReady",
  );
  recorder.check("paste preview is held by Go before Python exits",
    retainedPaste.summary.updateRows === 1 && retainedPaste.summary.errorCount === 0
      && retainedPaste.token.consumed === false, { retainedPaste });

  const backendSourceSession = await page.evaluate(
    () => window.__vibetableE2EBridgeDiagnostics?.workspaceSession ?? null,
  );
  const backendRecoveryStarted = performance.now();
  const backendFault = await requestPackagedProcessKill(
    runtime,
    "kill-backend",
    "exercise supported workspace reopen after packaged backend exit",
  );
  recorder.check(
    "only the exact packaged Python backend process was terminated",
    backendFault.processName === "vibetable-backend.exe",
    { backendFault },
  );
  const retainedApply = await pasteBridgeRequest(page, "table.applyPasteRequested", {
    collection: tableId, token: retainedPaste.token.token,
    idempotencyKey: "paste-plan-survives-python-exit",
  }, "table.pasteApplied");
  recorder.check("the same Go paste plan commits after the exact Python child exits",
    retainedApply.outcome === "committed"
      && retainedApply.updatedRowKeys.length === 1
      && retainedApply.updatedRowKeys[0] === pasteRowId, { retainedApply });
  const afterPythonPaste = await pasteBridgeRequest(
    page, "table.previewPasteRequested", pasteRequest, "table.pastePreviewReady",
  );
  recorder.check("new paste previews remain available without Python in the same session",
    afterPythonPaste.schemaRevision === retainedPaste.schemaRevision
      && afterPythonPaste.summary.errorCount === 0
      && afterPythonPaste.token.token !== retainedPaste.token.token, { afterPythonPaste });
  const pasteRows = await rawBridgeRequest(page, "query.page", {
    tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  recorder.check("Go authority contains the confirmed post-Python paste value",
    pasteRows.type === "query.page"
      && pasteRows.payload.rows.find((row) => row.id === pasteRowId)?.[valueField]
        === "paste-after-python-exit", { pasteRows });

  await beginWritableWorkspaceBootstrapCapture(
    page,
    backendSourceSession.sessionEpoch,
    "workspace.open",
  );
  const closeStarted = performance.now();
  const closed = await rawLifecycleWorkspaceV2Request(
    page,
    "workspace.close",
    { reason: "user" },
    60_000,
  );
  recorder.check(
    "the faulted backend session closed through the supported workspace lifecycle",
    closed.result?.state === "closed" && closed.result?.workspaceId === null,
    { closed },
  );
  runtime.recordUiTiming(
    "recovery.workspace.closeAfterBackendExit", performance.now() - closeStarted,
  );
  await openWorkspaceCenterFromSwitcher(page);
  const workspaceCenter = page.getByTestId("workspace-center");
  const workspace = workspaceCenter.getByRole("button", { name: /E2E Product Workspace/ });
  await workspace.waitFor({ state: "visible", timeout: 30_000 });
  const recoveryCapture = await page.evaluateHandle(() => {
    const capture = { evidence: null };
    const webview = window.chrome.webview;
    const listener = (event) => {
      let message = event.data;
      if (typeof message === "string") {
        try { message = JSON.parse(message); } catch { return; }
      }
      if (message?.type !== "realtime.recovered") return;
      const payload = message.payload;
      capture.evidence = {
        valid: payload?.contractVersion === "2.0" && payload?.topic === "realtime.recovered"
          && Array.isArray(payload.activeFormulaTasks) && Array.isArray(payload.terminalNotifications),
        activeCount: Array.isArray(payload?.activeFormulaTasks) ? payload.activeFormulaTasks.length : null,
        terminalCount: Array.isArray(payload?.terminalNotifications) ? payload.terminalNotifications.length : null,
      };
      webview.removeEventListener("message", listener);
    };
    webview.addEventListener("message", listener);
    return { capture, release: () => webview.removeEventListener("message", listener) };
  });
  const reopenStarted = performance.now();
  let recoveredBootstrap;
  let recoveryError = null;
  try {
    await workspace.click();
    recoveredBootstrap = await waitForCapturedBridgeMessage(page, 60_000);
    await page.waitForFunction((handle) => handle.capture.evidence !== null, recoveryCapture,
      { timeout: 60_000 });
    const recovery = await recoveryCapture.evaluate((handle) => handle.capture.evidence);
    recorder.check("the reopened epoch received the complete Go recovery shape through Host",
      recovery.valid, recovery);
  } catch (error) {
    recoveryError = error;
    throw error;
  } finally {
    try {
      try { await recoveryCapture.evaluate((handle) => handle.release()); }
      finally { await recoveryCapture.dispose(); }
    } catch (cleanupError) {
      if (!attachCleanupFailure(recoveryError, cleanupError, "recovery capture cleanup also failed")) {
        throw cleanupError;
      }
    }
  }
  const recoveredSession = recoveredBootstrap.payload.session;
  recorder.check(
    "reopening after packaged backend exit published a fresh writable session epoch",
    recoveredSession.workspaceId === backendSourceSession.workspaceId
      && recoveredSession.state === "openedWritable"
      && recoveredSession.writable === true
      && recoveredSession.sessionEpoch > backendSourceSession.sessionEpoch,
    { backendSourceSession, recoveredSession },
  );

  // A reopened workspace has a new sidecar owner; an old unconsumed plan
  // must fail instead of attaching to the new session or repeating a write.
  // The reopened sidecar rejects the stale token with paste_token_unknown,
  // which Host Apply maps to a correlated table.editRejected reply
  // (mutation_validation, notSubmitted); table.pasteApplied stays wired so a
  // wrongly attached plan fails this check fast instead of timing out.
  const retiredPaste = await rawBridgeRequest(page, "table.applyPasteRequested", {
    collection: tableId, token: afterPythonPaste.token.token,
    idempotencyKey: "paste-plan-from-retired-session",
  }, 20_000, ["table.pasteApplied", "table.editRejected"]);
  recorder.check("reopening retires the previous sidecar's unconsumed paste plan",
    retiredPaste.type === "table.editRejected"
      && retiredPaste.payload?.kind === "mutation_validation"
      && retiredPaste.payload?.code === "paste_token_unknown"
      && retiredPaste.payload?.operation === "applyPaste"
      && retiredPaste.payload?.notSubmitted === true
      && /paste token not found/i.test(retiredPaste.payload?.message ?? ""), { retiredPaste });
  // table.editRejected is a structured product rejection, not a bridge
  // operation.failed, so diagnostics record no expected failure to acknowledge.

  const writableSessionObserved = performance.now();
  runtime.recordUiTiming(
    "recovery.workspace.reopenAfterBackendExit", writableSessionObserved - reopenStarted,
  );
  runtime.recordUiTiming(
    "recovery.backend.killToWritableSession", writableSessionObserved - backendRecoveryStarted,
  );

  const retentionBeforeStaleWrite = (
    await rawWorkspaceV2Request(page, "retention.get", {})
  ).result;
  const staleRepositoryLimit = retentionBeforeStaleWrite.repositoryLimitBytes === 1024 ** 3
    ? 2 * 1024 ** 3
    : 1024 ** 3;
  const staleBackendWrite = await requestWithStaleWorkspaceScope(
    page,
    "retention.update",
    {
      expectedRevision: retentionBeforeStaleWrite.policyRevision,
      snapshotDays: retentionBeforeStaleWrite.snapshotDays,
      snapshotCount: retentionBeforeStaleWrite.snapshotCount,
      snapshotBuckets: retentionBeforeStaleWrite.snapshotBuckets,
      fileRevisionDays: retentionBeforeStaleWrite.fileRevisionDays,
      fileRevisionCount: retentionBeforeStaleWrite.fileRevisionCount,
      fileRevisionBuckets: retentionBeforeStaleWrite.fileRevisionBuckets,
      repositoryLimitBytes: staleRepositoryLimit,
    },
    backendSourceSession,
  );
  recorder.check(
    "the retired backend epoch cannot write into the recovered session",
    (staleBackendWrite.type === "operation.failed"
        || staleBackendWrite.type === "workspace.v2.response")
      && staleBackendWrite.payload?.error?.code === "workspace.session_stale",
    { staleBackendWrite },
  );
  await acknowledgeExpectedBridgeFailure(page, staleBackendWrite);
  const retentionAfterStaleWrite = (
    await rawWorkspaceV2Request(page, "retention.get", {})
  ).result;
  recorder.check(
    "the rejected old-epoch write left the recovered workspace policy unchanged",
    retentionAfterStaleWrite.policyRevision === retentionBeforeStaleWrite.policyRevision
      && retentionAfterStaleWrite.repositoryLimitBytes
        === retentionBeforeStaleWrite.repositoryLimitBytes,
    { retentionBeforeStaleWrite, retentionAfterStaleWrite },
  );

  const afterBackendRecovery = await rawBridgeRequest(
    page,
    "mutation.apply",
    {
      contractVersion: "2.0",
      requestId: "e2e-after-backend-recovery",
      idempotencyKey: "e2e-after-backend-recovery",
      tableId,
      schemaRevision: recovered.snapshot.schemaRevision,
      operations: [{
        kind: "insert",
        recordId: null,
        values: { [valueField]: "after-backend-recovery" },
      }],
      actor: { type: "user", id: "e2e-backend-recovered", displayName: "E2E backend recovered" },
      expectedRevision: null,
      expectedDigest: null,
    },
  );
  recorder.check(
    "the fresh backend session accepts a new product mutation",
    afterBackendRecovery.type === "mutation.apply"
      && afterBackendRecovery.payload?.status === "applied",
    { afterBackendRecovery },
  );
  await page.getByTestId("nav-tables").click();
  await selectTable(page, "E2E Realtime Recovery");
  const recoveredCell = page.locator(`.tabulator-cell[tabulator-field="${valueField}"]`)
    .filter({ hasText: "after-backend-recovery" });
  await recoveredCell.waitFor({ timeout: 30_000 });
  recorder.check(
    "the recovered-session write is visible exactly once after backend recovery",
    await recoveredCell.count() === 1,
    { recoveredCellCount: await recoveredCell.count() },
  );
}

// This fixture uses real isolated surfaces and Host file grants with scoped test-mode pickers.
async function openMutationBoundary(page) {
  await page.locator(".action-row").filter({ hasText: "open-boundary" }).locator("button.run-button").click();
  const frame = page.frameLocator(".surface-shell iframe");
  await frame.locator("#status").filter({ hasText: /^ready$/u }).waitFor({ timeout: 30_000 });
  return frame;
}

async function mutationBoundaryFiles(page, recorder, runtime, frame) {
  const readControl = path.join(runtime.controlsDir, "attachment-replacement-source.txt");
  const writeControl = path.join(runtime.controlsDir, "attachment-target.txt");
  const previousRead = await fs.readFile(readControl);
  let previousWrite;
  try { previousWrite = await fs.readFile(writeControl); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  try {
    // Existing Host test-mode pickers accept these fixed synthetic paths. Actual
    // owned Windows picker UIA/SendInput remains the independent S52 CI gate.
    await fs.writeFile(readControl, `${path.join(runtime.controlsDir, "52-input.csv")}\n`);
    await fs.writeFile(writeControl, `${path.join(runtime.controlsDir, "52-output.bin")}\n`);
    await frame.locator("#files").click();
    await frame.locator("#result").filter({ hasText: '"status":"succeeded"' }).waitFor({ timeout: 30_000 });
    const receipt = JSON.parse(await frame.locator("#result").innerText());
    const input = await fs.readFile(path.join(runtime.controlsDir, "52-input.csv"));
    const output = await fs.readFile(path.join(runtime.controlsDir, "52-output.bin"));
    recorder.check("scoped test-mode Host file grants preserve exact bytes without disclosing paths",
      receipt.bytes === input.length && input.equals(output)
        && !JSON.stringify(receipt).includes(runtime.controlsDir), { receipt, picker: "Host test-mode controls" });
  } finally {
    await fs.writeFile(readControl, previousRead);
    if (previousWrite === undefined) await fs.rm(writeControl, { force: true });
    else await fs.writeFile(writeControl, previousWrite);
  }
}

async function waitForPluginTerminal(page, taskId) {
  const deadline = Date.now() + 30_000;
  let task;
  do {
    task = (await rawBridgeRequest(page, "plugin.task.get", { taskId })).payload;
    if (["succeeded", "failed", "cancelled", "aborted"].includes(task?.state)) return task;
    await page.waitForTimeout(100);
  } while (Date.now() < deadline);
  throw new Error(`native plugin task did not settle: ${JSON.stringify(task)}`);
}

// #572: the bounded audit summary chain must terminate without duplicates
// or leaked details.
async function collectPluginAuditSummaryPages(webPage, projectKey, pluginId) {
  const events = [];
  const seen = new Set();
  let cursor = null;
  for (let index = 0; index < 50; index += 1) {
    const reply = (await rawBridgeRequest(webPage, "plugin.audit.page", { projectKey, pluginId, cursor })).payload;
    if (!Array.isArray(reply?.events)
      || (reply.nextCursor !== null && typeof reply.nextCursor !== "string"))
      throw new Error(`plugin.audit.page returned an invalid page: ${JSON.stringify(reply).slice(0, 400)}`);
    for (const event of reply.events) {
      if (!event.eventId || "details" in event)
        throw new Error(`plugin.audit.page returned malformed summary metadata: ${JSON.stringify(event).slice(0, 400)}`);
      if (seen.has(event.eventId))
        throw new Error(`plugin.audit.page duplicated event ${event.eventId}`);
      seen.add(event.eventId);
      events.push(event);
    }
    if (reply.nextCursor === null) return { events, pages: index + 1 };
    cursor = reply.nextCursor;
  }
  throw new Error("plugin.audit.page cursor chain did not terminate");
}

// Wait for each page to settle so pending RPCs cannot look like missing controls.
async function pageThroughAuditHistory(page) {
  const settle = () => page.waitForFunction(() => {
    const section = document.querySelector(".audit-log");
    if (!section) return false;
    const text = section.textContent ?? "";
    if (text.includes("正在加载审计记录…")) return false;
    const more = document.querySelector('[data-testid="plugin-audit-more"]');
    return text.includes("已加载全部审计记录。")
      || document.querySelector('[data-testid="plugin-audit-retry"]') !== null
      || (more instanceof HTMLButtonElement && !more.disabled);
  }, undefined, { timeout: 30_000 });
  const renderedIds = () => page.locator(".audit-log article[data-audit-event-id]")
    .evaluateAll(rows => rows.map(row => row.getAttribute("data-audit-event-id")));
  await settle();
  let pages = 1;
  for (;;) {
    const sectionText = await page.locator(".audit-log").innerText();
    if (sectionText.includes("已加载全部审计记录。"))
      return { pages, renderedIds: await renderedIds() };
    if (await page.getByTestId("plugin-audit-retry").count())
      throw new Error(`audit paging surfaced a failure: ${sectionText.trim()}`);
    await page.getByTestId("plugin-audit-more").click();
    await settle();
    pages += 1;
    if (pages > 20) throw new Error("audit load-more chain did not terminate");
  }
}

async function scenario11(page, recorder, _network, runtime) {
  const databaseOpened = await waitForShell(page, recorder, { requireDatabaseOpened: true });
  const projectKey = databaseOpened.payload.projectKey.trim();
  await exerciseSdkExamples(page, recorder, runtime, projectKey, {
    createSimpleTable, createV2Field, applyProductMutation, rawBridgeRequest, selectTable,
    beginBridgeMessageCapture, waitForCapturedBridgeMessage,
  });
  await page.getByTestId("nav-tables").click();
  const pluginTable = await createSimpleTable(page, "E2E Plugin Target", "value");
  await selectTable(page, "E2E Plugin Target");
  await page.getByTestId("nav-plugins").click();
  await page.getByTestId("plugin-install-folder").click();
  const installPlan = page.getByTestId("plugin-install-plan");
  await installPlan.waitFor({ timeout: 30_000 });
  recorder.check("plugin permission and install plan was shown before approval",
    (await installPlan.innerText()).includes("E2E"), { installPlan: await installPlan.innerText() });
  await beginBridgeMessageCapture(page, ["plugin.install.commit", "operation.failed"]);
  await page.getByTestId("plugin-install-commit").click();
  const committed = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("native boundary package commits before lifecycle enable", committed.type === "plugin.install.commit", { committed });
  const pluginId = "com.vibetable.e2e.mutation-boundary";
  const pluginRow = page.locator("button.plugin-row").filter({ hasText: pluginId });
  await pluginRow.waitFor({ timeout: 60_000 }); await pluginRow.click();
  const toggle = page.getByTestId("plugin-toggle");
  const settledToggle = async (enabled) => page.waitForFunction(enabled => {
    const lifecycleToggle = document.querySelector('[data-testid="plugin-toggle"]');
    const runButton = document.querySelector(".action-row button.run-button");
    return lifecycleToggle instanceof HTMLButtonElement && runButton instanceof HTMLButtonElement
      && lifecycleToggle.classList.contains("enabled") === enabled
      && !lifecycleToggle.disabled && runButton.disabled === !enabled;
  }, enabled);
  await settledToggle(true); await toggle.click(); await settledToggle(false);
  recorder.check("installed plugin can be disabled through its lifecycle UI", await page.locator(".action-row button.run-button").first().isDisabled());
  await toggle.click(); await settledToggle(true);
  recorder.check("disabled plugin can be explicitly enabled again", await page.locator(".action-row button.run-button").first().isEnabled());
  let frame = await openMutationBoundary(page);
  await mutationBoundaryFiles(page, recorder, runtime, frame);
  const rows = async () => (await rawBridgeRequest(page, "query.page", {
    tableId: pluginTable.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 },
  })).payload.totalRows;
  await beginBridgeMessageCapture(page, ["plugin.task.changed"]);
  await frame.locator("#allowed").click();
  const started = (await waitForCapturedBridgeMessage(page, 30_000)).payload.snapshot;
  const successfulTask = await waitForPluginTerminal(page, started.taskId);
  await frame.locator("#result").filter({ hasText: '"status":"succeeded"' }).waitFor({ timeout: 30_000 });
  recorder.check("ordinary create uses a Host task and commits exactly one row without a permission prompt",
    successfulTask.state === "succeeded" && successfulTask.collection === pluginTable.tableId
      && await rows() === 1 && await page.locator(".host-confirmation").isHidden(), { successfulTask });
  await waitForDurableActionTerminal(page, rawBridgeRequest, {
    projectKey, pluginId, runId: successfulTask.runId, taskId: started.taskId,
    decision: "approved", until: Date.now() + 30000, recorder,
  });
  const rejectDelete = async () => {
    const result = await nativePluginInput(runtime, "click", "plugin-confirm-reject", "rejected");
    recorder.check("the owned native confirmation rejects deletion with real input",
      result.status === "completed" && result.input === "SendInput", { result });
  };
  for (const decision of ["rejected", "cancelled"]) {
    await beginBridgeMessageCapture(page, ["plugin.interaction.requested"]);
    await frame.locator("#delete").click();
    const pending = (await waitForCapturedBridgeMessage(page, 30_000)).payload.snapshot;
    const confirmation = page.locator(".host-confirmation");
    await confirmation.waitFor({ timeout: 30_000 });
    const taskId = await page.locator(".host-runtime").filter({ has: confirmation }).getAttribute("data-task-id");
    const before = (await rawBridgeRequest(page, "plugin.task.get", { taskId })).payload;
    recorder.check(`destructive ${decision} requires a Host-owned confirmation for the actual row`,
      before.collection === pluginTable.tableId && before.runId === pending.runId
        && pending.pendingConfirmation.risk === "destructive"
        && pending.pendingConfirmation.preview.affectedCount === 1
        && pending.pendingConfirmation.preview.sampleRows[0]?.kind === "delete", { pending });
    if (decision === "rejected") await rejectDelete();
    else await frame.locator("#cancel").click();
    const task = await waitForPluginTerminal(page, taskId);
    await frame.locator("#result").filter({ hasText: '"kind":"delete"' }).waitFor({ timeout: 30_000 });
    recorder.check(`destructive ${decision} preserves the original row`,
      task.state === "cancelled" && await rows() === 1, { task });
    await waitForDurableActionTerminal(page, rawBridgeRequest, {
      projectKey, pluginId, runId: task.runId, taskId, decision, until: Date.now() + 30000, recorder,
    });
    const summary = await collectPluginAuditSummaryPages(page, projectKey, pluginId);
    recorder.check(`destructive ${decision} appears in the bounded audit summary`,
      summary.events.some(event => event.eventType === "action" && event.runId === task.runId && event.outcome === decision)
        && summary.events.every(event => !("details" in event)), { summary });
  }
  await frame.locator("#denied").click();
  await frame.locator("#result").filter({ hasText: '"status":"failed"' }).waitFor({ timeout: 30_000 });
  const denied = JSON.parse(await frame.locator("#result").innerText());
  recorder.check("unknown field preview is rejected before a mutation can be submitted",
    denied.status === "failed" && await rows() === 1, { denied });
  await page.getByRole("button", { name: "关闭插件页面", exact: true }).click();
  // #572: grow the history past one fixed page through the formal lifecycle
  // write path the toggle UI uses, then page the real audit section with the
  // real 加载更多 control and bind the rendered rows to the durable ids.
  let lifecycleEntry = findCatalogEntry(
    (await rawBridgeRequest(page, "plugin.catalog.list", { projectKey })).payload, pluginId);
  if (!lifecycleEntry?.installationId) throw new Error("plugin installation identity is required for multi-page audit paging");
  for (let toggleIndex = 0; toggleIndex < 60; toggleIndex += 1) {
    lifecycleEntry = (await rawBridgeRequest(page, "plugin.lifecycle.setEnabled", {
      projectKey,
      pluginId,
      enabled: lifecycleEntry.status !== "enabled",
      installationId: lifecycleEntry.installationId,
      expectedRevision: lifecycleEntry.revision,
    })).payload;
  }
  if (lifecycleEntry.status !== "enabled") throw new Error("multi-page audit paging must leave the plugin enabled");
  await pluginRow.click(); // Reopen the first page of the grown history.
  const uiPaging = await pageThroughAuditHistory(page);
  const completeAudit = (await rawBridgeRequest(page, "plugin.audit.list", { projectKey, pluginId })).payload;
  const summaryChain = await collectPluginAuditSummaryPages(page, projectKey, pluginId);
  recorder.check("multi-page audit history pages through the real load-more control to the durable identities",
    summaryChain.pages > 1
      && uiPaging.pages > 1
      && new Set(uiPaging.renderedIds).size === uiPaging.renderedIds.length
      && isDeepStrictEqual([...uiPaging.renderedIds].sort(), completeAudit.map(event => event.eventId).sort())
      && summaryChain.events.length === completeAudit.length
      && isDeepStrictEqual(summaryChain.events.map(event => event.eventId).sort(),
        completeAudit.map(event => event.eventId).sort())
      && completeAudit.some(event => event.eventType === "enable" || event.eventType === "disable"),
    { summaryPages: summaryChain.pages, uiPages: uiPaging.pages, rendered: uiPaging.renderedIds.length,
      durableEvents: completeAudit.length });
  const settledAuditState = page.locator(".audit-log .audit-state").filter({ hasText: /已加载全部审计记录。|加载更多/u });
  await settledAuditState.waitFor({ timeout: 30_000 });
  recorder.check("plugin center renders bounded audit summaries with an explicit end state",
    (await page.locator(".audit-log article").count()) > 0
      && (await settledAuditState.innerText()).trim().length > 0);
  const sourceControl = path.join(runtime.controlsDir, "plugin-source.txt");
  const installedSource = (await fs.readFile(sourceControl, "utf8")).trim();
  const invalidUpgrade = path.join(runtime.controlsDir, "invalid-plugin-upgrade");
  await fs.cp(installedSource, invalidUpgrade, { recursive: true });
  await fs.writeFile(path.join(invalidUpgrade, "manifest.json"), "{ invalid manifest\n", "utf8");
  await fs.writeFile(sourceControl, `${invalidUpgrade}\n`, "utf8");
  await beginBridgeMessageCapture(page, ["operation.failed"]);
  await page.getByTestId("plugin-upgrade").click();
  const upgradeFailure = page.locator(".global-error[role='alert']");
  await upgradeFailure.waitFor({ state: "visible", timeout: 30_000 });
  const invalidUpgradeFailure = await waitForCapturedBridgeMessage(page, 30_000);
  await acknowledgeExpectedBridgeFailure(page, invalidUpgradeFailure);
  recorder.check("invalid upgrade source is rejected without replacing the installation",
    (await upgradeFailure.innerText()).trim().length > 0
      && await page.getByTestId("plugin-install-plan").isHidden()
      && (await page.locator(".status-strip").innerText()).includes("1.0.0"));
  await fs.writeFile(sourceControl, `${installedSource}\n`, "utf8");

  // The package BFF no longer owns this execution. Its exit must not invent an unknown commit.
  frame = await openMutationBoundary(page);
  await beginBridgeMessageCapture(page, ["plugin.interaction.requested"]);
  await frame.locator("#delete").click();
  const pending = (await waitForCapturedBridgeMessage(page, 30_000)).payload.snapshot;
  const pendingConfirmation = page.locator(".host-confirmation");
  await pendingConfirmation.waitFor({ timeout: 30_000 });
  const pendingTaskId = await page.locator(".host-runtime").filter({ has: pendingConfirmation }).getAttribute("data-task-id");
  const killed = await requestPackagedProcessKill(runtime, "kill-backend", "retired-plugin-package-bff");
  await waitForPackagedMemberExit(runtime, killed.pid);
  const stillPending = (await rawBridgeRequest(page, "plugin.task.get", { taskId: pendingTaskId })).payload;
  recorder.check("package BFF exit preserves the native pending confirmation identity",
    stillPending.state === "running" && stillPending.runId === pending.runId
      && await pendingConfirmation.isVisible(), { stillPending, interactionId: pending.pendingConfirmation.interactionId });
  await rejectDelete();
  const rejected = await waitForPluginTerminal(page, pendingTaskId);
  const retainedSuccess = (await rawBridgeRequest(page, "plugin.task.get", { taskId: successfulTask.taskId })).payload;
  recorder.check("native confirmation stays usable and successful results remain sticky after BFF exit",
    rejected.state === "cancelled" && retainedSuccess.state === "succeeded" && await rows() === 1, { rejected, retainedSuccess });
  await page.getByRole("button", { name: "关闭插件页面", exact: true }).click();
  await openMutationBoundary(page);
  const topology = await requestPackagedProcessKill(runtime, "observe-processes", "surface runs without business processes");
  recorder.check("surface reopen starts neither Python nor Node after package BFF exit",
    countProcessMembers(topology.members, "vibetable-backend.exe") === 0
      && countProcessMembers(topology.members, "node.exe") === 0, { topology });
  await page.getByRole("button", { name: "关闭插件页面", exact: true }).click();
  const catalog = (await rawBridgeRequest(page, "plugin.catalog.list", { projectKey })).payload;
  const entry = findCatalogEntry(catalog, pluginId);
  recorder.check("installed plugin remains authoritative after package BFF exit",
    entry?.status === "enabled" && /^sha256:[0-9a-f]{64}$/u.test(entry.packageHash), { entry });
  const session = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  return { workspaceId: session.workspaceId, projectKey, pluginId, tableId: pluginTable.tableId,
    packageHash: entry.packageHash, legacyPackage: path.join(runtime.controlsDir, "legacy-worker.vtplugin") };
}

async function rebuildWorkspaceSearchAndWaitForTerminal(page, timeout = 120_000) {
  await beginWorkspaceV2MethodCapture(page, "workspaceSearch.rebuild");
  await page.getByTestId("workspace-search-rebuild").click();
  const response = await waitForCapturedBridgeMessage(page, 30_000);
  const accepted = response.payload?.result;
  if (response.payload?.ok !== true
    || accepted?.state !== "building"
    || !Number.isInteger(accepted.generation)) {
    throw new Error(`WorkspaceSearch rebuild was not accepted: ${JSON.stringify(response)}`);
  }

  return waitForWorkspaceSearchRebuildTerminal(page, accepted, timeout);
}

// The restored-search attachment miss has been intermittent in packaged runs.
// Capture one bounded, read-only snapshot of the restored attachment, target
// record, and index state so a failure report can separate derived indexing
// from actual data loss. It never rebuilds or retries the search, and a
// diagnostic that cannot be collected becomes an explicit gap instead of
// replacing the original search failure.
async function collectRestoredSearchDiagnostics(page, attachmentParams, tableId) {
  const diagnostics = { attachmentList: null, targetRecord: null, searchIndex: null, gaps: [] };
  const collect = async (key, request) => {
    try {
      diagnostics[key] = await request();
    } catch (error) {
      diagnostics.gaps.push(`${key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  await collect("attachmentList", () => rawBridgeRequest(page, "file.list", attachmentParams));
  await collect("targetRecord", () => rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  }));
  await collect("searchIndex", () => rawWorkspaceV2Request(page, "workspaceSearch.status", {}));
  return diagnostics;
}

async function scenario12(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const tableId = await createEmptyTable(page, "E2E Backup Consistency");
  await closeFieldSettingsDrawer(page);
  const valueField = await createV2Field(
    page,
    tableId,
    "Value",
    "number",
    (draft) => {
      draft.storage.options.onlyInt = true;
      draft.display.displayScale = 0;
      return draft;
    },
  );
  const formulaField = await createV2Field(
    page,
    tableId,
    "Doubled",
    "formula",
    (draft) => {
      draft.formula = {
        language: "cel-v1",
        source: `${valueField.physicalName} * 2.0`,
      };
      return draft;
    },
  );
  const autoNumberField = await createV2Field(page, tableId, "合同编号", "autoNumber", draft => {
    draft.autoNumber = { prefix: "HT-", start: 1, width: 6 };
    return draft;
  });
  const attachmentField = await createV2Field(
    page,
    tableId,
    "Attachments",
    "file",
    (draft) => {
      draft.file.maxFiles = 2;
      return draft;
    },
  );
  recorder.check(
    "backup schema was planned through Schema v2 with opaque stable field identities",
    valueField.fieldId?.startsWith("fld_")
      && formulaField.fieldId?.startsWith("fld_")
      && attachmentField.fieldId?.startsWith("fld_")
      && formulaField.definition?.formula?.source === `${valueField.physicalName} * 2.0`
      && formulaField.definition?.formula?.resultType === "number"
      && attachmentField.definition?.file?.maxFiles === 2,
    { valueField, formulaField, attachmentField },
  );
  await selectTable(page, "E2E Backup Consistency");
  await chooseTableAction(page, "refresh");
  await page.locator(
    `.tabulator-col[tabulator-field="${valueField.physicalName}"]`,
  ).waitFor({ timeout: 30_000 });
  const seed = await applyProductMutation(page, tableId, [{
    kind: "insert",
    recordId: null,
    values: {},
  }], "e2e-backup-seed");
  recorder.check(
    "backup seed row committed through the product mutation boundary",
    seed.type === "mutation.apply" && seed.payload?.status === "applied",
    { seed },
  );
  await waitForVisibleRowCount(page, 1);

  const valueCell = page.locator(
    `.tabulator-cell[tabulator-field="${valueField.physicalName}"]`,
  ).first();
  await valueCell.waitFor({ timeout: 30_000 });
  let valueEditor = await beginCellEdit(valueCell);
  await valueEditor.fill("7");
  await valueEditor.press("Enter");
  const formulaCell = page.locator(
    `.tabulator-cell[tabulator-field="${formulaField.physicalName}"]`,
  ).first();
  await formulaCell.filter({ hasText: "14" }).waitFor({ timeout: 30_000 });

  const original = (await fs.readFile(
    path.join(runtime.controlsDir, "attachment-source.txt"),
    "utf8",
  )).trim();
  const replacement = (await fs.readFile(
    path.join(runtime.controlsDir, "attachment-replacement-source.txt"),
    "utf8",
  )).trim();
  await fs.copyFile(
    original,
    path.join(runtime.evidenceDir, "backup-original.txt"),
  );
  await fs.copyFile(
    replacement,
    path.join(runtime.evidenceDir, "backup-replacement.txt"),
  );
  const originalBytes = await fs.readFile(original);
  const replacementBytes = await fs.readFile(replacement);
  const expectedOriginalHash = sha256(originalBytes);
  const expectedReplacementHash = sha256(replacementBytes);
  const schema = await rawBridgeRequest(page, "schema.describe", {
    collection: tableId,
    requestGeneration: 12_012,
    accepts: [
      "vibetable.relation-capabilities.v1",
      "vibetable.lookup-query.v1",
    ],
  });
  const attachmentColumn = schema.payload?.schema?.columns?.find(
    (column) => column.name === attachmentField.physicalName,
  );
  const initialQuery = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const recordId = initialQuery.payload?.rows?.[0]?.id;
  if (
    schema.type !== "schema.describe"
    || attachmentColumn?.kind !== "attachment"
    || !attachmentColumn.fieldId
    || !recordId
  ) {
    throw new Error(`backup attachment schema or record identity was unavailable: ${JSON.stringify({
      schema,
      initialQuery,
    })}`);
  }
  const attachmentParams = {
    tableId,
    recordId,
    fieldId: attachmentColumn.fieldId,
  };
  const attachmentCell = page.locator(
    `.tabulator-cell[tabulator-field="${attachmentField.physicalName}"]`,
  ).first();
  await attachmentCell.dblclick();
  let panel = page.getByTestId("attachment-panel");
  await page.getByTestId("attachment-upload").click();
  await panel.waitFor({ state: "hidden", timeout: 30_000 });
  const originalAttachmentResponse = await waitForAttachmentList(
    page,
    attachmentParams,
    (attachments) => attachments.length === 1
      && attachments[0]?.sha256 === expectedOriginalHash,
  );
  const beforeBackupAttachment = originalAttachmentResponse.payload.attachments[0];
  await attachmentCell.dblclick();
  await panel.waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("attachment-preview-0").waitFor({ timeout: 30_000 });
  await panel.locator("header button").click();

  await prepareAutoNumberSnapshot(page, recorder, tableId, autoNumberField, {
    applyProductMutation, rawBridgeRequest,
  });
  const beforeBackupQuery = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const beforeBackupRow = beforeBackupQuery.payload?.rows?.[0];
  const beforeBackupHistoryReply = await rawWorkspaceV2Request(page, "history.query", {
    collection: tableId,
    scope: "table",
    itemId: null,
    field: null,
    search: "",
    dateFrom: null,
    dateTo: null,
    actorId: null,
    actions: [],
    recordId: null,
    limit: 100,
    offset: 0,
  });
  const beforeBackupHistory = beforeBackupHistoryReply.result;
  recorder.check("pre-backup record, formula, attachment, and audit snapshot is complete",
    beforeBackupQuery.type === "query.page"
      && beforeBackupRow?.id === recordId
      && String(beforeBackupRow?.[valueField.physicalName]) === "7"
      && String(beforeBackupRow?.[formulaField.physicalName]) === "14"
      && beforeBackupAttachment?.originalName === path.basename(original)
      && beforeBackupAttachment?.sha256 === expectedOriginalHash
      && beforeBackupAttachment?.size === originalBytes.length
      && beforeBackupHistory?.collection === tableId
      && Array.isArray(beforeBackupHistory?.changeSets)
      && beforeBackupHistory.changeSets.length > 0
      && beforeBackupHistory.total === beforeBackupHistory.changeSets.length,
  {
    beforeBackupRow,
    beforeBackupAttachment,
    beforeBackupHistory,
    expectedOriginalHash,
    expectedOriginalSize: originalBytes.length,
  });

  await page.getByTestId("nav-search").click();
  const searchWorkspace = page.getByTestId("workspace-search-view");
  await searchWorkspace.waitFor({ state: "visible", timeout: 30_000 });
  const beforeSnapshotSearchLifecycle = await rebuildWorkspaceSearchAndWaitForTerminal(page);
  const beforeSnapshotSearchState = beforeSnapshotSearchLifecycle.state;
  await page.getByTestId("workspace-search-input").locator("input").fill("backup-original");
  const beforeSnapshotSearch = await submitWorkspaceSearch(page);
  const beforeSnapshotSearchStatus = await rawWorkspaceV2Request(
    page,
    "workspaceSearch.status",
    {},
  );
  recorder.check("snapshot source has a ready search generation containing the attachment",
    beforeSnapshotSearchState === "ready"
      && beforeSnapshotSearch.hits.some((hit) => hit.kind === "attachment")
      && Number.isInteger(beforeSnapshotSearchStatus.result?.generation)
      && beforeSnapshotSearchStatus.result.generation > 0,
  { beforeSnapshotSearch, beforeSnapshotSearchStatus: beforeSnapshotSearchStatus.result });

  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-versions").click();
  const existingSnapshotIds = await page.locator(".snapshot-row").evaluateAll(
    (rows) => rows.map((row) => row.id),
  );
  await page.getByTestId("snapshot-create").click();
  await page.waitForFunction(
    (existing) => [...document.querySelectorAll(".snapshot-row")]
      .some((row) => row.id && !existing.includes(row.id)),
    existingSnapshotIds,
    { timeout: 60_000 },
  );
  const createdSnapshotId = await page.locator(".snapshot-row").evaluateAll(
    (rows, existing) => rows.find((row) => row.id && !existing.includes(row.id))?.id ?? null,
    existingSnapshotIds,
  );
  const createdSnapshot = page.locator(`[id="${createdSnapshotId}"]`);
  await createdSnapshot.click();
  recorder.check("backup was created through the product UI with a listed archive",
    typeof createdSnapshotId === "string" && createdSnapshotId.startsWith("snapshot-"),
  {
    createdSnapshotId,
    timelineText: await createdSnapshot.innerText(),
  });
  const snapshotStorageProof = await requestStorageProof(
    runtime,
    tableId,
  );
  recorder.check("backup boundary published a verified external audit-ledger prefix",
    snapshotStorageProof.auditLedger?.verified === true
      && snapshotStorageProof.auditLedger?.count > 0
      && typeof snapshotStorageProof.auditLedger?.anchorHash === "string"
      && snapshotStorageProof.auditLedger.anchorHash.startsWith("sha256:"),
  { snapshotStorageProof });

  await page.getByTestId("nav-tables").click();
  await selectTable(page, "E2E Backup Consistency");
  valueEditor = await beginCellEdit(valueCell);
  await valueEditor.fill("9");
  await valueEditor.press("Enter");
  await formulaCell.filter({ hasText: "18" }).waitFor({ timeout: 30_000 });
  await attachmentCell.dblclick();
  panel = page.getByTestId("attachment-panel");
  await page.getByTestId("attachment-replace-0").click();
  await panel.waitFor({ state: "hidden", timeout: 30_000 });
  const replacementAttachmentResponse = await waitForAttachmentList(
    page,
    attachmentParams,
    (attachments) => attachments.length === 1
      && attachments[0]?.sha256 === expectedReplacementHash,
  );
  const changedQuery = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const changedRow = changedQuery.payload?.rows?.[0];
  recorder.check("post-backup mutation changed record, formula, and attachment bytes",
    changedQuery.type === "query.page"
      && changedRow?.id === recordId
      && String(changedRow?.[valueField.physicalName]) === "9"
      && String(changedRow?.[formulaField.physicalName]) === "18"
      && replacementAttachmentResponse.payload.attachments[0]?.originalName === path.basename(replacement)
      && replacementAttachmentResponse.payload.attachments[0]?.sha256 === expectedReplacementHash
      && replacementAttachmentResponse.payload.attachments[0]?.size === replacementBytes.length,
  {
    changedRow,
    replacementAttachment: replacementAttachmentResponse.payload.attachments[0],
    expectedReplacementHash,
    expectedReplacementSize: replacementBytes.length,
  });

  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-versions").click();
  await page.locator(`[id="${createdSnapshotId}"]`).click();
  await page.getByTestId("snapshot-restore-open").click();
  const restoreAdvance = page.getByTestId("snapshot-restore-preview");
  await restoreAdvance.click();
  const restorePlan = page.locator(".snapshot-restore-modal .plan-summary");
  const restoreFailure = page.locator(".protection-settings .n-alert--error");
  await Promise.race([
    restorePlan.waitFor({ timeout: 30_000 }),
    restoreFailure.waitFor({ timeout: 30_000 }).then(async () => {
      throw new Error(`snapshot restore preview failed: ${await restoreFailure.innerText()}`);
    }),
  ]);
  const restoreSourceSessionEpoch = await page.evaluate(
    () => window.__vibetableE2EBridgeDiagnostics?.workspaceSession?.sessionEpoch ?? 0,
  );
  await beginWritableWorkspaceBootstrapCapture(page, restoreSourceSessionEpoch);
  await restoreAdvance.click();
  await page.locator(".snapshot-restore-modal").waitFor({ state: "hidden" });
  const restoredBootstrap = await waitForCapturedBridgeMessage(page, 60_000);
  recorder.check(
    "snapshot restore published a fresh writable Workspace V2 session before follow-up reads",
    restoredBootstrap.type === "workspace.v2.bootstrap"
      && restoredBootstrap.payload?.session?.state === "openedWritable"
      && restoredBootstrap.payload.session.writable === true
      && Number.isInteger(restoredBootstrap.payload.session.sessionEpoch)
      && restoredBootstrap.payload.session.sessionEpoch > restoreSourceSessionEpoch,
    {
      restoreSourceSessionEpoch,
      restoredSession: restoredBootstrap.payload?.session,
    },
  );

  const postRestoreInitialSearch = await rawWorkspaceV2Request(
    page,
    "workspaceSearch.status",
    {},
  );
  await page.getByTestId("nav-search").click();
  await searchWorkspace.waitFor({ state: "visible", timeout: 30_000 });
  const restoredSearchLifecycle = await rebuildWorkspaceSearchAndWaitForTerminal(page);
  const restoredSearchState = restoredSearchLifecycle.state;
  await page.getByTestId("workspace-search-input").locator("input").fill("backup-original");
  const restoredSearch = await submitWorkspaceSearch(page);
  const restoredSearchStatus = await rawWorkspaceV2Request(
    page,
    "workspaceSearch.status",
    {},
  );
  const restoredSearchCheckPassed = ["building", "degraded", "ready"].includes(
      postRestoreInitialSearch.result?.state,
    )
    && restoredSearchState === "ready"
    && restoredSearchStatus.result?.generation
      > beforeSnapshotSearchStatus.result?.generation
    && restoredSearch.hits.some((hit) => hit.kind === "attachment");
  const restoredSearchDiagnostics = restoredSearchCheckPassed ? null
    : await collectRestoredSearchDiagnostics(page, attachmentParams, tableId);
  recorder.check("snapshot restore invalidates derived search and rebuilds a newer usable generation",
    restoredSearchCheckPassed,
  {
    postRestoreInitialSearch: postRestoreInitialSearch.result,
    beforeSnapshotSearchStatus: beforeSnapshotSearchStatus.result,
    restoredSearchStatus: restoredSearchStatus.result,
    restoredSearch,
    restoredSearchDiagnostics,
  });

  await page.getByTestId("nav-tables").click();
  await waitForTableRecovery(
    page,
    "E2E Backup Consistency",
    tableId,
    1,
    90_000,
  );
  const afterRestoreQuery = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  const afterRestoreRow = afterRestoreQuery.payload?.rows?.[0];
  recorder.check("record and stored formula returned exactly to the backup snapshot",
    afterRestoreQuery.type === "query.page"
      && afterRestoreRow?.id === beforeBackupRow?.id
      && afterRestoreRow?.[valueField.physicalName]
        === beforeBackupRow?.[valueField.physicalName]
      && afterRestoreRow?.[formulaField.physicalName]
        === beforeBackupRow?.[formulaField.physicalName],
  { beforeBackupRow, afterRestoreRow });
  const restoredStorageProof = await requestStorageProof(
    runtime,
    tableId,
  );
  const snapshotLedgerCount = snapshotStorageProof.auditLedger.count;
  const appendedLedgerRecords = restoredStorageProof.auditLedger.records.slice(
    snapshotLedgerCount,
  );
  const preservedPostSnapshotMutations = appendedLedgerRecords.filter(
    (record) => record.sourceEpoch === "business-v2"
      && record.payload?.type === "workspace.v2.business-mutation",
  );
  const restoreLedgerEvents = appendedLedgerRecords.filter(
    (record) => record.sourceEpoch.startsWith("snapshot-restore:")
      && record.payload?.type === "workspace.snapshotRestored",
  );
  const preservedSnapshotAnchor = restoredStorageProof.auditLedger
    .records[snapshotLedgerCount - 1]?.hash;
  recorder.check("external audit ledger preserved the snapshot prefix and appended post-snapshot mutations plus restore epoch",
    restoredStorageProof.auditLedger?.verified === true
      && restoredStorageProof.auditLedger.count > snapshotLedgerCount
      && preservedSnapshotAnchor === snapshotStorageProof.auditLedger.anchorHash
      && preservedPostSnapshotMutations.length > 0
      && restoreLedgerEvents.length === 1
      && preservedPostSnapshotMutations.every(
        (record) => record.ledgerSequence < restoreLedgerEvents[0].ledgerSequence,
      ),
  {
    snapshotLedger: snapshotStorageProof.auditLedger,
    restoredLedger: restoredStorageProof.auditLedger,
    appendedLedgerRecords,
    preservedPostSnapshotMutations,
    restoreLedgerEvents,
  });
  // This assertion targets table history. Run it before the explicit
  // attachment-cell interaction, which correctly changes the toolbar action
  // to a different cell-history query.
  const historyDrawerStartedAt = performance.now();
  await page.getByTestId("toolbar-history").click();
  await page.getByTestId("history-timeline").waitFor({ timeout: 30_000 });
  await waitForBridgeDiagnosticsToSettle(page, { timeoutMs: 2_000, quietMs: 50 });
  const retiredHistoryField = await acknowledgeExpectedBridgeFailureByCodeIfPresent(
    page,
    "history.field_not_found",
  );
  recorder.check(
    "restored history retired any stale cell field and converged on table scope",
    retiredHistoryField === null || retiredHistoryField.requestType === "history.query",
    { retiredHistoryField },
  );
  runtime.recordUiTiming(
    "history.drawer.initialLoad",
    performance.now() - historyDrawerStartedAt,
    { scope: "table", scenario: "12-backup-consistency" },
  );
  const afterRestoreHistoryReply = await rawWorkspaceV2Request(page, "history.query", {
    collection: tableId,
    scope: "table",
    itemId: null,
    field: null,
    search: "",
    dateFrom: null,
    dateTo: null,
    actorId: null,
    actions: [],
    recordId: null,
    limit: 100,
    offset: 0,
  });
  const afterRestoreHistory = afterRestoreHistoryReply.result;
  const beforeChangeSetIds = new Set(
    beforeBackupHistory.changeSets.map((changeSet) => changeSet.changeSetId),
  );
  const afterChangeSets = afterRestoreHistory?.changeSets ?? [];
  const preservedChangeSets = afterChangeSets.filter(
    (changeSet) => beforeChangeSetIds.has(changeSet.changeSetId),
  );
  const addedChangeSets = afterChangeSets.filter(
    (changeSet) => !beforeChangeSetIds.has(changeSet.changeSetId),
  );
  const preservedChangeSetIds = new Set(
    preservedChangeSets.map((changeSet) => changeSet.changeSetId),
  );
  const addedScalarChanges = addedChangeSets.flatMap(
    (changeSet) => changeSet.scalarChanges ?? [],
  );
  const postSnapshotValuePreserved = addedScalarChanges.some(
    (change) => change.field === valueField.physicalName && String(change.after) === "9",
  );
  const postSnapshotAttachmentPreserved = addedScalarChanges.some(
    (change) => change.field === attachmentField.physicalName
      && String(change.after ?? "").includes(
        replacementAttachmentResponse.payload.attachments[0].storedName,
      ),
  );
  recorder.check("append-only history preserved the snapshot prefix and post-snapshot mutations after restore",
    beforeBackupHistory.changeSets.every(
        (changeSet) => preservedChangeSetIds.has(changeSet.changeSetId),
      )
      && postSnapshotValuePreserved
      && postSnapshotAttachmentPreserved
      && afterRestoreHistory.total
        === beforeBackupHistory.total + addedChangeSets.length
      && addedChangeSets.length >= 2,
  {
    beforeBackupHistory,
    afterRestoreHistory,
    addedChangeSets,
    postSnapshotValuePreserved,
    postSnapshotAttachmentPreserved,
  });
  const historyClose = page.locator(".n-drawer-header__close").last();
  if (await historyClose.isVisible()) await historyClose.click();

  const restoredAttachmentCell = page.locator(
    `.tabulator-cell[tabulator-field="${attachmentField.physicalName}"]`,
  ).first();
  await restoredAttachmentCell.dblclick();
  panel = page.getByTestId("attachment-panel");
  await panel.waitFor({ state: "visible", timeout: 30_000 });
  const restoredAttachmentResponse = await waitForAttachmentList(
    page,
    attachmentParams,
    (attachments) => attachments.length === 1
      && attachments[0]?.sha256 === expectedOriginalHash,
  );
  const afterRestoreAttachment = restoredAttachmentResponse.payload.attachments[0];
  await page.getByTestId("attachment-preview-0").waitFor({
    state: "visible",
    timeout: 30_000,
  });
  const restoredAttachmentText = await panel.innerText();
  recorder.check("attachment name, hash, and content length returned exactly to the backup snapshot",
    restoredAttachmentText.includes("backup-original")
      && await page.getByTestId("attachment-preview-0").isVisible()
      && afterRestoreAttachment?.originalName === beforeBackupAttachment?.originalName
      && afterRestoreAttachment?.storedName === beforeBackupAttachment?.storedName
      && afterRestoreAttachment?.sha256 === expectedOriginalHash
      && afterRestoreAttachment?.size === originalBytes.length,
  {
      restoredAttachmentText,
      beforeBackupAttachment,
      afterRestoreAttachment,
      expectedOriginalHash,
      expectedOriginalSize: originalBytes.length,
  });
  await panel.locator("header button").click();

  const initialPreferences = await rawBridgeRequest(page, "appPreferences.get", {});
  recorder.check("the real Host accepts the empty settings read contract",
    initialPreferences.type === "appPreferences.get"
      && typeof initialPreferences.payload?.startWithWindows === "boolean"
      && typeof initialPreferences.payload?.minimizeToTrayOnClose === "boolean",
    initialPreferences);
  const rejectedRead = await rawBridgeRequest(page, "appPreferences.get", { theme: "dark" });
  recorder.check("the real Host rejects fields on the empty settings read contract",
    rejectedRead.type === "operation.failed"
      && rejectedRead.payload?.code === "APP_PREFERENCES_BAD_PAYLOAD", rejectedRead);
  await acknowledgeExpectedBridgeFailure(page, rejectedRead);
  const partialPreferences = await rawBridgeRequest(page, "appPreferences.update", {
    customUpdateProxyUrl: "  https://preferences.example.invalid  ",
    theme: "system",
  });
  recorder.check("the real Host preserves omitted settings during a partial update",
    partialPreferences.type === "appPreferences.update"
      && partialPreferences.payload?.customUpdateProxyUrl === "https://preferences.example.invalid"
      && partialPreferences.payload?.theme === "system"
      && partialPreferences.payload?.startWithWindows === initialPreferences.payload?.startWithWindows
      && partialPreferences.payload?.minimizeToTrayOnClose === initialPreferences.payload?.minimizeToTrayOnClose,
    { initialPreferences, partialPreferences });
  const adoptedPreferences = await rawBridgeRequest(page, "appPreferences.update", {
    adoptLegacyTheme: "dark",
  });
  recorder.check("legacy adoption cannot overwrite an explicit Host theme",
    adoptedPreferences.type === "appPreferences.update"
      && adoptedPreferences.payload?.theme === "system", adoptedPreferences);
  for (const invalidPatch of [
    {}, { theme: null }, { theme: "invalid" }, { unknownSetting: true },
    { adoptLegacyTheme: "dark", minimizeToTrayOnClose: true },
    { customUpdateProxyUrl: "x".repeat(2049) },
  ]) {
    const rejectedPreferences = await rawBridgeRequest(page, "appPreferences.update", invalidPatch);
    recorder.check("invalid settings are rejected by the real Host before applying effects",
      rejectedPreferences.type === "operation.failed"
        && rejectedPreferences.payload?.code === "APP_PREFERENCES_BAD_PAYLOAD",
      { invalidPatch, rejectedPreferences });
    await acknowledgeExpectedBridgeFailure(page, rejectedPreferences);
  }
  const preservedPreferences = await rawBridgeRequest(page, "appPreferences.get", {});
  recorder.check("invalid updates leave the persisted settings unchanged",
    JSON.stringify(preservedPreferences.payload) === JSON.stringify(adoptedPreferences.payload),
    { adoptedPreferences, preservedPreferences });

  // Visual acceptance is part of the product gate, not a source-only token
  // check. Exercise the user-facing theme control and capture the real
  // packaged WebView2 table, modal, and popover in dark mode.
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-general").click();
  await beginBridgeMessageCapture(page, ["appPreferences.update", "operation.failed"]);
  await page.getByTestId("theme-select").click();
  await page.locator(".n-base-select-option")
    .filter({ hasText: /^(深色|Dark)$/u })
    .click();
  await page.locator("html.dark").waitFor({ timeout: 10_000 });
  const themeUpdated = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("the theme update is acknowledged by the real Host",
    themeUpdated.type === "appPreferences.update" && themeUpdated.payload?.theme === "dark",
    { themeUpdated });
  const darkPreferences = await rawBridgeRequest(page, "appPreferences.get", {});
  recorder.check("the real theme selector persists its choice through the Host authority",
    darkPreferences.payload?.theme === "dark" && darkPreferences.payload?.effectiveTheme === "dark",
    { darkPreferences });
  await page.getByTestId("nav-tables").click();
  await selectTable(page, "E2E Backup Consistency");
  const darkThemeEvidence = await sampleConnectedThemeSurfaces(page);
  recorder.check("dark table uses the packaged semantic theme rather than light fallbacks",
    darkThemeEvidence.root.rootDark
      && darkThemeEvidence.root.colorScheme.includes("dark")
      && darkThemeEvidence.table.visible
      && darkThemeEvidence.table.effectiveBackground[3] >= 0.999
      && darkThemeEvidence.table.backgroundLuminance < 0.25
      && darkThemeEvidence.cell.visible
      && darkThemeEvidence.cell.effectiveBackground[3] >= 0.999
      && darkThemeEvidence.cell.backgroundLuminance < 0.25
      && darkThemeEvidence.cell.contrast >= 4.5,
  darkThemeEvidence);
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "12-dark-table.png"),
    fullPage: true,
  });

  await page.getByTestId("sidebar-new-table").click();
  await page.getByTestId("create-table-name-input").waitFor();
  const darkDialog = page.locator('[role="dialog"]')
    .filter({ has: page.getByTestId("create-table-name-input") });
  await page.waitForFunction(
    (dialog) => {
      const opacity = Number.parseFloat(getComputedStyle(dialog).opacity);
      return Number.isFinite(opacity) && opacity >= 0.999;
    },
    await darkDialog.elementHandle(),
  );
  const darkModalEvidence = {
    role: await darkDialog.getAttribute("role"),
    ariaModal: await darkDialog.getAttribute("aria-modal"),
    surface: await darkDialog.evaluate(collectBrowserSurfaceEvidence),
  };
  recorder.check("dark create-table modal has dialog semantics and a non-light surface",
    darkModalEvidence.role === "dialog"
      && darkModalEvidence.ariaModal === "true"
      && darkModalEvidence.surface.visible
      && darkModalEvidence.surface.effectiveBackground[3] >= 0.999
      && darkModalEvidence.surface.backgroundLuminance < 0.25
      && darkModalEvidence.surface.contrast >= 4.5,
  darkModalEvidence);
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "12-dark-modal.png"),
    fullPage: true,
  });
  await page.getByTestId("create-table-cancel").click();

  await page.getByTestId("toolbar-more").click();
  const darkPopover = page.locator(".n-dropdown-menu").last();
  await darkPopover.waitFor();
  await page.waitForFunction(
    (popover) => {
      const opacity = Number.parseFloat(getComputedStyle(popover).opacity);
      return Number.isFinite(opacity) && opacity >= 0.999;
    },
    await darkPopover.elementHandle(),
  );
  const darkPopoverEvidence = await darkPopover.evaluate(collectBrowserSurfaceEvidence);
  recorder.check("dark toolbar popover is visible and avoids a light surface",
    darkPopoverEvidence.visible
      && darkPopoverEvidence.effectiveBackground[3] >= 0.999
      && darkPopoverEvidence.backgroundLuminance < 0.25
      && darkPopoverEvidence.contrast >= 4.5,
  darkPopoverEvidence);
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "12-dark-popover.png"),
    fullPage: true,
  });
  await verifyAutoNumberSnapshot(page, recorder, tableId, autoNumberField, {
    applyProductMutation, rawBridgeRequest,
  });
  const themeSession = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  await openWorkspaceCenterFromSwitcher(page);
  const themeClosed = await replicaUiMethod(page, recorder, "workspace.close", () =>
    page.getByTestId("workspace-center").getByRole("button", {
      name: /关闭当前工作区|Close current workspace/,
    }).click());
  recorder.check("global dark appearance survives closing the workspace",
    themeClosed.result?.state === "closed" && await page.locator("html.dark").count() === 1);
  await beginWritableWorkspaceBootstrapCapture(page, themeSession.sessionEpoch, "workspace.open");
  await page.getByTestId("workspace-center").getByRole("button", { name: /E2E Product Workspace/ }).click();
  const themeReopened = await waitForCapturedBridgeMessage(page, 60_000);
  const reopenedPreferences = await rawBridgeRequest(page, "appPreferences.get", {});
  recorder.check("workspace reopen retains the Host theme in the new epoch",
    themeReopened.payload.session.sessionEpoch > themeSession.sessionEpoch
      && reopenedPreferences.payload?.theme === "dark"
      && reopenedPreferences.payload?.effectiveTheme === "dark"
      && reopenedPreferences.payload?.customUpdateProxyUrl === "https://preferences.example.invalid"
      && reopenedPreferences.payload?.startWithWindows === initialPreferences.payload?.startWithWindows
      && await page.locator("html.dark").count() === 1,
    { reopenedPreferences });
}

async function scenario33(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const tableId = await createEmptyTable(page, "E2E Host Presentation");
  const title = await createV2Field(page, tableId, "Title", "text");
  const status = await createV2Field(page, tableId, "Status", "text");
  const first = await createV2Field(page, tableId, "First", "text");
  const second = await createV2Field(page, tableId, "Second", "text");
  await closeFieldSettingsDrawer(page);
  await applyProductMutation(page, tableId, [{ kind: "insert", recordId: null,
    values: { [title.physicalName]: "preserved", [status.physicalName]: "open",
      [first.physicalName]: "first", [second.physicalName]: "second" } }], "presentation-seed");
  await createEmptyTable(page, "E2E Other Presentation");
  await closeFieldSettingsDrawer(page);
  await selectTable(page, "E2E Host Presentation");
  const controls = page.getByTestId("view-query-controls");
  await controls.waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForFunction(() => document.querySelector('[data-testid="view-query-controls"]')?.getAttribute("aria-busy") === "false");
  const original = await rawBridgeRequest(page, "gridState.get", { table: tableId });
  recorder.check("real Host presentation read returns a correlated CAS result",
    original.type === "gridState.get" && typeof original.payload?.revision === "string", original);

  await beginBridgeMessageCapture(page, ["gridState.save", "operation.failed"]);
  await fillNInput(page, "view-keyword", "preserved");
  const keyword = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("typing a keyword persists through the real Host response gate",
    keyword.type === "gridState.save" && keyword.payload?.state?.keyword === "preserved"
      && !keyword.payload?.conflict, keyword);
  await beginBridgeMessageCapture(page, ["gridState.save", "operation.failed"]);
  await selectVisibleNOption(page, "view-density", "紧凑");
  const density = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("the real density control persists compact presentation",
    density.type === "gridState.save" && density.payload?.state?.density === "compact", density);

  await page.getByTestId("view-filter-trigger").click();
  const filterPanel = page.locator(".control-card--wide:visible");
  for (const [index, label, value] of [[0, "Title", "preserved"], [1, "Status", ""]]) {
    await filterPanel.getByRole("button", { name: "＋ 条件", exact: true }).click();
    const node = filterPanel.locator(".filter-node").nth(index);
    await node.locator(".field-select .n-base-selection").click();
    await page.locator(".n-base-select-option:visible").filter({ hasText: new RegExp(`^${label}$`) }).click();
    await node.locator(".operator-select .n-base-selection").click();
    await page.locator(".n-base-select-option:visible").filter({ hasText: /^等于$/ }).click();
    await node.locator(".value-input input").fill(value);
  }
  await filterPanel.locator(".joiner-select .n-base-selection").click();
  await page.locator(".n-base-select-option:visible").filter({ hasText: /^或$/ }).click();
  await beginBridgeMessageCapture(page, ["gridState.save", "operation.failed"]);
  await page.getByTestId("view-filter-apply").click();
  const filtered = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("the real filter editor persists OR and an explicit empty equality",
    filtered.payload?.state?.filters?.length === 2
      && filtered.payload.state.filters[1].logic === "OR"
      && filtered.payload.state.filters[1].operator === "eq"
      && filtered.payload.state.filters[1].value === "", filtered);
  await page.getByTestId("view-filter-trigger").click();
  await filterPanel.waitFor({ state: "hidden" });
  const header = page.locator(`.tabulator-col[tabulator-field="${title.physicalName}"]`).first();
  await beginBridgeMessageCapture(page, ["gridState.save", "operation.failed"]);
  await header.getByText("Title", { exact: true }).click();
  const sorted = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("real sorting preserves the full filter expression when grid events return",
    sorted.payload?.state?.sorts?.some(sort => sort.field === title.physicalName)
      && sorted.payload?.state?.filters?.[1]?.logic === "OR"
      && sorted.payload?.state?.filters?.[1]?.value === "", sorted);
  const resize = page.locator(`.tabulator-col[tabulator-field="${title.physicalName}"] + .tabulator-col-resize-handle`).first();
  const before = await header.boundingBox();
  const handle = await resize.boundingBox();
  if (!before || !handle) throw new Error("visible column resize handle unavailable");
  await beginBridgeMessageCapture(page, ["gridState.save", "operation.failed"]);
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2 + 64, handle.y + handle.height / 2, { steps: 8 });
  await page.mouse.up();
  const resized = await waitForCapturedBridgeMessage(page, 30_000);
  const width = resized.payload?.state?.columns?.find(column => column.name === title.physicalName)?.width;
  recorder.check("dragging the actual header persists its changed width",
    resized.type === "gridState.save" && Number.isFinite(width) && width > before.width + 30,
    { before: before.width, width });
  const firstHeader = page.locator(`.tabulator-col[tabulator-field="${first.physicalName}"]`).first();
  const secondHeader = page.locator(`.tabulator-col[tabulator-field="${second.physicalName}"]`).first();
  const holder = await page.locator(".tabulator-tableholder").boundingBox();
  const secondBeforeScroll = await secondHeader.boundingBox();
  if (!holder || !secondBeforeScroll) throw new Error("column move viewport unavailable");
  const settledGrid = await waitForBridgeDiagnosticsToSettle(page);
  if ((settledGrid?.pending?.length ?? 1) !== 0 || (settledGrid?.failures?.length ?? 0) !== 0) {
    throw new Error("column move requires settled grid requests");
  }
  const measureDropTarget = () => page.evaluate((field) => {
    const body = document.querySelector(".tabulator-tableholder");
    const contents = document.querySelector(".tabulator-header-contents");
    const column = document.querySelector(
      `.tabulator-header .tabulator-col:not(.tabulator-moving)[tabulator-field="${field}"]`,
    );
    if (!body || !contents || !column) throw new Error("column move viewport unavailable");
    const bounds = body.getBoundingClientRect();
    const target = column.getBoundingClientRect();
    const viewport = {
      left: Math.max(0, bounds.left),
      right: Math.min(document.documentElement.clientWidth, bounds.left + body.clientWidth),
    };
    const left = Math.max(viewport.left, target.left);
    const right = Math.min(viewport.right, target.right);
    const point = { x: left + (right - left) * 3 / 4, y: target.top + 10 };
    const hitsTarget = right - left >= 12 && point.x > target.left + target.width / 2
      && Math.abs(contents.scrollLeft - body.scrollLeft) <= 1
      && document.elementFromPoint(point.x, point.y)?.closest(".tabulator-col") === column;
    return {
      point, hitsTarget, viewport, target: { left: target.left, right: target.right },
      bodyScroll: body.scrollLeft, headerScroll: contents.scrollLeft,
      maxScroll: body.scrollWidth - body.clientWidth, bodyTop: bounds.top,
    };
  }, second.physicalName);
  const visibleDropTarget = async () => {
    let observed;
    // A resize acknowledgement can precede Tabulator's data redraw, and
    // MoveColumns itself resets the body scroll on entry. Reposition only
    // after measuring a missing hit; never replay the actual drag/mutation.
    for (let attempt = 0; attempt < 3; attempt++) {
      observed = await measureDropTarget();
      if (observed.hitsTarget) return observed.point;
      const { viewport, target } = observed;
      const overflow = target.left < viewport.left
        ? target.left - viewport.left - 24
        : target.right - viewport.right + 24;
      await page.mouse.move((viewport.left + viewport.right) / 2, observed.bodyTop + 20);
      await page.mouse.wheel(overflow, 0);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      observed = await measureDropTarget();
      if (observed.hitsTarget) return observed.point;
    }
    throw new Error(`column move drop point does not hit the target header: ${JSON.stringify(observed)}`);
  };
  await visibleDropTarget();
  const moveSource = await firstHeader.boundingBox();
  if (!moveSource) throw new Error("visible column move source unavailable");
  await beginBridgeMessageCapture(page, ["gridState.save", "operation.failed"]);
  await page.mouse.move(moveSource.x + moveSource.width / 4, moveSource.y + 10);
  await page.mouse.down();
  let releasePoint = { x: holder.x + holder.width / 2, y: holder.y + 20 };
  try {
    // MoveColumns starts after a held press. Wait for its real drag state,
    // then re-establish a real body scroll before placing First after Second.
    await page.locator(`.tabulator-col.tabulator-moving[tabulator-field="${first.physicalName}"]`).waitFor({ state: "visible" });
    releasePoint = await visibleDropTarget();
    await page.mouse.move(releasePoint.x, releasePoint.y, { steps: 8 });
  } finally {
    await page.mouse.move(releasePoint.x, releasePoint.y);
    await page.mouse.up();
  }
  await page.waitForFunction((field) => !document.querySelector(
    `.tabulator-col.tabulator-moving[tabulator-field="${field}"], .tabulator-col-placeholder`,
  ), first.physicalName);
  const reordered = await waitForCapturedBridgeMessage(page, 30_000);
  const firstOrder = reordered.payload?.state?.columns?.find(column => column.name === first.physicalName)?.order;
  const secondOrder = reordered.payload?.state?.columns?.find(column => column.name === second.physicalName)?.order;
  const visibleOrder = await page.locator(".tabulator-header .tabulator-col[tabulator-field]:visible")
    .evaluateAll(columns => columns.map(column => column.getAttribute("tabulator-field")));
  recorder.check("dragging two visible unfrozen headers changes their persisted and DOM order",
    Number.isInteger(firstOrder) && Number.isInteger(secondOrder) && secondOrder < firstOrder
      && visibleOrder.includes(second.physicalName) && visibleOrder.includes(first.physicalName)
      && visibleOrder.indexOf(second.physicalName) < visibleOrder.indexOf(first.physicalName),
    { firstOrder, secondOrder, visibleOrder });
  await page.getByTestId("view-hidden-trigger").click();
  await beginBridgeMessageCapture(page, ["gridState.save", "operation.failed"]);
  await page.getByTestId(`view-freeze-${title.physicalName}`).click();
  const frozen = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("freezing a visible column persists from the real control",
    frozen.payload?.state?.columns?.some(column => column.name === title.physicalName && column.frozen), frozen);
  await page.locator(".field-card").getByRole("checkbox", { name: "Status", exact: true }).click();
  await beginBridgeMessageCapture(page, ["gridState.save", "operation.failed"]);
  await page.getByTestId("view-hidden-apply").click();
  const hidden = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("hiding a column persists without changing the query keyword",
    hidden.payload?.state?.columns?.some(column => column.name === status.physicalName && !column.visible)
      && hidden.payload?.state?.keyword === "preserved", hidden);

  await selectTable(page, "E2E Other Presentation");
  await selectTable(page, "E2E Host Presentation");
  await page.waitForFunction(() => document.querySelector('[data-testid="view-keyword"] input')?.value === "preserved");
  recorder.check("switching tables restores the actual keyword and hidden column UI",
    await page.getByTestId("view-keyword").locator("input").inputValue() === "preserved"
      && !(await page.locator(`.tabulator-col[tabulator-field="${status.physicalName}"]`).first().isVisible()));
  const restored = await rawBridgeRequest(page, "gridState.get", { table: tableId });
  recorder.check("table return retains layout and density in the Host authority",
    restored.payload?.state?.density === "compact"
      && restored.payload?.state?.columns?.some(column => column.name === title.physicalName && column.frozen && column.width === width), restored);
  const conflict = await rawBridgeRequest(page, "gridState.save", {
    table: tableId, state: { ...restored.payload.state, keyword: "stale overwrite" }, revision: original.payload.revision,
  });
  recorder.check("a stale CAS cannot overwrite the current UI-authored state",
    conflict.type === "gridState.save" && conflict.payload?.conflict === true
      && conflict.payload?.state?.keyword === "preserved", conflict);
  const commands = await seedHostCommands(page, recorder, runtime);
  const originalSession = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  await openWorkspaceCenterFromSwitcher(page);
  await page.getByTestId("workspace-create").click();
  await page.getByTestId("workspace-flow-modal").locator("input").first().fill("E2E Presentation Isolation");
  await page.getByTestId("workspace-flow-confirm").click();
  const target = page.getByTestId("workspace-center").getByRole("button", { name: /E2E Presentation Isolation/ });
  await target.waitFor({ state: "visible", timeout: 60_000 });
  await beginWritableWorkspaceBootstrapCapture(page, originalSession.sessionEpoch, "workspace.open");
  await target.click();
  const opened = await waitForCapturedBridgeMessage(page, 60_000);
  const targetSession = opened.payload.session;
  const isolated = await rawBridgeRequest(page, "gridState.get", { table: tableId });
  recorder.check("another real workspace cannot read the first workspace's table presentation",
    targetSession.workspaceId !== originalSession.workspaceId
      && isolated.type === "gridState.get" && isolated.payload?.state?.keyword == null
      && (isolated.payload?.state?.columns?.length ?? 0) === 0, isolated);
  const returned = await switchWorkspaceByName(page, "E2E Product Workspace", targetSession.sessionEpoch);
  await page.getByTestId("nav-tables").click();
  await selectTable(page, "E2E Host Presentation");
  await page.waitForFunction(() => document.querySelector('[data-testid="view-keyword"] input')?.value === "preserved");
  const reopened = await rawBridgeRequest(page, "gridState.get", { table: tableId });
  recorder.check("reopening the original workspace restores the persisted presentation and UI",
    returned.payload.session.workspaceId === originalSession.workspaceId
      && returned.payload.session.sessionEpoch > targetSession.sessionEpoch
      && reopened.payload?.state?.keyword === "preserved" && reopened.payload?.state?.density === "compact"
      && await page.getByTestId("view-keyword").locator("input").inputValue() === "preserved", reopened);
  await verifyHostCommandsReopen(page, recorder, commands);
  return {
    commands,
    workspaceId: originalSession.workspaceId,
    tableId,
    fields: { title: title.physicalName, status: status.physicalName,
      first: first.physicalName, second: second.physicalName },
    state: reopened.payload.state,
    revision: reopened.payload.revision,
  };
}

// S11 keeps cold-reopen preservation and missing-package checks before an
// explicitly approved in-place upgrade of the historical Worker installation.
async function migrateHistoricalPlugin(page, recorder, runtime, state, legacy) {
  const sourceControl = path.join(runtime.controlsDir, "plugin-source.txt");
  const preservationControl = path.join(runtime.controlsDir, "plugin-preservation-target.txt");
  const previousSource = await fs.readFile(sourceControl);
  const previousTarget = await fs.readFile(preservationControl);
  try {
    await page.getByTestId("nav-plugins").click();
    await page.locator("button.plugin-row").filter({ hasText: legacy.pluginId }).click();
    await fs.writeFile(sourceControl, `${path.join(runtime.controlsDir, "legacy-worker-api3.vtplugin")}\n`);
    await beginBridgeMessageCapture(page, ["plugin.install.inspect", "operation.failed"]);
    await page.getByTestId("plugin-upgrade").click();
    const inspected = await waitForCapturedBridgeMessage(page, 30_000);
    const plan = inspected.payload;
    recorder.check("historical migration inspects a native package against the exact existing installation",
      inspected.type === "plugin.install.inspect" && plan?.manifest?.pluginId === legacy.pluginId
        && plan.manifest.$schema === "vibetable.plugin-manifest.v2" && plan.manifest.compatibility.pluginApi === "3.x"
        && plan.manifest.version === "2.0.0" && plan.targetInstallationId === legacy.installationId
        && plan.targetRevision === legacy.revision && !plan.blockingReasons?.length, { plan });
    recorder.check("historical native migration shows installation trust without ordinary data approval",
      (await page.getByTestId("plugin-install-plan").innerText()).includes("读写当前工作区的普通业务数据")
        && !(await page.getByTestId("plugin-upgrade-permission-delta").allTextContents()).some(text => text.includes("data:")));
    const before = findCatalogEntry((await rawBridgeRequest(page, "plugin.catalog.list", { projectKey: state.projectKey })).payload, legacy.pluginId);
    recorder.check("inspection alone keeps the historical installation and package unchanged",
      before?.installationId === legacy.installationId && before.revision === legacy.revision
        && before.packageHash === legacy.packageHash && before.blockingReasons?.includes("plugin_worker_retired"), { before });
    const upgraded = await commitInspectedApplicationUpgrade(page, plan, { rawBridgeRequest, waitForCapturedBridgeMessage });
    recorder.check("approved Worker-to-API3 upgrade keeps installation identity without reinstalling",
      upgraded?.installationId === legacy.installationId && upgraded.revision === legacy.revision + 1
        && upgraded.version === "2.0.0" && upgraded.packageHash === plan.packageHash
        && upgraded.packageHash !== legacy.packageHash && upgraded.status === "enabled"
        && upgraded.manifest.$schema === "vibetable.plugin-manifest.v2"
        && upgraded.manifest.compatibility.pluginApi === "3.x" && !upgraded.blockingReasons?.length, { upgraded });
    await page.getByTestId("nav-tables").click(); await selectTable(page, "E2E Plugin Target");
    await page.getByTestId(`nav-plugin-app-${legacy.pluginId}/open-boundary`).click();
    const frame = page.frameLocator(".surface-shell iframe");
    await frame.locator("#status").filter({ hasText: /^ready$/u }).waitFor({ timeout: 30_000 });
    await mutationBoundaryFiles(page, recorder, runtime, frame);
    recorder.check("the upgraded historical plugin runs its real API3 application and scoped file grants",
      (await frame.locator("#result").innerText()).includes('"status":"succeeded"'));
    await page.getByTestId("plugin-app-return").click();
    await page.getByTestId("nav-plugins").click();
    await page.locator("button.plugin-row").filter({ hasText: legacy.pluginId }).click();
    const destination = path.join(runtime.controlsDir, "legacy-plugin-migrated-preservation.zip");
    await fs.writeFile(preservationControl, `${destination}\n`);
    await beginBridgeMessageCapture(page, ["pluginPreservation.exportCompleted", "operation.failed"]);
    await page.getByTestId("plugin-preservation-export").click();
    const exported = await waitForCapturedBridgeMessage(page, 60_000);
    recorder.check("upgraded installation still exports its original material through the Host",
      exported.type === "pluginPreservation.exportCompleted" && exported.payload?.missingPackages === 0
        && exported.payload.cancelled === false, { exported });
    const proof = JSON.parse(execFileSync(runtime.pythonExecutable, ["-c",
      "import json,sys;from pathlib import Path;from tests.e2e.product_e2e_runner import _verify_legacy_plugin_archive;print(json.dumps(_verify_legacy_plugin_archive(Path(sys.argv[1]),Path(sys.argv[2]),json.loads(sys.argv[3]))))",
      destination, path.join(path.dirname(runtime.pluginStatePath), "legacy-plugin-preservation.json"), JSON.stringify(upgraded)],
    { cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8", timeout: 30_000, windowsHide: true }));
    recorder.check("migration preserves original private settings, audit and package while recording a genuine upgrade",
      proof.migrationValidated === true && proof.originalPackagePreserved === true, { proof });
    return upgraded;
  } finally {
    await fs.writeFile(sourceControl, previousSource);
    await fs.writeFile(preservationControl, previousTarget);
  }
}

async function resumePluginHostRestart(page, recorder, statePath, runtime) {
  const state = JSON.parse(await fs.readFile(statePath, "utf8"));
  const { start, switched } = await activateRestartedWorkspace(page, state.workspaceId);
  recorder.check("restarted Host reopens the seeded plugin workspace writable",
    switched.result?.workspaceId === state.workspaceId && switched.result?.state === "openedWritable"
      && Number.isSafeInteger(switched.result?.sessionEpoch) && switched.result.sessionEpoch > 0, { start, switched });
  const assertZeroExecutionProcesses = async (label) => {
    const observed = await requestPackagedProcessKill(runtime, "observe-processes", label);
    recorder.check(label, countProcessMembers(observed.members, "vibetable-backend.exe") === 0
      && countProcessMembers(observed.members, "node.exe") === 0
      && countProcessMembers(observed.members, "vibetable.next.exe") === 1
      && countProcessMembers(observed.members, "vibetable-pb.exe") === 1, { observed });
  };
  await page.getByTestId("nav-plugins").click();
  const pluginRow = page.locator("button.plugin-row").filter({ hasText: state.pluginId });
  await pluginRow.waitFor({ timeout: 60_000 });
  const catalog = (await rawBridgeRequest(page, "plugin.catalog.list", { projectKey: state.projectKey })).payload;
  const entry = findCatalogEntry(catalog, state.pluginId);
  recorder.check("installed catalog identity survives cold Host restart",
    entry?.packageHash === state.packageHash && entry.status === "enabled" && entry.projectKey === state.projectKey, { entry });
  const audit = (await rawBridgeRequest(page, "plugin.audit.list", { projectKey: state.projectKey, pluginId: state.pluginId })).payload;
  recorder.check("durable native plugin audit survives Host restart", audit.some(event => event.eventType === "install")
    && audit.some(event => event.eventType === "action" && event.outcome === "succeeded"), { audit });
  const summary = await collectPluginAuditSummaryPages(page, state.projectKey, state.pluginId);
  recorder.check("bounded audit summary pages survive the restart and cover every durable event exactly once",
    summary.events.some(event => event.eventType === "install")
      && summary.events.some(event => event.eventType === "action" && event.outcome === "succeeded")
      && new Set(summary.events.map(event => event.eventId)).size === summary.events.length
      && JSON.stringify(summary.events.map(event => event.eventId).sort())
        === JSON.stringify(audit.map(event => event.eventId).sort()), { summary, audit });
  const legacy = findCatalogEntry(catalog, state.legacyPlugin.pluginId);
  recorder.check("historical installation is visible and explicitly retired without losing identity",
    legacy?.installationId === state.legacyPlugin.installationId && legacy.revision === 1
      && legacy.blockingReasons?.includes("plugin_worker_retired"), { legacy });
  const legacyRow = page.locator("button.plugin-row").filter({ hasText: state.legacyPlugin.pluginId });
  await legacyRow.click();
  recorder.check("historical package diagnosis offers preservation and prevents execution",
    (await page.locator(".blockers").innerText()).includes("迁移到新版插件")
      && await page.locator(".action-row button.run-button").first().isDisabled());
  const exportPath = path.join(runtime.controlsDir, "legacy-plugin-preservation.zip");
  await fs.writeFile(path.join(runtime.controlsDir, "plugin-preservation-target.txt"), `${exportPath}\n`);
  await beginBridgeMessageCapture(page, ["pluginPreservation.exportCompleted", "operation.failed"]);
  await page.getByTestId("plugin-preservation-export").click();
  const exported = await waitForCapturedBridgeMessage(page, 60_000);
  recorder.check("historical package can be preserved through the real Host export UI",
    exported.type === "pluginPreservation.exportCompleted" && exported.payload?.cancelled === false && exported.payload?.missingPackages === 0, { exported });
  if (!runtime.pythonExecutable) throw new Error("The locked test Python is required for archive inspection.");
  const archiveProof = JSON.parse(execFileSync(runtime.pythonExecutable, ["-c",
    "import json,sys;from pathlib import Path;from tests.e2e.product_e2e_runner import _verify_legacy_plugin_archive;print(json.dumps(_verify_legacy_plugin_archive(Path(sys.argv[1]),Path(sys.argv[2]))))",
    exportPath, path.join(path.dirname(statePath), "legacy-plugin-preservation.json")], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8", timeout: 30_000, windowsHide: true,
  }));
  recorder.check("export preserves four original raw records, large unknown settings and original package bytes",
    archiveProof.records === 4 && archiveProof.rawPreserved && archiveProof.originalPackagePreserved, { archiveProof });
  await assertZeroExecutionProcesses("cold catalog and audit avoid plugin execution; the fixed preservation verifier has exited without Python or Node residue");
  await page.getByTestId("nav-tables").click(); await selectTable(page, "E2E Plugin Target");
  await page.getByTestId("nav-plugins").click(); await pluginRow.click();
  const reopenedPaging = await pageThroughAuditHistory(page);
  const reopenedAuditState = page.locator(".audit-log .audit-state").filter({ hasText: /已加载全部审计记录。|加载更多/u });
  await reopenedAuditState.waitFor({ timeout: 30_000 });
  recorder.check("reopened plugin center renders the restarted audit summary page with an explicit end state",
    (await page.locator(".audit-log article").count()) > 0
      && (await reopenedAuditState.innerText()).trim().length > 0);
  recorder.check("restarted multi-page audit history reloads through the real load-more control onto the durable identities",
    reopenedPaging.pages > 1
      && new Set(reopenedPaging.renderedIds).size === reopenedPaging.renderedIds.length
      && isDeepStrictEqual([...reopenedPaging.renderedIds].sort(), audit.map(event => event.eventId).sort())
      && isDeepStrictEqual(summary.events.map(event => event.eventId).sort(),
        audit.map(event => event.eventId).sort()),
    { reopenedPages: reopenedPaging.pages, rendered: reopenedPaging.renderedIds.length,
      durableEvents: audit.length });
  const frame = await openMutationBoundary(page);
  await mutationBoundaryFiles(page, recorder, runtime, frame);
  await assertZeroExecutionProcesses("surface and scoped file roundtrip execute after restart without Python or Node");
  await page.getByRole("button", { name: "关闭插件页面", exact: true }).click();
  const expectedIds = [state.pluginId, state.legacyPlugin.pluginId,
    "com.vibetable.examples.data-overview", "com.vibetable.examples.normalize-text"];
  const installed = expectedIds.map(id => findCatalogEntry(catalog, id));
  recorder.check("catalog retains exactly the native fixtures and the historical installation",
    catalog.length === expectedIds.length && installed.every(item => /^sha256:[0-9a-f]{64}$/u.test(item?.packageHash ?? "")), { expectedIds });
  const packageNames = JSON.parse(execFileSync(runtime.pythonExecutable, ["-c",
    "import json,sys; from backend.infrastructure.plugin_package_lifecycle import _compact_package_digest; print(json.dumps([_compact_package_digest(h)+'.vtplugin' for h in json.loads(sys.argv[1])]))",
    JSON.stringify(installed.map(item => item.packageHash))], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), encoding: "utf8", timeout: 30_000, windowsHide: true,
  }));
  const retained = await listRetainedPluginPackages(state.workspaceRoot);
  recorder.check("retained cache contains exactly all four authoritative original packages",
    isDeepStrictEqual(retained.packages, [...packageNames].sort()) && isDeepStrictEqual(retained.entries, [...packageNames].sort()), { retained });
  const retainedPath = path.join(retained.cacheDirectory, packageNames[0]);
  const withheld = `${retainedPath}.withheld`;
  await fs.rename(retainedPath, withheld);
  try {
    // Re-listing retires stale resource leases and revalidates the authoritative package.
    await rawBridgeRequest(page, "plugin.catalog.list", { projectKey: state.projectKey });
    const described = await rawBridgeRequest(page, "plugin.action.describe", {
      projectKey: state.projectKey, pluginId: state.pluginId, actionId: "open-boundary",
      context: { contract: "vibetable.command-context.v1", projectKey: state.projectKey, collection: state.tableId,
        selectedKeys: [], querySnapshot: null, locale: "zh-CN", theme: "light", density: "comfortable", user: {}, hostVersion: "unknown" },
    });
    recorder.check("missing retained package fails closed with a stable surface diagnosis",
      described.payload?.available === false && described.payload.reasons?.includes("plugin_surface_unavailable"), { described });
    const after = findCatalogEntry((await rawBridgeRequest(page, "plugin.catalog.list", { projectKey: state.projectKey })).payload, state.pluginId);
    recorder.check("a missing local package does not rewrite installation authority",
      after?.packageHash === state.packageHash && after.status === "enabled", { after });
    await assertZeroExecutionProcesses("missing retained package never executes a fallback process");
  } finally { await fs.rename(withheld, retainedPath); }
  await rawBridgeRequest(page, "plugin.catalog.list", { projectKey: state.projectKey });
  await page.getByTestId("nav-tables").click(); await page.getByTestId("nav-plugins").click(); await pluginRow.click();
  await openMutationBoundary(page);
  recorder.check("restoring the exact retained package reopens a working fresh surface", await page.locator(".surface-shell iframe").isVisible());
  await page.getByRole("button", { name: "关闭插件页面", exact: true }).click();
  await assertZeroExecutionProcesses("restored native plugin remains independent of retired execution processes");
  const legacyMigration = await migrateHistoricalPlugin(page, recorder,
    { ...runtime, pluginStatePath: statePath }, state, legacy);
  const migratedProcesses = await requestPackagedProcessKill(runtime, "observe-processes", "historical native upgrade");
  recorder.check("historical migration never launches a Node execution runtime",
    countProcessMembers(migratedProcesses.members, "node.exe") === 0, { migratedProcesses });
  return { workspaceId: state.workspaceId, projectKey: state.projectKey, pluginId: state.pluginId,
    tableId: state.tableId, packageHash: state.packageHash, historicalPreservation: archiveProof, legacyMigration };
}

async function resumeHostPresentation(page, recorder, statePath, runtime) {
  const state = JSON.parse(await fs.readFile(statePath, "utf8"));
  const { start, switched } = await activateRestartedWorkspace(page, state.workspaceId);
  recorder.check("restarted Host resumes the seeded workspace UUID writable",
    switched.result?.workspaceId === state.workspaceId
      && Number.isSafeInteger(switched.result?.sessionEpoch)
      && switched.result.sessionEpoch > 0
      && switched.result?.state === "openedWritable",
    { start, expected: state.workspaceId, switched: switched.result });
  await page.getByTestId("nav-tables").click();
  await selectTable(page, "E2E Host Presentation");
  const keyword = page.getByTestId("view-keyword").locator("input");
  await page.waitForFunction(
    () => document.querySelector('[data-testid="view-keyword"] input')?.value === "preserved",
    undefined,
    { timeout: 30_000 },
  );
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="view-query-controls"]')?.getAttribute("aria-busy") === "false"
      && document.querySelector(".grid-wrapper")?.getAttribute("aria-busy") === "false",
    undefined, { timeout: 30_000 });
  const restored = await rawBridgeRequest(page, "gridState.get", { table: state.tableId });
  recorder.check("second Host reads the saved authoritative presentation state",
    restored.type === "gridState.get" && restored.payload?.revision === state.revision
      && equivalentPresentationState(restored.payload?.state, state.state),
    { restored: restored.payload, expected: state });
  const expectedTitle = state.state?.columns?.find(column => column.name === state.fields?.title);
  const expectedVisibleOrder = state.state.columns.filter(column => column.visible
    && [state.fields.first, state.fields.second].includes(column.name))
    .sort((left, right) => left.order - right.order).map(column => column.name);
  const density = await page.getByTestId("view-density").innerText();
  const layout = await page.evaluate(() => {
    const columns = [...document.querySelectorAll(".tabulator-header .tabulator-col[tabulator-field]")]
      .map(column => {
        const rect = column.getBoundingClientRect();
        const style = getComputedStyle(column);
        return {
          name: column.getAttribute("tabulator-field"), width: rect.width,
          visible: rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden",
          frozen: column.classList.contains("tabulator-frozen"),
          sort: column.getAttribute("aria-sort"),
        };
      });
    return { columns, compact: document.querySelector(".grid-wrapper")?.classList.contains("density-compact") };
  });
  const title = layout.columns.find(column => column.name === state.fields.title);
  const actualVisibleOrder = layout.columns.filter(column => column.visible
    && [state.fields.first, state.fields.second].includes(column.name)).map(column => column.name);
  const expectedSort = state.state.sorts.find(sort => sort.field === state.fields.title);
  recorder.check("second Host restores actual column width, frozen state, visible order, hidden state, density and sort",
    title?.visible && title.frozen && Number.isFinite(expectedTitle?.width)
      // Tabulator writes a numeric CSS px width; browser geometry can be fractional.
      // Keep the allowance to one CSS pixel, not a percentage of the column width.
      && Math.abs(title.width - expectedTitle.width) <= 1
      && expectedVisibleOrder.length === 2
      && equivalentPresentationState(actualVisibleOrder, expectedVisibleOrder)
      && layout.columns.filter(column => actualVisibleOrder.includes(column.name)).every(column => !column.frozen)
      && !(layout.columns.find(column => column.name === state.fields.status)?.visible)
      && density.includes("紧凑") && layout.compact
      && ["asc", "desc"].includes(expectedSort?.direction)
      && title.sort === (expectedSort.direction === "asc" ? "ascending" : "descending"),
    { layout, expectedTitle, expectedVisibleOrder, actualVisibleOrder, density, expectedSort });
  await page.getByTestId("view-filter-trigger").click();
  const filterNodes = page.locator(".control-card--wide:visible .filter-node");
  const filterUi = await filterNodes.evaluateAll(nodes => nodes.map(node => ({
    field: node.querySelector(".field-select")?.textContent?.trim(),
    operator: node.querySelector(".operator-select")?.textContent?.trim(),
    logic: node.querySelector(".joiner-select")?.textContent?.trim() ?? null,
    value: node.querySelector(".value-input input")?.value,
  })));
  recorder.check("second Host restores the real keyword and OR empty-equality filter UI",
    await keyword.inputValue() === state.state?.keyword
      && equivalentPresentationState(filterUi, [
        { field: "Title", operator: "等于", logic: null, value: "preserved" },
        { field: "Status", operator: "等于", logic: "或", value: "" },
      ]),
    { keyword: await keyword.inputValue(), filterUi });
  await page.getByTestId("view-filter-trigger").click();
  await resumeHostCommands(page, recorder, runtime, state.commands);
  return { workspaceId: switched.result?.workspaceId, tableId: state.tableId, state: restored.payload?.state, revision: restored.payload?.revision };
}

function equivalentPresentationState(actual, expected) {
  const normalize = (value) => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === "object") return Object.fromEntries(
      Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, normalize(item)]),
    );
    return value;
  };
  return JSON.stringify(normalize(actual)) === JSON.stringify(normalize(expected));
}
async function scenario13(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-storage").click();
  const settings = page.getByTestId("storage-settings");
  await settings.waitFor({ state: "visible", timeout: 30_000 });

  const verify = page.getByTestId("repository-verify");
  await verify.waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="repository-verify"]');
    return button instanceof HTMLButtonElement && !button.disabled;
  }, null, { timeout: 30_000 });
  recorder.check("repository verification is available through the packaged settings UI",
    await verify.isEnabled(), { disabled: await verify.isDisabled() });
  await verify.click();
  const verification = settings.locator(".n-alert").last();
  await verification.waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("repository verification returns a visible user-facing result",
    (await verification.innerText()).trim().length > 0,
    { text: await verification.innerText() });

  const initialRetentionReply = await rawWorkspaceV2Request(page, "retention.get", {});
  const initialRetention = initialRetentionReply.result;
  const limit = page.getByTestId("retention-repository-limit").locator("input");
  await limit.fill("1");
  await limit.press("Tab");
  const save = page.getByTestId("retention-save");
  recorder.check("retention policy becomes dirty through the real Settings control",
    await save.isEnabled(), { saveDisabled: await save.isDisabled() });
  await beginWorkspaceV2MethodCapture(page, "retention.update");
  await save.click();
  const retentionUpdate = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("retention policy update round-trips through the packaged UI",
    retentionUpdate.type === "workspace.v2.response"
      && retentionUpdate.payload?.method === "retention.update"
      && retentionUpdate.payload?.ok === true
      && ["1", "1.0"].includes(await limit.inputValue()),
  { limit: await limit.inputValue(), retentionUpdate });

  let stalePolicyFailure = "";
  try {
    await rawWorkspaceV2Request(page, "retention.update", {
      expectedRevision: initialRetention.policyRevision,
      snapshotDays: initialRetention.snapshotDays,
      snapshotCount: initialRetention.snapshotCount,
      snapshotBuckets: initialRetention.snapshotBuckets,
      fileRevisionDays: initialRetention.fileRevisionDays,
      fileRevisionCount: initialRetention.fileRevisionCount,
      fileRevisionBuckets: initialRetention.fileRevisionBuckets,
      repositoryLimitBytes: initialRetention.repositoryLimitBytes,
    });
  } catch (error) {
    stalePolicyFailure = String(error);
  }
  await acknowledgeExpectedBridgeFailureByCodeIfPresent(
    page,
    "retention.policy_revision_stale",
  );
  const retainedPolicy = (await rawWorkspaceV2Request(page, "retention.get", {})).result;
  recorder.check("a stale retention policy revision fails closed without overwriting the UI update",
    stalePolicyFailure.includes("retention.policy_revision_stale")
      && retainedPolicy.policyRevision === initialRetention.policyRevision + 1
      && retainedPolicy.repositoryLimitBytes === 1024 ** 3,
  { stalePolicyFailure, initialRetention, retainedPolicy });

  const retentionPlan = page.getByTestId("retention-plan-preview");
  await retentionPlan.waitFor({ state: "visible", timeout: 30_000 });
  await beginWorkspaceV2MethodCapture(page, "retention.plan");
  await retentionPlan.click();
  const retentionPreview = await waitForCapturedBridgeMessage(page, 30_000);
  const cleanupIsEmpty = retentionPreview.type === "workspace.v2.response"
    && retentionPreview.payload?.method === "retention.plan"
    && retentionPreview.payload?.ok === true
    && retentionPreview.payload?.result?.reclaimableBytes === 0
    && Array.isArray(retentionPreview.payload?.result?.blockedReasons)
    && retentionPreview.payload.result.blockedReasons.length === 0;
  const apply = page.getByTestId("retention-plan-apply");
  await apply.waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("retention cleanup preview produces an explicit empty plan before applying it",
    cleanupIsEmpty && await apply.isEnabled(),
  { applyDisabled: await apply.isDisabled(), retentionPreview });
  if (!cleanupIsEmpty) {
    throw new Error("refusing to apply a non-empty retention cleanup plan");
  }

  const sync = page.getByTestId("workspace-storage-sync");
  recorder.check("direct workspace does not fabricate a replica synchronize path",
    !(await sync.isVisible()), { syncVisible: await sync.isVisible() });

  await beginWorkspaceV2MethodCapture(page, "retention.apply");
  await apply.click();
  const retentionApply = await waitForCapturedBridgeMessage(page, 30_000);
  const deletedObjects = retentionApply.payload?.result?.deletedObjects;
  const reclaimedBytes = retentionApply.payload?.result?.reclaimedBytes;
  await apply.waitFor({ state: "hidden", timeout: 30_000 });
  recorder.check("retention cleanup applies the verified empty plan through the packaged UI",
    retentionApply.type === "workspace.v2.response"
      && retentionApply.payload?.method === "retention.apply"
      && retentionApply.payload?.ok === true
      && deletedObjects === 0
      && reclaimedBytes === 0,
  { retentionApply, planCleared: !(await apply.isVisible()) });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "13-protection-policy.png"), fullPage: true });
}

export function installDocumentDiffReadCaptureInPage() {
  if (window.__vibetableE2EDocumentDiffReads) return;
  const webview = window.chrome.webview;
  const previousPostMessage = webview.postMessage;
  const parse = candidate => {
    if (typeof candidate !== "string") return candidate;
    try { return JSON.parse(candidate); } catch { return null; }
  };
  const capture = { pending: new Map(), closes: new Map() };
  const onMessage = event => {
    const message = parse(event.data);
    if (message?.type === "document.diffPageCompleted") {
      capture.pending.delete(message.requestId);
    }
  };
  function postMessage(...args) {
    const message = parse(args[0]);
    if (message?.type === "document.diffPageRequested") {
      capture.pending.set(message.requestId, message.payload.sessionId);
    } else if (message?.type === "document.diffCloseRequested") {
      capture.closes.set(message.requestId, message.payload.sessionId);
    }
    return previousPostMessage.apply(this, args);
  }
  capture.release = () => {
    webview.removeEventListener("message", onMessage);
    if (webview.postMessage === postMessage) webview.postMessage = previousPostMessage;
    if (window.__vibetableE2EDocumentDiffReads === capture) {
      delete window.__vibetableE2EDocumentDiffReads;
    }
  };
  window.__vibetableE2EDocumentDiffReads = capture;
  webview.addEventListener("message", onMessage);
  webview.postMessage = postMessage;
}

export async function closeDocumentDiffThroughUi(page, sessionId) {
  await beginBridgeMessageCapture(page, ["document.diffCloseCompleted"]);
  await page.getByTestId("diff-close").click();
  const closed = await waitForCapturedBridgeMessage(page, 30_000);
  const matchesRequest = await page.evaluate(({ requestId, sessionId }) =>
    window.__vibetableE2EDocumentDiffReads?.closes.get(requestId) === sessionId,
  { requestId: closed.requestId, sessionId });
  if (closed.payload?.sessionId !== sessionId || !matchesRequest) {
    throw new Error("document diff close session identity does not match its UI request");
  }
  // Closing revokes metadata immediately; active page readers release artifacts at their terminal.
  await page.waitForFunction(sessionId => {
    const capture = window.__vibetableE2EDocumentDiffReads;
    if (!capture) throw new Error("document diff read capture was released before cleanup");
    return [...capture.pending.values()].every(id => id !== sessionId);
  }, closed.payload.sessionId, { timeout: 30_000 });
  return closed;
}

export async function startAndCancelDocumentDiffThroughUi(page) {
  await beginBridgeMessageCapture(page, ["document.diffCompleted"]);
  // Arm cancellation before compare action/trace bookkeeping consumes the busy window.
  await Promise.all([
    page.getByTestId("diff-cancel").click({ timeout: 10_000 }),
    page.getByTestId("compare-revision").first().click(),
  ]);
  return await waitForCapturedBridgeMessage(page, 30_000);
}

async function scenario14(page, recorder, _network, runtime, shell = waitForShell) {
  await shell(page, recorder, { requireDatabaseOpened: true });
  await page.evaluate(installDocumentDiffReadCaptureInPage);
  try {
    return await qualifyDocumentDiff(page, recorder, runtime);
  } finally {
    await page.evaluate(() => window.__vibetableE2EDocumentDiffReads?.release());
  }
}

async function qualifyDocumentDiff(page, recorder, runtime) {
  const qualifiedFiles = [];
  await installDocumentDiffPlugin(page, recorder, runtime);
  const sourcePath = path.join(runtime.controlsDir, "document-diff-source.txt");
  const artifactRoot = path.join(runtime.dataRoot, "shell", "document-diff");
  // The 153-line edited tail takes the full text beyond the old LCS matrix budget.
  const prefix = Array.from({ length: 10_000 - 153 }, (_, index) => `共同正文 ${index}`);
  const beforeLines = [...prefix, "deleted-only", "start"];
  const afterLines = [...prefix, "start"];
  for (let index = 0; index < 75; index += 1) {
    beforeLines.push(`old ${index}`, `anchor ${index}`);
    afterLines.push(`new ${index}`, `anchor ${index}`);
  }
  // A 128-code-unit slice would split the emoji in these replacement lines.
  const beforeContextIndex = beforeLines.length - 2;
  const afterContextIndex = afterLines.length - 2;
  beforeLines[beforeContextIndex] = "old 74 ".padEnd(127, "a") + "😀" + "甲".repeat(2600) + "旧版结尾";
  afterLines[afterContextIndex] = "new 74 ".padEnd(127, "b") + "😀" + "乙".repeat(2600) + "新版结尾";
  beforeLines.push("end");
  afterLines.push("end", "inserted-only");
  await fs.writeFile(sourcePath, `${beforeLines.join("\n")}\n`, "utf8");
  await page.getByTestId("nav-files").click();
  const workspace = page.getByTestId("file-workspace");
  await workspace.waitFor({ state: "visible", timeout: 30_000 });
  async function refreshDocumentRow(name, oldHandle) {
    const marker = new Date().toISOString();
    await workspace.getByTestId("document-refresh").click();
    await page.waitForFunction(({ marker, oldHandle, name }) => {
      const diagnostics = window.__vibetableE2EBridgeDiagnostics;
      const refreshed = (diagnostics?.roundTrips ?? []).some(item =>
        item.requestType === "document.listRequested" && item.startedAt > marker
        && item.responseType === "document.listLoaded" && item.code === null);
      // An automatic reload can replace the handle while manual refresh is pending.
      const settled = Object.values(diagnostics?.pending ?? {})
        .every(item => item.requestType !== "document.listRequested");
      const current = [...document.querySelectorAll('[data-testid^="document-row-"]')]
        .find(candidate => candidate.textContent?.includes(name));
      return refreshed && settled && current instanceof HTMLElement
        && current.getAttribute("data-testid") !== oldHandle;
    }, { marker, oldHandle, name }, { timeout: 30_000 });
  }
  await page.getByTestId("document-import").click();
  const row = page.locator('[data-testid^="document-row-"]').filter({
    hasText: "document-diff-source.txt",
  });
  await row.waitFor({ state: "visible", timeout: 30_000 });

  const listed = await rawWorkspaceV2Request(page, "fileHistory.queryDocuments", {
    logic: "and",
    filters: [{ field: "displayName", operator: "eq", value: "document-diff-source.txt" }],
    sort: [{ field: "relativePath", direction: "asc" }],
    limit: 50,
    cursor: null,
  });
  const document = listed.result?.documents?.find(
    (item) => item.relativePath === "document-diff-source.txt",
  );
  recorder.check("host-only picker imports a real TXT into file history",
    typeof document?.documentId === "string"
      && typeof document?.effectiveRevisionId === "string",
  { document });
  const firstTree = await rawWorkspaceV2Request(page, "fileHistory.readTree", {
    documentId: document.documentId,
  });
  const historicalRevisionId = firstTree.result?.effectiveRevisionId;
  const restored = await rawWorkspaceV2Request(page, "fileHistory.restore", {
    documentId: document.documentId,
    expectedEffectiveRevisionId: historicalRevisionId,
    historicalRevisionId,
  });
  let effectiveRevisionId = restored.result?.revisionId;
  recorder.check("real restore creates a second immutable revision for comparison",
    typeof effectiveRevisionId === "string"
      && effectiveRevisionId !== historicalRevisionId,
  { historicalRevisionId, effectiveRevisionId, restored: restored.result });

  const oldHandleAttribute = await row.getAttribute("data-testid");
  await refreshDocumentRow("document-diff-source.txt", oldHandleAttribute);
  const refreshedRow = page.locator('[data-testid^="document-row-"]').filter({
    hasText: "document-diff-source.txt",
  });
  const refreshedHandleAttribute = await refreshedRow.getAttribute("data-testid");
  let entryHandle = refreshedHandleAttribute?.replace(/^document-row-/u, "");
  await refreshedRow.click();
  await workspace.locator(".inspector-tabs button").nth(1).click();
  await page.getByTestId("file-revision-tree").waitFor({ state: "visible" });
  const compare = page.getByTestId("compare-revision").first();
  await compare.waitFor({ state: "visible", timeout: 30_000 });
  await beginBridgeMessageCapture(page, ["document.diffCompleted"]);
  await compare.click();
  const completed = await waitForCapturedBridgeMessage(page, 30_000);
  const resultAlert = page.getByTestId("diff-result");
  await resultAlert.waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("FileRevisionTree uses the closed operation and renders a localized result",
    completed.payload?.outcome === "ready"
      && completed.payload?.session?.historicalRevisionId === historicalRevisionId
      && completed.payload?.session?.effectiveRevisionId === effectiveRevisionId
      && completed.payload?.session?.summary?.totalChangeGroups === 0
      && (await resultAlert.innerText()).trim().length > 0,
  { completed, text: await resultAlert.innerText() });
  await closeDocumentDiffThroughUi(page, completed.payload.session.sessionId);

  // The picker source is a synthetic fixture; immutable workspace revisions are never edited.
  await fs.writeFile(sourcePath, `${afterLines.join("\n")}\n`, "utf8");
  const upgraded = await rawWorkspaceV2Request(page, "fileHistory.upgrade", {
    documentId: document.documentId,
    revisionId: historicalRevisionId,
    pathGrant: "host-picker://file-upgrade",
  });
  effectiveRevisionId = upgraded.result?.revisionId;
  recorder.check("host picker upgrade registers the synthetic changed revision",
    typeof effectiveRevisionId === "string" && effectiveRevisionId !== restored.result?.revisionId,
  { upgraded: upgraded.result });
  const plugin = await startDocumentDiffPlugin(page);
  await page.getByTestId("nav-files").click();
  await workspace.waitFor({ state: "visible", timeout: 30_000 });
  const pluginSession = await openPluginDiff(page, recorder, plugin, {
    documentId: document.documentId, historicalRevisionId, effectiveRevisionId,
  });
  const pluginPage = await plugin.call("page", { sessionId: pluginSession.sessionId, limit: 7 });
  recorder.check("the installed SDK starts with a bounded page before the built-in compare is opened",
    pluginPage.sessionId === pluginSession.sessionId && pluginPage.changes.length === 7
      && typeof pluginPage.nextCursor === "string", { pluginPage });
  const pluginArtifacts = await fs.readdir(artifactRoot);
  recorder.check("the plugin retains an independent comparison artifact directory",
    pluginArtifacts.length === 1, { pluginArtifacts });
  await refreshDocumentRow("document-diff-source.txt", refreshedHandleAttribute);
  const changedRow = page.locator('[data-testid^="document-row-"]').filter({ hasText: "document-diff-source.txt" });
  entryHandle = (await changedRow.getAttribute("data-testid"))?.replace(/^document-row-/u, "");
  await changedRow.click();
  await workspace.locator(".inspector-tabs button").nth(1).click();
  await beginBridgeMessageCapture(page, ["document.diffCompleted"]);
  await page.getByTestId("compare-revision").first().click();
  const changed = await waitForCapturedBridgeMessage(page, 30_000);
  const summary = changed.payload?.session?.summary;
  recorder.check("V2 summary matches the independent text group oracle",
    changed.payload?.outcome === "ready" && summary?.totalChangeGroups === 77
      && summary?.insertions === 1 && summary?.deletions === 1 && summary?.replacements === 75,
  { changed });
  await page.getByTestId("diff-next-page").waitFor({ state: "visible", timeout: 30_000 });
  const firstCount = await page.locator("[data-change-id]").count();
  recorder.check("first screen has a bounded change count", firstCount > 0 && firstCount <= 50 && firstCount < 77, { firstCount });
  const reportDir = path.join(runtime.evidenceDir, "diff-reports");
  await fs.mkdir(reportDir, { recursive: true });
  const pickerControl = path.join(runtime.controlsDir, "document-source.txt");
  const previousSource = await fs.readFile(pickerControl);
  const reports = {};
  try {
    await fs.writeFile(pickerControl, reportDir, "utf8");
    for (const format of ["json", "html"]) {
      await beginBridgeMessageCapture(page, ["document.diffExportCompleted"]);
      await page.getByTestId(`diff-export-${format}`).click();
      const exported = await waitForCapturedBridgeMessage(page, 30_000);
      const receipt = exported.payload;
      recorder.check(`the Host saved the entire ${format} report before loading the next UI page`,
        receipt?.outcome === "saved" && receipt.sessionId === changed.payload.session.sessionId
          && receipt.changeCount === 77 && path.basename(receipt.fileName) === receipt.fileName, { receipt });
      reports[format] = await fs.readFile(path.join(reportDir, receipt.fileName), "utf8");
    }
  } finally {
    await fs.writeFile(pickerControl, previousSource);
  }
  while (await page.getByTestId("diff-next-page").count()) {
    const previous = await page.locator("[data-change-id]").count();
    await page.getByTestId("diff-next-page").click();
    await page.waitForFunction(count => document.querySelectorAll("[data-change-id]").length > count, previous);
  }
  const ids = await page.locator("[data-change-id]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-change-id")));
  const report = JSON.parse(reports.json);
  recorder.check("the 10000-line report preserves absolute source locations",
    beforeLines.length === 10_000 && afterLines.length === 10_000
      && report.changes[0]?.location.paragraphIndex === prefix.length
      && report.changes.at(-1)?.location.paragraphIndex === beforeLines.length
      && report.changes.slice(1, -1).every((change, index) =>
        change.location.paragraphIndex === prefix.length + 2 + 2 * index), { prefixLength: prefix.length });
  recorder.check("the JSON report preserves the source comparison and every ordered change",
    isDeepStrictEqual(report.session, changed.payload.session) && report.export.complete
      && report.export.changeCount === 77 && isDeepStrictEqual(report.changes.map(change => change.changeId), ids),
    { sessionId: report.session?.sessionId, pagination: report.export });
  const htmlIds = Array.from(reports.html.matchAll(/<article class="change" id="change-([a-f0-9]+)"/g), match => match[1]);
  recorder.check("the offline HTML contains every change from the two actual revisions",
    isDeepStrictEqual(htmlIds, ids.map(id => id.replaceAll("-", "")))
      && reports.html.includes(changed.payload.session.historicalRevisionId)
      && reports.html.includes(changed.payload.session.effectiveRevisionId),
    { count: htmlIds.length });
  const text = await page.getByTestId("diff-details").innerText();
  const oraclePresent = Array.from({ length: 75 }, (_, index) => index)
    .every(index => text.includes(`old ${index}`) && text.includes(`new ${index}`));
  recorder.check("paged before-after text has no missing or duplicate groups",
    ids.length === 77 && new Set(ids).size === 77 && oraclePresent
      && text.includes("deleted-only") && text.includes("inserted-only"), { ids });
  await page.getByTestId("diff-result").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(runtime.evidenceDir, "14-diff-details.png"), fullPage: true });
  const closed = await closeDocumentDiffThroughUi(page, changed.payload.session.sessionId);
  const expired = await rawBridgeRequest(page, "document.diffPageRequested", {
    sessionId: closed.payload.sessionId, cursor: null, limit: 50,
  }, 30_000, ["document.diffPageCompleted"]);
  const remaining = await fs.readdir(artifactRoot);
  recorder.check("closing the built-in comparison expires its session and leaves only the plugin artifacts",
    expired.payload?.failure === "sessionExpired" && isDeepStrictEqual(remaining, pluginArtifacts),
    { expired, remaining, pluginArtifacts });
  await page.getByTestId("diff-details").waitFor({ state: "hidden", timeout: 30_000 });
  await verifyPluginTextDiff(recorder, plugin, pluginSession, pluginPage, report, {
    before: { index: beforeContextIndex, text: beforeLines[beforeContextIndex] },
    after: { index: afterContextIndex, text: afterLines[afterContextIndex] },
  });
  const afterPluginClose = await fs.readdir(artifactRoot);
  recorder.check("closing the plugin comparison also removes its retained comparison artifacts",
    afterPluginClose.length === 0, { afterPluginClose });
  await plugin.finish();

  const staleRefreshMarker = new Date().toISOString();
  const staleAdvance = await rawWorkspaceV2Request(page, "fileHistory.restore", {
    documentId: document.documentId,
    expectedEffectiveRevisionId: effectiveRevisionId,
    historicalRevisionId,
  });
  await page.waitForFunction(({ marker, oldHandle }) => {
    const refreshed = (window.__vibetableE2EBridgeDiagnostics?.roundTrips ?? []).some(item =>
      item.requestType === "document.listRequested" && item.startedAt > marker
      && item.responseType === "document.listLoaded" && item.code === null);
    const row = [...document.querySelectorAll('[data-testid^="document-row-"]')]
      .find(candidate => candidate.textContent?.includes("document-diff-source.txt"));
    return refreshed && row instanceof HTMLElement
      && row.getAttribute("data-testid") !== `document-row-${oldHandle}`;
  }, { marker: staleRefreshMarker, oldHandle: entryHandle }, { timeout: 30000 });
  const retired = await rawBridgeRequest(page, "document.diffRequested", {
    entryHandle, operationId: crypto.randomUUID(), historicalRevisionId,
    expectedEffectiveRevisionId: effectiveRevisionId,
  }, 30_000, ["document.diffCompleted"]);
  recorder.check("automatic refresh retires the old document comparison authorization",
    retired.type === "operation.failed" && retired.payload?.code === "DOCUMENT_HANDLE_INVALID",
  { retired });
  await acknowledgeExpectedBridgeFailure(page, retired);
  const currentHandle = (await changedRow.getAttribute("data-testid"))
    ?.replace(/^document-row-/u, "");
  const stale = await rawBridgeRequest(
    page,
    "document.diffRequested",
    {
      entryHandle: currentHandle,
      operationId: crypto.randomUUID(),
      historicalRevisionId,
      expectedEffectiveRevisionId: effectiveRevisionId,
    },
    30_000,
    ["document.diffCompleted"],
  );
  recorder.check("current authorization rejects an advanced comparison revision",
    stale.type === "document.diffCompleted"
      && stale.payload?.outcome === "failure"
      && stale.payload?.failure === "stale",
  { stale, staleAdvance: staleAdvance.result });

  let rawMaterializeFailure = "";
  try {
    await rawWorkspaceV2Request(page, "fileHistory.materializeDiffPair", {
      historicalOnly: false,
      documentId: document.documentId,
      historicalRevisionId,
      expectedEffectiveRevisionId: effectiveRevisionId,
      pathGrant: `host-path-grant://${crypto.randomUUID()}`,
    });
  } catch (error) {
    rawMaterializeFailure = String(error);
  }
  recorder.check("renderer cannot invoke raw diff materialization",
    rawMaterializeFailure.includes("workspace.method_not_public"),
  { rawMaterializeFailure });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "14-document-diff-stale.png"), fullPage: true });


  const docxFixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
    "../../desktop/tests/VibeTable.DocumentDiff.OpenXml.Tests/TestData/Qualification/docx");
  for (const [name, before, after] of [
    ["document-format.docx", "format-before.docx", "format-after.docx"],
    ["document-existing-revisions.docx", "existing-revisions.docx", "existing-revisions.docx"],
    ["document-amount.docx", "amount-before.docx", "amount-after.docx"],
  ]) {
    const normalized = before === after;
    const formatOnly = before === "format-before.docx";
    const fixtureDir = before === "amount-before.docx" ? runtime.controlsDir : docxFixtures;
    const syntheticSource = path.join(runtime.controlsDir, name);
    await fs.copyFile(path.join(fixtureDir, before), syntheticSource);
    await fs.writeFile(path.join(runtime.controlsDir, "document-source.txt"), `${syntheticSource}\n`, "utf8");
    await page.getByTestId("document-import").click();
    const docxRow = page.locator('[data-testid^="document-row-"]').filter({ hasText: name });
    await docxRow.waitFor({ state: "visible", timeout: 30_000 });
    const docxQuery = await rawWorkspaceV2Request(page, "fileHistory.queryDocuments", {
      logic: "and", filters: [{ field: "displayName", operator: "eq", value: name }],
      sort: [{ field: "relativePath", direction: "asc" }], limit: 50, cursor: null,
    });
    const imported = docxQuery.result.documents.find(item => item.relativePath === name);
    const oldTree = await rawWorkspaceV2Request(page, "fileHistory.readTree", { documentId: imported.documentId });
    const historical = oldTree.result.effectiveRevisionId;
    if (normalized) {
      await rawWorkspaceV2Request(page, "fileHistory.restore", {
        documentId: imported.documentId, expectedEffectiveRevisionId: historical, historicalRevisionId: historical,
      });
    } else {
      await fs.copyFile(path.join(fixtureDir, after), syntheticSource);
      await fs.writeFile(path.join(runtime.controlsDir, "file-upgrade-source.txt"), `${syntheticSource}\n`, "utf8");
      await rawWorkspaceV2Request(page, "fileHistory.upgrade", {
        documentId: imported.documentId, revisionId: historical, pathGrant: "host-picker://file-upgrade",
      });
    }
    const oldHandle = await docxRow.getAttribute("data-testid");
    await refreshDocumentRow(name, oldHandle);
    await docxRow.click();
    await workspace.locator(".inspector-tabs button").nth(1).click();
    await beginBridgeMessageCapture(page, ["document.diffCompleted"]);
    await page.getByTestId("compare-revision").first().click();
    const compared = await waitForCapturedBridgeMessage(page, 30_000);
    const session = compared.payload?.session;
    recorder.check(`DOCX ${name} uses the actual Worker session`, compared.payload?.outcome === "ready"
      && session?.format === "docx" && session?.historicalRevisionId === historical,
    { compared });
    if (formatOnly || normalized) {
      recorder.check(`DOCX ${name} reports an independent complete group oracle`,
        session.summary.totalChangeGroups === (normalized ? 0 : 3)
          && session.summary.formattingChanges === (normalized ? 0 : 2)
          && session.summary.otherChanges === (normalized ? 0 : 1)
          && session.summary.insertions === 0 && session.summary.deletions === 0
          && session.summary.replacements === 0 && session.summary.moves === 0
          && session.summary.tableChanges === 0 && session.summary.commentChanges === 0, { summary: session.summary });
    }
    recorder.check(`DOCX ${name} declares coverage and normalization honestly`,
      session.warnings.includes("partialCoverage")
        && (!normalized || session.warnings.includes("existingRevisionsNormalized"))
        && (!formatOnly || !session.warnings.includes("existingRevisionsNormalized"))
        && session.coverage.areas.some(item => item.area === "visibleText" && item.status === "covered")
        && session.coverage.areas.some(item => item.area === "fields" && item.status === "notCovered"),
    { coverage: session.coverage, warnings: session.warnings });
    await page.getByTestId("diff-details").waitFor({ state: "visible" });
    if (!normalized) {
      await page.getByTestId("diff-details").locator("[data-change-id]").first().waitFor({ state: "visible", timeout: 30_000 });
    }
    const details = await page.getByTestId("diff-details").innerText();
    if (!formatOnly && !normalized) {
      const amount = page.locator("[data-change-id]").filter({ hasText: "段落" })
        .filter({ hasText: "100万元" }).filter({ hasText: "120万元" });
      await amount.getByTestId("diff-expand").click();
      await amount.getByTestId("diff-change-meta").waitFor({ state: "visible" });
      const amountText = await amount.innerText();
      recorder.check("DOCX amount change is readable at its paragraph location",
        amountText.includes("段落 1") && amountText.includes("100万元") && amountText.includes("120万元"), { amountText });
      await amount.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(runtime.evidenceDir, "14-docx-amount.png"), fullPage: true });
    } else {
      recorder.check(`DOCX ${name} renders specific locations and readable results`, normalized
        ? details.includes("已有修订已在副本中接受后比较")
        : details.includes("段落格式") && details.includes("仅格式变化的相同正文")
          && details.includes("段落 1") && await page.locator('[data-change-id]').count() === 3,
      { details });
    }
    if (formatOnly) {
      const sizes = await page.locator('[data-change-id] span').evaluateAll(nodes => nodes
        .filter(node => node.textContent.includes("仅格式变化的相同正文"))
        .map(node => getComputedStyle(node).fontSize));
      recorder.check("DOCX direct font size is visibly different", new Set(sizes).size > 1, { sizes });
      await page.locator("[data-change-id]").first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(runtime.evidenceDir, "14-docx-diff-details.png"), fullPage: true });
    }
    const newTree = await rawWorkspaceV2Request(page, "fileHistory.readTree", { documentId: imported.documentId });
    const unchangedHistorical = newTree.result.revisions.find(item => item.revisionId === historical);
    const originalHistorical = oldTree.result.revisions.find(item => item.revisionId === historical);
    recorder.check(`DOCX ${name} comparison preserves authority objects and effective pointer`,
      isDeepStrictEqual(unchangedHistorical, originalHistorical)
        && newTree.result.effectiveRevisionId === session.effectiveRevisionId,
    { originalHistorical, unchangedHistorical, effectiveRevisionId: newTree.result.effectiveRevisionId });
    let closed = await closeDocumentDiffThroughUi(page, session.sessionId);
    if (formatOnly) {
      const cancelled = await startAndCancelDocumentDiffThroughUi(page);
      recorder.check("actual DOCX cancellation returns no ready session", cancelled.payload?.outcome === "failure"
        && cancelled.payload?.failure === "cancelled" && cancelled.payload?.session === null, { cancelled });
      recorder.check("cancelled DOCX cleans all registered Worker outputs",
        !fsSync.existsSync(artifactRoot) || (await fs.readdir(artifactRoot)).length === 0);
      await beginBridgeMessageCapture(page, ["document.diffCompleted"]);
      await page.getByTestId("compare-revision").first().click();
      const retried = await waitForCapturedBridgeMessage(page, 30_000);
      recorder.check("DOCX retries after cancellation with a fresh valid session", retried.payload?.outcome === "ready"
        && retried.payload?.session?.sessionId !== session.sessionId
        && retried.payload?.session?.summary?.totalChangeGroups === 3, { retried });
      closed = await closeDocumentDiffThroughUi(page, retried.payload.session.sessionId);
    }
    const closedPage = await rawBridgeRequest(page, "document.diffPageRequested", {
      sessionId: closed.payload.sessionId, cursor: null, limit: 50,
    }, 30_000, ["document.diffPageCompleted"]);
    const knownRemaining = fsSync.existsSync(artifactRoot) ? await fs.readdir(artifactRoot) : [];
    recorder.check(`DOCX ${name} closes its session and cleans Worker files`,
      closedPage.payload?.failure === "sessionExpired" && knownRemaining.length === 0,
    { closedPage, knownRemaining });
    qualifiedFiles.push({ name, format: "docx", documentId: imported.documentId,
      historicalRevisionId: historical, effectiveRevisionId: newTree.result.effectiveRevisionId,
      historicalContentHash: originalHistorical.contentHash, historicalSize: originalHistorical.size });
  }

  const xlsxFixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
    "../../desktop/tests/VibeTable.DocumentDiff.OpenXml.Tests/TestData/Qualification/xlsx");
  // Frozen from the fixture XML, independently of the production provider.
  const border = "border=border()[bottom()[],diagonal()[],left()[],right()[],top()[]]";
  const font = "charset(val=3:134)[],color(theme=1:1)[],family(val=1:3)[],name(val=2:等线)[],scheme(val=5:minor)[],sz(val=2:11)[]";
  const oldStyle = `font=font()[${font}]; fill=fill()[patternFill(patternType=5:solid)[bgColor(indexed=2:64)[],fgColor(rgb=8:FFFFFFFF)[]]]; ${border}; numFmt=builtin:2; alignment=alignment(vertical=6:center)[]`;
  const newStyle = `font=font()[b=true,${font}]; fill=fill()[patternFill(patternType=5:solid)[bgColor(indexed=2:64)[],fgColor(rgb=8:FFFFFF00)[]]]; ${border}; numFmt=builtin:10; alignment=alignment(vertical=6:center)[]`;
  const defaultStyle = `font=font()[${font.replace("family(val=1:3)", "family(val=1:2)")}]; fill=fill()[patternFill(patternType=4:none)[]]; ${border}; numFmt=builtin:0; alignment=alignment(vertical=6:center)[]`;
  const visibilityOracle = [
    ["other", "报价表", null, "row 8 hidden: true", "row 8 hidden: false"],
    ["other", "报价表", null, "hidden columns: 6:6", "hidden columns: <none>"],
  ];
  const formatOracle = [["format", "报价表", "B7", `style: ${oldStyle}`, `style: ${newStyle}`], ...visibilityOracle];
  const contentOracle = [
    ["other", "新增工作表", null, "sheet name: 待删除工作表", "sheet name: 新增工作表"],
    ["replace", "新增工作表", "A1", "value: text: 旧", "value: text: 新增"],
    ["insert", "报价表", "D1", null, `cell: number: <empty>; style: ${defaultStyle}`],
    ["replace", "报价表", "B7", "value: number: 1e2", "value: number: 12e1"],
    ["format", "报价表", "B7", `style: ${oldStyle}`, `style: ${newStyle}`],
    ["replace", "报价表", "D12", "formula: normal: B12*C12", "formula: normal: B12*C12*(1-E12)"],
    ["replace", "报价表", "D12", "cache: number: 12e1", "cache: number: 108"],
    ["table", "报价表", "A1:C1", "merge: A1:C1", null],
    ["table", "报价表", "A1:D1", null, "merge: A1:D1"],
    ...visibilityOracle,
  ];
  const sparseOracle = Array.from({ length: 75 }, (_, i) => ["replace", "待删除工作表",
    `A${i * 200 + 1}`, `value: number: ${2 * i + 1}`, `value: number: ${-(2 * i + 1)}`]);
  for (const [caseName, oracle] of [["format", formatOracle], ["content", contentOracle], ["sparse", sparseOracle]]) {
    const name = `document-${caseName}.xlsx`;
    const before = path.join(caseName === "sparse" ? runtime.controlsDir : xlsxFixtures, `${caseName}-before.xlsx`);
    const after = path.join(caseName === "sparse" ? runtime.controlsDir : xlsxFixtures, `${caseName}-after.xlsx`);
    const syntheticSource = path.join(runtime.controlsDir, name);
    await fs.copyFile(before, syntheticSource);
    await fs.writeFile(path.join(runtime.controlsDir, "document-source.txt"), `${syntheticSource}\n`, "utf8");
    await page.getByTestId("document-import").click();
    const row = page.locator('[data-testid^="document-row-"]').filter({ hasText: name });
    await row.waitFor({ state: "visible", timeout: 30_000 });
    const queried = await rawWorkspaceV2Request(page, "fileHistory.queryDocuments", {
      logic: "and", filters: [{ field: "displayName", operator: "eq", value: name }],
      sort: [{ field: "relativePath", direction: "asc" }], limit: 50, cursor: null,
    });
    const imported = queried.result.documents.find(item => item.relativePath === name);
    const oldTree = await rawWorkspaceV2Request(page, "fileHistory.readTree", { documentId: imported.documentId });
    const historical = oldTree.result.effectiveRevisionId;
    await fs.copyFile(after, syntheticSource);
    const sourceBytes = await fs.readFile(syntheticSource);
    await fs.writeFile(path.join(runtime.controlsDir, "file-upgrade-source.txt"), `${syntheticSource}\n`, "utf8");
    const upgraded = await rawWorkspaceV2Request(page, "fileHistory.upgrade", {
      documentId: imported.documentId, revisionId: historical, pathGrant: "host-picker://file-upgrade",
    });
    const oldHandle = await row.getAttribute("data-testid");
    await refreshDocumentRow(name, oldHandle);
    await row.click();
    await workspace.locator(".inspector-tabs button").nth(1).click();
    const started = performance.now();
    await beginBridgeMessageCapture(page, ["document.diffCompleted"]);
    await page.getByTestId("compare-revision").first().click();
    const compared = await waitForCapturedBridgeMessage(page, 30_000);
    const session = compared.payload?.session;
    let comparedRevisions = null;
    if (session?.historicalRevisionId !== historical
      || session?.effectiveRevisionId !== upgraded.result?.revisionId
      || session?.summary.totalChangeGroups !== oracle.length) {
      const observedTree = await rawWorkspaceV2Request(page, "fileHistory.readTree", { documentId: imported.documentId });
      comparedRevisions = observedTree.result?.revisions.filter(revision =>
        revision.revisionId === historical || revision.revisionId === session?.effectiveRevisionId);
    }
    recorder.check(`XLSX ${caseName} uses deep production session`, compared.payload?.outcome === "ready"
      && session?.format === "xlsx" && session?.provider === "xlsxBuiltIn"
      && session.historicalRevisionId === historical && session.effectiveRevisionId === upgraded.result?.revisionId
      && session.summary.totalChangeGroups === oracle.length,
    { compared, upgraded, comparedRevisions, expectedHistoricalRevisionId: historical, expectedChangeGroups: oracle.length, importedDocumentId: imported.documentId,
      wallClockMs: performance.now() - started, cellCount: caseName === "sparse" ? 10004 : null,
      sheetCount: caseName === "sparse" ? 2 : null, sharedStringCharacters: caseName === "sparse" ? 200000 : null,
      rowExtent: caseName === "sparse" ? 1048576 : null, inputBytes: sourceBytes.length });
    recorder.check(`XLSX ${caseName} declares cache and partial styles`,
      session.warnings.includes("cachedValuesNotRecalculated") && session.warnings.includes("partialCoverage")
      && session.coverage.areas.some(item => item.area === "worksheetStyles" && item.status === "partial")
      && session.coverage.areas.some(item => item.area === "worksheetFormulas" && item.status === "covered"),
    { coverage: session.coverage, warnings: session.warnings });
    // The UI fetches its first page after diffCompleted. Let it finish before
    // the independent seven-change probe reads from the same session.
    const renderedChanges = page.getByTestId("diff-details").locator("[data-change-id]");
    await renderedChanges.first().waitFor({ state: "visible", timeout: 30_000 });
    const firstCount = await renderedChanges.count();
    recorder.check(`XLSX ${caseName} first screen is bounded`, firstCount <= 50 && firstCount > 0, { firstCount });
    const changes = [];
    let cursor = null;
    do {
      const response = await rawBridgeRequest(page, "document.diffPageRequested", {
        sessionId: session.sessionId, cursor, limit: 7,
      }, 30_000, ["document.diffPageCompleted"]);
      recorder.check(`XLSX ${caseName} page is bounded and valid`, response.payload?.outcome === "ready"
        && response.payload.page.changes.length <= 7, { response });
      changes.push(...response.payload.page.changes);
      cursor = response.payload.page.nextCursor;
    } while (cursor !== null);
    const actual = changes.map(change => [change.kind, change.location.sheetName, change.location.cellAddress,
      change.before === null ? null : change.before.runs.map(run => run.text).join(""),
      change.after === null ? null : change.after.runs.map(run => run.text).join("")]);
    recorder.check(`XLSX ${caseName} complete before-after oracle`, isDeepStrictEqual(actual, oracle)
      && new Set(changes.map(change => change.changeId)).size === oracle.length, { actual, oracle });
    while (await page.getByTestId("diff-next-page").count()) {
      const previous = await page.locator("[data-change-id]").count();
      await page.getByTestId("diff-next-page").click();
      await page.waitForFunction(count => document.querySelectorAll("[data-change-id]").length > count, previous);
    }
    const ids = await page.locator("[data-change-id]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-change-id")));
    recorder.check(`XLSX ${caseName} UI pages preserve stable IDs`,
      isDeepStrictEqual(ids, changes.map(change => change.changeId)), { ids });
    const text = await page.getByTestId("diff-details").innerText();
    recorder.check(`XLSX ${caseName} renders sheet-cell and cache warning`, text.includes("公式未重新计算")
      && text.includes(caseName === "sparse" ? "待删除工作表" : "报价表")
      && text.includes(caseName === "sparse" ? "A1" : "B7"), { text: text.slice(0, 3000) });
    if (caseName === "content") {
      const formula = renderedChanges.filter({ hasText: "公式变化" }).filter({ hasText: "D12" });
      const cached = renderedChanges.filter({ hasText: "公式缓存值变化" }).filter({ hasText: "D12" });
      recorder.check("the formula edit and its saved value are separately readable at D12",
        (await formula.innerText()).includes("B12*C12*(1-E12)") && (await cached.innerText()).includes("108"));
      await formula.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(runtime.evidenceDir, "14-xlsx-formula-cache.png"), fullPage: true });
    }
    if (caseName !== "sparse") {
      await page.locator("[data-change-id]").first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(runtime.evidenceDir, `14-xlsx-${caseName}.png`), fullPage: true });
    }
    const newTree = await rawWorkspaceV2Request(page, "fileHistory.readTree", { documentId: imported.documentId });
    recorder.check(`XLSX ${caseName} preserves historical objects and source`,
      isDeepStrictEqual(newTree.result.revisions.find(item => item.revisionId === historical),
        oldTree.result.revisions.find(item => item.revisionId === historical))
      && newTree.result.effectiveRevisionId === session.effectiveRevisionId
      && sourceBytes.equals(await fs.readFile(syntheticSource)));
    const closed = await closeDocumentDiffThroughUi(page, session.sessionId);
    const expired = await rawBridgeRequest(page, "document.diffPageRequested", {
      sessionId: closed.payload.sessionId, cursor: null, limit: 50,
    }, 30_000, ["document.diffPageCompleted"]);
    const artifactRoot = path.join(runtime.dataRoot, "shell", "document-diff");
    recorder.check(`XLSX ${caseName} expires and cleans known outputs`, expired.payload?.failure === "sessionExpired"
      && (!fsSync.existsSync(artifactRoot) || (await fs.readdir(artifactRoot)).length === 0));
    const historicalRevision = oldTree.result.revisions.find(item => item.revisionId === historical);
    qualifiedFiles.push({ name, format: "xlsx", documentId: imported.documentId,
      historicalRevisionId: historical, effectiveRevisionId: newTree.result.effectiveRevisionId,
      historicalContentHash: historicalRevision.contentHash, historicalSize: historicalRevision.size });
  }
  const session = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  return { workspaceId: session.workspaceId, files: qualifiedFiles };
}

// S39 / #415: one active workspace, one package, two real Hosts. The seed runs
// the complete S38 calculation chain and the complete S14 diff qualification
// inside the same workspace UUID, then binds the two qualified documents to
// the existing 合同甲 record, exercises real current/history search bindings,
// and restores both ancestor revisions through the real UI. The resume phase
// cold-reopens the same manifest UUID in a second real Host and verifies the
// pinned literal calculation oracle plus the restored file identities.
async function waitForActiveWorkspaceShell(page, recorder) {
  await page.getByTestId("nav-home").waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("workspace-switcher").waitFor({ state: "visible", timeout: 30_000 });
  const session = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  recorder.check("combination phase reuses the already-active workspace identity",
    typeof session?.workspaceId === "string" && Number.isSafeInteger(session.sessionEpoch)
      && session.sessionEpoch > 0, { session });
  return session;
}

async function combinationDocumentEntry(page, name) {
  const listed = await rawWorkspaceV2Request(page, "fileHistory.queryDocuments", {
    logic: "and",
    filters: [{ field: "displayName", operator: "eq", value: name }],
    sort: [{ field: "relativePath", direction: "asc" }],
    limit: 50,
    cursor: null,
  });
  return listed.result?.documents?.find(item => item.relativePath === name) ?? null;
}

async function combinationWorkspaceRoot(page, runtime, recorder, workspaceId) {
  const root = path.join(runtime.dataRoot, "shell", "workspaces", workspaceId);
  const manifest = JSON.parse(await fs.readFile(path.join(root, ".vibetable", "workspace.json"), "utf8"));
  recorder.check("combination binds the managed workspace root through its manifest UUID",
    manifest.workspaceId === workspaceId, { manifest, root });
  return root;
}

async function scenario39Seed(page, recorder, runtime) {
  const helpers = {
    waitForShell, createSimpleTable, createV2Field, closeFieldSettingsDrawer, settleFieldSettingsAfterApply,
    rawBridgeRequest, waitForQueryPage, selectTable, selectVisibleNOption, fillNInput,
    waitForVisibleRowCount, chooseTableAction, openFieldSettingsFromHeader,
    beginBridgeMessageCapture, waitForCapturedBridgeMessage, waitForFieldMigration,
    beginCellEdit, waitForStableGridState,
    openWorkspaceCenterFromSwitcher, replicaUiMethod, activateWorkspaceThroughUi,
    canonicalJsonText,
  };
  const reuseShell = () => waitForActiveWorkspaceShell(page, recorder);
  await waitForShell(page, recorder, { requireDatabaseOpened: true });
  const createdSession = await page.evaluate(
    () => window.__vibetableE2EBridgeDiagnostics.workspaceSession);
  const chain = await runCalculationChainJourney(page, recorder, runtime,
    { ...helpers, waitForShell: reuseShell });
  const diff = await scenario14(page, recorder, null, runtime, reuseShell);
  recorder.check("S38 and S14 complete inside the single created workspace identity",
    chain.workspaceId === createdSession.workspaceId && diff.workspaceId === chain.workspaceId,
    { created: createdSession.workspaceId, chain: chain.workspaceId, diff: diff.workspaceId });
  const docx = diff.files.find(file => file.name === COMBINATION_DOCX);
  const xlsx = diff.files.find(file => file.name === COMBINATION_XLSX);
  recorder.check("the combination reuses the real 3-group DOCX and 11-group XLSX qualified files",
    docx?.format === "docx" && typeof docx.historicalContentHash === "string"
      && docx.historicalSize > 0 && docx.historicalRevisionId !== docx.effectiveRevisionId
      && xlsx?.format === "xlsx" && typeof xlsx.historicalContentHash === "string"
      && xlsx.historicalSize > 0 && xlsx.historicalRevisionId !== xlsx.effectiveRevisionId,
    { docx, xlsx });

  // Bind both document identities to the existing 合同甲 record through the
  // real content UI. The body editor field is required by the ContentProfile
  // configuration; it is the only schema addition this scenario makes.
  const mainName = "链路主表";
  await page.getByTestId("nav-tables").click();
  await createV2Field(page, chain.chain.main.tableId, "正文", "editor");
  await selectTable(page, mainName);
  await chooseTableAction(page, "refresh");
  const mainAuthority = (await rawBridgeRequest(page, "query.page", {
    tableId: chain.chain.main.tableId, query: { filters: [], sorts: [], offset: 0, limit: 500 },
  })).payload;
  const mainRecord = mainAuthority.rows.find(
    row => row[chain.chain.main.marker.physicalName] === "合同甲");
  if (!mainRecord?.id) throw new Error(`no 合同甲 record identity: ${JSON.stringify(mainAuthority.snapshot)}`);
  const mainCell = page.locator(
    `.grid-wrapper[aria-busy="false"] .tabulator-cell[tabulator-field="${chain.chain.main.marker.physicalName}"]`,
    { hasText: "合同甲" });
  await mainCell.first().waitFor({ state: "visible", timeout: 30_000 });
  await mainCell.first().click();
  await page.getByTestId("toolbar-content-record").click();
  const profileConfig = page.getByTestId("content-profile-config");
  await profileConfig.waitFor({ state: "visible", timeout: 30_000 });
  await selectVisibleNOption(page, "content-profile-title", "合同");
  await selectVisibleNOption(page, "content-profile-body", "正文");
  await selectVisibleNOptions(page, "content-profile-searchable", ["合同", "正文"]);
  await page.getByTestId("content-profile-save").click();
  const contentPanel = page.getByTestId("content-record-panel");
  await contentPanel.waitFor({ state: "visible", timeout: 30_000 });
  for (const { name, documentId } of [docx, xlsx]) {
    await selectVisibleNOption(page, "content-link-document", name);
    await page.getByTestId("content-link-create").click();
    await documentLinkCards(page, documentId).filter({ hasText: name })
      .getByText("正常", { exact: true }).waitFor({ timeout: 30_000 });
  }
  const links = await rawBridgeRequest(page, "recordDocumentLink.list", {
    tableId: chain.chain.main.tableId, recordId: mainRecord.id,
  });
  recorder.check("both qualified documents link to the existing 合同甲 record through the content UI",
    links.payload?.items?.length === 2 && [docx.documentId, xlsx.documentId].every(id =>
      links.payload.items.some(item => item.link?.documentId === id)), { links: links.payload });
  const linkedDocxCard = documentLinkCards(page, docx.documentId).filter({ hasText: COMBINATION_DOCX });
  await linkedDocxCard.getByTestId("content-link-open").click();
  await contentPanel.waitFor({ state: "hidden", timeout: 30_000 });
  const linkedTree = page.getByTestId("file-revision-tree");
  await linkedTree.waitFor({ state: "visible", timeout: 30_000 });
  await linkedTree.locator(`.tree-row[data-revision-id="${docx.effectiveRevisionId}"]`)
    .waitFor({ state: "visible", timeout: 30_000 });
  const linkedRows = page.locator('[data-testid^="document-row-"]');
  recorder.check("the 合同甲 linked-file entry opens the document's authoritative revision tree",
    await linkedRows.count() === 1 && (await linkedRows.first().innerText()).includes(COMBINATION_DOCX)
      && await linkedTree.locator(`.tree-row[data-revision-id="${docx.effectiveRevisionId}"]`).count() === 1,
    { recordId: mainRecord.id, documentId: docx.documentId, effectiveRevisionId: docx.effectiveRevisionId });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "39-record-file-entry.png"), fullPage: true });

  // Real current/history content search localized to the two documents. The
  // first rebuild initializes the shared index; hit sets are always filtered
  // by the target documentId because other files may share the same text.
  await page.getByTestId("nav-search").click();
  const searchView = page.getByTestId("workspace-search-view");
  await searchView.waitFor({ state: "visible", timeout: 30_000 });
  const rebuilt = await rebuildWorkspaceSearchAndWaitForTerminal(page);
  recorder.check("first WorkspaceSearch rebuild initializes the shared workspace index",
    rebuilt.state === "ready", { rebuilt });
  const scope = async value => page.getByTestId(`workspace-search-scope-${value}`).check();
  const searchFileHits = async query => {
    await page.getByTestId("workspace-search-input").locator("input").fill(query);
    return (await submitWorkspaceSearch(page, { keyboard: true })).hits
      .filter(hit => hit.kind === "file");
  };
  await scope("current");
  const docxCurrent = await searchFileHits("仅格式变化的相同正文");
  recorder.check("DOCX format-only corpus binds its current hit to the upgrade revision",
    docxCurrent.some(hit => hit.canonicalId === docx.documentId
      && hit.sourceRevision === docx.effectiveRevisionId), { docxCurrent });
  await scope("history");
  const docxHistorical = await searchFileHits("仅格式变化的相同正文");
  recorder.check("DOCX history scope resolves the immutable pre-upgrade revision binding",
    docxHistorical.some(hit => hit.canonicalId === docx.documentId
      && hit.sourceRevision === docx.historicalRevisionId), { docxHistorical });
  await scope("current");
  const xlsxCurrent = await searchFileHits("新增");
  recorder.check("XLSX current scope binds the upgraded workbook revision",
    xlsxCurrent.some(hit => hit.canonicalId === xlsx.documentId
      && hit.sourceRevision === xlsx.effectiveRevisionId), { xlsxCurrent });
  await scope("history");
  const xlsxHistorical = await searchFileHits("旧");
  recorder.check("XLSX history scope resolves the historical workbook revision binding",
    xlsxHistorical.some(hit => hit.canonicalId === xlsx.documentId
      && hit.sourceRevision === xlsx.historicalRevisionId), { xlsxHistorical });

  // AC5 chain per file through the real UI: history SearchHit -> exact
  // requested revision -> real 3/11-group diff -> UI ancestor restore -> the
  // XLSX live session is invalidated by that restore -> 0-group re-diff.
  const fileWorkspace = page.getByTestId("file-workspace");
  const openFileHitThroughUi = async (file, query, mode) => {
    await page.getByTestId("nav-search").click();
    await searchView.waitFor({ state: "visible", timeout: 30_000 });
    await scope(mode);
    const revisionId = mode === "history" ? file.historicalRevisionId : file.effectiveRevisionId;
    const hits = await searchFileHits(query);
    const hit = hits.find(item => item.canonicalId === file.documentId && item.sourceRevision === revisionId);
    if (!hit || hit.openTarget?.documentId !== file.documentId) {
      throw new Error(`${mode} hit missing for ${file.name}: ${JSON.stringify(hits)}`);
    }
    // The visible label is a friendly version number. Its title identifies
    // the immutable revision even when names, snippets and timestamps coincide.
    const card = page.getByTestId("workspace-search-result").filter({ hasText: file.name })
      .filter({ has: page.getByTitle(revisionId, { exact: true }) });
    await card.waitFor({ state: "visible", timeout: 30_000 });
    await card.click();
    await fileWorkspace.waitFor({ state: "visible", timeout: 30_000 });
    const rows = page.locator('[data-testid^="document-row-"]');
    await page.locator('[data-testid^="document-row-"][aria-selected="true"]')
      .filter({ hasText: file.name }).waitFor({ state: "visible", timeout: 30_000 });
    const rowCount = await rows.count();
    const check = mode === "history"
      ? `${file.name}: the history SearchHit opens exactly the requested document row`
      : `${file.name}: the current SearchHit opens the effective revision's own document row`;
    recorder.check(check,
      rowCount === 1 && (await rows.innerText()).includes(file.name) && hit.sourceRevision === revisionId,
      { rowCount, hit });
    return hit;
  };
  const openHistoryHitThroughUi = async (file, query) => {
    const hit = await openFileHitThroughUi(file, query, "history");
    const requested = page.locator(
      `.tree-row.requested[data-revision-id="${file.historicalRevisionId}"]`);
    await requested.waitFor({ state: "visible", timeout: 30_000 });
    recorder.check(`${file.name}: the hit focuses its exact source revision in the history tree`,
      (await requested.getAttribute("data-revision-id")) === hit.sourceRevision, { hit });
    return requested;
  };
  const compareThroughUi = async (file, expectedGroups, historicalRow) => {
    await beginBridgeMessageCapture(page, ["document.diffCompleted"]);
    await historicalRow.getByTestId("compare-revision").click();
    const compared = await waitForCapturedBridgeMessage(page, 30_000);
    const session = compared.payload?.session;
    recorder.check(`${file.name}: the pre-restore compare runs its real ${expectedGroups}-group session`,
      compared.payload?.outcome === "ready"
        && session?.historicalRevisionId === file.historicalRevisionId
        && session?.effectiveRevisionId === file.effectiveRevisionId
        && session?.summary?.totalChangeGroups === expectedGroups, { compared });
    await page.getByTestId("diff-result").waitFor({ state: "visible", timeout: 30_000 });
    return session;
  };
  const closeDiffThroughUi = async () => {
    await beginBridgeMessageCapture(page, ["document.diffCloseCompleted"]);
    await page.getByTestId("diff-close").click();
    await waitForCapturedBridgeMessage(page, 30_000);
  };
  const restoreAncestorThroughUi = async (file, liveSession = null) => {
    const row = page.locator('[data-testid^="document-row-"]').filter({ hasText: file.name });
    await row.first().waitFor({ state: "visible", timeout: 30_000 });
    const selected = await row.first().getAttribute("aria-selected");
    const historySelected = await fileWorkspace.getByRole("tab").nth(1).getAttribute("aria-selected");
    recorder.check(`${file.name}: ancestor restore keeps the selected document's open history`,
      await row.count() === 1 && selected === "true" && historySelected === "true",
      { selected, historySelected });
    const tree = page.getByTestId("file-revision-tree");
    await tree.waitFor({ state: "visible", timeout: 30_000 });
    const ancestor = tree.locator(`.tree-row[data-revision-id="${file.historicalRevisionId}"]`);
    await ancestor.waitFor({ state: "visible", timeout: 30_000 });
    const before = await rawWorkspaceV2Request(page, "fileHistory.readTree", {
      documentId: file.documentId,
    });
    // Minimal dedicated inbound listener. The generic beginBridgeMessageCapture
    // owns the single __vibetableE2EBridgeCapture slot and would be silently
    // replaced by the restore method-terminal capture below (whose waiter
    // could then observe the wrong terminal), and diagnostics.notifications
    // only records outbound renderer messages. A real inbound accumulation
    // listener is therefore the smallest honest evidence channel here.
    await page.evaluate(() => {
      if (window.__vibetableE2EFileChangeEvents) return;
      window.__vibetableE2EFileChangeEvents = [];
      window.__vibetableE2EDiffCloseEvents = [];
      window.chrome.webview.addEventListener("message", (event) => {
        let message = event.data;
        if (typeof message === "string") {
          try { message = JSON.parse(message); } catch { return; }
        }
        if (message?.type === "document.diffCloseCompleted") {
          window.__vibetableE2EDiffCloseEvents.push({
            at: new Date().toISOString(), sessionId: message.payload?.sessionId ?? null,
          });
        }
        if (message?.type === "document.workspaceChanged") {
          window.__vibetableE2EFileChangeEvents.push({
            at: new Date().toISOString(),
            reason: message.payload?.reason ?? null,
            affectedCount: message.payload?.affectedCount ?? null,
          });
        }
      });
    });
    if (liveSession) {
      await page.getByTestId("diff-result").waitFor({ state: "visible", timeout: 30_000 });
      const livePage = await rawBridgeRequest(page, "document.diffPageRequested", {
        sessionId: liveSession.sessionId, cursor: null, limit: 50,
      }, 30_000, ["document.diffPageCompleted"]);
      recorder.check(`${file.name}: its live diff session is still ready immediately before restore`,
        livePage.type === "document.diffPageCompleted" && livePage.payload?.outcome === "ready"
          && livePage.payload?.page?.sessionId === liveSession.sessionId,
        { livePage, sessionId: liveSession.sessionId });
    }
    const previousHandle = await row.first().getAttribute("data-testid");
    const refreshMarker = new Date().toISOString();
    await beginWorkspaceV2MethodCapture(page, "fileHistory.restore");
    await ancestor.getByRole("button", { name: /^(用此内容创建新版|将此修订保存为正式版本)$/ }).click();
    const terminal = await waitForCapturedBridgeMessage(page, 30_000);
    const restoreRevisionId = terminal.payload?.result?.revisionId;
    recorder.check(`${file.name}: the UI ancestor restore action returns a fresh revision`,
      terminal.payload?.ok === true && typeof restoreRevisionId === "string"
        && restoreRevisionId !== file.historicalRevisionId
        && restoreRevisionId !== file.effectiveRevisionId, { terminal });
    await page.waitForFunction(({ marker, handle, name }) => {
      const diagnostics = window.__vibetableE2EBridgeDiagnostics;
      // A completed, successful list reload — round trips are only recorded
      // after retirement, and responseType pins the success terminal.
      const refreshed = (diagnostics?.roundTrips ?? []).some(item =>
        item.requestType === "document.listRequested" && item.startedAt > marker
        && item.responseType === "document.listLoaded" && item.code === null);
      const notified = (window.__vibetableE2EFileChangeEvents ?? []).some(item =>
        item.at > marker && item.reason === "restore");
      if (!refreshed || !notified) return false;
      // The refreshed list must actually be applied: a fresh list re-issues
      // the entry handle of the selected document row.
      const current = [...document.querySelectorAll('[data-testid^="document-row-"]')]
        .find(candidate => candidate.textContent?.includes(name));
      return current instanceof HTMLElement && current.getAttribute("data-testid") !== handle;
    }, { marker: refreshMarker, handle: previousHandle, name: file.name }, { timeout: 30_000 });
    recorder.check(
      `${file.name}: the Host restore notice reloads and applies a successful document list`,
      true, { refreshMarker, notice: "document.workspaceChanged(reason=restore)",
        terminal: "document.listLoaded", previousHandle });
    const after = await rawWorkspaceV2Request(page, "fileHistory.readTree", {
      documentId: file.documentId,
    });
    const revisions = after.result?.revisions ?? [];
    const restored = revisions.find(item => item.revisionId === restoreRevisionId);
    recorder.check(`${file.name}: restore appends a new revision that points at the original`,
      after.result?.effectiveRevisionId === restoreRevisionId
        && restored?.kind === "restore"
        && restored?.restoredFromRevisionId === file.historicalRevisionId
        && restored?.parentRevisionId === file.effectiveRevisionId
        && restored?.contentHash === file.historicalContentHash
        && restored?.size === file.historicalSize, { restored });
    recorder.check(`${file.name}: the immutable history objects stay identical across restore`,
      isDeepStrictEqual(
        revisions.find(item => item.revisionId === file.historicalRevisionId),
        before.result?.revisions?.find(item => item.revisionId === file.historicalRevisionId))
      && isDeepStrictEqual(
        revisions.find(item => item.revisionId === file.effectiveRevisionId),
        before.result?.revisions?.find(item => item.revisionId === file.effectiveRevisionId)),
      { historicalRevisionId: file.historicalRevisionId, effectiveRevisionId: file.effectiveRevisionId });
    await tree.locator(`.tree-row[data-revision-id="${restoreRevisionId}"]`)
      .waitFor({ state: "visible", timeout: 30_000 });
    const entry = await combinationDocumentEntry(page, file.name);
    recorder.check(`${file.name}: the refreshed list summary follows the restored revision`,
      entry?.status === "active" && entry?.effectiveRevisionId === restoreRevisionId
        && entry?.sizeBytes === file.historicalSize, { entry });
    return { restoreRevisionId, entry, marker: refreshMarker };
  };
  const compareRestoredThroughUi = async (file, restoreRevisionId) => {
    const row = page.locator('[data-testid^="document-row-"]').filter({ hasText: file.name });
    await row.first().waitFor({ state: "visible", timeout: 30_000 });
    await row.first().click();
    await fileWorkspace.locator(".inspector-tabs button").nth(1).click();
    const tree = page.getByTestId("file-revision-tree");
    await tree.waitFor({ state: "visible", timeout: 30_000 });
    const historical = tree.locator(`.tree-row[data-revision-id="${file.historicalRevisionId}"]`);
    await historical.waitFor({ state: "visible", timeout: 30_000 });
    await beginBridgeMessageCapture(page, ["document.diffCompleted"]);
    await historical.getByTestId("compare-revision").click();
    const compared = await waitForCapturedBridgeMessage(page, 30_000);
    const session = compared.payload?.session;
    recorder.check(`${file.name}: post-restore compare reports zero change groups against the original`,
      compared.payload?.outcome === "ready"
        && session?.historicalRevisionId === file.historicalRevisionId
        && session?.effectiveRevisionId === restoreRevisionId
        && session?.summary?.totalChangeGroups === 0, { compared });
    await page.getByTestId("diff-result").waitFor({ state: "visible", timeout: 30_000 });
  };

  // Frozen current/history hit contract: both files' current bindings are
  // opened through their real result cards before the history chain runs.
  await openFileHitThroughUi(docx, "仅格式变化的相同正文", "current");
  await openFileHitThroughUi(xlsx, "新增", "current");

  // DOCX: hit -> 3-group diff -> close -> restore -> 0-group re-diff -> close.
  const docxRequested = await openHistoryHitThroughUi(docx, "仅格式变化的相同正文");
  await compareThroughUi(docx, 3, docxRequested);
  await closeDiffThroughUi();
  const docxRestore = await restoreAncestorThroughUi(docx);
  await compareRestoredThroughUi(docx, docxRestore.restoreRevisionId);
  await closeDiffThroughUi();

  // XLSX: hit -> live 11-group session kept open across the file's own UI
  // restore; the tree effective change must cancel and expire that session.
  const xlsxRequested = await openHistoryHitThroughUi(xlsx, "旧");
  const liveSession = await compareThroughUi(xlsx, 11, xlsxRequested);
  const xlsxRestore = await restoreAncestorThroughUi(xlsx, liveSession);
  await page.getByTestId("diff-result").waitFor({ state: "hidden", timeout: 30_000 });
  await page.waitForFunction(({ marker, sessionId }) => {
    const roundTrips = window.__vibetableE2EBridgeDiagnostics?.roundTrips ?? [];
    const closed = (window.__vibetableE2EDiffCloseEvents ?? []).some(item =>
      item.sessionId === sessionId && item.at > marker);
    return closed && roundTrips.some(item => item.requestType === "document.diffCloseRequested"
      && item.responseType === "document.diffCloseCompleted" && item.code === null
      && item.startedAt > marker);
  }, { marker: xlsxRestore.marker, sessionId: liveSession.sessionId }, { timeout: 30_000 });
  const expired = await rawBridgeRequest(page, "document.diffPageRequested", {
    sessionId: liveSession.sessionId, cursor: null, limit: 50,
  }, 30_000, ["document.diffPageCompleted"]);
  recorder.check("the pre-restore live XLSX session is invalidated by the restore, not merely CAS-rejected",
    expired.type === "document.diffPageCompleted"
      && expired.payload?.failure === "sessionExpired", { expired, liveSession });
  await compareRestoredThroughUi(xlsx, xlsxRestore.restoreRevisionId);
  await closeDiffThroughUi();
  await page.screenshot({ path: path.join(runtime.evidenceDir, "39-restored-revision-tree.png"), fullPage: true });

  // The materialized workspace files must keep the static before-corpus bytes.
  const workspaceRoot = await combinationWorkspaceRoot(page, runtime, recorder, chain.workspaceId);
  for (const file of [docx, xlsx]) {
    const materialized = await fs.readFile(path.join(workspaceRoot, "files", file.name));
    const corpus = await fs.readFile(fileWorkflowCombinationBeforeCorpus(file.name));
    recorder.check(`${file.name}: the restored effective revision materializes the exact before-corpus bytes`,
      materialized.equals(corpus), { materializedBytes: materialized.length, corpusBytes: corpus.length });
  }

  // Search again without any manual rebuild. The projection worker must move
  // the current bindings to the restored revisions on its own; the superseded
  // current hit may not masquerade as the new current result.
  await page.getByTestId("nav-search").click();
  await searchView.waitFor({ state: "visible", timeout: 30_000 });
  await scope("current");
  const retryFileSearch = async (query, predicate, label, details) => {
    const deadline = Date.now() + 15_000;
    let last = null;
    while (Date.now() < deadline) {
      last = await searchFileHits(query);
      if (predicate(last)) {
        recorder.check(label, true, { last });
        return;
      }
      await page.waitForTimeout(750);
    }
    recorder.check(label, false, { ...details, last });
  };
  await retryFileSearch("仅格式变化的相同正文", hits => fileWorkflowHasCurrentBinding(
      hits, docx.documentId, docxRestore.restoreRevisionId),
  "the DOCX current binding advances to the restored revision without a manual rebuild",
    { docx: docx.documentId, restoredRevisionId: docxRestore.restoreRevisionId });
  await retryFileSearch("旧", hits => fileWorkflowHasCurrentBinding(
      hits, xlsx.documentId, xlsxRestore.restoreRevisionId),
    "the restored XLSX current text remains indexed only under its restored revision",
    { xlsx: xlsx.documentId, restoredRevisionId: xlsxRestore.restoreRevisionId });
  await retryFileSearch("新增", hits => !hits.some(hit => hit.canonicalId === xlsx.documentId),
    "the superseded XLSX current hit no longer masquerades as the current revision",
    { xlsx: xlsx.documentId, supersededRevisionId: xlsx.effectiveRevisionId });
  await scope("history");
  const xlsxHistoryAfter = await searchFileHits("新增");
  recorder.check("history scope still resolves the superseded XLSX upgrade revision",
    xlsxHistoryAfter.some(hit => hit.canonicalId === xlsx.documentId
      && hit.sourceRevision === xlsx.effectiveRevisionId), { xlsxHistoryAfter });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "39-restored-search.png"), fullPage: true });

  // Strict identity whitelist for the resume phase: stable ids plus the
  // authority's existing content hash/size. No computed value is an oracle.
  const whitelistedFile = (file, restoreRevisionId) => ({
    name: file.name, format: file.format, documentId: file.documentId,
    historicalRevisionId: file.historicalRevisionId,
    historicalContentHash: file.historicalContentHash,
    historicalSize: file.historicalSize,
    restoreRevisionId,
  });
  return {
    workspaceId: chain.workspaceId,
    chain: chain.chain,
    files: [whitelistedFile(docx, docxRestore.restoreRevisionId),
      whitelistedFile(xlsx, xlsxRestore.restoreRevisionId)],
    recordId: mainRecord.id,
  };
}

async function scenario39Resume(page, recorder, statePath, runtime) {
  const state = JSON.parse(await fs.readFile(statePath, "utf8"));
  const { start, switched } = await activateRestartedWorkspace(page, state.workspaceId);
  recorder.check("second real Host cold-opens the same workspace UUID writable",
    switched.result?.workspaceId === state.workspaceId
      && Number.isSafeInteger(switched.result?.sessionEpoch)
      && switched.result.sessionEpoch > 0
      && switched.result?.state === "openedWritable",
    { start, expected: state.workspaceId, switched: switched.result });
  const request = async (type, payload) => {
    const response = await rawBridgeRequest(page, type, payload);
    if (response.type === "operation.failed" || response.payload?.error) {
      throw new Error(`${type}: ${JSON.stringify(response)}`);
    }
    return response.payload;
  };
  const authority = async tableId => (await request("query.page", {
    tableId, query: { filters: [], sorts: [], offset: 0, limit: 500 },
  }));
  const { source, summary, main } = state.chain;
  const oracle = FILE_WORKFLOW_FINAL_CALCULATION_ORACLE;
  const sources = fileWorkflowCombinationSources();

  // Complete fresh source values: every frozen row, not just summary numbers.
  const sourcePage = await authority(source.tableId);
  const firstRow = sourcePage.rows.find(row => row[source.marker.physicalName] === "来源-000");
  recorder.check("second Host reads every frozen source row including the single visible edit",
    sourcePage.rows.length === 201 && firstRow?.[source.amount.physicalName] === 4
      && sources.every(expected => sourcePage.rows.some(row =>
        row[source.marker.physicalName] === expected.marker
        && row[source.contract.physicalName] === expected.contract
        && row[source.amount.physicalName] === expected.amount)),
    { first: sources[0], firstRow, sourceCount: sourcePage.rows.length });

  const summaryPage = await authority(summary.tableId);
  const mainPage = await authority(main.tableId);
  const summaryRow = contract => summaryPage.rows.find(
    row => row[summary.marker.physicalName] === contract);
  const mainRow = contract => mainPage.rows.find(
    row => row[main.marker.physicalName] === contract);
  recorder.check("second Host reproduces the pinned literal calculation oracle",
    oracle.every(expected => {
      const summaryTarget = summaryRow(expected.contract);
      const mainTarget = mainRow(expected.contract);
      return summaryTarget?.[summary.lookup.physicalName] === expected.sum
        && summaryTarget?.[summary.doubled.physicalName] === expected.doubled
        && mainTarget?.[main.total.physicalName] === expected.total
        && mainTarget?.[main.linkedLookup.physicalName] === expected.doubled
        && mainTarget?.[main.linkedTotal.physicalName] === expected.total;
    }), { oracle, summary: oracle.map(item => summaryRow(item.contract)),
      main: oracle.map(item => mainRow(item.contract)) });
  recorder.check("relation cells still bind the stable summary row identities",
    oracle.every(expected => mainRow(expected.contract)?.[main.relation.physicalName]
      === summaryRow(expected.contract)?.id),
    { relations: oracle.map(expected => mainRow(expected.contract)?.[main.relation.physicalName]) });

  for (const [tableId, identity, fields] of [
    [summary.tableId, summary, [summary.lookup, summary.doubled]],
    [main.tableId, main, [main.note, main.relation, main.total, main.linkedLookup, main.linkedTotal]],
  ]) {
    const schema = await request("schema.describe", {
      collection: tableId,
      requestGeneration: 0,
      accepts: ["vibetable.relation-capabilities.v1", "vibetable.lookup-query.v1"],
    });
    const columns = schema.schema?.columns ?? [];
    recorder.check(`second Host keeps the whitelisted field identities for ${identity.tableId}`,
      [identity.marker, ...fields].every(field => columns.some(column =>
        column.fieldId === field.fieldId && column.name === field.physicalName)),
      { columns });
  }

  await page.getByTestId("nav-tables").click();
  await selectTable(page, "链路主表");
  await waitForStableGridState(page, { expectedRows: 2 });
  const totalHeader = page.locator(
    `.tabulator-col[tabulator-field="${main.total.physicalName}"]`).first();
  const view = await request("gridState.get", { table: main.tableId });
  const visibleOrder = await page.locator(".grid-wrapper .tabulator-row:visible").evaluateAll(
    (nodes, probe) => nodes.map(node =>
      node.querySelector(`.tabulator-cell[tabulator-field="${probe}"]`)?.textContent?.trim()),
    main.marker.physicalName);
  recorder.check("the persisted computed filter and descending order survive the cold reopen",
    view.state?.filters?.some(item => item.field === main.total.physicalName
      && item.operator === "gt" && Number(item.value) === 1)
      && view.state?.sorts?.[0]?.field === main.total.physicalName
      && view.state.sorts[0].direction === "desc"
      && await totalHeader.getAttribute("aria-sort") === "descending"
      && isDeepStrictEqual(visibleOrder, ["合同甲", "合同乙"]),
    { view, visibleOrder });

  const workspaceRoot = await combinationWorkspaceRoot(page, runtime, recorder, state.workspaceId);
  for (const file of state.files) {
    const tree = await rawWorkspaceV2Request(page, "fileHistory.readTree", {
      documentId: file.documentId,
    });
    const revisions = tree.result?.revisions ?? [];
    const restored = revisions.find(item => item.revisionId === file.restoreRevisionId);
    const historical = revisions.find(item => item.revisionId === file.historicalRevisionId);
    recorder.check(`${file.name}: the restored revision stays effective in the second Host`,
      tree.result?.effectiveRevisionId === file.restoreRevisionId
        && restored?.kind === "restore"
        && restored?.restoredFromRevisionId === file.historicalRevisionId, { restored });
    recorder.check(`${file.name}: the immutable historical object keeps its authority identity`,
      historical?.contentHash === file.historicalContentHash
        && historical?.size === file.historicalSize, { historical });
    const entry = await combinationDocumentEntry(page, file.name);
    recorder.check(`${file.name}: the document list follows the restored effective revision`,
      entry?.status === "active" && entry?.effectiveRevisionId === file.restoreRevisionId, { entry });
    const materialized = await fs.readFile(path.join(workspaceRoot, "files", file.name));
    const corpus = await fs.readFile(fileWorkflowCombinationBeforeCorpus(file.name));
    recorder.check(`${file.name}: the materialized workspace file keeps the before-corpus bytes`,
      materialized.equals(corpus),
      { materializedBytes: materialized.length, corpusBytes: corpus.length });
  }
  const links = await rawBridgeRequest(page, "recordDocumentLink.list", {
    tableId: main.tableId, recordId: state.recordId,
  });
  recorder.check("the 合同甲 record keeps both explicit document links across the cold reopen",
    links.payload?.items?.length === 2 && state.files.every(file =>
      links.payload.items.some(item => item.link?.documentId === file.documentId)),
    { links: links.payload });
  await page.getByTestId("nav-search").click();
  await page.getByTestId("workspace-search-view").waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("workspace-search-scope-current").check();
  for (const [name, query] of [[COMBINATION_DOCX, "仅格式变化的相同正文"], [COMBINATION_XLSX, "旧"]]) {
    const file = state.files.find(item => item.name === name);
    await page.getByTestId("workspace-search-input").locator("input").fill(query);
    const result = await submitWorkspaceSearch(page, { keyboard: true });
    recorder.check(`${name}: cold-reopened current search keeps only the restored revision`,
      fileWorkflowHasCurrentBinding(result.hits, file.documentId, file.restoreRevisionId), { result });
  }
  await page.getByTestId("workspace-search-input").locator("input").fill("新增");
  const obsoleteCurrent = await submitWorkspaceSearch(page, { keyboard: true });
  const resumedXlsx = state.files.find(item => item.name === COMBINATION_XLSX);
  recorder.check("cold-reopened search does not resurrect superseded XLSX current text",
    !obsoleteCurrent.hits.some(hit => hit.kind === "file" && hit.canonicalId === resumedXlsx.documentId),
    { obsoleteCurrent });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "39-resumed.png"), fullPage: true });
  return { workspaceId: switched.result?.workspaceId };
}

async function requestWithStaleWorkspaceScope(page, method, params, staleSession) {
  return page.evaluate(
    ({ rpcMethod, rpcParams, session }) => new Promise((resolve, reject) => {
      const operationId = crypto.randomUUID();
      const requestId = `e2e-${operationId}`;
      const wire = {
        scope: "workspace",
        workspaceId: session.workspaceId,
        sessionEpoch: session.sessionEpoch,
        operationId,
        sequence: Date.now() * 1_000,
      };
      const timer = setTimeout(() => {
        window.chrome.webview.removeEventListener("message", handler);
        reject(new Error(`stale workspace request timed out for ${rpcMethod}`));
      }, 20_000);
      const handler = (event) => {
        let message = event.data;
        if (typeof message === "string") {
          try { message = JSON.parse(message); } catch { return; }
        }
        if (!message || message.requestId !== requestId) return;
        clearTimeout(timer);
        window.chrome.webview.removeEventListener("message", handler);
        resolve(message);
      };
      window.chrome.webview.addEventListener("message", handler);
      window.chrome.webview.postMessage({
        type: "workspace.v2.request",
        requestId,
        scope: wire,
        wire,
        payload: { method: rpcMethod, params: rpcParams, wire },
      });
    }),
    { rpcMethod: method, rpcParams: params, session: staleSession },
  );
}

async function openWorkspaceCenterFromSwitcher(page) {
  const switcher = page.getByTestId("workspace-switcher");
  await switcher.locator(".switcher-trigger").click();
  await page.locator(".n-dropdown-option").last().click();
  await page.getByTestId("workspace-center").waitFor({ state: "visible", timeout: 30_000 });
}

async function switchWorkspaceByName(page, name, minimumEpoch) {
  await beginWritableWorkspaceBootstrapCapture(page, minimumEpoch, "workspace.switch");
  const switcher = page.getByTestId("workspace-switcher");
  await switcher.locator(".switcher-trigger").click();
  await page.locator(".n-dropdown-option").filter({ hasText: name }).click();
  return waitForCapturedBridgeMessage(page, 60_000);
}

async function scenario15(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  const originalSession = await page.evaluate(
    () => window.__vibetableE2EBridgeDiagnostics?.workspaceSession ?? null,
  );
  // Seed the API 3.x plugin catalog (current/rollback revisions, private setting,
  // completed model binding) through the real entry points before the snapshot
  // journey; the resume phase proves the imported semantics after a cold Host.
  const snapshotHelpers = snapshotPackageHelpers();
  const plugin = await seedSnapshotPluginWorkspace(page, recorder, runtime, snapshotHelpers, originalSession);
  // Leave the plugin center for the ordinary snapshot journey.
  await page.getByTestId("nav-home").click();
  await openWorkspaceCenterFromSwitcher(page);
  await page.getByTestId("workspace-create").click();
  const modal = page.getByTestId("workspace-flow-modal");
  await modal.locator("input").first().fill("E2E Switch Target");
  await page.getByTestId("workspace-flow-confirm").click();
  const target = page.getByTestId("workspace-center").getByRole("button", {
    name: /E2E Switch Target/,
  });
  await target.waitFor({ state: "visible", timeout: 60_000 });
  await beginWritableWorkspaceBootstrapCapture(
    page,
    originalSession.sessionEpoch,
    "workspace.open",
  );
  await target.click();
  const targetBootstrap = await waitForCapturedBridgeMessage(page, 60_000);
  const targetSession = targetBootstrap.payload.session;
  recorder.check("Workspace Center creates and opens a second real workspace",
    targetSession.workspaceId !== originalSession.workspaceId
      && targetSession.sessionEpoch > originalSession.sessionEpoch,
  { originalSession, targetSession });

  const switchedBootstrap = await switchWorkspaceByName(
    page,
    "E2E Product Workspace",
    targetSession.sessionEpoch,
  );
  const switchedSession = switchedBootstrap.payload.session;
  recorder.check("workspace switcher rotates the writable session epoch",
    switchedSession.workspaceId === originalSession.workspaceId
      && switchedSession.sessionEpoch > targetSession.sessionEpoch,
  { targetSession, switchedSession });

  const stale = await requestWithStaleWorkspaceScope(
    page,
    "snapshot.list",
    { cursor: null, limit: 1 },
    targetSession,
  );
  const staleText = JSON.stringify(stale);
  recorder.check("the retired workspace epoch cannot write or read into the new session",
    (stale.type === "operation.failed" || stale.type === "workspace.v2.response")
      && (stale.payload?.error?.code === "workspace.session_stale"
        || /session[_ .-]?epoch[_ .-]?stale|stale/i.test(staleText)),
  { stale });
  await acknowledgeExpectedBridgeFailure(page, stale);

  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-versions").click();
  const settings = page.getByTestId("snapshot-settings");
  await settings.waitFor({ state: "visible", timeout: 30_000 });
  const existingSnapshotIds = await page.locator(".snapshot-row").evaluateAll(
    (rows) => rows.map((row) => row.id),
  );
  await page.getByTestId("snapshot-create").click();
  await page.waitForFunction(
    (count) => document.querySelectorAll(".snapshot-row").length > count,
    existingSnapshotIds.length,
    { timeout: 60_000 },
  );
  const createdSnapshotId = await page.locator(".snapshot-row").evaluateAll(
    (rows, existingIds) => rows.map((row) => row.id).find((id) => !existingIds.includes(id)),
    existingSnapshotIds,
  );
  recorder.check("snapshot creation exposes a new immutable timeline identity",
    typeof createdSnapshotId === "string" && createdSnapshotId.startsWith("snapshot-"),
  { existingSnapshotIds, createdSnapshotId });
  const snapshot = page.locator(`[id="${createdSnapshotId}"]`);
  await snapshot.click();
  await page.getByTestId("snapshot-export-open").click();
  await beginWorkspaceV2MethodCapture(page, "snapshot.export");
  await page.getByTestId("snapshot-export-apply").click();
  const exportTerminal = await waitForCapturedBridgeMessage(page, 60_000);
  if (exportTerminal.type === "operation.failed") {
    throw new Error(`snapshot export failed: ${JSON.stringify(exportTerminal)}`);
  }
  const exportResponseSummary = {
    type: exportTerminal.type,
    requestId: exportTerminal.requestId,
    method: exportTerminal.payload?.method ?? null,
    ok: exportTerminal.payload?.ok === true,
  };
  if (exportResponseSummary.type !== "workspace.v2.response"
    || exportResponseSummary.method !== "snapshot.export"
    || !exportResponseSummary.ok) {
    throw new Error(`snapshot export returned an invalid terminal: ${JSON.stringify(
      exportResponseSummary,
    )}`);
  }
  const exportDiagnosticsAfter = await readBridgeDiagnostics(page);
  const exportRoundTrip = exportDiagnosticsAfter?.roundTrips
    .find((item) => item.requestId === exportResponseSummary.requestId) ?? null;
  recorder.check("snapshot export completes through its correlated bridge request",
    exportRoundTrip?.responseType === "workspace.v2.response"
      && exportRoundTrip.requestType === "snapshot.export"
      && exportRoundTrip.code === null
      && !exportDiagnosticsAfter.pending.some(
        (item) => item.requestId === exportRoundTrip.requestId,
      ),
  { exportResponseSummary, exportRoundTrip });
  const packagePath = path.join(runtime.controlsDir, "workspace-snapshot.vtsnapshot");
  const packageBytes = await fs.readFile(packagePath);
  recorder.check("snapshot export writes a non-empty package through the host picker",
    packageBytes.length > 0, { packageSize: packageBytes.length });

  const sourceEpoch = switchedSession.sessionEpoch;
  await beginWritableWorkspaceBootstrapCapture(
    page,
    sourceEpoch,
    "snapshot.openAsNewWorkspace",
  );
  await page.getByTestId("snapshot-open-as-new").click();
  const openedBootstrap = await waitForCapturedBridgeMessage(page, 60_000);
  recorder.check("snapshot open-as-new creates a distinct writable workspace",
    openedBootstrap.payload.session.workspaceId !== switchedSession.workspaceId
      && openedBootstrap.payload.session.sessionEpoch > sourceEpoch,
  { sourceSession: switchedSession, openedSession: openedBootstrap.payload.session });

  const sourceReturn = await switchWorkspaceByName(
    page,
    "E2E Product Workspace",
    openedBootstrap.payload.session.sessionEpoch,
  );
  recorder.check("returning to the source workspace keeps the seeded plugin catalog current",
    sourceReturn.payload.session.workspaceId === originalSession.workspaceId
      && sourceReturn.payload.session.sessionEpoch > openedBootstrap.payload.session.sessionEpoch,
  { sourceSession: sourceReturn.payload.session });
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-versions").click();
  await fs.writeFile(packagePath, "corrupt snapshot package\n", "utf8");
  const corruptRoundTripStart = await page.evaluate(
    () => window.__vibetableE2EBridgeDiagnostics?.roundTrips.length ?? 0,
  );
  await page.getByTestId("snapshot-import").click();
  await page.waitForFunction(
    ({ start }) => window.__vibetableE2EBridgeDiagnostics?.roundTrips
      .slice(start)
      .some((item) => item.requestType === "snapshot.inspectPackage"),
    { start: corruptRoundTripStart },
    { timeout: 30_000 },
  );
  const corruptRoundTrip = await page.evaluate(
    ({ start }) => window.__vibetableE2EBridgeDiagnostics?.roundTrips
      .slice(start)
      .find((item) => item.requestType === "snapshot.inspectPackage") ?? null,
    { start: corruptRoundTripStart },
  );
  const corruptFailure = page.getByTestId("snapshot-operation-error");
  await corruptFailure.waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("a damaged snapshot package fails visibly before import",
    corruptRoundTrip?.code === "snapshot.package_invalid"
      && (await corruptFailure.innerText()).trim().length > 0,
  { corruptRoundTrip, message: await corruptFailure.innerText() });
  await acknowledgeExpectedBridgeFailure(page, corruptRoundTrip);

  await fs.writeFile(packagePath, packageBytes);
  await page.getByTestId("snapshot-import").click();
  await page.getByTestId("snapshot-import-apply").waitFor({ state: "visible", timeout: 30_000 });
  const beforeImport = await page.evaluate(
    () => window.__vibetableE2EBridgeDiagnostics?.workspaceSession?.sessionEpoch ?? 0,
  );
  await beginWritableWorkspaceBootstrapCapture(page, beforeImport, "snapshot.import");
  await page.getByTestId("snapshot-import-apply").click();
  const importedBootstrap = await waitForCapturedBridgeMessage(page, 60_000);
  recorder.check("the restored package imports as another writable workspace through the UI",
    importedBootstrap.payload.session.workspaceId !== switchedSession.workspaceId
      && importedBootstrap.payload.session.sessionEpoch > beforeImport,
  { importedSession: importedBootstrap.payload.session });
  const imported = await captureImportedSnapshotWorkspace(page, recorder, runtime, snapshotHelpers,
    { plugin, importedSession: importedBootstrap.payload.session });
  const sourceRetainedPackages = await sourceRetainedSnapshotPackages(runtime, originalSession);
  await fs.writeFile(path.join(runtime.evidenceDir, "15-snapshot-package-seed.json"), JSON.stringify({
    plugin, imported, sourceRetainedPackages, sourceEpoch: sourceReturn.payload.session.sessionEpoch,
    createdSnapshotId, importedSession: importedBootstrap.payload.session,
  }, null, 2));
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "15-workspace-snapshot-package.png"),
    fullPage: true,
  });
  return {
    workspaceId: originalSession.workspaceId,
    projectKey: plugin.projectKey,
    sessionEpoch: sourceReturn.payload.session.sessionEpoch,
    pluginId: plugin.pluginId,
    installationId: plugin.installationId,
    version: plugin.version,
    packageHash: plugin.packageHash,
    rollbackPackageHash: plugin.rollbackPackageHash,
    revision: plugin.revision,
    setting: plugin.setting,
    model: plugin.model,
    ...imported,
    sourceRetainedPackages,
  };
}

async function verifyLegacySidecarRecovery(page, recorder, runtime, tableId) {
  const diagnostics = await waitForBridgeDiagnosticsToSettle(page);
  if (!diagnostics || diagnostics.pending?.length || diagnostics.failures?.length) {
    throw new Error("legacy preservation recovery requires a quiescent bridge");
  }
  const ownerToken = `legacy-recovery-${crypto.randomUUID()}`;
  await page.evaluate(beginSidecarRecoveryNotificationFailureWindowInPage, { ownerToken, tableId });
  let primaryError = null;
  try {
    const restart = await requestSidecarKill(runtime, "verify legacy definitions and original business data survive sidecar crash");
    recorder.check("legacy recovery terminates only the owned exact sidecar", restart.processName === "vibetable-pb.exe", { restart });
    await waitForTableRecovery(page, "Historical business records", tableId, 2, 60000, ownerToken);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await page.evaluate(releaseSidecarRecoveryNotificationFailureWindowInPage, { ownerToken });
    } catch (error) {
      if (!attachCleanupFailure(primaryError, error, "legacy recovery cleanup also failed")) throw error;
    }
  }
}

function legacyLayoutHelpers() {
  return { waitForShell, createSimpleTable, applyProductMutation, rawBridgeRequest,
    activateRestartedWorkspace, selectTable, acknowledgeExpectedBridgeFailure, requestStorageProof,
    createV2Field, waitForAttachmentList, verifyLegacySidecarRecovery };
}
function snapshotPackageHelpers() {
  return { rawBridgeRequest, switchWorkspaceByName, beginBridgeMessageCapture, waitForCapturedBridgeMessage, activateRestartedWorkspace };
}
async function scenario16(page, recorder, _network, runtime) {
  return seedLegacyLayoutProduct(page, recorder, runtime, legacyLayoutHelpers());
}
async function scenario17(page, recorder, _network, runtime) {
  return runRecordManagerProduct(page, recorder, runtime, {
    waitForShell: async (...args) => {
      const opened = await waitForShell(...args);
      await rejectLegacyRoutes(page, recorder, legacyLayoutHelpers());
      return opened;
    }, createSimpleTable, applyProductMutation, rawBridgeRequest,
  });
}

async function checkLinkedVersions(page, recorder, runtime, document, pinned, following, titleCell) {
  const { documentId, effectiveRevisionId: first } = document;
  const control = (name) => path.join(runtime.controlsDir, name);
  const original = await fs.readFile(control("content-reference-b.json"));
  const replacement = Buffer.from(JSON.stringify({ title: "Second evidence", body: "V2" }));
  const exportPin = async (area, button, outcome) => {
    const destination = control(`pinned-export-${area}`);
    await fs.mkdir(destination);
    await fs.writeFile(control("document-source.txt"), destination, "utf8");
    await beginBridgeMessageCapture(page, ["document.actionCompleted", "operation.failed"]);
    await button.click();
    const reply = await waitForCapturedBridgeMessage(page, 30_000);
    const fileName = "content-reference-b (V1).json";
    const files = await fs.readdir(destination);
    recorder.check(`${area} exports only the pinned V1 bytes with an exact receipt`,
      reply.type === "document.actionCompleted" && reply.payload?.action === "exportRevision"
        && reply.payload.revisionId === first && reply.payload.count === 1 && reply.payload.fileName === fileName
        && files.length === 1 && files[0] === fileName
        && (await fs.readFile(path.join(destination, fileName))).equals(original),
      { files, action: reply.payload?.action });
    await outcome.filter({ hasText: fileName }).waitFor({ state: "visible", timeout: 30_000 });
  };
  const observe = async (button, bytes, description) => {
    const operationId = crypto.randomUUID();
    await fs.writeFile(control("document-open-arm.txt"), operationId, "utf8");
    // The test host replaces the previous receipt before replying. On Windows
    // even a reader of that old receipt can prevent the replacement.
    await beginBridgeMessageCapture(page, ["document.actionCompleted", "operation.failed"]);
    await button.click();
    const reply = await waitForCapturedBridgeMessage(page, 30_000);
    if (reply.type !== "document.actionCompleted" || reply.payload?.action !== "open") {
      throw new Error(`Linked document open failed: ${JSON.stringify(reply)}`);
    }
    const observed = JSON.parse(await fs.readFile(control("document-open-result.json"), "utf8"));
    recorder.check(description,
      observed.operationId === operationId && observed.action === "open" && observed.readOnly === true
        && Buffer.from(observed.bytesBase64, "base64").equals(bytes),
      { readOnly: observed.readOnly, expectedLength: bytes.length });
  };
  await fs.writeFile(control("file-upgrade-source.txt"), control("reference-v2.json") + "\n", "utf8");
  await fs.writeFile(control("reference-v2.json"), replacement);
  const upgraded = await rawWorkspaceV2Request(page, "fileHistory.upgrade", {
    documentId, revisionId: first, pathGrant: "host-picker://file-upgrade",
  });
  const second = upgraded.result?.revisionId;
  recorder.check("linked JSON advances to a distinct effective revision",
    typeof second === "string" && second !== first, { first, second });
  await page.getByTestId("content-links-refresh").click();
  await pinned.locator('[data-testid="content-link-version"][data-has-update="true"]').waitFor();
  // A first page of search results revokes all previously issued entry handles.
  const search = await rawBridgeRequest(page, "document.listRequested", {
    scope: { kind: "global" }, authority: "workspace",
    query: { logic: "and", filters: [{ field: "documentId", operator: "eq", value: documentId }],
      sort: [{ field: "documentId", direction: "asc" }], limit: 1, cursor: null },
  }, 20_000, ["document.listLoaded"]);
  recorder.check("candidate search renews the available document handles",
    search.payload?.entries?.[0]?.documentId === documentId, { documentId });
  await observe(pinned.getByTestId("content-link-open-content"), original, "pinned evidence opens the immutable original bytes");
  await observe(following.getByTestId("content-link-open-content"), replacement, "following evidence opens the effective bytes");
  recorder.check("following references do not offer a fixed copy",
    await following.getByTestId("content-link-export-fixed").count() === 0, {});
  await exportPin("record", pinned.getByTestId("content-link-export-fixed"), pinned.getByTestId("content-link-export-outcome"));

  // Inspect the same record from the whole table. Its follow-current
  // reference must not appear alongside the one historical source.
  await page.locator(".n-drawer-header__close").last().click();
  await page.getByTestId("content-record-panel").waitFor({ state: "hidden", timeout: 30_000 });
  await page.getByTestId("table-result-files").click();
  await page.getByTestId("file-record-pins").click();
  const pin = page.getByTestId("record-pin");
  await pin.waitFor({ state: "visible", timeout: 30_000 });
  const label = await pin.innerText();
  recorder.check("the table lists one historical source with both versions and no record body",
    await pin.count() === 1 && ["E2E content record edited", "content-reference-b.json", "来源", "固定 V1", "当前 V2"].every(part => label.includes(part))
      && !label.includes("Durable violet body"), { label });
  await observe(pin.getByTestId("record-pin-open"), original, "table pin opens the exact original read-only bytes");
  await exportPin("table", pin.getByTestId("record-pin-export"), pin.getByTestId("record-pin-outcome"));
  await page.keyboard.press("Escape");
  await page.getByTestId("record-pins").waitFor({ state: "hidden", timeout: 30_000 });
  await page.getByTestId("file-record-return").click();
  await titleCell.click();
  await page.getByTestId("toolbar-content-record").click();
  await pinned.getByText("正常", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });

  const restored = await rawWorkspaceV2Request(page, "fileHistory.restore", {
    documentId, expectedEffectiveRevisionId: second, historicalRevisionId: first,
  });
  const third = restored.result?.revisionId;
  await page.getByTestId("content-links-refresh").click();
  await following.and(page.locator(`[data-effective-revision-id="${third}"]`)).waitFor({ state: "visible" });
  const tree = await rawWorkspaceV2Request(page, "fileHistory.readTree", { documentId });
  recorder.check("restore creates a new effective revision without retargeting the pin",
    typeof third === "string" && third !== first && third !== second
      && tree.result?.effectiveRevisionId === third
      && [first, second, third].every(id => tree.result.revisions.some(revision =>
        revision.revisionId === id && revision.mimeType === "application/json"))
      && await pinned.getAttribute("data-revision-id") === first
      && await following.getAttribute("data-mode") === "follow",
    { first, second, third });
  await observe(pinned.getByTestId("content-link-open-content"), original, "pinned evidence opens the immutable original bytes");
  await observe(following.getByTestId("content-link-open-content"), original, "following evidence opens the restored bytes");
}

async function materialDocuments(page) {
  const names = ["search-visible.docx", "publication.pdf", "signed-scan.pdf"];
  const reply = await rawWorkspaceV2Request(page, "fileHistory.queryDocuments", {
    logic: "or",
    filters: names.map(value => ({ field: "displayName", operator: "eq", value })),
    sort: [{ field: "relativePath", direction: "asc" }],
    limit: 50,
    cursor: null,
  });
  const docs = reply.result?.documents ?? [];
  if (docs.length !== names.length) throw new Error("Expected exactly three original material files");
  return names.map(name => {
    const doc = docs.find(item => item.relativePath === name && item.status === "active");
    if (!doc?.effectiveRevisionId) throw new Error(`Missing material ${name}`);
    return { documentId: doc.documentId, revisionId: doc.effectiveRevisionId };
  });
}

async function createMaterialGroup(page, recorder, runtime) {
  await page.getByTestId("nav-files").click();
  const row = name => page.locator('[data-testid^="document-row-"]').filter({ hasText: name });
  for (const name of ["publication.pdf", "signed-scan.pdf"]) {
    await fs.writeFile(path.join(runtime.controlsDir, "document-source.txt"),
      `${path.join(runtime.controlsDir, name)}\n`, "utf8");
    await page.getByTestId("document-import").click();
    await row(name).waitFor({ state: "visible", timeout: 30_000 });
  }
  const docs = await materialDocuments(page);
  await row("search-visible.docx").click();
  await page.getByTestId("material-groups-toggle").click();
  await page.getByTestId("material-empty").waitFor();
  await page.getByTestId("material-group-new").click();
  await page.getByTestId("material-group-title").locator("input").fill("Protocol 2026");
  async function choose(field, attr, value) {
    await page.getByTestId(`material-${field}`)
      .locator(".n-base-selection:not(.n-base-selection--disabled)").click();
    await page.locator(`[data-testid="material-${field}-option"][data-${attr}="${value}"]:visible`).click();
  }
  const members = [];
  for (const [index, purpose] of ["draft", "publication", "signed"].entries()) {
    const doc = docs[index];
    if (index) await choose("document", "document-id", doc.documentId);
    await choose("revision", "revision-id", doc.revisionId);
    await choose("purpose", "purpose", purpose);
    await page.getByTestId("material-add").click();
    await page.locator(`[data-testid="material-member"][data-revision-id="${doc.revisionId}"]`).waitFor();
    members.push({ ...doc, purpose, representative: purpose === "publication" });
  }
  await page.locator('[data-testid="material-member"][data-purpose="publication"]')
    .getByTestId("material-representative").click();
  const save = page.getByTestId("material-group-save");
  await page.getByTestId("material-pair-confirm").waitFor();
  recorder.check("a separate signed copy and representative require explicit confirmation", await save.isDisabled());
  await page.getByTestId("material-pair-confirm").click();
  await save.click();
  await page.getByTestId("material-confirmed").waitFor();
  await page.getByTestId("material-close").click();
  await page.getByTestId("material-groups").waitFor({ state: "hidden" });
  return { docs, members };
}

async function verifyRecoveredMaterials(page, recorder, runtime, expected) {
  await page.locator(".n-drawer-header__close").last().click();
  await page.getByTestId("nav-files").click();
  const list = documentId => rawBridgeRequest(page, "materialGroup.listByDocument", { documentId, offset: 0, limit: 10 });
  const saved = await list(expected.docs[2].documentId);
  const group = saved.payload?.items?.[0]?.group;
  recorder.check("confirmed signed scan and searchable publication survive the sidecar restart",
    saved.payload?.total === 1 && group?.pairConfirmed && isDeepStrictEqual(group.members, expected.members),
    { group, expected });
  await page.locator('[data-testid^="document-row-"]').filter({ hasText: "search-visible.docx" }).click();
  for (const member of expected.members.slice(1)) {
    await page.getByTestId("material-groups-toggle").click();
    await page.getByTestId("material-confirmed").waitFor();
    const card = page.locator(`[data-testid="material-member"][data-document-id="${member.documentId}"][data-revision-id="${member.revisionId}"]`);
    if (member.representative) await page.screenshot({ path: path.join(runtime.evidenceDir, "18-materials.png") });
    await card.getByTestId("material-locate").click();
    await page.getByTestId("file-revision-tree")
      .locator(`.tree-row.requested[data-revision-id="${member.revisionId}"]`).waitFor();
  }
  await page.getByTestId("material-groups-toggle").click();
  await page.getByTestId("material-group-delete").click();
  await page.getByTestId("material-delete-confirm").click();
  await page.getByTestId("material-empty").waitFor();
  await page.getByTestId("material-close").click();
  const removed = await list(expected.docs[0].documentId);
  recorder.check("ungrouping leaves the same three documents and revisions without reimport",
    removed.payload?.total === 0 && isDeepStrictEqual(await materialDocuments(page), expected.docs));
}

// Reuse the restored JSON and the three same-stem Office files. The JSON
// already has a reference in another table, which must remain independent.
async function verifyRecordMatching(page, recorder, documentId, existingLinkId) {
  const { result: tree } = await rawWorkspaceV2Request(page, "fileHistory.readTree", { documentId });
  const name = "E2E Document ledger";
  await page.getByTestId("nav-tables").click();
  const { tableId, field } = await createSimpleTable(page, name, "原件编号");
  const keys = ["content-reference-b", "search-visible", "content-reference"];
  await applyProductMutation(page, tableId, keys.map(key => ({
    kind: "insert", recordId: null, values: { [field.physicalName]: key },
  })), "document-match");
  await selectTable(page, name);
  await page.locator(`.tabulator-cell[tabulator-field="${field.physicalName}"]`)
    .filter({ hasText: keys[0] }).waitFor();
  await page.locator('[data-testid="view-query-controls"][aria-busy="false"]').waitFor();
  await page.getByTestId("table-result-files").click();
  await page.getByTestId("file-record-match").click();
  const rows = page.getByTestId("match-row");
  await rows.nth(2).waitFor();
  const ready = rows.and(page.locator('[data-state="ready"]'));
  const ambiguous = rows.and(page.locator('[data-state="multipleFiles"]'));
  const missing = rows.and(page.locator('[data-state="missing"]'));
  recorder.check("matching offers only the exact, unique document and requires explicit selection",
    await rows.count() === keys.length && (await ready.innerText()).includes("content-reference-b.json")
      && (await ambiguous.innerText()).includes(keys[1]) && (await missing.innerText()).includes(keys[2])
      && await page.getByTestId("match-select").count() === 1 && await page.getByTestId("match-review").isDisabled());
  await ready.getByTestId("match-select").check();
  await selectVisibleNOption(page, "match-mode", "固定此修订");
  await page.getByTestId("match-review").click();
  await page.getByTestId("match-confirm").waitFor();
  recorder.check("only the chosen fixed reference reaches confirmation",
    await rows.count() === 1 && (await page.getByTestId("match-review-summary").innerText()).includes("固定"));
  await page.getByTestId("match-confirm").click();
  await page.getByTestId("match-done").waitFor();
  await page.getByTestId("match-close").click();
  await page.getByTestId("document-match").waitFor({ state: "hidden" });
  const records = await rawBridgeRequest(page, "query.page", {
    tableId, query: { filters: [], sorts: [], offset: 0, limit: 10 },
  });
  recorder.check("all matching inputs remain present and unchanged",
    isDeepStrictEqual(records.payload.rows.map(row => row[field.physicalName]).sort(), [...keys].sort()));
  for (const row of records.payload.rows) {
    const { payload } = await rawBridgeRequest(page, "recordDocumentLink.list", { tableId, recordId: row.id });
    const key = row[field.physicalName];
    const link = payload.items[0]?.link;
    recorder.check(`ledger link matches the confirmed decision for ${key}`, key === keys[0]
      ? payload.items.length === 1 && link?.documentId === documentId
        && link.role === "source" && link.revisionId === tree.effectiveRevisionId
      : payload.items.length === 0);
  }
  const reverse = await rawBridgeRequest(page, "recordDocumentLink.listByDocument", {
    documentId, offset: 0, limit: 10,
  });
  recorder.check("matching a second table keeps the previous reference alongside its new pin",
    reverse.payload.total === 2 && reverse.payload.items.some(item => item.link.linkId === existingLinkId)
      && reverse.payload.items.some(item => item.link.tableId === tableId));
}

async function scenario18(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const tableId = await createEmptyTable(page, "E2E Search Records");
  const titleField = await createV2Field(page, tableId, "Title", "text");
  const bodyField = await createV2Field(page, tableId, "Body", "editor");
  const attachmentField = await createV2Field(page, tableId, "Attachment", "file");
  const summaryField = await createV2Field(page, tableId, "Summary", "text");
  await closeFieldSettingsDrawer(page);
  const seeded = { tableId, field: titleField };
  const recordSeed = await applyProductMutation(page, seeded.tableId, [{
    kind: "insert", recordId: null,
    values: {
      [titleField.physicalName]: "E2E searchable record",
      [bodyField.physicalName]: "A durable E2E body indexed from the authoritative record",
    },
  }], "search-seed");
  const seededRow = recordSeed.payload?.affectedRows?.[0];
  const seededRecordId = seededRow?.recordId;

  await selectTable(page, "E2E Search Records");
  await chooseTableAction(page, "refresh");
  const titleCell = page.locator(
    `.tabulator-cell[tabulator-field="${titleField.physicalName}"]`,
  ).first();
  await titleCell.waitFor({ state: "visible", timeout: 30_000 });
  await titleCell.click();
  const recordDocuments = page.getByTestId("toolbar-record-documents");
  const documentTarget = page.getByTestId("record-document-target");
  await recordDocuments.click();
  await documentTarget.filter({ hasText: "E2E searchable record" }).waitFor({ timeout: 30_000 });
  recorder.check("an unconfigured table opens documents for the selected record without profile setup",
    (await documentTarget.innerText()).includes("E2E Search Records")
      && (await documentTarget.innerText()).includes(seededRecordId)
      && await page.getByTestId("content-link-document").isVisible()
      && !await page.getByTestId("content-profile-config").isVisible());
  await page.locator(".n-drawer-header__close").last().click();
  await documentTarget.waitFor({ state: "hidden", timeout: 30_000 });
  await page.getByTestId("toolbar-content-record").click();
  const profileConfig = page.getByTestId("content-profile-config");
  await profileConfig.waitFor({ state: "visible", timeout: 30_000 });
  await selectVisibleNOption(page, "content-profile-title", "Title");
  await selectVisibleNOption(page, "content-profile-body", "Body");
  await selectVisibleNOption(page, "content-profile-summary", "Summary");
  await selectVisibleNOptions(page, "content-profile-searchable", ["Title", "Body"]);
  await page.getByTestId("content-profile-save").click();
  const contentPanel = page.getByTestId("content-record-panel");
  await contentPanel.waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("content-edit").click();
  const contentInputs = contentPanel.locator(".content-main .n-input input, .content-main .n-input textarea");
  await contentInputs.nth(0).fill("E2E content record edited");
  await contentInputs.nth(1).fill("清河项目 · 西区交接");
  await contentInputs.nth(2).fill("Durable violet body saved through the content reading layout.");
  const contentSaveDeadline = Date.now() + 30_000;
  await page.getByTestId("content-record-save").click();
  // Persisted rows can become readable before the save receipt leaves edit mode.
  await page.getByTestId("content-record-save").waitFor({
    state: "hidden",
    timeout: Math.max(1, contentSaveDeadline - Date.now()),
  });
  const contentSaveRemainingMs = contentSaveDeadline - Date.now();
  if (contentSaveRemainingMs <= 0) {
    throw new Error("content record save did not complete within 30 seconds");
  }
  const contentSaved = await waitForQueryPage(page, {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 10 },
  }, (payload) => payload?.rows?.[0]?.[titleField.physicalName]
      === "E2E content record edited"
    && payload.rows[0]?.[summaryField.physicalName] === "清河项目 · 西区交接"
    && payload.rows[0]?.[bodyField.physicalName]
      === "Durable violet body saved through the content reading layout.",
  contentSaveRemainingMs);
  if (Date.now() >= contentSaveDeadline) {
    throw new Error("content record save did not complete within 30 seconds");
  }
  recorder.check("ContentProfile and record edits flow through the packaged content UI",
    (await contentPanel.innerText()).includes("E2E content record edited")
      && (await contentPanel.innerText()).includes("Durable violet body"),
  { tableId, seededRecordId, contentSaved: contentSaved.payload?.rows?.[0] });
  await page.locator(".n-drawer-header__close").last().click();

  const schema = await rawBridgeRequest(page, "schema.describe", {
    collection: tableId,
    requestGeneration: 18_001,
    accepts: ["vibetable.relation-capabilities.v1", "vibetable.lookup-query.v1"],
  });
  const attachmentColumn = schema.payload?.schema?.columns?.find(
    (column) => column.name === attachmentField.physicalName,
  );
  if (!seededRecordId || !attachmentColumn?.fieldId) {
    throw new Error(`search attachment identity unavailable: ${JSON.stringify({ recordSeed, schema })}`);
  }
  const attachmentCell = page.locator(
    `.tabulator-cell[tabulator-field="${attachmentField.physicalName}"]`,
  ).first();
  await attachmentCell.dblclick();
  await page.getByTestId("attachment-upload").click();
  await waitForAttachmentList(
    page,
    { tableId, recordId: seededRecordId, fieldId: attachmentColumn.fieldId },
    (attachments) => attachments.length === 1
      && attachments[0]?.originalName === "e2e-search-attachment-original.txt",
  );

  await page.getByTestId("nav-files").click();
  const documentControl = path.join(runtime.controlsDir, "document-source.txt");
  await fs.writeFile(
    documentControl,
    `${path.join(runtime.controlsDir, "content-reference-a.md")}\n`,
    "utf8",
  );
  await page.getByTestId("document-import").click();
  const markdownRow = page.locator('[data-testid^="document-row-"]').filter({
    hasText: "content-reference-a.md",
  });
  await markdownRow.waitFor({ state: "visible", timeout: 30_000 });
  await fs.writeFile(
    documentControl,
    `${path.join(runtime.controlsDir, "content-reference-b.json")}\n`,
    "utf8",
  );
  await page.getByTestId("document-import").click();
  const jsonRow = page.locator('[data-testid^="document-row-"]').filter({
    hasText: "content-reference-b.json",
  });
  await jsonRow.waitFor({ state: "visible", timeout: 30_000 });
  const andDocuments = await rawWorkspaceV2Request(page, "fileHistory.queryDocuments", {
    logic: "and",
    filters: [
      { field: "displayName", operator: "contains", value: "content-reference" },
      { field: "extension", operator: "eq", value: "md" },
    ],
    sort: [{ field: "relativePath", direction: "asc" }],
    limit: 50,
    cursor: null,
  });
  const orDocuments = await rawWorkspaceV2Request(page, "fileHistory.queryDocuments", {
    logic: "or",
    filters: [
      { field: "displayName", operator: "eq", value: "content-reference-b.json" },
      { field: "extension", operator: "eq", value: "md" },
    ],
    sort: [{ field: "relativePath", direction: "asc" }],
    limit: 50,
    cursor: null,
  });
  const documents = orDocuments.result?.documents ?? [];
  const markdownDocument = documents.find(
    (item) => item.relativePath === "content-reference-a.md",
  );
  const jsonDocument = documents.find(
    (item) => item.relativePath === "content-reference-b.json",
  );
  recorder.check("FileDocument metadata AND/OR preserves mandatory summary semantics",
    andDocuments.result?.documents?.length === 1
      && andDocuments.result.documents[0]?.documentId === markdownDocument?.documentId
      && documents.length === 2
      && documents.every((item) => item.relativePath
        && item.displayName
        && item.extension
        && item.mimeType
        && Number.isInteger(item.sizeBytes)
        && item.sizeBytes > 0
        && item.effectiveRevisionCreatedAt
        && ["active", "deleted"].includes(item.status)),
  { andDocuments: andDocuments.result, orDocuments: orDocuments.result });

  for (const name of ["search-visible.docx", "search-visible.xlsx", "search-visible.pptx"]) {
    await fs.writeFile(documentControl, `${path.join(runtime.controlsDir, name)}\n`, "utf8");
    await page.getByTestId("document-import").click();
    await page.locator('[data-testid^="document-row-"]').filter({ hasText: name })
      .waitFor({ state: "visible", timeout: 30_000 });
  }
  await page.getByTestId("nav-tables").click();
  await selectTable(page, "E2E Search Records");
  await titleCell.waitFor({ state: "visible", timeout: 30_000 });
  await titleCell.click();
  await page.getByTestId("toolbar-content-record").click();
  await contentPanel.waitFor({ state: "visible", timeout: 30_000 });
  await selectVisibleNOption(page, "content-link-document", "content-reference-a.md");
  await page.getByTestId("content-link-create").click();
  const linkedMarkdown = documentLinkCards(page, markdownDocument.documentId).filter({
    hasText: "content-reference-a.md",
  });
  await linkedMarkdown.getByText("正常", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("RecordDocumentLink is created through the content UI without copying identity",
    (await linkedMarkdown.innerText()).includes("正常"),
  { markdownDocument });
  await page.locator(".n-drawer-header__close").last().click();

  await page.getByTestId("nav-files").click();
  await markdownRow.waitFor({ state: "visible", timeout: 30_000 });
  const beforeScopes = await waitForBridgeDiagnosticsToSettle(page);
  const scopeRows = async (scope, visible) => {
    await page.getByTestId("file-reference-filter").locator(".n-base-selection").click();
    await page.locator(`[data-reference-state="${scope}"]:visible`).click();
    await visible.waitFor({ state: "visible", timeout: 30_000 });
    await waitForBridgeDiagnosticsToSettle(page);
    return page.locator(".document-row[data-path]").evaluateAll(rows =>
      rows.map(row => row.getAttribute("data-path")).sort());
  };
  const unreferenced = await scopeRows("unlinked", jsonRow);
  const referenced = await scopeRows("linked", markdownRow);
  const cleared = await scopeRows("all", jsonRow);
  const afterScopes = await waitForBridgeDiagnosticsToSettle(page);
  const perFileLookups = afterScopes.roundTrips.filter(item =>
    item.requestType === "recordDocumentLink.listByDocument"
      && !beforeScopes.roundTrips.some(old => old.requestId === item.requestId));
  recorder.check("file reference scopes partition the original files without individual reverse lookups",
    referenced.length === 1 && referenced[0] === markdownDocument.relativePath
      && unreferenced.length === 4 && unreferenced.includes(jsonDocument.relativePath)
      && !unreferenced.includes(markdownDocument.relativePath)
      && JSON.stringify(cleared) === JSON.stringify([...unreferenced, ...referenced].sort())
      && perFileLookups.length === 0,
  { unreferenced, referenced, cleared, lookups: perFileLookups.length });
  await markdownRow.click({ button: "right" });
  await page.getByTestId("document-unlink").click();
  await page.getByTestId("document-unlink-confirm").click();
  const deletedDocuments = await rawWorkspaceV2Request(page, "fileHistory.queryDocuments", {
    logic: "and",
    filters: [{ field: "displayName", operator: "eq", value: "content-reference-a.md" }],
    sort: [{ field: "relativePath", direction: "asc" }],
    limit: 50,
    cursor: null,
  });
  recorder.check("unlink deletes only the FileHistory document and leaves the explicit link broken",
    deletedDocuments.result?.documents?.length === 1
      && deletedDocuments.result.documents[0]?.status === "deleted",
  { deletedDocuments: deletedDocuments.result });

  await page.getByTestId("nav-tables").click();
  await selectTable(page, "E2E Search Records");
  await titleCell.waitFor({ state: "visible", timeout: 30_000 });
  await titleCell.click();
  await page.getByTestId("toolbar-content-record").click();
  await contentPanel.waitFor({ state: "visible", timeout: 30_000 });
  const brokenLink = documentLinkCards(page, markdownDocument.documentId).filter({
    hasText: "content-reference-a.md",
  });
  await brokenLink.getByText("关联已断开：文件不可用", { exact: true }).waitFor({ timeout: 30_000 });
  await selectVisibleNOption(page, "content-link-document", "content-reference-b.json");
  await brokenLink.getByTestId("content-link-repair").click();
  const repairedLink = documentLinkCards(page, jsonDocument.documentId).filter({
    hasText: "content-reference-b.json",
  });
  await repairedLink.getByText("正常", { exact: true }).waitFor({ timeout: 30_000 });
  const persistedLinks = await rawBridgeRequest(page, "recordDocumentLink.list", {
    tableId,
    recordId: seededRecordId,
  });
  recorder.check("broken RecordDocumentLink repairs to a second authority document",
    persistedLinks.payload?.items?.length === 1
      && persistedLinks.payload.items[0]?.link?.documentId === jsonDocument?.documentId,
  { persistedLinks, jsonDocument });
  const reference = persistedLinks.payload.items[0];
  await selectVisibleNOption(page, "content-link-document", "content-reference-b.json");
  await selectVisibleNOption(page, "content-link-role", "来源");
  await selectVisibleNOption(page, "content-link-mode", "固定此修订");
  await page.getByTestId("content-link-revision").locator(".n-base-selection:not(.n-base-selection--disabled)").click();
  await page.locator(`[data-testid="content-link-revision-option"][data-revision-id="${jsonDocument.effectiveRevisionId}"]:visible`).click();
  await page.getByTestId("content-link-create").click();
  const sourceCard = documentLinkCards(page, jsonDocument.documentId).and(page.locator('[data-role="source"]'));
  await sourceCard.getByText("正常", { exact: true }).waitFor({ timeout: 30_000 });
  const followingCard = documentLinkCards(page, jsonDocument.documentId).and(page.locator('[data-role="reference"]'));
  await checkLinkedVersions(page, recorder, runtime, jsonDocument, sourceCard, followingCard, titleCell);
  await sourceCard.getByTestId("content-link-open").click();
  await contentPanel.waitFor({ state: "hidden", timeout: 30_000 });
  await page.getByTestId("document-references-toggle").click();
  const references = page.getByTestId("document-reference");
  // Pick by visible business context, then independently verify the stable target.
  await references.nth(1).waitFor({ state: "visible", timeout: 30_000 });
  const identified = references.filter({ hasText: "E2E Search Records" })
    .filter({ hasText: "E2E content record edited" }).filter({ hasText: "清河项目 · 西区交接" });
  recorder.check("both roles show the live table, title and configured summary without the body",
    await identified.count() === 2 && await references.filter({ hasText: "Durable violet body" }).count() === 0);
  const original = identified.filter({ hasText: "跟随当前" });
  recorder.check("the file inspector lists distinct roles for the same record after repair",
    await references.count() === 2
      && await original.getAttribute("data-link-id") === reference.link.linkId
      && await original.getAttribute("data-table-id") === tableId
      && await original.getAttribute("data-record-id") === seededRecordId
      && await original.getAttribute("data-role") === "reference"
      && await page.locator('[data-testid="document-reference"][data-role="source"]').count() === 1,
    { reference, seededRecordId });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "18-record-references.png") });
  // Leave the table selection in place before starting from the file. The
  // next trip must require a new selection even after a table refresh.
  await page.getByTestId("document-reference-add").click();
  const confirmTarget = page.getByTestId("file-record-confirm");
  await confirmTarget.waitFor({ state: "visible", timeout: 30_000 });
  await chooseTableAction(page, "refresh");
  await waitForBridgeDiagnosticsToSettle(page);
  await titleCell.waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("file-origin linking requires a new choice after refresh", !await confirmTarget.isEnabled());
  await titleCell.click();
  await confirmTarget.click();
  await documentTarget.filter({ hasText: "清河项目 · 西区交接" }).waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("content-link-source").filter({ hasText: "content-reference-b.json" })
    .waitFor({ state: "visible", timeout: 30_000 });
  await selectVisibleNOption(page, "content-link-role", "支持材料");
  await page.getByTestId("content-link-create").click();
  const createdReference = references.and(page.locator('[aria-current="true"][data-role="supporting"]'));
  await createdReference.waitFor({ state: "visible", timeout: 30_000 });
  const createdId = await createdReference.getAttribute("data-link-id");
  recorder.check("the file opens its own new reference using the original historical revision",
    !!createdId && await references.count() === 3
      && await createdReference.getAttribute("data-table-id") === tableId
      && await createdReference.getAttribute("data-record-id") === seededRecordId
      && await createdReference.getAttribute("data-revision-id") === jsonDocument.effectiveRevisionId);

  await original.getByTestId("document-reference-locate").click();
  const located = page.locator('.tabulator-row.vt-row-selected[aria-selected="true"]')
    .filter({ hasText: "E2E content record edited" });
  await located.waitFor({ state: "visible", timeout: 30_000 });
  const beforeFileReturn = await readBridgeDiagnostics(page);
  await page.getByTestId("document-reference-return").click();
  const returnedRevision = page.getByTestId("file-revision-tree").locator(
    `.tree-row.requested[data-revision-id="${jsonDocument.effectiveRevisionId}"]`,
  );
  await returnedRevision.waitFor({ state: "visible", timeout: 30_000 });
  await original.and(page.locator('[aria-current="true"]')).waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("returning from a following reference keeps the pinned source revision and the exact link",
    await original.getAttribute("data-link-id") === reference.link.linkId
      && await original.getAttribute("data-record-id") === seededRecordId
      && await references.count() === 3
      && await references.and(page.locator('[data-role="supporting"]')).getAttribute("data-link-id") === createdId
      && await references.and(page.locator('[data-role="source"]')).count() === 1);
  const afterFileReturn = await waitForBridgeDiagnosticsToSettle(page);
  recorder.check("returning to the file also finishes restoring the ordinary table query",
    !afterFileReturn.failures.length && !afterFileReturn.pending.length
      && afterFileReturn.roundTrips.some(trip => trip.requestType === "table.queryRequested"
        && trip.responseType === "table.pageLoaded"
        && !beforeFileReturn.roundTrips.some(previous => previous.requestId === trip.requestId)));
  await original.getByTestId("document-reference-locate").click();
  await located.waitFor({ state: "visible", timeout: 30_000 });
  await recordDocuments.click();
  await documentTarget.filter({ hasText: "E2E content record edited" }).waitFor({ timeout: 30_000 });
  await sourceCard.waitFor({ state: "visible", timeout: 30_000 });
  const addedCard = documentLinkCards(page, jsonDocument.documentId).and(page.locator('[data-role="supporting"]'));
  await addedCard.waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("the record sees the same new role and pin without changing existing evidence",
    await addedCard.getAttribute("data-testid") === `content-link-${createdId}`
      && await addedCard.getAttribute("data-revision-id") === jsonDocument.effectiveRevisionId
      && await documentLinkCards(page, jsonDocument.documentId).count() === 3);
  await addedCard.getByTestId("content-link-delete").click();
  await addedCard.waitFor({ state: "detached", timeout: 30_000 });

  recorder.check("the record reached from a file exposes the same target and both roles directly",
    (await documentTarget.innerText()).includes(seededRecordId)
      && await documentLinkCards(page, jsonDocument.documentId).count() === 2
      && !await contentPanel.isVisible());
  await sourceCard.getByTestId("content-link-delete").click();
  await sourceCard.waitFor({ state: "detached", timeout: 30_000 });
  const remaining = await rawBridgeRequest(page, "recordDocumentLink.listByDocument", {
    documentId: jsonDocument.documentId, offset: 0, limit: 1,
  });
  recorder.check("unlinking one role preserves the repaired reference and its revision",
    remaining.payload?.total === 1 && remaining.payload.items[0]?.recordAvailable === true
      && remaining.payload.items[0].link.linkId === reference.link.linkId
      && remaining.payload.items[0].revision === reference.revision,
    { remaining: remaining.payload, reference });
  await page.locator(".n-drawer-header__close").last().click();
  const exitReference = page.getByTestId("document-reference-exit");
  await exitReference.click();
  await exitReference.waitFor({ state: "hidden", timeout: 30_000 });
  await located.waitFor({ state: "hidden", timeout: 30_000 });
  await titleCell.waitFor({ state: "visible", timeout: 30_000 });

  await page.getByTestId("nav-search").click();
  const workspace = page.getByTestId("workspace-search-view");
  await workspace.waitFor({ state: "visible", timeout: 30_000 });

  const rebuiltIndex = await rebuildWorkspaceSearchAndWaitForTerminal(page);
  const indexState = rebuiltIndex.state;
  recorder.check("WorkspaceSearch rebuild completes durably without a silent fallback",
    indexState === "ready", { rebuiltIndex });
  // Independent literal oracle: Word run boundaries cannot split a visible word,
  // and Excel's unused shared-string pool is never searchable cell content.
  await page.getByTestId("workspace-search-input").locator("input").fill("合同编号");
  const visibleWord = await submitWorkspaceSearch(page, { keyboard: true });
  recorder.check("packaged OOXML search preserves the complete Chinese word across runs",
    ["search-visible.docx", "search-visible.xlsx", "search-visible.pptx"].every(name =>
      visibleWord.hits.some(hit => hit.kind === "file" && hit.title === name)), { visibleWord });
  await page.getByTestId("workspace-search-coverage-warning").first()
    .waitFor({ state: "visible", timeout: 30_000 });
  await page.screenshot({ path: path.join(runtime.evidenceDir, "18-ooxml-coverage.png"), fullPage: true });
  await page.getByTestId("workspace-search-result").filter({ hasText: "search-visible.docx" }).click();
  await page.getByTestId("file-workspace").waitFor({ state: "visible", timeout: 30_000 });
  const openedWord = page.locator('[data-testid^="document-row-"]').filter({ hasText: "search-visible.docx" });
  await openedWord.waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("OOXML SearchHit opens the same authority file identity through the real UI",
    await openedWord.count() === 1 && await page.getByTestId("file-location").isVisible());
  await page.getByTestId("file-location-return").click();
  const otherFile = page.locator('[data-testid^="document-row-"]').filter({ hasText: "search-visible.xlsx" });
  await otherFile.waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("returning from a located file restores the file browser",
    await page.getByTestId("file-query-builder").isVisible()
      && await openedWord.isVisible() && !await page.getByTestId("file-location").isVisible());
  await page.getByTestId("nav-search").click();
  await workspace.waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("workspace-search-input").locator("input").fill("SENTINEL-UNREFERENCED-STRING");
  const unusedString = await submitWorkspaceSearch(page);
  recorder.check("unused Excel shared strings do not produce false content hits",
    unusedString.hits.length === 0, { unusedString });
  for (const text of ["SlideTwo", "演讲备注"]) {
    await page.getByTestId("workspace-search-input").locator("input").fill(text);
    const presentation = await submitWorkspaceSearch(page);
    recorder.check(`PPTX referenced slide and notes text stays searchable: ${text}`,
      presentation.hits.some(hit => hit.title === "search-visible.pptx"), { presentation });
  }
  await page.getByTestId("workspace-search-input").locator("input").fill("3");
  const cachedFormula = await submitWorkspaceSearch(page);
  recorder.check("Excel cached formula values remain searchable without recalculation",
    cachedFormula.hits.some(hit => hit.title === "search-visible.xlsx"), { cachedFormula });

  await page.getByTestId("workspace-search-input").locator("input").fill("E2E");
  await submitWorkspaceSearch(page, { keyboard: true });
  const results = page.getByTestId("workspace-search-result");
  await results.first().waitFor({ state: "visible", timeout: 30_000 });
  const kinds = await results.evaluateAll((items) => items.map((item) => item.dataset.kind));
  recorder.check("keyboard search returns current record, attachment, and file sources through the UI",
    kinds.includes("record") && kinds.includes("attachment") && kinds.includes("file")
      && kinds.every((kind) => ["record", "attachment", "file"].includes(kind)),
  { kinds });

  await page.getByTestId("workspace-search-scope-history").check();
  await page.getByTestId("workspace-search-input").locator("input").fill("Marigold");
  const markdownSearch = await submitWorkspaceSearch(page, { keyboard: true });
  await results.first().waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("deleted Markdown visible text remains searchable only in history scope",
    markdownSearch.hits.some((hit) => hit.kind === "file"
      && hit.canonicalId === markdownDocument?.documentId),
  { markdownSearch, markdownDocument });
  await page.getByTestId("workspace-search-scope-current").check();
  await page.getByTestId("workspace-search-input").locator("input").fill("Cobalt");
  const jsonSearch = await submitWorkspaceSearch(page, { keyboard: true });
  await results.first().waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("JSON textual values are extracted into WorkspaceSearch",
    jsonSearch.hits.some((hit) => hit.kind === "file"
      && hit.canonicalId === jsonDocument?.documentId),
  { jsonSearch, jsonDocument });
  await page.getByTestId("workspace-search-input").locator("input").fill("E2E");
  await submitWorkspaceSearch(page);

  await page.getByTestId("workspace-search-filters").locator("summary").click();
  await page.getByTestId("workspace-search-filter-table").locator("input").fill(seeded.tableId);
  await submitWorkspaceSearch(page);
  await results.first().waitFor({ state: "visible", timeout: 30_000 });
  const andKinds = await results.evaluateAll((items) => items.map((item) => item.dataset.kind));
  recorder.check("WorkspaceSearch AND applies the table filter without leaking file hits",
    andKinds.length > 0
      && andKinds.every((kind) => ["record", "attachment"].includes(kind))
      && andKinds.includes("record")
      && andKinds.includes("attachment")
      && !andKinds.includes("file"),
  { andKinds });

  await page.getByTestId("workspace-search-filter-extension").locator("input").fill(".json");
  await workspace.locator(".segmented button", { hasText: "OR" }).click();
  await submitWorkspaceSearch(page);
  await results.first().waitFor({ state: "visible", timeout: 30_000 });
  const orKinds = await results.evaluateAll((items) => items.map((item) => item.dataset.kind));
  recorder.check("WorkspaceSearch OR combines table and extension filters across source kinds",
    orKinds.includes("record") && orKinds.includes("file"),
  { orKinds });

  await page.getByTestId("workspace-search-filter-table").locator("input").fill("");
  await page.getByTestId("workspace-search-filter-extension").locator("input").fill("");
  await page.getByTestId("workspace-search-scope-history").check();
  const historyResult = await submitWorkspaceSearch(page);
  const expectedHistoryFileCount = historyResult.hits.filter((hit) => hit.kind === "file").length;
  await page.waitForFunction(
    (expected) => document.querySelectorAll(
      '[data-testid="workspace-search-result"][data-kind="file"]',
    ).length >= expected,
    expectedHistoryFileCount,
    { timeout: 30_000 },
  );
  const historyFiles = page.locator(
    '[data-testid="workspace-search-result"][data-kind="file"]',
  );
  recorder.check("WorkspaceSearch history scope exposes immutable file revisions",
    expectedHistoryFileCount >= 2 && await historyFiles.count() >= expectedHistoryFileCount,
  { expectedHistoryFileCount, historyFileCount: await historyFiles.count(), historyResult });

  await page.getByTestId("workspace-search-scope-current").check();
  await page.getByTestId("workspace-search-filter-extension").locator("input").fill("");
  await workspace.locator(".segmented button", { hasText: "AND" }).click();
  const staleBaseline = await submitWorkspaceSearch(page);
  const staleRecordHit = staleBaseline.hits.find((candidate) => candidate.kind === "record");
  if (!staleRecordHit?.canonicalId) {
    throw new Error(`stale SearchHit setup lacks a record target: ${JSON.stringify(staleBaseline)}`);
  }
  const staleRecord = page.locator(
    '[data-testid="workspace-search-result"][data-kind="record"]',
  ).first();
  await staleRecord.waitFor({ state: "visible", timeout: 30_000 });
  if (!seededRecordId) throw new Error(`Search seed did not return a record id: ${JSON.stringify(recordSeed)}`);
  const staleBefore = await rawBridgeRequest(page, "query.page", {
    tableId: seeded.tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 10 },
  });
  const staleBeforeRow = staleBefore.payload?.rows?.find((row) => row.id === seededRecordId);
  const staleBeforeRevision = Number(staleBefore.payload?.snapshot?.dataRevision);
  if (!staleBeforeRow?.__vibetableDigest
      || !staleBefore.payload?.snapshot?.schemaRevision
      || !Number.isSafeInteger(staleBeforeRevision)) {
    throw new Error(`stale SearchHit setup lacks current authority: ${JSON.stringify(staleBefore)}`);
  }
  const staleToken = `search-stale-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const staleMutation = await rawBridgeRequest(page, "mutation.apply", {
    contractVersion: "2.0",
    requestId: staleToken,
    idempotencyKey: staleToken,
    tableId: seeded.tableId,
    schemaRevision: staleBefore.payload.snapshot.schemaRevision,
    operations: [{
      kind: "update", recordId: seededRecordId,
      values: { [titleField.physicalName]: "E2E searchable record changed" },
      expectedDigest: staleBeforeRow.__vibetableDigest,
    }],
    actor: { type: "user", id: "product-e2e", displayName: "Product E2E" },
    expectedRevision: null,
    expectedDigest: null,
  }, 20_000, ["mutation.apply", "operation.failed"]);
  if (staleMutation.type !== "mutation.apply"
      || staleMutation.payload?.status !== "applied"
      || staleMutation.payload?.error?.code) {
    throw new Error(`stale SearchHit authority update failed: ${JSON.stringify(staleMutation)}`);
  }
  const staleAfter = await rawBridgeRequest(page, "query.page", {
    tableId: seeded.tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 10 },
  });
  const staleAfterRevision = Number(staleAfter.payload?.snapshot?.dataRevision);
  recorder.check("stale SearchHit setup commits a newer authority revision",
    staleAfter.type === "query.page"
      && Number.isSafeInteger(staleAfterRevision)
      && staleAfterRevision > staleBeforeRevision
      && staleAfter.payload?.rows?.find((row) => row.id === seededRecordId)
        ?.[titleField.physicalName] === "E2E searchable record changed",
  { staleBeforeRevision, staleAfterRevision, staleMutation, staleAfter });
  await staleRecord.focus();
  const staleResolution = await awaitStaleSearchHitResolution({
    page,
    triggerResolve: async () => {
      await staleRecord.press("Enter");
    },
    expectedCanonicalId: staleRecordHit.canonicalId,
  });
  recorder.check("keyboard opening a stale SearchHit resolves the same authority target",
    staleResolution.status === "stale"
      && staleResolution.canonicalId === staleRecordHit.canonicalId,
  { staleResolution, expectedCanonicalId: staleRecordHit.canonicalId });
  const staleMessage = page.locator(".n-message").last();
  await staleMessage.waitFor({ state: "visible", timeout: 30_000 });
  const staleMessageText = (await staleMessage.innerText()).trim();
  const staleMessageWasVisible = await staleMessage.isVisible();
  const activeSearchInput = page.getByTestId("workspace-search-input").locator("input");
  await activeSearchInput.focus();
  recorder.check("keyboard opening a stale SearchHit re-resolves authority and stays in Search",
    staleMessageWasVisible
      && staleMessageText.length > 0
      && await workspace.isVisible()
      && await activeSearchInput.isVisible()
      && await activeSearchInput.evaluate((element) => element === document.activeElement),
  { staleMessage: staleMessageText });

  const materials = await createMaterialGroup(page, recorder, runtime);
  await page.getByTestId("nav-search").click();
  await workspace.waitFor({ state: "visible", timeout: 30_000 });
  const freshTableName = page.getByTestId("sidebar-table-name")
    .filter({ hasText: "E2E Search Records" });
  // S7-aligned pre-kill guard: the destructive fault phase may only start from
  // a quiescent bridge. Any recorded failure (including workspace_search ones)
  // fails closed here; nothing is dropped, acknowledged, or whitelisted.
  const bridgeBeforeSearchRestart = await waitForBridgeDiagnosticsToSettle(page);
  const failuresBeforeSearchRestart = bridgeBeforeSearchRestart?.failures ?? [];
  const pendingBeforeSearchRestart = bridgeBeforeSearchRestart?.pending ?? [];
  recorder.check(
    "workspace search restart begins from a quiescent bridge",
    bridgeBeforeSearchRestart !== null
      && failuresBeforeSearchRestart.length === 0
      && pendingBeforeSearchRestart.length === 0,
    {
      failures: failuresBeforeSearchRestart,
      pending: pendingBeforeSearchRestart,
    },
  );
  const recovery = await runScenario18RecoveryBoundary({
    page,
    tableId,
    injectFault: () => requestSidecarKill(runtime, "verify ContentProfile and repaired link survive restart"),
    awaitBackendRecovery: () => waitForActiveTableBackend(page, tableId, 1, 90_000),
    prepareFreshTable: async () => {
      await page.getByTestId("nav-files").click();
      await page.getByTestId("file-workspace").waitFor({ state: "visible", timeout: 30_000 });
      await page.getByTestId("nav-tables").click();
      await freshTableName.waitFor();
    },
    triggerFreshTable: () => freshTableName.locator("xpath=ancestor::button").click(),
    prepareFreshContent: async () => {
      await titleCell.waitFor({ state: "visible", timeout: 30_000 });
      await titleCell.click();
    },
    triggerFreshContent: () => page.getByTestId("toolbar-content-record").click(),
    readFreshContent: async () => {
      await contentPanel.waitFor({ state: "visible", timeout: 30_000 });
      await repairedLink.getByText("正常", { exact: true }).waitFor({ state: "visible", timeout: 30_000 });
      const linkText = await page.getByTestId("content-record-links").innerText();
      return [await contentPanel.innerText(), linkText].join("\n");
    },
  });
  const restart = recovery.fault;
  recorder.check("content restart terminated only the exact sidecar child",
    restart.processName === "vibetable-pb.exe", { restart });
  const reopenedText = recovery.content;
  recorder.check("content record and repaired link survive packaged sidecar restart and reopen",
    reopenedText.includes("Durable violet body")
      && reopenedText.includes("content-reference-b.json")
      && reopenedText.includes("正常")
      && !reopenedText.includes("关联已断开"),
  { reopenedText });
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "18-workspace-search.png"),
    fullPage: true,
  });
  await verifyRecoveredMaterials(page, recorder, runtime, materials);
  await verifyRecordMatching(page, recorder, jsonDocument.documentId, reference.link.linkId);
}

async function waitForGalleryProjection(page, expectedCount) {
  const gallery = page.getByTestId("record-gallery-view");
  await gallery.waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForFunction(count => (
    document.querySelectorAll('[data-testid="gallery-card"]').length === count
      && document.querySelectorAll('[data-testid="gallery-cover-placeholder"]').length === count
  ), expectedCount, { timeout: 30_000 });
  return gallery;
}

async function verifyPresetSurvivesRestart(page, recorder, runtime, tableId, expected) {
  if (!expected?.id || !expected?.revision) {
    throw new Error("preset restart requires a persisted identity and revision");
  }
  const before = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 100 },
  });
  if (before.type !== "query.page" || !Array.isArray(before.payload?.rows)) {
    throw new Error(`preset restart baseline failed: ${JSON.stringify(before)}`);
  }
  const diagnostics = await waitForBridgeDiagnosticsToSettle(page);
  if (!diagnostics || diagnostics.pending?.length || diagnostics.failures?.length) {
    throw new Error("preset restart requires a quiescent bridge");
  }
  const ownerToken = `preset-recovery-${crypto.randomUUID()}`;
  await page.evaluate(beginSidecarRecoveryNotificationFailureWindowInPage, { ownerToken, tableId });
  let primaryError = null;
  try {
    const restart = await requestSidecarKill(runtime, "verify persisted preset survives sidecar restart");
    recorder.check("preset restart terminates the exact sidecar child",
      restart.processName === "vibetable-pb.exe", { restart });
    await waitForActiveTableBackend(page, tableId, before.payload.rows.length, 90_000);
    const window = await page.evaluate(settleSidecarRecoveryNotificationFailureWindowInPage, {
      ownerToken, deadlineAt: Date.now() + 30_000,
    });
    if (window.state !== "settled") throw new Error(`preset recovery did not settle: ${window.state}`);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await page.evaluate(releaseSidecarRecoveryNotificationFailureWindowInPage, { ownerToken });
    } catch (error) {
      if (!attachCleanupFailure(primaryError, error, "preset recovery cleanup also failed")) throw error;
    }
  }
  // Read after the process boundary before allowing the UI to save any cached view.
  const fresh = await rawBridgeRequest(page, "preset.list", { collection: tableId });
  const actual = fresh.payload?.presets?.find(item => item.id === expected.id);
  recorder.check("preset identity, revision and full configuration survive a real sidecar restart",
    fresh.type === "preset.list" && isDeepStrictEqual(actual, expected), { expected, actual });
  if (!isDeepStrictEqual(actual, expected)) throw new Error("preset changed across sidecar restart");
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("nav-tables").click();
  const tab = page.getByTestId(`view-tab-${expected.id}`);
  await tab.waitFor({ state: "visible", timeout: 30_000 });
  await tab.click();
}

async function scenario19(page, recorder, _network, runtime) {
  await waitForShell(page, recorder, { requireDatabaseOpened: true });
  await page.getByTestId("nav-tables").click();
  const tableId = await createEmptyTable(page, "E2E Gallery Records");
  const titleField = await createV2Field(page, tableId, "Title", "text");
  const coverField = await createV2Field(page, tableId, "Cover", "file");
  await closeFieldSettingsDrawer(page);
  await selectTable(page, "E2E Gallery Records");
  await chooseTableAction(page, "refresh");
  await page.locator(
    `.tabulator-col[tabulator-field="${titleField.physicalName}"]`,
  ).waitFor({ timeout: 30_000 });
  await page.locator(
    `.tabulator-col[tabulator-field="${coverField.physicalName}"]`,
  ).waitFor({ timeout: 30_000 });
  const seeded = await applyProductMutation(page, tableId, [
    {
      kind: "insert",
      recordId: null,
      values: { [titleField.physicalName]: "Gallery Alpha" },
    },
    {
      kind: "insert",
      recordId: null,
      values: { [titleField.physicalName]: "Gallery Beta" },
    },
  ], "gallery-seed");
  recorder.check("Gallery seed commits two authoritative records",
    seeded.type === "mutation.apply" && seeded.payload?.status === "applied",
  { seeded });
  await chooseTableAction(page, "refresh");
  await waitForVisibleRowCount(page, 2);

  await page.getByTestId("view-create").click();
  const createDialog = page.locator(".view-dialog:visible");
  await createDialog.waitFor({ state: "visible", timeout: 10_000 });
  await createDialog.locator(".n-input input").fill("E2E Gallery");
  await page.getByTestId("view-kind-gallery").click();
  await selectVisibleNOption(page, "view-gallery-cover-field", "Cover");
  await selectVisibleNOption(page, "view-gallery-title-field", "Title");
  await page.getByTestId("view-dialog-confirm").click();

  const gallery = await waitForGalleryProjection(page, 2);
  const initialCardText = await page.getByTestId("gallery-card").allInnerTexts();
  recorder.check("Gallery projects both records with the configured empty-cover fallback",
    initialCardText.some(text => text.includes("Gallery Alpha"))
      && initialCardText.some(text => text.includes("Gallery Beta")),
  { initialCardText });

  const listed = await rawBridgeRequest(page, "preset.list", { collection: tableId });
  const persisted = listed.payload?.presets?.find(item => item.name === "E2E Gallery");
  recorder.check("Gallery configuration is persisted through the public preset interface",
    persisted?.collection === tableId
      && persisted.view?.kind === "gallery"
      && persisted.view?.layout === "gallery"
      && persisted.view?.titleField === titleField.physicalName
      && persisted.view?.coverField === coverField.physicalName
      && typeof persisted.revision === "string",
  { persisted });
  if (!persisted?.id || !persisted?.revision) {
    throw new Error(`persisted Gallery preset is unavailable: ${JSON.stringify(listed)}`);
  }

  const persistedTab = page.getByTestId(`view-tab-${persisted.id}`);
  await persistedTab.waitFor({ state: "visible", timeout: 10_000 });
  await page.getByTestId("nav-settings").click();
  await gallery.waitFor({ state: "hidden", timeout: 10_000 });
  await page.getByTestId("nav-tables").click();
  await persistedTab.waitFor({ state: "visible", timeout: 30_000 });
  await persistedTab.click();
  await waitForGalleryProjection(page, 2);
  const reopened = await rawBridgeRequest(page, "preset.list", { collection: tableId });
  recorder.check("Gallery reopens from the same persisted preset after leaving Tables",
    reopened.payload?.presets?.some(item => (
      item.id === persisted.id
        && item.revision === persisted.revision
        && item.view?.kind === "gallery"
    )),
  { reopened });

  const competing = await rawBridgeRequest(page, "preset.save", {
    collection: tableId,
    name: "E2E Gallery Winner",
    view: persisted.view,
    presetId: persisted.id,
    expectedRevision: persisted.revision,
    operationId: crypto.randomUUID(),
  });
  recorder.check("a competing preset save advances the authoritative revision",
    competing.type === "preset.save"
      && competing.payload?.id === persisted.id
      && typeof competing.payload?.revision === "string"
      && competing.payload.revision !== persisted.revision,
  { before: persisted.revision, competing });
  if (competing.type === "operation.failed") {
    throw new Error(`competing Gallery save failed: ${JSON.stringify(competing)}`);
  }

  await page.getByTestId(`view-actions-${persisted.id}`).click();
  const rename = page.locator(".n-dropdown-option-body:visible")
    .filter({ hasText: /重命名|Rename/i })
    .last();
  await rename.waitFor({ state: "visible", timeout: 10_000 });
  await rename.click();
  const renameDialog = page.locator(".view-dialog:visible");
  await renameDialog.waitFor({ state: "visible", timeout: 10_000 });
  await renameDialog.locator(".n-input input").fill("E2E Gallery Local Stale");
  await page.getByTestId("view-dialog-confirm").click();

  const conflictAlert = page.getByTestId("view-operation-error");
  await conflictAlert.waitFor({ state: "visible", timeout: 30_000 });
  const conflictText = await conflictAlert.innerText();
  await page.waitForFunction(() => (
    window.__vibetableE2EBridgeDiagnostics?.roundTrips
      ?.some(roundTrip => (
        roundTrip.requestType === "preset.save"
          && roundTrip.responseType === "preset.save"
          && roundTrip.code === "preset_edit_conflict"
      )) === true
  ), undefined, { timeout: 30_000 });
  const diagnostics = await readBridgeDiagnostics(page);
  const conflictRoundTrip = diagnostics?.roundTrips?.find(
    roundTrip => (
      roundTrip.requestType === "preset.save"
        && roundTrip.responseType === "preset.save"
        && roundTrip.code === "preset_edit_conflict"
    ),
  );
  recorder.check("the stale Gallery rename exposes the typed preset conflict before recovery",
    Boolean(conflictText.trim()) && conflictRoundTrip?.code === "preset_edit_conflict",
  { conflictText, conflictRoundTrip });
  await acknowledgeExpectedBridgeFailureByCodeIfPresent(page, "preset_edit_conflict");

  await page.getByTestId("view-reload").click();
  await conflictAlert.waitFor({ state: "hidden", timeout: 30_000 });
  await page.waitForFunction(({ presetId, winner }) => {
    const tab = document.querySelector(`[data-testid="view-tab-${presetId}"]`);
    return tab?.textContent?.includes(winner) && tab.classList.contains("active");
  }, { presetId: persisted.id, winner: "E2E Gallery Winner" }, { timeout: 30_000 });
  await waitForGalleryProjection(page, 2);
  const authoritative = await rawBridgeRequest(page, "preset.list", { collection: tableId });
  const winner = authoritative.payload?.presets?.find(item => item.id === persisted.id);
  recorder.check("explicit reload adopts the winning revision and preserves the Gallery projection",
    winner?.name === "E2E Gallery Winner"
      && winner.revision === competing.payload?.revision
      && winner.view?.kind === "gallery",
  { winner, cardCount: await page.getByTestId("gallery-card").count() });

  await verifyPresetSurvivesRestart(page, recorder, runtime, tableId, winner);
  await waitForGalleryProjection(page, 2);

  await page.getByTestId(`view-actions-${winner.id}`).click();
  await page.locator(".n-dropdown-option-body:visible")
    .filter({ hasText: /删除|Delete/i }).last().click();
  await page.getByTestId("view-dialog-confirm").click();
  await page.getByTestId(`view-tab-${winner.id}`).waitFor({ state: "hidden", timeout: 30_000 });
  const afterDelete = await rawBridgeRequest(page, "preset.list", { collection: tableId });
  recorder.check("Gallery delete UI removes the persisted preset from the authority list",
    afterDelete.type === "preset.list"
      && Array.isArray(afterDelete.payload?.presets)
      && !afterDelete.payload.presets.some(item => item.id === winner.id), { afterDelete });

  await page.screenshot({
    path: path.join(runtime.evidenceDir, "19-gallery-lifecycle.png"),
    fullPage: true,
  });
}

async function waitForKanbanCardInLane(page, optionId, title) {
  const lane = page.locator(
    `[data-testid="kanban-lane"][data-option-id="${optionId}"]`,
  );
  await lane.waitFor({ state: "visible", timeout: 30_000 });
  await lane.getByTestId("kanban-card")
    .filter({ hasText: title })
    .waitFor({ state: "visible", timeout: 30_000 });
  return lane;
}

async function scenario20(page, recorder, _network, runtime) {
  await waitForShell(page, recorder, { requireDatabaseOpened: true });
  await page.getByTestId("nav-tables").click();
  const tableId = await createEmptyTable(page, "E2E Kanban Records");

  const createFieldThroughUi = async (displayName, typeLabel, optionLabels = []) => {
    const displayNameInput = page.getByTestId("field-display-name");
    if (!(await displayNameInput.isVisible())) {
      await page.getByTestId("toolbar-field-manager").click();
      await page.getByTestId("field-manager-create").click();
      await displayNameInput.waitFor({ state: "visible", timeout: 30_000 });
    }
    await displayNameInput.locator("input").fill(displayName);
    await selectVisibleNOption(page, "field-logical-type", typeLabel);
    if (optionLabels.length > 0) {
      const choiceMode = await page.getByTestId("field-choice-mode").innerText();
      recorder.check("new choice field defaults to single selection", choiceMode.trim() === "单选", { choiceMode });
      const optionSection = page.locator(".settings-section").filter({ has: page.getByRole("button", { name: "添加", exact: true }) });
      const optionInputs = optionSection.locator('.option-row input:not([type="color"])');
      for (let index = 0; index < optionLabels.length; index += 1) {
        await optionSection.getByRole("button", { name: "添加" }).click();
        await optionInputs.nth(index).waitFor({ state: "visible", timeout: 10_000 });
        await optionInputs.nth(index).fill(optionLabels[index]);
      }
    }
    await page.getByTestId("field-plan-button").click();
    await page.getByTestId("field-change-plan").waitFor({ state: "visible", timeout: 30_000 });
    const applyButton = page.getByTestId("field-apply-button");
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-testid="field-apply-button"]');
      return button instanceof HTMLButtonElement && !button.disabled;
    }, undefined, { timeout: 30_000 });
    await beginBridgeMessageCapture(page, ["field.change.apply", "operation.failed"]);
    await applyButton.click();
    const applied = await waitForCapturedBridgeMessage(page, 60_000);
    if (applied.type !== "field.change.apply" || applied.payload?.error) {
      throw new Error(`field UI apply failed: ${JSON.stringify(applied)}`);
    }
    await settleFieldSettingsAfterApply(page, applied);
    await displayNameInput.waitFor({ state: "hidden", timeout: 10_000 });
  };

  await createFieldThroughUi("Title", "单行文本");
  await createFieldThroughUi("Status", "选项", ["Todo", "Done"]);
  await selectTable(page, "E2E Kanban Records");
  await chooseTableAction(page, "refresh");
  const titleHeader = page.locator(".tabulator-col").filter({ hasText: "Title" }).first();
  const statusHeader = page.locator(".tabulator-col").filter({ hasText: "Status" }).first();
  await titleHeader.waitFor({ state: "visible", timeout: 30_000 });
  await statusHeader.waitFor({ state: "visible", timeout: 30_000 });
  const titlePhysicalName = await titleHeader.getAttribute("tabulator-field");
  const statusPhysicalName = await statusHeader.getAttribute("tabulator-field");
  if (!titlePhysicalName || !statusPhysicalName) {
    throw new Error(`Kanban field authority is unavailable: ${JSON.stringify({
      titlePhysicalName,
      statusPhysicalName,
    })}`);
  }

  await page.getByTestId("view-create").click();
  const createDialog = page.locator(".view-dialog:visible");
  await createDialog.waitFor({ state: "visible", timeout: 10_000 });
  await createDialog.locator(".n-input input").fill("E2E Kanban");
  await page.getByTestId("view-kind-kanban").click();
  await selectVisibleNOption(page, "view-kanban-group-field", "Status");
  await selectVisibleNOption(page, "view-kanban-title-field", "Title");
  await page.getByTestId("view-dialog-confirm").click();

  const kanban = page.getByTestId("record-kanban-view");
  await kanban.waitFor({ state: "visible", timeout: 30_000 });
  const todoLane = page.getByTestId("kanban-lane").filter({ hasText: "Todo" }).first();
  const doneLane = page.getByTestId("kanban-lane").filter({ hasText: "Done" }).first();
  await todoLane.waitFor({ state: "visible", timeout: 30_000 });
  await doneLane.waitFor({ state: "visible", timeout: 30_000 });
  const todoOption = { optionId: await todoLane.getAttribute("data-option-id"), label: "Todo" };
  const doneOption = { optionId: await doneLane.getAttribute("data-option-id"), label: "Done" };
  if (!todoOption.optionId || !doneOption.optionId) {
    throw new Error(`Kanban option authority is unavailable: ${JSON.stringify({
      todoOption,
      doneOption,
    })}`);
  }

  const seeded = await applyProductMutation(page, tableId, [
    {
      kind: "insert",
      recordId: null,
      values: {
        [titlePhysicalName]: "Kanban Alpha",
        [statusPhysicalName]: todoOption.optionId,
      },
    },
    {
      kind: "insert",
      recordId: null,
      values: {
        [titlePhysicalName]: "Kanban Beta",
        [statusPhysicalName]: todoOption.optionId,
      },
    },
  ], "kanban-seed");
  recorder.check("Kanban seed commits stable option IDs for two authoritative records",
    seeded.type === "mutation.apply" && seeded.payload?.status === "applied",
  { seeded, todoOptionId: todoOption.optionId });
  await chooseTableAction(page, "refresh");
  await waitForKanbanCardInLane(page, todoOption.optionId, "Kanban Alpha");
  const initialText = await kanban.innerText();
  recorder.check("Kanban renders active labels and an empty authoritative target lane",
    initialText.includes("Todo")
      && initialText.includes("Done")
      && !initialText.includes(todoOption.optionId)
      && !initialText.includes(doneOption.optionId)
      && await todoLane.getByTestId("kanban-card").count() === 2
      && await doneLane.getByTestId("kanban-card").count() === 0,
  { initialText, todoOptionId: todoOption.optionId, doneOptionId: doneOption.optionId });

  const alphaCard = todoLane.getByTestId("kanban-card")
    .filter({ hasText: "Kanban Alpha" });
  await alphaCard.dragTo(doneLane.locator(".kanban-cards"));
  await waitForKanbanCardInLane(page, doneOption.optionId, "Kanban Alpha");
  const authoritative = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 10 },
  });
  const moved = authoritative.payload?.rows?.find(
    row => row[titlePhysicalName] === "Kanban Alpha",
  );
  recorder.check("drag waits for host authority and persists the target optionId rather than its label",
    authoritative.type === "query.page"
      && moved?.[statusPhysicalName] === doneOption.optionId
      && moved?.[statusPhysicalName] !== doneOption.label,
  { moved, authoritative });

  await chooseTableAction(page, "refresh");
  await waitForKanbanCardInLane(page, doneOption.optionId, "Kanban Alpha");
  const listed = await rawBridgeRequest(page, "preset.list", { collection: tableId });
  const persisted = listed.payload?.presets?.find(item => item.name === "E2E Kanban");
  recorder.check("Kanban definition persists the selected group and title fields",
    persisted?.collection === tableId
      && persisted.view?.kind === "kanban"
      && persisted.view?.layout === "kanban"
      && persisted.view?.groupField === statusPhysicalName
      && persisted.view?.titleField === titlePhysicalName,
  { persisted });
  if (!persisted?.id) {
    throw new Error(`persisted Kanban preset is unavailable: ${JSON.stringify(listed)}`);
  }

  await page.getByTestId("nav-settings").click();
  await kanban.waitFor({ state: "hidden", timeout: 10_000 });
  await page.getByTestId("nav-tables").click();
  const persistedTab = page.getByTestId(`view-tab-${persisted.id}`);
  await persistedTab.waitFor({ state: "visible", timeout: 30_000 });
  await persistedTab.click();
  await waitForKanbanCardInLane(page, doneOption.optionId, "Kanban Alpha");
  recorder.check("Kanban moved card survives refresh and leaving then reopening Tables",
    await doneLane.getByTestId("kanban-card").filter({ hasText: "Kanban Alpha" }).count() === 1,
  { presetId: persisted.id, doneOptionId: doneOption.optionId });

  await verifyPresetSurvivesRestart(page, recorder, runtime, tableId, persisted);
  await waitForKanbanCardInLane(page, doneOption.optionId, "Kanban Alpha");

  await page.screenshot({
    path: path.join(runtime.evidenceDir, "20-kanban-lane-drag.png"),
    fullPage: true,
  });
}

async function waitForCalendarRecordOnDate(page, date, title) {
  const day = page.locator(
    `[data-testid="calendar-day"][data-date="${date}"]`,
  );
  await day.waitFor({ state: "visible", timeout: 30_000 });
  await day.getByTestId("calendar-record")
    .filter({ hasText: title })
    .waitFor({ state: "visible", timeout: 30_000 });
  return day;
}

async function dragCalendarRecordToDate(page, sourceDate, targetDate, title) {
  await page.evaluate(({ sourceDate: source, targetDate: target, title: recordTitle }) => {
    const sourceDay = document.querySelector(
      `[data-testid="calendar-day"][data-date="${source}"]`,
    );
    const targetDay = document.querySelector(
      `[data-testid="calendar-day"][data-date="${target}"]`,
    );
    const record = [...(sourceDay?.querySelectorAll('[data-testid="calendar-record"]') ?? [])]
      .find(element => element.textContent?.includes(recordTitle));
    if (!(record instanceof HTMLElement) || !(targetDay instanceof HTMLElement)
      || record.draggable !== true) {
      throw new Error(`Calendar drag endpoints are unavailable: ${JSON.stringify({
        source,
        target,
        recordTitle,
      })}`);
    }
    const dataTransfer = new DataTransfer();
    const dispatch = (element, type) => element.dispatchEvent(new DragEvent(type, {
      bubbles: true,
      cancelable: true,
      dataTransfer,
    }));
    dispatch(record, "dragstart");
    dispatch(targetDay, "dragenter");
    dispatch(targetDay, "dragover");
    dispatch(targetDay, "drop");
    dispatch(record, "dragend");
  }, { sourceDate, targetDate, title });
}

async function scenario21(page, recorder, _network, runtime) {
  await waitForShell(page, recorder, { requireDatabaseOpened: true });
  await page.getByTestId("nav-tables").click();
  const tableId = await createEmptyTable(page, "E2E Calendar Records");

  const createFieldThroughUi = async (displayName, typeLabel) => {
    const displayNameInput = page.getByTestId("field-display-name");
    if (!(await displayNameInput.isVisible())) {
      await page.getByTestId("toolbar-field-manager").click();
      await page.getByTestId("field-manager-create").click();
      await displayNameInput.waitFor({ state: "visible", timeout: 30_000 });
    }
    await displayNameInput.locator("input").fill(displayName);
    await selectVisibleNOption(page, "field-logical-type", typeLabel);
    await page.getByTestId("field-plan-button").click();
    await page.getByTestId("field-change-plan").waitFor({ state: "visible", timeout: 30_000 });
    const applyButton = page.getByTestId("field-apply-button");
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-testid="field-apply-button"]');
      return button instanceof HTMLButtonElement && !button.disabled;
    }, undefined, { timeout: 30_000 });
    await beginBridgeMessageCapture(page, ["field.change.apply", "operation.failed"]);
    await applyButton.click();
    const applied = await waitForCapturedBridgeMessage(page, 60_000);
    if (applied.type !== "field.change.apply" || applied.payload?.error) {
      throw new Error(`field UI apply failed: ${JSON.stringify(applied)}`);
    }
    await settleFieldSettingsAfterApply(page, applied);
    await displayNameInput.waitFor({ state: "hidden", timeout: 10_000 });
  };

  await createFieldThroughUi("Title", "单行文本");
  await createFieldThroughUi("Due Date", "日期");
  await selectTable(page, "E2E Calendar Records");
  await chooseTableAction(page, "refresh");
  const titleHeader = page.locator(".tabulator-col").filter({ hasText: "Title" }).first();
  const dateHeader = page.locator(".tabulator-col").filter({ hasText: "Due Date" }).first();
  await titleHeader.waitFor({ state: "visible", timeout: 30_000 });
  await dateHeader.waitFor({ state: "visible", timeout: 30_000 });
  const titlePhysicalName = await titleHeader.getAttribute("tabulator-field");
  const datePhysicalName = await dateHeader.getAttribute("tabulator-field");
  if (!titlePhysicalName || !datePhysicalName) {
    throw new Error(`Calendar field authority is unavailable: ${JSON.stringify({
      titlePhysicalName,
      datePhysicalName,
    })}`);
  }

  await page.getByTestId("view-create").click();
  const createDialog = page.locator(".view-dialog:visible");
  await createDialog.waitFor({ state: "visible", timeout: 10_000 });
  await createDialog.locator(".n-input input").fill("E2E Calendar");
  await page.getByTestId("view-kind-calendar").click();
  await selectVisibleNOption(page, "view-temporal-date-field", "Due Date");
  await selectVisibleNOption(page, "view-temporal-title-field", "Title");
  await page.getByTestId("view-dialog-confirm").click();

  const calendar = page.getByTestId("record-calendar-view");
  await calendar.waitFor({ state: "visible", timeout: 30_000 });
  const sourceDate = "2026-08-12";
  const targetDate = "2026-08-20";
  const seeded = await applyProductMutation(page, tableId, [{
    kind: "insert",
    recordId: null,
    values: {
      [titlePhysicalName]: "Calendar Alpha",
      [datePhysicalName]: sourceDate,
    },
  }], "calendar-seed");
  recorder.check("Calendar seed commits one authoritative date record",
    seeded.type === "mutation.apply" && seeded.payload?.status === "applied",
  { seeded, sourceDate });
  await chooseTableAction(page, "refresh");

  const sourceDay = await waitForCalendarRecordOnDate(page, sourceDate, "Calendar Alpha");
  const targetDay = page.locator(
    `[data-testid="calendar-day"][data-date="${targetDate}"]`,
  );
  await targetDay.waitFor({ state: "visible", timeout: 30_000 });
  const record = sourceDay.getByTestId("calendar-record")
    .filter({ hasText: "Calendar Alpha" });
  const recordDraggable = await record.getAttribute("draggable");
  const sourceDayDate = await sourceDay.getAttribute("data-date");
  const targetDayDate = await targetDay.getAttribute("data-date");
  recorder.check("Calendar exposes only an enabled draggable record and a dated drop target",
    recordDraggable === "true"
      && sourceDayDate === sourceDate
      && targetDayDate === targetDate,
  { sourceDate, targetDate, recordDraggable, sourceDayDate, targetDayDate });
  await dragCalendarRecordToDate(page, sourceDate, targetDate, "Calendar Alpha");
  await waitForCalendarRecordOnDate(page, targetDate, "Calendar Alpha");

  const authoritative = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 10 },
  });
  const moved = authoritative.payload?.rows?.find(
    row => row[titlePhysicalName] === "Calendar Alpha",
  );
  recorder.check("Calendar drag waits for mutation authority and persists the target date",
    authoritative.type === "query.page"
      && String(moved?.[datePhysicalName] ?? "").startsWith(targetDate),
  { moved, authoritative });

  await chooseTableAction(page, "refresh");
  await waitForCalendarRecordOnDate(page, targetDate, "Calendar Alpha");
  const listed = await rawBridgeRequest(page, "preset.list", { collection: tableId });
  const persisted = listed.payload?.presets?.find(item => item.name === "E2E Calendar");
  recorder.check("Calendar definition persists the selected date and title fields",
    persisted?.collection === tableId
      && persisted.view?.kind === "calendar"
      && persisted.view?.layout === "calendar"
      && persisted.view?.dateField === datePhysicalName
      && persisted.view?.titleField === titlePhysicalName,
  { persisted });
  if (!persisted?.id) {
    throw new Error(`persisted Calendar preset is unavailable: ${JSON.stringify(listed)}`);
  }

  await page.getByTestId("nav-settings").click();
  await calendar.waitFor({ state: "hidden", timeout: 10_000 });
  await page.getByTestId("nav-tables").click();
  const persistedTab = page.getByTestId(`view-tab-${persisted.id}`);
  await persistedTab.waitFor({ state: "visible", timeout: 30_000 });
  await persistedTab.click();
  await waitForCalendarRecordOnDate(page, targetDate, "Calendar Alpha");
  recorder.check("Calendar moved record survives refresh and leaving then reopening Tables",
    await page.locator(`[data-testid="calendar-day"][data-date="${targetDate}"]`)
      .getByTestId("calendar-record")
      .filter({ hasText: "Calendar Alpha" })
      .count() === 1,
  { presetId: persisted.id, targetDate });

  await verifyPresetSurvivesRestart(page, recorder, runtime, tableId, persisted);
  await waitForCalendarRecordOnDate(page, targetDate, "Calendar Alpha");

  await page.screenshot({
    path: path.join(runtime.evidenceDir, "21-calendar-date-move.png"),
    fullPage: true,
  });
}

async function waitForTimelineRecordInRange(page, targetDate, title) {
  await page.waitForFunction(({ target, recordTitle }) => {
    const record = [...document.querySelectorAll('[data-testid="timeline-record"]')]
      .find(element => element instanceof HTMLElement
        && element.getClientRects().length > 0
        && element.textContent?.includes(recordTitle));
    const track = record?.closest('[data-testid="timeline-track"]');
    if (!(record instanceof HTMLElement)
      || !(track instanceof HTMLElement)
      || track.getClientRects().length === 0) return false;
    const start = track.dataset.startDate;
    const end = track.dataset.endDate;
    return Boolean(
      record.dataset.date === target
      && start
      && end
      && start <= target
      && target <= end,
    );
  }, { target: targetDate, recordTitle: title }, { timeout: 30_000 });
  return page.getByTestId("timeline-record")
    .filter({ hasText: title })
    .locator('xpath=ancestor::*[@data-testid="timeline-track"]')
    .first();
}

async function dragTimelineRecordToDate(page, title, targetDate) {
  await page.evaluate(({ title: recordTitle, targetDate: target }) => {
    const record = [...document.querySelectorAll('[data-testid="timeline-record"]')]
      .find(element => element.textContent?.includes(recordTitle));
    const track = record?.closest('[data-testid="timeline-track"]');
    if (!(record instanceof HTMLElement) || !(track instanceof HTMLElement)
      || record.draggable !== true) {
      throw new Error(`Timeline drag endpoints are unavailable: ${JSON.stringify({
        recordTitle,
        target,
      })}`);
    }
    const start = track.dataset.startDate;
    const end = track.dataset.endDate;
    const dates = [];
    const cursor = start ? new Date(`${start}T00:00:00.000Z`) : new Date(Number.NaN);
    const last = end ? new Date(`${end}T00:00:00.000Z`) : new Date(Number.NaN);
    while (!Number.isNaN(cursor.valueOf())
      && !Number.isNaN(last.valueOf())
      && cursor <= last
      && dates.length < 10_000) {
      dates.push(cursor.toISOString().slice(0, 10));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    const targetOffset = dates.indexOf(target);
    if (targetOffset < 0) {
      throw new Error(`Timeline target is outside the rendered range: ${JSON.stringify({
        start,
        end,
        target,
      })}`);
    }
    const bounds = track.getBoundingClientRect();
    const clientX = bounds.left + ((targetOffset + 0.5) / dates.length) * bounds.width;
    const dataTransfer = new DataTransfer();
    const dispatch = (element, type) => element.dispatchEvent(new DragEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX,
      dataTransfer,
    }));
    dispatch(record, "dragstart");
    dispatch(track, "dragenter");
    dispatch(track, "dragover");
    dispatch(track, "drop");
    dispatch(record, "dragend");
  }, { title, targetDate });
}

async function scenario22(page, recorder, _network, runtime) {
  await waitForShell(page, recorder, { requireDatabaseOpened: true });
  await page.getByTestId("nav-tables").click();
  const tableId = await createEmptyTable(page, "E2E Timeline Records");

  const createFieldThroughUi = async (displayName, typeLabel) => {
    const displayNameInput = page.getByTestId("field-display-name");
    if (!(await displayNameInput.isVisible())) {
      await page.getByTestId("toolbar-field-manager").click();
      await page.getByTestId("field-manager-create").click();
      await displayNameInput.waitFor({ state: "visible", timeout: 30_000 });
    }
    await displayNameInput.locator("input").fill(displayName);
    await selectVisibleNOption(page, "field-logical-type", typeLabel);
    await page.getByTestId("field-plan-button").click();
    await page.getByTestId("field-change-plan").waitFor({ state: "visible", timeout: 30_000 });
    const applyButton = page.getByTestId("field-apply-button");
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-testid="field-apply-button"]');
      return button instanceof HTMLButtonElement && !button.disabled;
    }, undefined, { timeout: 30_000 });
    await beginBridgeMessageCapture(page, ["field.change.apply", "operation.failed"]);
    await applyButton.click();
    const applied = await waitForCapturedBridgeMessage(page, 60_000);
    if (applied.type !== "field.change.apply" || applied.payload?.error) {
      throw new Error(`field UI apply failed: ${JSON.stringify(applied)}`);
    }
    await settleFieldSettingsAfterApply(page, applied);
    await displayNameInput.waitFor({ state: "hidden", timeout: 10_000 });
  };

  await createFieldThroughUi("Title", "单行文本");
  await createFieldThroughUi("Start Date", "日期");
  await selectTable(page, "E2E Timeline Records");
  await chooseTableAction(page, "refresh");
  const titleHeader = page.locator(".tabulator-col").filter({ hasText: "Title" }).first();
  const dateHeader = page.locator(".tabulator-col").filter({ hasText: "Start Date" }).first();
  await titleHeader.waitFor({ state: "visible", timeout: 30_000 });
  await dateHeader.waitFor({ state: "visible", timeout: 30_000 });
  const titlePhysicalName = await titleHeader.getAttribute("tabulator-field");
  const datePhysicalName = await dateHeader.getAttribute("tabulator-field");
  if (!titlePhysicalName || !datePhysicalName) {
    throw new Error(`Timeline field authority is unavailable: ${JSON.stringify({
      titlePhysicalName,
      datePhysicalName,
    })}`);
  }

  await page.getByTestId("view-create").click();
  const createDialog = page.locator(".view-dialog:visible");
  await createDialog.waitFor({ state: "visible", timeout: 10_000 });
  await createDialog.locator(".n-input input").fill("E2E Timeline");
  await page.getByTestId("view-kind-timeline").click();
  await selectVisibleNOption(page, "view-temporal-date-field", "Start Date");
  await selectVisibleNOption(page, "view-temporal-title-field", "Title");
  await page.getByTestId("view-dialog-confirm").click();

  const timeline = page.getByTestId("record-timeline-view");
  await timeline.waitFor({ state: "visible", timeout: 30_000 });
  const sourceDate = "2026-08-12";
  const targetDate = "2026-08-16";
  const seeded = await applyProductMutation(page, tableId, [{
    kind: "insert",
    recordId: null,
    values: {
      [titlePhysicalName]: "Timeline Alpha",
      [datePhysicalName]: sourceDate,
    },
  }], "timeline-seed");
  recorder.check("Timeline seed commits one authoritative point-date record",
    seeded.type === "mutation.apply" && seeded.payload?.status === "applied",
  { seeded, sourceDate });
  await chooseTableAction(page, "refresh");

  const sourceTrack = await waitForTimelineRecordInRange(
    page,
    sourceDate,
    "Timeline Alpha",
  );
  const record = page.getByTestId("timeline-record").filter({ hasText: "Timeline Alpha" });
  const recordDraggable = await record.getAttribute("draggable");
  const renderedStartDate = await sourceTrack.getAttribute("data-start-date");
  const renderedEndDate = await sourceTrack.getAttribute("data-end-date");
  recorder.check("Timeline exposes an enabled point record and a padded logical-day viewport",
    recordDraggable === "true"
      && typeof renderedStartDate === "string"
      && typeof renderedEndDate === "string"
      && renderedStartDate <= targetDate
      && targetDate <= renderedEndDate,
  { recordDraggable, sourceDate, targetDate, renderedStartDate, renderedEndDate });
  await dragTimelineRecordToDate(page, "Timeline Alpha", targetDate);
  await waitForTimelineRecordInRange(page, targetDate, "Timeline Alpha");

  const authoritative = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 10 },
  });
  const moved = authoritative.payload?.rows?.find(
    row => row[titlePhysicalName] === "Timeline Alpha",
  );
  recorder.check("Timeline drag waits for mutation authority and persists the target date",
    authoritative.type === "query.page"
      && String(moved?.[datePhysicalName] ?? "").startsWith(targetDate),
  { moved, authoritative });

  await chooseTableAction(page, "refresh");
  await waitForTimelineRecordInRange(page, targetDate, "Timeline Alpha");
  const listed = await rawBridgeRequest(page, "preset.list", { collection: tableId });
  const persisted = listed.payload?.presets?.find(item => item.name === "E2E Timeline");
  recorder.check("Timeline definition persists one date field without a range end",
    persisted?.collection === tableId
      && persisted.view?.kind === "timeline"
      && persisted.view?.layout === "timeline"
      && persisted.view?.dateField === datePhysicalName
      && persisted.view?.endDateField == null
      && persisted.view?.titleField === titlePhysicalName,
  { persisted });
  if (!persisted?.id) {
    throw new Error(`persisted Timeline preset is unavailable: ${JSON.stringify(listed)}`);
  }

  await page.getByTestId("nav-settings").click();
  await timeline.waitFor({ state: "hidden", timeout: 10_000 });
  await page.getByTestId("nav-tables").click();
  const persistedTab = page.getByTestId(`view-tab-${persisted.id}`);
  await persistedTab.waitFor({ state: "visible", timeout: 30_000 });
  await persistedTab.click();
  await waitForTimelineRecordInRange(page, targetDate, "Timeline Alpha");
  recorder.check("Timeline moved record survives refresh and leaving then reopening Tables",
    await page.getByTestId("timeline-record")
      .filter({ hasText: "Timeline Alpha" })
      .count() === 1,
  { presetId: persisted.id, targetDate });

  await verifyPresetSurvivesRestart(page, recorder, runtime, tableId, persisted);
  await waitForTimelineRecordInRange(page, targetDate, "Timeline Alpha");

  await page.screenshot({
    path: path.join(runtime.evidenceDir, "22-timeline-date-move.png"),
    fullPage: true,
  });
}

function hasExactWorkspaceWire(message) {
  const outer = message?.wire;
  const inner = message?.payload?.wire;
  if (!outer || !inner || typeof outer !== "object" || typeof inner !== "object") return false;
  const outerKeys = Object.keys(outer).sort();
  const innerKeys = Object.keys(inner).sort();
  return typeof message.requestId === "string"
    && message.requestId.length > 0
    && typeof outer.operationId === "string"
    && outer.scope === "global"
    && outerKeys.length === 3
    && innerKeys.length === 3
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
      .test(outer.operationId)
    && Number.isSafeInteger(outer.sequence)
    && outer.sequence >= 0
    && outerKeys.length === innerKeys.length
    && outerKeys.every((key, index) => key === innerKeys[index] && outer[key] === inner[key]);
}

async function activateWorkspaceThroughUi(page, { method, activate, waitForHydration = false }) {
  const workspaceCenter = page.getByTestId("workspace-center");
  const databaseOpened = await activateWorkspaceAndWaitForDatabaseOpened({
    beginCapture: (expectation) => beginWorkspaceActivationCapture(page, {
      ...expectation, waitForHydration,
    }),
    activate,
    waitForActivation: (timeoutMs) => Promise.race([
      workspaceCenter.waitFor({ state: "hidden", timeout: timeoutMs })
        .then(() => ({ kind: "opened" })),
      page.getByTestId("workspace-operation-error")
        .waitFor({ state: "visible", timeout: timeoutMs })
        .then(async () => ({
          kind: "failed",
          message: await page.getByTestId("workspace-operation-error").innerText(),
        })),
    ]),
    method,
  });
  const session = await page.evaluate(
    () => window.__vibetableE2EBridgeCapture?.session ?? null,
  );
  if (!session) throw new Error(`activation capture omitted ${method} session`);
  return { databaseOpened, session };
}

async function readDirectoryReplicaCheckpoint(page, tableId, publishedRecorder = null) {
  const published = publishedRecorder
    ? await waitForPublishedReplicaUi(page, publishedRecorder)
    : null;
  const query = await rawBridgeRequest(page, "query.page", {
    tableId,
    query: { filters: [], sorts: [], offset: 0, limit: 10 },
  });
  const replica = published ?? (await rawWorkspaceV2Request(page, "replica.status", {})).result;
  return { query, replica };
}

async function scenario23(page, recorder, _network, runtime) {
  await waitForShell(page, recorder, { requireDatabaseOpened: true });
  const originalSession = await page.evaluate(
    () => window.__vibetableE2EBridgeCapture?.session ?? null,
  );
  if (!originalSession) throw new Error("initial workspace activation omitted its session");
  await openWorkspaceCenterFromSwitcher(page);
  await page.getByTestId("workspace-create").click();
  const modal = page.getByTestId("workspace-flow-modal");
  const workspaceName = "E2E Directory Replica";
  await modal.locator("input").first().fill(workspaceName);
  await modal.locator('.n-radio-button:has(input[value="other"])').click();
  await modal.locator('.n-radio-button:has(input[value="mirrored"])').click();
  const syncMark = page.getByTestId("workspace-user-marked-sync");
  await syncMark.click();
  recorder.check("Workspace Center exposes the requested mirrored directory topology",
    await modal.locator('input[value="other"]').isChecked()
      && await modal.locator('input[value="mirrored"]').isChecked()
      && await syncMark.getAttribute("aria-checked") === "true",
  { workspaceName });

  await beginWorkspaceV2MethodCapture(page, "workspace.create");
  await page.getByTestId("workspace-flow-confirm").click();
  const createTerminal = await waitForCapturedBridgeMessage(page, 60_000);
  const workspaceId = createTerminal.payload?.result?.workspaceId;
  recorder.check("mirrored workspace creation returns one exact global wire terminal",
    createTerminal.type === "workspace.v2.response"
      && createTerminal.payload?.method === "workspace.create"
      && createTerminal.payload?.ok === true
      && createTerminal.payload?.result?.status === "created"
      && typeof workspaceId === "string"
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
        .test(workspaceId)
      && hasExactWorkspaceWire(createTerminal),
  { createTerminal });
  const card = page.getByTestId("workspace-center").getByRole("button", {
    name: new RegExp(workspaceName),
  });
  await card.waitFor({ state: "visible", timeout: 60_000 });

  const initial = await activateWorkspaceThroughUi(page, {
    waitForHydration: true,
    method: "workspace.switch",
    activate: () => card.click(),
  });
  const initialSession = initial.session;
  const initialIdentity = workspaceId.replaceAll("-", "");
  recorder.check("new directory replica opens one exact provisional project session",
    initialSession.workspaceId === workspaceId
      && initialSession.sessionEpoch > originalSession.sessionEpoch
      && initialSession.state === "openedProvisional"
      && initialSession.openMode === "provisional"
      && initialSession.writable === false
      && initialSession.provisional === true
      && initial.databaseOpened.payload?.projectKey === `local:${initialIdentity}`
      && initial.databaseOpened.payload?.projectRevision
        === `${initialIdentity}:${initialSession.sessionEpoch}`,
  { originalSession, initial });

  await page.getByTestId("home-view").waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("nav-tables").click();
  const tableName = "E2E Directory Replica Records";
  const table = await createSimpleTable(page, tableName, "Value");
  await selectTable(page, tableName);
  const insertCaptureId = await page.evaluate(
    installTableMutationReceiptCaptureInPage,
    { requestType: "table.insertRowRequested" },
  );
  await page.getByTestId("toolbar-insert-row").click({ timeout: 30_000 });
  const insertReceipt = await waitForCapturedBridgeMessage(page, 30_000, insertCaptureId);
  recorder.check("public row insertion returns one exact committed mutation receipt",
    insertReceipt.type === "table.rowsInserted"
      && insertReceipt.owner?.requestType === "table.insertRowRequested"
      && insertReceipt.owner?.table === table.tableId
      && insertReceipt.owner?.workspaceId === initialSession.workspaceId
      && insertReceipt.owner?.sessionEpoch === initialSession.sessionEpoch
      && Array.isArray(insertReceipt.owner?.valueKeys)
      && insertReceipt.owner.valueKeys.length === 0
      && (typeof insertReceipt.payload?.rowKey === "string"
        || Number.isSafeInteger(insertReceipt.payload?.rowKey))
      && typeof insertReceipt.payload?.revision?.databaseSessionId === "string"
      && insertReceipt.payload.revision.databaseSessionId.length > 0
      && typeof insertReceipt.payload?.revision?.schemaRevision === "string"
      && insertReceipt.payload.revision.schemaRevision.length > 0
      && insertReceipt.owner?.schemaRevision === insertReceipt.payload.revision.schemaRevision
      && Number.isSafeInteger(insertReceipt.payload?.revision?.dataRevision)
      && insertReceipt.payload.revision.dataRevision >= 0,
  { insertReceipt });
  const value = "directory replica survives";
  const cell = page.locator(
    `.tabulator-cell.tabulator-editable[tabulator-field="${table.field.physicalName}"]`,
  ).first();
  await cell.waitFor({ state: "visible", timeout: 30_000 });
  await cell.dblclick();
  const editor = cell.locator("input, textarea").first();
  await editor.waitFor({ state: "visible", timeout: 10_000 });
  await editor.fill(value);
  const editCaptureId = await page.evaluate(
    installTableMutationReceiptCaptureInPage,
    { requestType: "table.updateCellRequested" },
  );
  await editor.press("Enter");
  const editTerminal = await waitForCapturedBridgeMessage(page, 30_000, editCaptureId);
  recorder.check("public cell edit commits the inserted row with an advancing revision",
    editTerminal.type === "table.editCommitted"
      && editTerminal.owner?.requestType === "table.updateCellRequested"
      && editTerminal.owner?.table === table.tableId
      && editTerminal.owner?.workspaceId === initialSession.workspaceId
      && editTerminal.owner?.sessionEpoch === initialSession.sessionEpoch
      && editTerminal.owner?.rowKey === insertReceipt.payload?.rowKey
      && editTerminal.owner?.column === table.field.physicalName
      && editTerminal.owner?.schemaRevision === insertReceipt.payload?.revision?.schemaRevision
      && editTerminal.payload?.rowKey === insertReceipt.payload?.rowKey
      && editTerminal.payload?.column === table.field.physicalName
      && editTerminal.payload?.storedValue === value
      && editTerminal.payload?.currentRow?.[table.field.physicalName] === value
      && editTerminal.payload?.revision?.databaseSessionId
        === insertReceipt.payload?.revision?.databaseSessionId
      && editTerminal.payload?.revision?.schemaRevision
        === insertReceipt.payload?.revision?.schemaRevision
      && Number.isSafeInteger(editTerminal.payload?.revision?.dataRevision)
      && editTerminal.payload.revision.dataRevision
        > insertReceipt.payload?.revision?.dataRevision,
  { insertReceipt, editTerminal });
  await cell.filter({ hasText: value }).waitFor({ state: "visible", timeout: 30_000 });

  // Publish the committed edit before release; the initial replicated UI state
  // can remain stale until the next replica.changed observation.
  await publishReplicaProtectionThroughUi(page, recorder, { workspaceId, workspaceName }, initialSession);
  await page.getByTestId("workspace-storage-release-cache-preview").click({ timeout: 90_000 });
  await page.getByTestId("workspace-storage-confirmation").locator("input").fill(workspaceName);
  await beginWorkspaceV2MethodCapture(page, "workspace.storage.apply");
  await page.getByTestId("workspace-storage-relocate-apply").click();
  const releaseTerminal = await waitForCapturedBridgeMessage(page, 60_000);
  const releasedStorage = releaseTerminal.payload?.result?.storage;
  recorder.check("public storage release applies the verified replica and exact wire identity",
    releaseTerminal.type === "workspace.v2.response"
      && releaseTerminal.payload?.method === "workspace.storage.apply"
      && releaseTerminal.payload?.ok === true
      && releaseTerminal.payload?.result?.workspaceId === workspaceId
      && releaseTerminal.payload?.result?.status === "applied"
      && releasedStorage?.mode === "mirrored"
      && releasedStorage?.pendingSync === false
      && releasedStorage?.replicaVerified === true
      && hasExactWorkspaceWire(releaseTerminal),
  { releaseTerminal });

  await page.getByTestId("nav-home").click();
  const workspaceCenter = page.getByTestId("workspace-center");
  await workspaceCenter.waitFor({ state: "visible", timeout: 60_000 });
  const reopenCard = workspaceCenter.getByRole("button", { name: new RegExp(workspaceName) });
  const reopened = await activateWorkspaceThroughUi(page, {
    waitForHydration: true,
    method: "workspace.open",
    activate: () => reopenCard.click(),
  });
  const session = reopened.session;
  const identity = workspaceId.replaceAll("-", "");
  recorder.check("released directory replica reopens the same UUID as one provisional session",
    session.workspaceId === workspaceId
      && session.sessionEpoch > initialSession.sessionEpoch
      && session.state === "openedProvisional"
      && session.openMode === "provisional"
      && session.writable === false
      && session.provisional === true
      && reopened.databaseOpened.payload?.projectKey === `local:${identity}`
      && reopened.databaseOpened.payload?.projectRevision === `${identity}:${session.sessionEpoch}`,
  { initialSession, reopened });

  const beforeRestart = await readDirectoryReplicaCheckpoint(page, table.tableId, recorder);
  const beforeRow = beforeRestart.query.payload?.rows?.[0];
  const beforeSnapshot = beforeRestart.query.payload?.snapshot;
  const replica = beforeRestart.replica;
  recorder.check("one query and one status expose the released directory replica",
    beforeRestart.query.type === "query.page"
      && beforeRestart.query.payload?.rows?.length === 1
      && beforeRow?.[table.field.physicalName] === value
      && beforeRow?.id === insertReceipt.payload?.rowKey
      && beforeSnapshot?.table === table.tableId
      && typeof beforeSnapshot?.databaseId === "string"
      && beforeSnapshot.databaseId.length > 0
      && beforeSnapshot?.schemaRevision === editTerminal.payload?.revision?.schemaRevision
      && beforeSnapshot?.dataRevision === editTerminal.payload?.revision?.dataRevision
      && replica.coordinationStrength === "advisory"
      && replica.syncState === "replicated"
      && replica.pendingSync === false,
  { beforeRestart });

  const bridgeBeforeRestart = await waitForBridgeDiagnosticsToSettle(page);
  recorder.check("directory replica restart begins from a quiescent bridge",
    bridgeBeforeRestart !== null
      && (bridgeBeforeRestart.failures ?? []).length === 0
      && (bridgeBeforeRestart.pending ?? []).length === 0,
  { bridgeBeforeRestart });

  await beginBridgeMessageCapture(page, ["database.opened"]);
  const kill = await requestSidecarKill(
    runtime,
    "verify released directory replica survives restart",
  );
  const replacementOpened = await waitForCapturedBridgeMessage(page, 60_000);
  recorder.check("the packaged controller kills one exact sidecar before same-session readiness",
    kill.status === "completed"
      && kill.action === "kill-sidecar"
      && kill.processName === "vibetable-pb.exe"
      && Number.isInteger(kill.pid)
      && kill.pid > 0
      && replacementOpened.type === "database.opened"
      && replacementOpened.payload?.projectKey === `local:${identity}`
      && replacementOpened.payload?.projectRevision === `${identity}:${session.sessionEpoch}`,
  { kill, replacementOpened, session });

  const afterRestart = await readDirectoryReplicaCheckpoint(page, table.tableId, recorder);
  const afterRow = afterRestart.query.payload?.rows?.[0];
  const afterSnapshot = afterRestart.query.payload?.snapshot;
  recorder.check("replacement sidecar preserves the exact row, revisions, and replica status",
    afterRestart.query.type === "query.page"
      && afterRestart.query.payload?.rows?.length === 1
      && afterRow?.id === beforeRow.id
      && afterRow?.[table.field.physicalName] === value
      && afterSnapshot?.table === beforeSnapshot.table
      && afterSnapshot?.databaseId === beforeSnapshot.databaseId
      && afterSnapshot?.schemaRevision === beforeSnapshot.schemaRevision
      && afterSnapshot?.dataRevision === beforeSnapshot.dataRevision
      && afterRestart.replica.coordinationStrength === replica.coordinationStrength
      && afterRestart.replica.syncState === replica.syncState
      && afterRestart.replica.pendingSync === replica.pendingSync,
  { beforeRestart, afterRestart });
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "23-directory-replica-recovery.png"),
    fullPage: true,
  });
}

async function replicaUiMethod(page, recorder, method, action) {
  // Observe the user's outbound request; never manufacture a UI mutation.
  await page.evaluate((expected) => {
    const webview = window.chrome.webview;
    const original = webview.postMessage;
    const observation = { request: null, original };
    observation.wrapper = function (message) {
      const value = typeof message === "string" ? JSON.parse(message) : message;
      if (value?.type === "workspace.v2.request" && value.payload?.method === expected) {
        observation.request = structuredClone(value);
      }
      return original.call(this, message);
    };
    window.__replicaUiObservation = observation;
    webview.postMessage = observation.wrapper;
  }, method);
  try {
    await beginWorkspaceV2MethodCapture(page, method);
    await action();
    const terminal = await waitForCapturedBridgeMessage(page, 90_000);
    const request = await page.evaluate(() => window.__replicaUiObservation.request);
    recorder.check(`${method} has its exact successful UI request terminal`,
      terminal.type === "workspace.v2.response" && terminal.payload?.ok === true
        && terminal.payload.method === method && request?.requestId === terminal.requestId,
    { request, terminal });
    return { request, terminal, result: terminal.payload.result };
  } finally {
    await page.evaluate(() => {
      const observation = window.__replicaUiObservation;
      window.__vibetableE2EBridgeCapture?.release?.();
      if (window.chrome.webview.postMessage === observation.wrapper) {
        window.chrome.webview.postMessage = observation.original;
      }
      delete window.__replicaUiObservation;
    });
  }
}

async function waitForPublishedReplicaUi(page, recorder) {
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-storage").click();
  // The existing replica.changed event enables this control only for verified,
  // non-pending replicas. Observe readiness without requesting cache release.
  await page.getByTestId("workspace-storage-release-cache-preview").waitFor({ state: "visible" });
  // The replica worker re-enters "syncing" at the start of every periodic
  // verification pass, so the throttled replica.changed gate and one status
  // response can disagree transiently. One checkpoint requires the exact
  // public status triple and the gate to agree in the same sample, inside the
  // single 60s budget that also covers the gate wait.
  const deadline = Date.now() + 60_000;
  let lastObservation = null;
  try {
    await page.waitForFunction(() => document.querySelector(
      '[data-testid="workspace-storage-release-cache-preview"]',
    )?.disabled === false, null, { timeout: Math.max(deadline - Date.now(), 1) });
    while (Date.now() < deadline) {
      const replica = await rawWorkspaceV2Request(page, "replica.status", {});
      const uiEnabled = await page.evaluate(() => document.querySelector(
        '[data-testid="workspace-storage-release-cache-preview"]',
      )?.disabled === false);
      lastObservation = { replica, uiEnabled };
      // A sample that only lands after the budget expired cannot pass.
      if (Date.now() >= deadline) break;
      const replicated = replica.result?.coordinationStrength === "advisory"
        && replica.result.pendingSync === false && replica.result.syncState === "replicated";
      if (uiEnabled && replicated) {
        recorder.check("replicated UI readiness agrees with one exact public status checkpoint",
          replicated, { replica });
        // Return this accepted sample; another status read can enter a new verification pass.
        return replica.result;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, deadline - Date.now())));
    }
    throw new Error(`replicated UI readiness did not reach one agreeing public status checkpoint within its budget: ${JSON.stringify(lastObservation)}`);
  } catch (error) {
    // Read only after the readiness wait failed; preserve its original failure.
    try {
      const status = await rawWorkspaceV2Request(page, "replica.status", {});
      const snapshots = await rawWorkspaceV2Request(page, "snapshot.list", { cursor: null, limit: 50 });
      error.message += ` replicaReadiness=${JSON.stringify({ status: status.result, snapshots: snapshots.result })}`;
    } catch (diagnosticError) {
      error.message += ` replicaReadinessReadFailed=${String(diagnosticError).slice(0, 300)}`;
    }
    throw error;
  }
}

async function replicaEditRow(page, recorder, state, value, session) {
  await page.getByTestId("nav-tables").click();
  await selectTable(page, state.tableName);
  const cell = page.locator(
    `.tabulator-cell.tabulator-editable[tabulator-field="${state.column}"]`,
  ).first();
  await cell.waitFor({ state: "visible", timeout: 30_000 });
  await cell.dblclick();
  const editor = cell.locator("input, textarea").first();
  await editor.fill(value);
  const capture = await page.evaluate(installTableMutationReceiptCaptureInPage,
    { requestType: "table.updateCellRequested" });
  await editor.press("Enter");
  const receipt = await waitForCapturedBridgeMessage(page, 30_000, capture);
  recorder.check("isolated public edit commits exactly the seeded row and branch marker",
    receipt.type === "table.editCommitted"
      && receipt.owner?.workspaceId === state.workspaceId
      && receipt.owner?.sessionEpoch === session.sessionEpoch
      && receipt.owner?.table === state.tableId && receipt.owner?.rowKey === state.rowId
      && receipt.owner?.column === state.column && receipt.payload?.rowKey === state.rowId
      && receipt.payload?.storedValue === value
      && receipt.payload?.currentRow?.[state.column] === value,
  { receipt, value });
  const checkpoint = await readDirectoryReplicaCheckpoint(page, state.tableId);
  recorder.check("query observes the exact branch value under the same public table identity",
    checkpoint.query.type === "query.page" && checkpoint.query.payload?.rows?.length === 1
      && checkpoint.query.payload.rows[0].id === state.rowId
      && checkpoint.query.payload.rows[0][state.column] === value
      && checkpoint.query.payload.snapshot?.table === state.tableId
      && checkpoint.query.payload.snapshot.schemaRevision === receipt.payload.revision?.schemaRevision
      && checkpoint.query.payload.snapshot.dataRevision === receipt.payload.revision?.dataRevision,
  { checkpoint });
  const protection = await publishReplicaProtectionThroughUi(page, recorder, state, session);
  const protectedRow = await rawBridgeRequest(page, "query.page", {
    tableId: state.tableId, query: { filters: [], sorts: [], offset: 0, limit: 10 },
  });
  recorder.check("the published protection belongs to the unchanged branch row and revisions",
    protectedRow.type === "query.page" && protectedRow.payload?.rows?.length === 1
      && protectedRow.payload.rows[0].id === state.rowId
      && protectedRow.payload.rows[0][state.column] === value
      && protectedRow.payload.snapshot?.table === state.tableId
      && protectedRow.payload.snapshot.schemaRevision === receipt.payload.revision.schemaRevision
      && protectedRow.payload.snapshot.dataRevision === receipt.payload.revision.dataRevision,
  { protectedRow, protection });
}

async function publishReplicaProtectionThroughUi(page, recorder, state, session) {
  // Workspace close awaits a foreground protection snapshot, unlike window exit.
  // Reopen retains local authority and lets its worker finish publishing that snapshot.
  const beforeClose = await rawWorkspaceV2Request(page, "snapshot.list", { cursor: null, limit: 50 });
  const priorIds = new Set(beforeClose.result.snapshots.map((snapshot) => snapshot.snapshotId));
  const priorRevision = Math.max(0, ...beforeClose.result.snapshots.map(
    (snapshot) => snapshot.catalogRevision,
  ));
  await openWorkspaceCenterFromSwitcher(page);
  const center = page.getByTestId("workspace-center");
  const closed = await replicaUiMethod(page, recorder, "workspace.close", () =>
    center.getByRole("button", { name: /关闭当前工作区|Close current workspace/ }).click());
  recorder.check("public workspace close completes protection for the provisional session",
    closed.result.state === "closed" && closed.result.workspaceId === null
      && closed.result.sessionEpoch === session.sessionEpoch, { closed });
  const reopened = await activateWorkspaceThroughUi(page, {
    waitForHydration: true,
    method: "workspace.open",
    activate: () => center.getByRole("button", { name: new RegExp(state.workspaceName) }).click(),
  });
  recorder.check("protected workspace reopens the same cache with a fresh provisional epoch",
    reopened.session.workspaceId === state.workspaceId
      && reopened.session.sessionEpoch > session.sessionEpoch
      && reopened.session.provisional === true, { reopened });
  await waitForPublishedReplicaUi(page, recorder);
  const afterClose = await rawWorkspaceV2Request(page, "snapshot.list", { cursor: null, limit: 50 });
  const protections = afterClose.result.snapshots.filter((snapshot) =>
    snapshot.trigger === "protection" && !priorIds.has(snapshot.snapshotId)
      && snapshot.catalogRevision > priorRevision);
  recorder.check("the close after this edit published a new, verified protection snapshot",
    beforeClose.result.nextCursor === null && afterClose.result.nextCursor === null
      && protections.length === 1 && protections[0].state === "ready"
      && protections[0].integrity === "verified" && protections[0].syncState === "replicated",
  { beforeClose, afterClose, protections });
  return protections[0];
}

async function verifyReplicaRecoveryPreviews(page, recorder, recoverySnapshotIds, runtime) {
  const uuid = (value) => typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
  const listed = await rawWorkspaceV2Request(page, "snapshot.list", { cursor: null, limit: 50 });
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-versions").click();
  recorder.check("recovery identities are nonempty, unique and fully publicly listed",
    Array.isArray(recoverySnapshotIds) && recoverySnapshotIds.length > 0
      && new Set(recoverySnapshotIds).size === recoverySnapshotIds.length
      && listed.result.nextCursor === null, { recoverySnapshotIds, listed });
  for (const snapshotId of recoverySnapshotIds) {
    const snapshot = listed.result?.snapshots?.find((entry) => entry.snapshotId === snapshotId);
    recorder.check("each returned recovery snapshot is publicly listed and verified",
      snapshot?.integrity === "verified" && snapshot.state === "ready", { snapshotId, snapshot });
    const row = page.locator(`[id="snapshot-${snapshotId}"]`);
    await row.click();
    await page.getByTestId("snapshot-restore-open").click();
    const recovery = await replicaUiMethod(page, recorder, "snapshot.previewRestore",
      () => page.getByTestId("snapshot-restore-preview").click());
    recorder.check("loser recovery is reachable through its actual UI restore preview",
      recovery.request.payload.params.snapshotId === snapshotId
        && recovery.request.payload.params.targetMode === "currentWorkspace"
        && uuid(recovery.result.planId) && Array.isArray(recovery.result.changes), { recovery });
    await page.locator(".snapshot-restore-modal .plan-summary").waitFor({ state: "visible" });
    await page.screenshot({ path: path.join(runtime.evidenceDir, `recovery-${snapshotId}.png`),
      fullPage: true });
    await page.locator(".snapshot-restore-modal .modal-actions button").first().click();
  }
}

async function scenario24(page, recorder, _network, runtime) {
  const stage = runtime.replicaStage;
  const uuid = (value) => typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
  await page.getByTestId("nav-home").waitFor({ state: "visible", timeout: 60_000 });
  // Persistent hosts may already reopen their last workspace on Home.
  await openWorkspaceCenterFromSwitcher(page);
  const center = page.getByTestId("workspace-center");
  await center.waitFor({ state: "visible", timeout: 60_000 });
  let state;
  if (stage === "seed") {
    state = { workspaceName: "E2E Forked Replica", tableName: "E2E Forked Records",
      seed: "common seed", left: "left isolated edit", right: "right isolated edit" };
    await page.getByTestId("workspace-create").click();
    const modal = page.getByTestId("workspace-flow-modal");
    await modal.locator("input").first().fill(state.workspaceName);
    await modal.locator('.n-radio-button:has(input[value="other"])').click();
    await modal.locator('.n-radio-button:has(input[value="mirrored"])').click();
    const syncMark = page.getByTestId("workspace-user-marked-sync");
    await syncMark.click();
    const created = await replicaUiMethod(page, recorder, "workspace.create",
      () => page.getByTestId("workspace-flow-confirm").click());
    state.workspaceId = created.result.workspaceId;
    recorder.check("seed explicitly creates an advisory mirrored directory workspace",
      uuid(state.workspaceId) && created.result.status === "created"
        && created.request.payload.params.locationPolicy === "other"
        && created.request.payload.params.storageMode === "mirrored"
        && created.request.payload.params.userMarkedSync === true,
    { created });
  } else {
    if (!["fork-left", "fork-right", "resolve", "verify-resolved"].includes(stage)) {
      throw new Error(`unknown directory replica stage: ${stage}`);
    }
    state = JSON.parse(await fs.readFile(runtime.replicaState, "utf8"));
    if (stage === "fork-right") {
      await page.getByTestId("workspace-connect").click();
      const registered = await replicaUiMethod(page, recorder, "workspace.register",
        () => page.getByTestId("workspace-flow-confirm").click());
      recorder.check("second device registers the common published UUID through the picker",
        registered.result.workspaceId === state.workspaceId
          && registered.result.status === "registered", { registered });
    }
  }
  const closeCurrent = center.getByRole("button", {
    name: /关闭当前工作区|Close current workspace/,
  });
  if (await closeCurrent.isVisible()) {
    const closed = await replicaUiMethod(page, recorder, "workspace.close", () => closeCurrent.click());
    recorder.check("the resumed seeded session closes before requesting a fresh public open",
      closed.request.wire.workspaceId === state.workspaceId
        && closed.result.state === "closed" && closed.result.workspaceId === null
        && closed.result.sessionEpoch === closed.request.wire.sessionEpoch, { closed });
  }
  const opened = await activateWorkspaceThroughUi(page, {
    waitForHydration: true,
    method: "workspace.open",
    activate: () => center.getByRole("button", { name: new RegExp(state.workspaceName) }).click(),
  });
  const identity = state.workspaceId.replaceAll("-", "");
  recorder.check("stable host opens the same provisional workspace and hydrated database",
    opened.session.workspaceId === state.workspaceId && opened.session.provisional === true
      && opened.session.state === "openedProvisional"
      && opened.databaseOpened.payload?.projectKey === `local:${identity}`
      && opened.databaseOpened.payload?.projectRevision
        === `${identity}:${opened.session.sessionEpoch}`, { opened });
  if (stage === "verify-resolved") {
    const persisted = await readDirectoryReplicaCheckpoint(page, state.tableId);
    recorder.check("normal Host restart preserves the resolved row and authority revisions",
      persisted.query.type === "query.page" && persisted.query.payload?.rows?.length === 1
        && persisted.query.payload.rows[0].id === state.rowId
        && persisted.query.payload.rows[0][state.column] === state.right
        && persisted.query.payload.snapshot?.table === state.tableId
        && persisted.query.payload.snapshot.schemaRevision === state.resolution.schemaRevision
        && persisted.query.payload.snapshot.dataRevision === state.resolution.dataRevision,
    { persisted, resolution: state.resolution });
    await page.getByTestId("nav-conflicts").click();
    const center = page.getByTestId("conflict-center");
    const listed = await replicaUiMethod(page, recorder, "conflict.list", () =>
      center.locator(":scope > header button").click());
    const inspected = await replicaUiMethod(page, recorder, "conflict.inspect", () =>
      center.locator(`[data-conflict-id="${state.resolution.conflictId}"]`).click());
    requireResolvedReplicaConflict(listed.result, inspected.result,
      state.resolution.conflictId, state.tableId);
    recorder.check("the exact resolved conflict remains ready after normal Host restart",
      inspected.request.payload.params.conflictId === state.resolution.conflictId,
    { listed, inspected });
    await verifyReplicaRecoveryPreviews(page, recorder, state.resolution.recoverySnapshotIds, runtime);
    await waitForPublishedReplicaUi(page, recorder);
    const protections = await rawWorkspaceV2Request(page, "snapshot.list", { cursor: null, limit: 50 });
    const protection = protections.result.snapshots.find((snapshot) =>
      snapshot.snapshotId === state.resolution.protectionSnapshotId);
    const subsequentProtections = protections.result.snapshots.filter((snapshot) =>
      snapshot.trigger === "protection" && snapshot.catalogRevision >= protection?.catalogRevision);
    recorder.check("normal close protection and subsequent protections survive restart verified and published",
      protections.result.nextCursor === null && protection?.trigger === "protection"
        && subsequentProtections.length > 0 && subsequentProtections.every((snapshot) =>
          snapshot.state === "ready" && snapshot.integrity === "verified"
            && snapshot.syncState === "replicated"), { protection, protections });
    return;
  }
  if (stage === "seed") {
    await page.getByTestId("nav-tables").click();
    const table = await createSimpleTable(page, state.tableName, "Value");
    state.tableId = table.tableId;
    state.column = table.field.physicalName;
    await selectTable(page, state.tableName);
    const capture = await page.evaluate(installTableMutationReceiptCaptureInPage,
      { requestType: "table.insertRowRequested" });
    await page.getByTestId("toolbar-insert-row").click();
    const inserted = await waitForCapturedBridgeMessage(page, 30_000, capture);
    state.rowId = inserted.payload?.rowKey;
    recorder.check("seed has exactly one publicly inserted row",
      inserted.type === "table.rowsInserted" && inserted.owner?.table === state.tableId
        && inserted.owner?.workspaceId === state.workspaceId && Boolean(state.rowId), { inserted });
    await replicaEditRow(page, recorder, state, state.seed, opened.session);
    await fs.writeFile(runtime.replicaState, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    return;
  }
  if (stage.startsWith("fork-")) {
    const seed = await readDirectoryReplicaCheckpoint(page, state.tableId);
    recorder.check("each isolated host forks the same seeded row before any remote exchange",
      seed.query.payload?.rows?.length === 1 && seed.query.payload.rows[0].id === state.rowId
        && seed.query.payload.rows[0][state.column] === state.seed, { seed, stage });
    await replicaEditRow(page, recorder, state, state[stage.slice(5)], opened.session);
    return;
  }
  await waitForPublishedReplicaUi(page, recorder);
  await page.getByTestId("nav-conflicts").click();
  const conflictCenter = page.getByTestId("conflict-center");
  const conflicts = await replicaUiMethod(page, recorder, "conflict.list", () =>
    conflictCenter.locator(":scope > header button").click());
  const inspected = await selectSeededReplicaConflict(conflicts.result, state, async (conflictId) => {
    const selected = await replicaUiMethod(page, recorder, "conflict.inspect", () =>
      conflictCenter.locator(`[data-conflict-id="${conflictId}"]`).click());
    recorder.check("inspect consumes the exact conflict row selected through UI",
      selected.request.payload.params.conflictId === conflictId, { selected });
    return selected.result;
  });
  const tableItem = inspected.items[0];
  recorder.check("the selected pending conflict contains exactly the seeded table",
    uuid(inspected.conflictId) && tableItem.itemId === state.tableId
      && tableItem.path === state.tableName, { inspected });
  const item = conflictCenter.locator(".conflict-item").filter({ hasText: state.tableName });
  await item.locator('.n-radio-button:has(input[value="replica"])').click();
  const preview = await replicaUiMethod(page, recorder, "conflict.preview",
    () => page.getByTestId("conflict-preview").click());
  recorder.check("public preview freezes exactly the selected remote table choice",
    preview.result.valid === true && uuid(preview.result.planId)
      && preview.request.payload.params.conflictId === inspected.conflictId
      && preview.request.payload.params.choices.length === 1
      && preview.request.payload.params.choices[0].itemId === tableItem.itemId
      && preview.request.payload.params.choices[0].kind === "table"
      && preview.request.payload.params.choices[0].side === "replica", { preview });
  const applied = await replicaUiMethod(page, recorder, "conflict.apply",
    () => page.getByTestId("conflict-apply").click());
  recorder.check("apply consumes that exact valid plan and preserves recovery snapshots",
    applied.request.payload.params.planId === preview.result.planId
      && applied.result.state === "applied"
      && applied.result.operationId === applied.terminal.wire.operationId
      && applied.result.recoverySnapshotIds?.length > 0, { applied });
  const resolved = await readDirectoryReplicaCheckpoint(page, state.tableId);
  recorder.check("selected replica wins without changing the seeded table or row identity",
    resolved.query.type === "query.page" && resolved.query.payload?.rows?.length === 1
      && resolved.query.payload.rows[0].id === state.rowId
      && resolved.query.payload.rows[0][state.column] === state.right
      && resolved.query.payload.snapshot?.table === state.tableId, { resolved });
  state.resolution = {
    conflictId: inspected.conflictId, recoverySnapshotIds: applied.result.recoverySnapshotIds,
    schemaRevision: resolved.query.payload.snapshot.schemaRevision,
    dataRevision: resolved.query.payload.snapshot.dataRevision,
  };
  await verifyReplicaRecoveryPreviews(page, recorder, state.resolution.recoverySnapshotIds, runtime);
  const protection = await publishReplicaProtectionThroughUi(page, recorder, state, opened.session);
  state.resolution.protectionSnapshotId = protection.snapshotId;
  await fs.writeFile(runtime.replicaState, `${JSON.stringify(state, null, 2)}\n`, "utf8");

}

async function scenario32(page, recorder) {
  await waitForShell(page, recorder, { requireDatabaseOpened: true });
  await page.getByTestId("nav-tables").click();
  const today = await page.evaluate(() => {
    const date = new Date();
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  });
  const tableId = await createEmptyTable(page, "Shared Calendar Records");
  const field = await createV2Field(page, tableId, "Calendar Date", "date");
  await closeFieldSettingsDrawer(page);
  await applyProductMutation(page, tableId, [{ kind: "insert", recordId: null, values: { [field.physicalName]: today } }], "shared-calendar-record");
  await selectTable(page, "Shared Calendar Records");
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-calendar").click();
  const holiday = page.locator('.calendar-rule-options input[value="holiday"]');
  await holiday.waitFor({ state: "visible", timeout: 30_000 });
  await page.waitForFunction(() => !document.querySelector('.calendar-rule-options input[value="holiday"]')?.disabled, undefined, { timeout: 30_000 });
  await page.locator('.calendar-rule-options .n-radio-button:has(input[value="holiday"])').click();
  if (!(await holiday.isChecked())) throw new Error("Holiday radio button did not select its input");
  await page.locator(".calendar-name-input input").fill("公司共同假日");
  await page.getByTestId("calendar-save").click();
  await page.waitForFunction(() => document.querySelector('[data-testid="shared-work-calendar"]')?.dataset.status === "ready"
    && document.querySelector('[data-testid="calendar-save"]')?.disabled
    && !document.querySelector('[data-testid="calendar-error"]'), undefined, { timeout: 30_000 });
  const confirmed = await rawBridgeRequest(page, "settings.readWorkCalendar", {});
  recorder.check("workspace calendar save reaches the Go authority", confirmed.payload?.overrides?.some(item => item.date === today && item.name === "公司共同假日" && item.kind === "holiday"), { confirmed });
  await page.getByTestId("nav-home").click();
  const homeDay = page.getByTestId("home-view").locator(`[data-date="${today}"]`);
  await homeDay.waitFor({ state: "visible", timeout: 30_000 });
  recorder.check("Home consumes the confirmed shared holiday", (await homeDay.getAttribute("title")).includes("公司共同假日") && (await homeDay.innerText()).includes("休"));
  await page.getByTestId("nav-tables").click();
  await selectTable(page, "Shared Calendar Records");
  await chooseTableAction(page, "refresh");
  const cell = page.locator(`.tabulator-row .tabulator-cell[tabulator-field="${field.physicalName}"]`).first();
  await cell.waitFor({ state: "visible", timeout: 30_000 });
  await cell.dblclick();
  const editorDay = page.locator(`.work-date-popup [data-date="${today}"]`);
  await editorDay.waitFor({ state: "visible", timeout: 10_000 });
  recorder.check("actual grid date editor consumes the same shared holiday", (await editorDay.getAttribute("title")).includes("公司共同假日") && (await editorDay.innerText()).includes("休"));
  await page.keyboard.press("Escape");
  await openWorkspaceCenterFromSwitcher(page);
  await page.getByTestId("workspace-create").click();
  await page.getByTestId("workspace-flow-modal").locator("input").first().fill("Calendar Workspace B");
  await page.getByTestId("workspace-flow-confirm").click();
  const target = page.getByTestId("workspace-center").getByRole("button", { name: /Calendar Workspace B/ });
  await target.waitFor({ state: "visible", timeout: 60_000 });
  await activateWorkspaceThroughUi(page, {
    method: "workspace.switch", activate: () => target.click(),
  });
  const isolated = await rawBridgeRequest(page, "settings.readWorkCalendar", {});
  recorder.check("workspace B has no A calendar rules", isolated.payload?.overrides?.length === 0 && isolated.payload?.revision === "", { isolated });
  await activateWorkspaceThroughUi(page, {
    method: "workspace.switch",
    activate: async () => {
      await page.getByTestId("workspace-switcher").locator(".switcher-trigger").click();
      await page.locator(".n-dropdown-option").filter({ hasText: "E2E Product Workspace" }).click();
    },
  });
  const reopened = await rawBridgeRequest(page, "settings.readWorkCalendar", {});
  recorder.check("reopening A reloads its persistent calendar revision", reopened.payload?.revision === confirmed.payload?.revision && JSON.stringify(reopened.payload?.overrides) === JSON.stringify(confirmed.payload?.overrides), { reopened });
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-calendar").click();
  await page.locator('.calendar-rule-options .n-radio-button:has(input[value="default"])').click();
  if (!(await page.locator('.calendar-rule-options input[value="default"]').isChecked())) throw new Error("Default radio button did not select its input");
  await page.getByTestId("calendar-save").click();
  await page.waitForFunction(() => document.querySelector('[data-testid="shared-work-calendar"]')?.dataset.status === "ready"
    && document.querySelector('[data-testid="calendar-save"]')?.disabled
    && !document.querySelector('[data-testid="calendar-error"]'), undefined, { timeout: 30_000 });
  const cleared = await rawBridgeRequest(page, "settings.readWorkCalendar", {});
  recorder.check("clearing custom dates preserves a new committed revision", cleared.payload?.overrides?.length === 0 && cleared.payload?.revision && cleared.payload.revision !== confirmed.payload?.revision, { cleared });
}

async function scenario36(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  const table = await createSimpleTable(page, "E2E Backend Exit Import", "Value");
  await selectTable(page, "E2E Backend Exit Import");
  const rows = [table.field.physicalName];
  for (let index = 0; index < 1_000; index += 1) rows.push(`backend-exit-${index}`);
  await fs.writeFile(path.join(runtime.controlsDir, "import-source.csv"),
    `${rows.join("\n")}\n`, "utf8");
  await page.getByTestId("table-import-data").click();
  const capture = await beginImportFaultOutcomeCapture(page);
  let task;
  let barrier;
  try {
    await confirmImportPreview(page);
    task = await capture.waitForCreatedTask();
    barrier = await waitForMutationBarrier(runtime);
  } finally {
    await capture.release();
  }
  let fault;
  try {
    await page.getByTestId("import-view-task").click();
    await page.getByTestId("import-preview-panel").waitFor({ state: "hidden" });
    await page.getByTestId("import-active-task").waitFor({ state: "visible" });
    recorder.check("leaving the preview retains the admitted import and its cancellation entry",
      (await page.getByTestId("import-active-task").innerText()).includes(task.taskId)
        && await page.getByTestId("import-cancel-active-task").isEnabled());
    await page.getByTestId("nav-tables").click();
    await page.getByTestId("import-preview-panel").waitFor({ state: "visible" });
    fault = await requestPackagedProcessKill(runtime, "kill-backend",
      "interrupt active 1k-row import after first uncommitted record");
  } finally {
    await fs.writeFile(path.join(runtime.controlsDir, "mutation-barrier.release"),
      "released\n", "utf8");
  }
  recorder.check("exact packaged Python exited during the active import transaction",
    fault.processName === "vibetable-backend.exe"
      && barrier.point === "after_record" && barrier.pid > 0,
    { fault, barrier, task });
  const status = await rawBridgeRequest(page, "task.status", { taskId: task.taskId });
  recorder.check("Host retains aborted task and an explicit unknown outcome without a fake result",
    status.type === "task.status"
      && status.payload?.taskId === task.taskId
      && status.payload?.state === "aborted"
      && status.payload?.result == null
      && /待核实|unknown/i.test(status.payload?.error ?? ""),
    { status });
  const visibleError = page.getByTestId("import-apply-error");
  await visibleError.waitFor({ timeout: 30_000 });
  const errorText = (await visibleError.innerText()).trim();
  recorder.check("the import UI explains that the business outcome is unknown",
    /待核实|unknown/i.test(errorText), { errorText });
  await visibleError.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "36-import-aborted-after-backend-exit.png"),
    fullPage: true,
  });
  const failedUi = await waitForFailedImportUi(page, Date.now() + 30_000);
  recorder.check("faulted import visibly leaves busy state and allows a fresh preview",
    failedUi.errorLength > 0 && failedUi.newImportAvailable, { failedUi });
  const retained = await rawBridgeRequest(page, "task.status", { taskId: task.taskId });
  recorder.check("late Go settlement cannot overwrite the Host terminal snapshot",
    retained.payload?.state === "aborted" && retained.payload?.result == null,
    { retained });
  const history = await rawBridgeRequest(page, "data.importHistory", {});
  const entry = history.payload?.items?.find((item) => item.taskId === task.taskId);
  recorder.check("worker exit history distinguishes execution loss from Go commit evidence",
    history.type === "data.importHistory" && entry != null
      && (entry.commitState === "committed"
        ? entry.state === "succeeded" && entry.createdCount === 1_000
          && entry.updatedCount === 0 && entry.finishedAt != null
        : ["aborted", "interrupted"].includes(entry.state)
          && entry.createdCount === null && entry.updatedCount === null),
    { entry });
  await page.getByTestId("table-import-management").click();
  await page.locator(`[data-testid="import-history-row"][data-task-id="${task.taskId}"]`)
    .waitFor({ state: "visible" });
  await page.screenshot({
    path: path.join(runtime.evidenceDir, "36-import-management-worker-exit.png"),
    fullPage: true,
  });
}

// 独立预算避免完整字段旅程与 S02 叠加超时。
async function scenario45(page, recorder, _network, runtime) {
  await waitForShell(page, recorder);
  await page.getByTestId("nav-tables").click();
  await runCommonFieldDisplayJourney(page, recorder, runtime, {
    createEmptyTable, createV2Field, closeFieldSettingsDrawer, settleFieldSettingsAfterApply, selectTable, applyProductMutation,
    rawBridgeRequest, selectVisibleNOption, beginBridgeMessageCapture, waitForCapturedBridgeMessage,
    openWorkspaceCenterFromSwitcher, replicaUiMethod, beginWritableWorkspaceBootstrapCapture,
  });
}

async function waitForFileOnDisk(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const stat = await fs.stat(file);
      if (stat.size > 0) return stat;
    } catch {
      // Not written yet.
    }
    if (Date.now() >= deadline) throw new Error(`exported file was not written in time: ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

// Settlement arrives from the Host; outbound diagnostics cannot observe it.
async function waitForDashboardExportSettlement(page, timeoutMs, settledTokens) {
  const settled = await waitForCapturedBridgeMessage(page, timeoutMs);
  const payload = settled?.payload ?? null;
  if (settled?.type !== "dashboard.exportSettled"
    || payload?.outcome !== "saved"
    || typeof payload?.token !== "string" || !payload.token
    || settledTokens.has(payload.token)) {
    throw new Error(
      "dashboard export settlement was not a fresh saved terminal: "
      + JSON.stringify(settled));
  }
  settledTokens.add(payload.token);
  return payload;
}

async function scenario46(page, recorder, _network, runtime) {
  return runRetiredNativeOutput(page, recorder, runtime, legacyLayoutHelpers());
}

const scenarios = {
  "01-offline-first-start": scenario01,
  "02-all-field-schema": scenario02,
  "03-schema-errors": scenario03,
  "04-json-round-trip": scenario04,
  "05-formula-lifecycle": scenario05,
  "06-relation-fanout": scenario06,
  "07-attachment-history": scenario07,
  "08-stale-conflict": scenario08,
  "09-atomic-import-scale": scenario09,
  "10-sse-reconnect": scenario10,
  "11-plugin-mutation": scenario11,
  "12-backup-consistency": scenario12,
  "13-protection-policy": scenario13,
  "14-document-diff": scenario14,
  "15-workspace-snapshot-package": scenario15,
  "16-dashboard-lifecycle": scenario16,
  "17-interface-lifecycle": scenario17,
  "18-workspace-search": scenario18,
  "19-gallery-lifecycle": scenario19,
  "20-kanban-lane-drag": scenario20,
  "21-calendar-date-move": scenario21,
  "22-timeline-date-move": scenario22,
  "23-directory-replica-recovery": scenario23,
  "24-directory-replica-conflict": scenario24,
  "26-lookup-definition-read": scenario26,
  "27-relation-target-search": scenario27,
  "28-relation-delta-preview": scenario28,
  "29-lookup-source-pagination": scenario29,
  "30-query-snapshot-validation": scenario30,
  "31-relation-pair-inspection": scenario31,
  "32-shared-work-calendar": scenario32,
  "33-host-grid-presentation": scenario33,
  "34-relation-lookup-data-io": (page, recorder, _network, runtime) => runRelationLookupDataIo(
    page, recorder, runtime, {
      waitForShell, createSimpleTable, createV2Field, rawBridgeRequest, applyProductMutation,
      parseCsv, canonicalJsonText, chooseTableAction,
    },
  ),
  "35-data-io-interoperability": (page, recorder, _network, runtime) => runDataIoInteroperability(
    page, recorder, runtime, {
      waitForShell, createSimpleTable, createV2Field, rawBridgeRequest, selectTable,
      parseCsv, canonicalJsonText, chooseTableAction, beginCellEdit, waitForQueryPage, fillNInput,
      openWorkspaceCenterFromSwitcher, replicaUiMethod,
      beginWritableWorkspaceBootstrapCapture, waitForCapturedBridgeMessage,
    },
  ),
  "36-backend-import-exit": scenario36,
  "37-collection-formula-journey": (page, recorder, _network, runtime) => runCollectionFormulaJourney(
    page, recorder, runtime, {
      waitForShell, createSimpleTable, createV2Field, closeFieldSettingsDrawer, settleFieldSettingsAfterApply,
      applyV2FieldChange, applyProductMutation, rawBridgeRequest, waitForQueryPage,
      selectTable, selectNValue, selectVisibleNOption, fillNInput, waitForVisibleRowCount,
      chooseTableAction, parseCsv, openFieldSettingsFromHeader,
      beginBridgeMessageCapture, waitForCapturedBridgeMessage,
      beginWritableWorkspaceBootstrapCapture, openWorkspaceCenterFromSwitcher,
      rawLifecycleWorkspaceV2Request, waitForFieldMigration,
    },
  ),
  "38-calculation-chain-journey": (page, recorder, _network, runtime) => runCalculationChainJourney(
    page, recorder, runtime, {
      waitForShell, createSimpleTable, createV2Field, closeFieldSettingsDrawer, settleFieldSettingsAfterApply,
      rawBridgeRequest, waitForQueryPage, selectTable, selectVisibleNOption, fillNInput,
      waitForVisibleRowCount, chooseTableAction, openFieldSettingsFromHeader,
      beginBridgeMessageCapture, waitForCapturedBridgeMessage, waitForFieldMigration,
      beginCellEdit, waitForStableGridState,
      openWorkspaceCenterFromSwitcher, replicaUiMethod, activateWorkspaceThroughUi,
      canonicalJsonText,
    },
  ),
  "39-file-workflow-combination": (page, recorder, _network, runtime) => scenario39Seed(
    page, recorder, runtime,
  ),
  "40-file-history-capacity": (page, recorder, _network, runtime, metadataPath) =>
    runFileHistoryCapacityJourney(page, recorder, runtime, {
      metadataPath,
      rawWorkspaceV2Request,
      replicaUiMethod,
      activateWorkspaceThroughUi,
    }),
  "41-file-document-operations": (page, recorder, _network, runtime) =>
    runFileDocumentOperationsJourney(page, recorder, runtime, {
      waitForShell, openWorkspaceCenterFromSwitcher, replicaUiMethod, activateWorkspaceThroughUi,
      rawWorkspaceV2Request, beginBridgeMessageCapture, waitForCapturedBridgeMessage,
      beginWorkspaceV2MethodCapture, acknowledgeExpectedBridgeFailure,
    }),
  "42-file-document-native-operations": async (page, recorder, _network, runtime) => {
    await waitForShell(page, recorder, { requireDatabaseOpened: true });
    return runFileDocumentNativeOperationsJourney(page, recorder, runtime, {
      beginBridgeMessageCapture, waitForCapturedBridgeMessage, rawWorkspaceV2Request,
    });
  },
  "43-file-revision-leaves": (page, recorder, _network, runtime) =>
    runFileRevisionLeavesJourney(page, recorder, runtime, {
      waitForShell, openWorkspaceCenterFromSwitcher, replicaUiMethod, activateWorkspaceThroughUi,
      rawWorkspaceV2Request, beginBridgeMessageCapture, waitForCapturedBridgeMessage,
    }),
  "44-file-restore-crash": () => {
    throw new Error("Restore crash requires the owned seed and normal cold-Host resume phases");
  },
  "45-common-field-display": scenario45,
  "46-dashboard-native-output": scenario46,
  "47-plugin-surface-api": (page, recorder, _network, runtime) => runPluginSurfaceApi(page, recorder, runtime, {
    waitForShell, createSimpleTable, applyProductMutation, rawBridgeRequest, acknowledgeExpectedBridgeFailure,
    beginBridgeMessageCapture, waitForCapturedBridgeMessage,
  }),  "48-plugin-applications": (page, recorder, _network, runtime) => runPluginApplications(page, recorder, runtime, {
    waitForShell, createSimpleTable, applyProductMutation, rawBridgeRequest,
    activateRestartedWorkspace, selectTable, acknowledgeExpectedBridgeFailure,
    openWorkspaceCenterFromSwitcher, beginWritableWorkspaceBootstrapCapture, switchWorkspaceByName,
    beginBridgeMessageCapture, waitForCapturedBridgeMessage, listRetainedPluginPackages,
  }),
  "49-plugin-application-security": (page, recorder, _network, runtime) => runApplicationSecurity(page, recorder, runtime, {
    waitForShell, createSimpleTable, applyProductMutation, rawBridgeRequest, beginBridgeMessageCapture, waitForCapturedBridgeMessage, selectTable,
  }),
  "50-plugin-headless-budget": (page, recorder, _network, runtime) => runHeadlessBudget(page, recorder, runtime, {
    waitForShell, createSimpleTable, applyProductMutation, selectTable,
  }),
  "51-plugin-application-commit-unknown": (page, recorder, _network, runtime) => runApplicationCommitUnknown(page, recorder, runtime, {
    waitForShell, createSimpleTable, rawBridgeRequest, beginBridgeMessageCapture, waitForCapturedBridgeMessage, selectTable,
  }),
  "52-plugin-capability-services": async (page, recorder, _network, runtime) => {
    await waitForShell(page, recorder, { requireDatabaseOpened: true });
    await runDocumentReview(page, recorder, runtime, {
      beginBridgeMessageCapture, closeDocumentDiffThroughUi, installDocumentDiffReadCaptureInPage,
      rawWorkspaceV2Request, replicaUiMethod, waitForCapturedBridgeMessage,
    }, picker);
    return runCapabilityServices(page, recorder, runtime,
      { createSimpleTable, createV2Field, applyProductMutation, rawBridgeRequest, selectTable });
  },
  "53-record-manager": (page, recorder, _network, runtime) => runRecordManagerProduct(page, recorder, runtime, { waitForShell, createSimpleTable, applyProductMutation, rawBridgeRequest }),
  "54-plugin-models": (page, recorder, _network, runtime) => runPluginModels(page, recorder, runtime, { waitForShell, rawBridgeRequest, beginBridgeMessageCapture, waitForCapturedBridgeMessage, activateRestartedWorkspace, applyProductMutation, createV2Field }),

  "55-plugin-surface-outputs": (page, recorder, _network, runtime) => runPluginSurfaceOutputs(page, recorder, runtime, { waitForShell, createSimpleTable, createV2Field, applyProductMutation, rawBridgeRequest }),
  "56-plugin-transactions": (page, recorder, _network, runtime) => runPluginTransactions(page, recorder, runtime, { waitForShell, rawBridgeRequest }, capacityFixture),
  "57-plugin-datasets": (page, recorder, _network, runtime) => runPluginDatasets(page, recorder, runtime, { waitForShell, rawBridgeRequest, applyProductMutation, createV2Field }),
  "58-plugin-integration-evidence": (page, recorder, _network, runtime) => runPluginIntegration(page, recorder, runtime, { waitForShell, createSimpleTable, createV2Field, applyProductMutation, rawBridgeRequest }),

};

async function naturalSnapshot(page, recorder, previousIds) {
  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-versions").click();
  const settings = page.getByTestId("snapshot-settings");
  await settings.waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("snapshot-create").click();
  let listed = null;
  let snapshot = null;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline && !snapshot) {
    listed = await rawWorkspaceV2Request(page, "snapshot.list", { cursor: null, limit: 50 });
    snapshot = listed.result?.snapshots?.find((item) => !previousIds.includes(item.snapshotId)
      && item.state === "ready" && item.integrity === "verified") ?? null;
    if (!snapshot) await page.waitForTimeout(100);
  }
  recorder.check("manual snapshot is ready and verified through public snapshot.list",
    typeof snapshot?.snapshotId === "string", { snapshot, listed: listed.result });
  return snapshot;
}

async function seedNaturalRetentionAging(page, recorder) {
  await page.getByTestId("nav-home").waitFor({ state: "visible", timeout: 60_000 });
  const center = page.getByTestId("workspace-center");
  await center.waitFor({ state: "visible", timeout: 60_000 });
  await page.getByTestId("workspace-create").click();
  const modal = page.getByTestId("workspace-flow-modal");
  await modal.locator("input").first().fill("A1 Natural Retention");
  const locationPolicy = modal.getByTestId("workspace-location-policy");
  await locationPolicy.locator('label:has(input[value="other"])').click();
  recorder.check("seed selects the custom workspace location through its visible label",
    await locationPolicy.locator('input[value="other"]').isChecked());
  await page.getByTestId("workspace-flow-confirm").click();
  const workspace = center.getByRole("button", { name: /A1 Natural Retention/ });
  await workspace.waitFor({ state: "visible", timeout: 60_000 });
  await workspace.click();
  await page.getByTestId("home-view").waitFor({ state: "visible", timeout: 60_000 });

  await page.getByTestId("nav-tables").click();
  await createEmptyTable(page, "A1 older snapshot content");
  await closeFieldSettingsDrawer(page);
  const beforeOlder = (await rawWorkspaceV2Request(page, "snapshot.list", { cursor: null, limit: 50 }))
    .result?.snapshots?.map((item) => item.snapshotId) ?? [];
  const older = await naturalSnapshot(page, recorder, beforeOlder);

  await page.getByTestId("nav-tables").click();
  await createEmptyTable(page, "A1 newer snapshot content");
  await closeFieldSettingsDrawer(page);
  const beforeNewer = (await rawWorkspaceV2Request(page, "snapshot.list", { cursor: null, limit: 50 }))
    .result?.snapshots?.map((item) => item.snapshotId) ?? [];
  const newer = await naturalSnapshot(page, recorder, beforeNewer);

  const olderRow = page.locator(`[id="snapshot-${older.snapshotId}"]`);
  await olderRow.click();
  await beginWorkspaceV2MethodCapture(page, "snapshot.update");
  await page.getByTestId("snapshot-settings").locator(".detail-title button").click();
  const unpinUpdate = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("Versions UI receives the older snapshot unpin terminal",
    unpinUpdate.payload?.method === "snapshot.update" && unpinUpdate.payload?.ok === true,
  { unpinUpdate });
  const unpinned = await rawWorkspaceV2Request(page, "snapshot.list", { cursor: null, limit: 50 });
  recorder.check("older snapshot is unpinned through the Versions UI",
    unpinned.result?.snapshots?.some((item) => item.snapshotId === older.snapshotId && !item.pinned),
  { older: older.snapshotId, snapshots: unpinned.result?.snapshots });

  await page.getByTestId("settings-nav-storage").click();
  const storage = page.getByTestId("storage-settings");
  await storage.waitFor({ state: "visible", timeout: 30_000 });
  const retention = storage.locator(".retention-grid");
  await retention.locator(".n-input-number input").nth(0).fill("1");
  await retention.locator(".n-input-number input").nth(1).fill("1");
  await retention.locator(".n-input-number input").nth(2).fill("1");
  await retention.locator(".n-input-number input").nth(3).fill("1");
  for (const bucketField of [
    retention.locator(".bucket-field").first(),
    retention.locator(".bucket-field").nth(1),
  ]) {
    const buckets = bucketField.locator(".n-base-close");
    while (await buckets.count()) await buckets.first().click();
  }
  await beginWorkspaceV2MethodCapture(page, "retention.update");
  await page.getByTestId("retention-save").click();
  const retentionUpdate = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("Settings UI receives the retention update terminal",
    retentionUpdate.payload?.method === "retention.update" && retentionUpdate.payload?.ok === true,
  { retentionUpdate });
  const policy = (await rawWorkspaceV2Request(page, "retention.get", {})).result;
  recorder.check("Settings UI saves one-day, one-item policy with no retention buckets",
    policy?.snapshotDays === 1 && policy?.snapshotCount === 1
      && Array.isArray(policy?.snapshotBuckets) && policy.snapshotBuckets.length === 0
      && policy?.fileRevisionDays === 1 && policy?.fileRevisionCount === 1
      && Array.isArray(policy?.fileRevisionBuckets) && policy.fileRevisionBuckets.length === 0,
  { policy });
  const session = await page.evaluate(() => window.__vibetableE2EBridgeDiagnostics?.workspaceSession ?? null);
  recorder.check("seed exposes the workspace UUID after real UI creation", typeof session?.workspaceId === "string", { session });
  return { workspaceId: session.workspaceId, olderSnapshotId: older.snapshotId, newerSnapshotId: newer.snapshotId };
}

function hasActiveNaturalAgingWorkspaceSessionInPage() {
  const session = window.__vibetableE2EBridgeDiagnostics?.workspaceSession;
  return typeof session?.workspaceId === "string"
    && Number.isSafeInteger(session.sessionEpoch)
    && session.sessionEpoch > 0;
}

function openNaturalAgingWorkspaceInPage(targetTestId) {
  const session = window.__vibetableE2EBridgeDiagnostics?.workspaceSession;
  if (typeof session?.workspaceId === "string"
    && Number.isSafeInteger(session.sessionEpoch)
    && session.sessionEpoch > 0) return false;
  // Locate the UUID-bound card through its existing marker; never click Delete.
  const card = document.querySelector(`[data-testid="${targetTestId}"]`)
    ?.closest(".workspace-card");
  const button = card?.querySelector("button[aria-label]");
  if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
  button.click();
  return true;
}

async function resumeNaturalRetentionAging(page, recorder, statePath) {
  const state = JSON.parse(await fs.readFile(statePath, "utf8"));
  const { start, switched } = await activateRestartedWorkspace(page, state.workspaceId);
  recorder.check(
    "resume switch opens the seeded workspace writable",
    switched.result?.workspaceId === state.workspaceId
      && Number.isSafeInteger(switched.result?.sessionEpoch)
      && switched.result.sessionEpoch > 0
      && switched.result?.state === "openedWritable",
    { start, expected: state.workspaceId, switched: switched.result },
  );
  await page.getByTestId("nav-home").click();
  await page.getByTestId("home-view").waitFor({ state: "visible", timeout: 60_000 });

  await page.getByTestId("nav-settings").click();
  await page.getByTestId("settings-nav-storage").click();
  const plan = page.getByTestId("retention-plan-preview");
  await beginWorkspaceV2MethodCapture(page, "retention.plan");
  await plan.click();
  const preview = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("mature retention plan has reclaimable bytes", preview.payload?.result?.reclaimableBytes > 0,
    { preview });
  await beginWorkspaceV2MethodCapture(page, "retention.apply");
  await page.getByTestId("retention-plan-apply").click();
  const applied = await waitForCapturedBridgeMessage(page, 60_000);
  recorder.check("mature retention apply deletes logical objects without physical reclaim",
    applied.payload?.result?.deletedObjects > 0 && applied.payload?.result?.reclaimedBytes === 0,
  { applied });
  const remaining = await rawWorkspaceV2Request(page, "snapshot.list", { cursor: null, limit: 50 });
  recorder.check("retention removes the aged snapshot and preserves the newer snapshot",
    !remaining.result?.snapshots?.some((item) => item.snapshotId === state.olderSnapshotId)
      && remaining.result?.snapshots?.some((item) => item.snapshotId === state.newerSnapshotId),
  { remaining: remaining.result });
  await beginWorkspaceV2MethodCapture(page, "retention.plan");
  await plan.click();
  const secondPlan = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("second retention plan is empty", secondPlan.payload?.result?.reclaimableBytes === 0,
    { secondPlan });
  await beginWorkspaceV2MethodCapture(page, "retention.apply");
  await page.getByTestId("retention-plan-apply").click();
  const secondApply = await waitForCapturedBridgeMessage(page, 30_000);
  recorder.check("second retention apply is a zero logical cleanup",
    secondApply.payload?.result?.deletedObjects === 0 && secondApply.payload?.result?.reclaimedBytes === 0,
  { secondApply });
  return {};
}

// Auto-open may precede diagnostic listener attachment. Bind the seeded UUID
// through workspace.switch; retain the existing explicit no-session fallback.
async function activateRestartedWorkspace(page, workspaceId) {
  const center = page.getByTestId("workspace-center");
  const home = page.getByTestId("home-view");
  const start = await Promise.race([
    center.waitFor({ state: "visible", timeout: 60_000 }).then(() => "center"),
    home.waitFor({ state: "visible", timeout: 60_000 }).then(() => "home"),
  ]);
  const switchParams = { targetWorkspaceId: workspaceId, openMode: "writable" };
  let switched;
  try {
    switched = await rawWorkspaceV2Request(page, "workspace.switch", switchParams);
  } catch (error) {
    const prefix = "workspace.switch failed closed: ";
    let failure;
    try {
      failure = error instanceof Error && error.message.startsWith(prefix)
        ? JSON.parse(error.message.slice(prefix.length))
        : null;
    } catch {
      throw error;
    }
    if (!["workspace.capability_unavailable", "workspace.session_required"]
      .includes(failure?.code)) throw error;
    const activeSession = page.waitForFunction(
      hasActiveNaturalAgingWorkspaceSessionInPage,
      undefined,
      { timeout: 60_000 },
    );
    const targetTestId = `workspace-delete-${workspaceId}`;
    const activation = await Promise.race([
      activeSession.then(() => "session"),
      page.getByTestId(targetTestId).waitFor({ state: "visible", timeout: 60_000 })
        .then(() => "center"),
    ]);
    if (activation === "center") {
      await page.evaluate(openNaturalAgingWorkspaceInPage, targetTestId);
    }
    await activeSession;
    switched = await rawWorkspaceV2Request(page, "workspace.switch", switchParams);
  }
  return { start, switched };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === "--list-scenarios") {
    fsSync.writeSync(1, `${JSON.stringify(Object.keys(scenarios))}\n`);
    return;
  }
  const args = parseArgs(argv);
  const evidenceDir = path.resolve(args["evidence-dir"]);
  await fs.mkdir(evidenceDir, { recursive: true });
  const recorder = makeRecorder();
  const consoleEntries = [];
  const network = [];
  const pageErrors = [];
  const result = {
    scenario: args.scenario,
    stage: args["replica-stage"] ?? null,
    status: "failed",
    startedAt: new Date().toISOString(),
    transport: "playwright-core.connectOverCDP",
    browserLaunchCalled: false,
    assertions: recorder.assertions,
    console: consoleEntries,
    network,
    pageErrors,
    uiTimings: [],
  };
  let browser;
  let context;
  let page;
  try {
    browser = await chromium.connectOverCDP(
      args["cdp-url"],
      // S46 must exercise Host-owned downloads, without Playwright download overrides.
      ["46-dashboard-native-output", "49-plugin-application-security", "54-plugin-models", "56-plugin-transactions", "57-plugin-datasets", "58-plugin-integration-evidence"].includes(args.scenario) ? { noDefaults: true } : undefined,
    );
    context = browser.contexts()[0];
    if (!context) throw new Error("WebView2 exposed no browser context over CDP");
    // Full DOM sampling of the 4096-row tree distorts its frozen UI latency budget.
    await context.tracing.start({
      screenshots: true, snapshots: args.scenario !== "40-file-history-capacity", sources: false,
    });
    const observedPages = new WeakSet();
    const observePage = (candidate) => {
      if (observedPages.has(candidate)) return;
      observedPages.add(candidate);
      candidate.on("console", (message) => consoleEntries.push({
        type: message.type(),
        text: message.text(),
        location: message.location(),
      }));
      candidate.on("pageerror", (error) => pageErrors.push({
        name: error.name,
        message: error.message,
        stack: error.stack ?? null,
      }));
      candidate.on("request", (request) => network.push({
        method: request.method(),
        resourceType: request.resourceType(),
        url: request.url(),
      }));
      candidate.on("requestfailed", (request) => network.push({
        method: request.method(),
        resourceType: request.resourceType(),
        url: request.url(),
        failure: request.failure()?.errorText ?? "unknown",
      }));
    };
    for (const candidate of context.pages()) observePage(candidate);
    context.on("page", observePage);
    page = await locateProductPage(browser);
    observePage(page);
    await installBridgeDiagnostics(page);
    const implementation = args["persistent-phase"] === "seed"
      ? (candidate, checks, network, runtime) => {
        if (args.scenario === "16-dashboard-lifecycle") return scenario16(candidate, checks, network, runtime);
        if (args.scenario === "33-host-grid-presentation") {
          return scenario33(candidate, checks, network, runtime);
        }
        if (args.scenario === "11-plugin-mutation") {
          return scenario11(candidate, checks, network, runtime);
        }
        if (args.scenario === "39-file-workflow-combination") {
          return scenario39Seed(candidate, checks, runtime);
        }
        if (args.scenario === "44-file-restore-crash") {
          return seedFileRestoreCrash(candidate, checks, runtime, {
            waitForShell, rawWorkspaceV2Request, replicaUiMethod, beginBridgeMessageCapture,
            waitForCapturedBridgeMessage, captureRestoreCrashCheckpoint: runtime.captureRestoreCrashCheckpoint,
          });
        }
        if (["48-plugin-applications", "54-plugin-models", "15-workspace-snapshot-package"].includes(args.scenario)) return scenarios[args.scenario](candidate, checks, network, runtime);
        return seedNaturalRetentionAging(candidate, checks);
      }
      : args["persistent-phase"] === "resume"
        ? (candidate, checks, _network, runtime) => {
          if (args.scenario === "16-dashboard-lifecycle") return resumeLegacyLayoutProduct(candidate, checks, runtime, legacyLayoutHelpers(), args.state);
          if (args.scenario === "33-host-grid-presentation") {
            return resumeHostPresentation(candidate, checks, args.state, runtime);
          }
          if (args.scenario === "11-plugin-mutation") {
            return resumePluginHostRestart(candidate, checks, args.state, runtime);
          }
          if (args.scenario === "39-file-workflow-combination") {
            return scenario39Resume(candidate, checks, args.state, runtime);
          }
          if (args.scenario === "44-file-restore-crash") {
            return resumeFileRestoreCrash(candidate, checks, args.state, runtime, {
              activateRestartedWorkspace, rawWorkspaceV2Request, acknowledgeExpectedBridgeFailure,
            });
          }
          if (args.scenario === "48-plugin-applications") return runPluginApplications(candidate, checks, runtime, {
            waitForShell, createSimpleTable, applyProductMutation, rawBridgeRequest,
            activateRestartedWorkspace, selectTable, acknowledgeExpectedBridgeFailure,
            openWorkspaceCenterFromSwitcher, beginWritableWorkspaceBootstrapCapture, switchWorkspaceByName,
            beginBridgeMessageCapture, waitForCapturedBridgeMessage, listRetainedPluginPackages,
            replicaUiMethod, activateWorkspaceThroughUi,
          }, args.state);
          if (args.scenario === "54-plugin-models") return runPluginModels(candidate, checks, runtime, { waitForShell, rawBridgeRequest, beginBridgeMessageCapture, waitForCapturedBridgeMessage, activateRestartedWorkspace, applyProductMutation, createV2Field }, args.state);
          if (args.scenario === "15-workspace-snapshot-package") return resumeWorkspaceSnapshotPackage(candidate, checks, runtime, snapshotPackageHelpers(), args.state);
          return resumeNaturalRetentionAging(candidate, checks, args.state);
        }
        : scenarios[args.scenario];
    if (implementation) {
      const runtime = {
        scenario: args.scenario,
        evidenceDir,
        controlsDir: path.resolve(args["controls-dir"]),
        pythonExecutable: args["python-executable"],
        dataRoot: path.resolve(args["data-root"]),
        replicaStage: args["replica-stage"],
        replicaState: args["replica-state"],
        async refreshPluginProductPage() {
          if (!["49-plugin-application-security", "50-plugin-headless-budget", "51-plugin-application-commit-unknown"].includes(args.scenario)) throw new Error("plugin renderer recovery scenario not authorized");
          const until = Date.now() + 60000;
          while (Date.now() < until) {
            const candidates = browser.contexts().flatMap(entry => entry.pages()).filter(entry => !entry.isClosed() && entry.url().startsWith("https://app.vibetable.local/"));
            const fresh = candidates.find(entry => entry !== page);
            if (fresh) {
              page = fresh; observePage(page); await installBridgeDiagnostics(page);
              return page;
            }
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          throw new Error("fresh product renderer did not arrive within recovery budget");
        },
        beginPluginSecurityDiagnostics() {
          if (args.scenario !== "49-plugin-application-security") throw new Error("plugin security diagnostics scope not authorized");
          return consoleEntries.length;
        },
        async acknowledgePluginSecurityDiagnostics(checks, probes, start) {
          if (args.scenario !== "49-plugin-application-security" || !probes.violations.length) throw new Error("security diagnostics require actual plugin CSP violations");
          const expected = selectExpectedPluginSecurityConsoleEntries(consoleEntries, probes, start);
          result.expectedPluginSecurityDiagnostics = expected;
          for (const entry of expected) consoleEntries.splice(consoleEntries.indexOf(entry), 1);
          const attempts = network.filter(entry => entry.url === "https://blocked.invalid/482-probe");
          if (attempts.length) {
            checks.check("explicit external probe was rejected by connect-src before HTTP", probes.network.some(entry => entry.uri === "https://blocked.invalid/482-probe" && !entry.accepted)
              && probes.violations.some(entry => entry.directive === "connect-src" && entry.blocked === "https://blocked.invalid/482-probe"));
            result.expectedBlockedExternalProbe = attempts;
            for (const entry of attempts) network.splice(network.indexOf(entry), 1);
          }
        },
        async captureRestoreCrashCheckpoint(candidate, checks, request) {
          if (args.scenario !== "44-file-restore-crash" || args["persistent-phase"] !== "seed") {
            throw new Error("Restore crash checkpoint is restricted to the 44 seed phase");
          }
          assertCleanRendererDiagnostics(checks, consoleEntries, pageErrors, network);
          requireRestoreCrashCheckpoint(await readBridgeDiagnostics(candidate), request);
          const screenshot = path.join(evidenceDir, "44-file-restore-crash-before-kill.png");
          const trace = path.join(evidenceDir, "44-file-restore-crash-before-kill-trace.zip");
          await candidate.screenshot({ path: screenshot, fullPage: true });
          await context.tracing.stop({ path: trace });
          result.restoreCrashTraceClosed = true;
          const bridgeDiagnostics = await readBridgeDiagnostics(candidate);
          requireRestoreCrashCheckpoint(bridgeDiagnostics, request);
          assertCleanRendererDiagnostics(checks, consoleEntries, pageErrors, network);
          return { bridgeDiagnostics, rendererDiagnosticsClean: true, screenshot, trace };
        },
        recordUiTiming(name, durationMs, details = {}) {
          result.uiTimings.push({
            name,
            durationMs: Math.round(durationMs * 100) / 100,
            details,
          });
        },
      };
      const phaseResult = await (args["persistent-phase"] === "capacity"
        ? implementation(page, recorder, network, runtime, args.state)
        : implementation(page, recorder, network, runtime));
      if (phaseResult && args["persistent-phase"]) Object.assign(result, phaseResult);
      if (ORDINARY_WORKER_FREE_SCENARIOS.has(args.scenario)) {
        await assertOrdinaryWorkerFreeTopology(recorder, runtime, args.scenario);
      }
    }
    else throw new Error(`unknown product scenario: ${args.scenario}`);
    if (args.scenario === "44-file-restore-crash" && args["persistent-phase"] === "seed"
      && result.intentionalRestoreCrash?.status === "completed") {
      result.bridgeDiagnostics = result.restoreCrash.checkpoint.bridgeDiagnostics;
      requireRestoreCrashCheckpoint(result.bridgeDiagnostics, result.restoreCrash.request);
      recorder.check("only the bound Restore lacks a terminal after its own Host scope intentionally crashed",
        result.restoreCrash.checkpoint.rendererDiagnosticsClean === true
          && result.restoreCrashTraceClosed === true, { checkpoint: result.restoreCrash.checkpoint });
    } else {
      result.bridgeDiagnostics = await waitForBridgeDiagnosticsToSettle(page);
      assertCleanBridgeDiagnostics(recorder, result.bridgeDiagnostics);
      assertCleanRendererDiagnostics(recorder, consoleEntries, pageErrors, network);
    }
    result.status = "passed";
  } catch (error) {
    result.error = {
      name: error?.name ?? "Error",
      code: error?.code ?? "SCENARIO_FAILED",
      message: error?.message ?? String(error),
      capability: error?.capability,
      dependency: error?.dependency,
      probes: error?.probes,
      stack: error?.stack,
    };
    if (args.scenario === "11-plugin-mutation" && error?.code === "S11_NATIVE_RECEIPT_TIMEOUT") {
      result.error.requestId = error.requestId;
    }
  } finally {
    // The isolated native clipboard guard must release on both success and
    // failure paths, before any evidence capture: a non-clean outcome fails
    // the run honestly (foreign clipboard content is preserved, not cleared).
    try {
      applyNativeClipboardCleanupResult(
        result,
        await releaseIsolatedNativeClipboardGuard(),
      );
    } catch (error) {
      applyNativeClipboardCleanupResult(result, {
        status: "error",
        message: `native clipboard cleanup wiring failed: ${error?.message ?? String(error)}`,
      });
    }
    result.finishedAt = new Date().toISOString();
    result.durationMs = Date.parse(result.finishedAt) - Date.parse(result.startedAt);
    if (page && !(args.scenario === "44-file-restore-crash"
      && args["persistent-phase"] === "seed" && result.intentionalRestoreCrash?.status === "completed")) {
      if (!result.bridgeDiagnostics) {
        try {
          result.bridgeDiagnostics = await readBridgeDiagnostics(page);
        } catch (error) {
          result.bridgeDiagnosticsError = String(error);
        }
      }
      try {
        await page.screenshot({
          path: path.join(evidenceDir, `${args.scenario}.png`),
          fullPage: true,
        });
      } catch (error) {
        result.screenshotError = String(error);
      }
    }
    if (context && !result.restoreCrashTraceClosed) {
      try {
        await context.tracing.stop({
          path: path.join(evidenceDir, `${args.scenario}-trace.zip`),
        });
      } catch (error) {
        result.traceError = String(error);
      }
    }
    await fs.writeFile(
      path.join(evidenceDir, `${args.scenario}-result.json`),
      `${JSON.stringify(result, null, 2)}\n`,
      "utf8",
    );
  }
  // Keep stdout below the anonymous-pipe buffer: the Python fault controller
  // polls this process while it services kill requests and only drains stdout
  // after exit. Full evidence is already persisted in the result JSON above.
  fsSync.writeSync(1, `${JSON.stringify({
    scenario: result.scenario,
    status: result.status,
  })}\n`);
  // connectOverCDP is attached to a WebView2 owned by the WPF process.
  // Browser.close() sends a browser-close command to that owned renderer and
  // can hang indefinitely after a sidecar recovery. Evidence is already
  // flushed above; the Python orchestrator owns exact process-tree cleanup.
  process.exit(result.status === "passed" ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
