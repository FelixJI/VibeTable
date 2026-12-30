import assert from "node:assert/strict";
import test from "node:test";
import { createCommonDisplayLookups, saveCommonDisplayChange } from "./common_field_display_journey.mjs";

const statePayload = { state: "updating", value: 42 };
const rows = Array.from({ length: 6 }, (_, id) => ({ id, amount: 1234.56789 }));
const bothValues = rows.map(row => ({ ...row, state: [statePayload] }));
const queryPage = rows => ({ type: "query.page", payload: { rows } });

test("S45 waits for all six amount values before starting the second Lookup and then checks both columns", { timeout: 1_000 }, async () => {
  const events = [];
  let backfillAmount;
  const amountPending = new Promise(resolve => { backfillAmount = resolve; });
  let observeAmountPoll;
  const amountPolled = new Promise(resolve => { observeAmountPoll = resolve; });
  const authoritativeRows = [
    queryPage(rows.map(row => row.id === 5 ? { ...row, amount: null } : row)),
    amountPending,
    queryPage(bothValues.map(row => row.id === 5 ? { ...row, state: null } : row)),
    queryPage(bothValues.map(row => row.id === 5 ? { ...row, amount: null } : row)),
    queryPage(bothValues),
  ];
  const page = {
    async waitForTimeout() { events.push("poll"); },
  };
  const journey = createCommonDisplayLookups(page, {
    tableId: "table",
    statePayload,
    async createLookupField(name, source, aggregation) {
      events.push([name, source, aggregation]);
      return { identity: { physicalName: name === "合同金额" ? "amount" : "state" } };
    },
    async rawBridgeRequest(_page, type, payload, timeoutMs) {
      assert.equal(type, "query.page");
      assert.equal(payload.tableId, "table");
      assert.ok(timeoutMs > 0 && timeoutMs <= 20_000);
      events.push(type);
      const response = authoritativeRows.shift();
      if (response === amountPending) observeAmountPoll();
      return response;
    },
  });
  await amountPolled;
  assert.deepEqual(events, [["合同金额", "金额", "SUM 求和"], "query.page", "poll", "query.page"]);
  backfillAmount(queryPage(rows));
  const { lookupRows } = await journey;
  assert.deepEqual(lookupRows, bothValues);
  assert.deepEqual(events.slice(4), [
    ["状态负载", "负载", "原值"], "query.page", "poll", "query.page", "poll", "query.page",
  ]);
});

test("S45 reports authority failures immediately and never starts the second Lookup", async () => {
  for (const response of [
    { type: "query.page", payload: { error: { code: "query.invalid" } } },
    { type: "operation.failed", payload: { code: "query.invalid" } },
  ]) {
    const events = [];
    await assert.rejects(createCommonDisplayLookups({
      async waitForTimeout() { events.push("poll"); },
    }, {
      tableId: "table",
      statePayload,
      async createLookupField(name) {
        events.push(name);
        return { identity: { physicalName: "amount" } };
      },
      async rawBridgeRequest() {
        events.push("query.page");
        return response;
      },
    }), /query\.page failed.*query\.invalid/);
    assert.deepEqual(events, ["合同金额", "query.page"]);
  }
});

test("S45 reports plan and apply bridge failures before waiting for successful UI", async () => {
  for (const failedType of ["field.change.plan", "field.change.apply"]) {
    for (const response of [
      { type: failedType, payload: { error: { code: "field.change.data_conflict" } } },
      { type: "operation.failed", payload: { code: "field.change.data_conflict" } },
    ]) {
      const events = [];
      const page = {
        getByTestId(id) {
          return {
            async click() { events.push(id); },
            async waitFor() { events.push(id); },
            getByRole: () => ({ all: async () => [] }),
          };
        },
      };
      let capturing;
      await assert.rejects(saveCommonDisplayChange(page, {
        async beginBridgeMessageCapture(_page, [type, failureType]) {
          assert.equal(failureType, "operation.failed");
          capturing = type;
        },
        async waitForCapturedBridgeMessage() {
          return capturing === failedType ? response : { type: capturing, payload: { canApply: true } };
        },
        async settleFieldSettingsAfterApply() { events.push("settle"); },
      }), error => error.message.includes(`${failedType} failed`)
          && error.message.includes("field.change.data_conflict"));
      assert.deepEqual(events, failedType === "field.change.plan"
        ? ["field-plan-button"]
        : ["field-plan-button", "field-change-plan", "field-apply-button"]);
    }
  }
});
