import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseFieldApplyReceiptV2,
  parseFieldChangePlanV2,
  parseFieldDefinitionV2,
  parseFieldMigrationStatusV2,
  parseFieldRecycleBinResultV2,
  parseFieldSettingsDescribeResultV2,
  SCHEMA_V2_LOGICAL_TYPES,
  type FieldDefinitionV2,
} from "./schemaV2";

function fixture(name = "field-definition.json"): unknown {
  return JSON.parse(readFileSync(
    resolve(import.meta.dirname, "../../../../contracts/schema-v2/fixtures", name),
    "utf8",
  )) as unknown;
}

type MutableJsonValue =
  | null
  | boolean
  | number
  | string
  | MutableJsonValue[]
  | MutableJsonObject;
type MutableJsonObject = { [key: string]: MutableJsonValue };

function mutableObject(value: unknown): MutableJsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("fixture value must be an object");
  }
  return value as MutableJsonObject;
}

describe("Schema v2 contracts", () => {
  it("parses optional display parameters through plan and describe result parsers", () => {
    for (const settings of [{ preset: "progress", progressStart: 1, progressTarget: 2 }, { preset: "rating", ratingMax: 7 }]) {
      const field = mutableObject(fixture());
      Object.assign(mutableObject(field.display), settings);
      const plan = mutableObject(fixture("field-change-plan.json")); plan.after = field;
      const described = mutableObject(fixture("field-settings-describe.json")); described.definition = field;
      expect(parseFieldChangePlanV2(plan).after?.display).toMatchObject(settings);
      expect(parseFieldSettingsDescribeResultV2(described).definition?.display).toMatchObject(settings);
      mutableObject(field.display).futureDisplayParameter = 1;
      expect(() => parseFieldChangePlanV2(plan)).toThrow("unknown property");
      expect(() => parseFieldSettingsDescribeResultV2(described)).toThrow("unknown property");
    }
  });
  it("rejects malformed optional display parameters", () => {
    for (const settings of [{ progressStart: "1" }, { progressTarget: Infinity }, { ratingMax: 1.5 }, { ratingMax: 11 }]) {
      const field = mutableObject(fixture()); Object.assign(mutableObject(field.display), settings);
      expect(() => parseFieldDefinitionV2(field)).toThrow("field.contract.invalid");
    }
  });
  it("accepts fixed readonly auto-number metadata and rejects invalid rules", () => {
    const field = mutableObject(fixture());
    field.logicalType = "autoNumber";
    field.autoNumber = { prefix: "HT-", start: 1, width: 6 };
    mutableObject(field.display).kind = "readonly";
    mutableObject(field.storage).kind = "pocketbase-text";
    mutableObject(field.value).presence = { mode: "native" };
    expect(parseFieldDefinitionV2(field).autoNumber).toEqual(field.autoNumber);
    field.autoNumber = { prefix: "HT", start: 10, width: 4, dateFormat: "yyyyMMdd",
      order: ["date", "prefix", "number"], separators: ["/", "-"] };
    expect(parseFieldDefinitionV2(field).autoNumber).toEqual(field.autoNumber);
    const invalidSpecs: MutableJsonObject[] = [
      { prefix: "bad", start: 1, width: 2, separators: ["a", "b", "c"] },
      { prefix: "bad\n", start: 1, width: 6 },
      { prefix: "", start: 0, width: 6 },
      { prefix: "", start: 1, width: 17 },
      { prefix: "", start: 1.5, width: 6 },
    ];
    for (const invalid of invalidSpecs) {
      field.autoNumber = invalid;
      expect(() => parseFieldDefinitionV2(field)).toThrow("field.contract.invalid");
    }
  });

  it("accepts pair patch plans and frozen reciprocal data revisions", () => {
    const plan = mutableObject(fixture("field-change-plan.json"));
    const intent = mutableObject(plan.intent);
    intent.action = "update";
    intent.draft = null;
    intent.relationPairPatch = { sourceCardinality: "one", reciprocalDisplayName: "订单" };
    plan.relatedChanges = [{
      tableId: "targets", fieldId: "fld_reverse", before: null, after: null,
      expectedSchemaRevision: "schema_1", expectedDataRevision: 7,
    }];
    expect(parseFieldChangePlanV2(plan).intent.relationPairPatch).toEqual(intent.relationPairPatch);
    const invalidPatches: MutableJsonObject[] = [
      { targetTableId: "other" }, { pairId: "other" },
      { sourceCardinality: "first" }, { deletePolicy: "cascade" },
    ];
    for (const patch of invalidPatches) {
      intent.relationPairPatch = patch;
      expect(() => parseFieldChangePlanV2(plan)).toThrow("field.contract.invalid");
    }
  });

  it("strictly parses the shared field fixture", () => {
    const field: FieldDefinitionV2 = parseFieldDefinitionV2(fixture());
    expect(field.contract).toBe("vibetable.schema.v2");
    expect(field.value.default).toEqual({
      enabled: false,
      value: null,
      source: "recommended",
      defaultsVersion: 1,
    });
  });

  it("rejects unknown nested properties", () => {
    const field = mutableObject(fixture());
    mutableObject(mutableObject(field.storage).options).ddl = "DROP TABLE users";
    expect(() => parseFieldDefinitionV2(field)).toThrow(
      "field.contract.invalid at $.storage.options.ddl: unknown property",
    );
  });

  it("does not expose provider-only field families", () => {
    expect(SCHEMA_V2_LOGICAL_TYPES).not.toEqual(
      expect.arrayContaining(["hash", "secret", "decimal", "password"]),
    );
  });

  it("strictly parses every v2 RPC result fixture", () => {
    expect(parseFieldChangePlanV2(fixture("field-change-plan.json")).canApply).toBe(true);
    expect(parseFieldApplyReceiptV2(fixture("apply-receipt.json")).schemaRevision)
      .toBe("schema_8");
    expect(parseFieldMigrationStatusV2(fixture("migration-status.json")).phase)
      .toBe("copying");
    expect(parseFieldSettingsDescribeResultV2(fixture("field-settings-describe.json"))
      .dataRevision).toBe(12);
    expect(parseFieldRecycleBinResultV2(fixture("field-recycle-bin.json")).fields)
      .toEqual([]);
  });

  it("rejects a type-specific settings block on the wrong logical type", () => {
    const field = mutableObject(fixture());
    field.relation = {
      targetTableId: "tbl_customers",
      cardinality: "one",
      deletePolicy: "setNull",
      displayFieldId: "fld_name",
    };
    expect(() => parseFieldDefinitionV2(field)).toThrow(
      "field.contract.invalid at $.relation: not allowed for logicalType number",
    );
  });

  it("deeply rejects an incomplete draft nested inside a plan", () => {
    const plan = mutableObject(fixture("field-change-plan.json"));
    mutableObject(plan.intent).draft = {};
    expect(() => parseFieldChangePlanV2(plan)).toThrow(
      "field.contract.invalid at $.intent.draft.displayName: missing property",
    );
  });

  it("accepts an unallocated select option identity only inside a plan draft", () => {
    const definition = mutableObject(structuredClone(fixture()));
    definition.logicalType = "select";
    definition.select = { options: [{
      optionId: "", label: "Todo", color: "#64748b", order: 0, state: "active",
    }] };

    const draft = structuredClone(definition);
    delete draft.contract;
    delete draft.identity;
    delete draft.lifecycle;
    const plan = mutableObject(structuredClone(fixture("field-change-plan.json")));
    mutableObject(plan.intent).draft = draft;

    expect(parseFieldChangePlanV2(plan).intent.draft?.select?.options[0]?.optionId).toBe("");
    expect(() => parseFieldDefinitionV2(definition)).toThrow(
      "field.contract.invalid at $.select.options[0].optionId: expected string",
    );
  });

  it("rejects every shared negative field fixture", () => {
    const cases = fixture("invalid/field-definition-cases.json") as Array<{
      name: string;
      path: string[];
      value?: MutableJsonValue;
      remove?: boolean;
    }>;
    for (const testCase of cases) {
      const field = mutableObject(fixture());
      let target = field;
      for (const segment of testCase.path.slice(0, -1)) {
        target = mutableObject(target[segment]);
      }
      const key = testCase.path.at(-1)!;
      if (testCase.remove) delete target[key];
      else {
        if (testCase.value === undefined) throw new TypeError("negative fixture value is missing");
        target[key] = testCase.value;
      }
      expect(
        () => parseFieldDefinitionV2(field),
        testCase.name,
      ).toThrow();
    }
  });

  it("accepts every product logical-type settings family as a closed v2 definition", () => {
    const cases: Array<[string, string, MutableJsonObject]> = [
      ["select", "select", { options: [{
        optionId: "opt_open", label: "Open", color: "", order: 0, state: "active",
      }] }],
      ["multiSelect", "select", { options: [{
        optionId: "opt_retired", label: "Retired", color: "gray", order: 1, state: "retired",
      }] }],
      ["relation", "relation", {
        targetTableId: "tbl_users", cardinality: "many", deletePolicy: "restrict",
        displayFieldId: "", pairId: "pair_1", reciprocalFieldId: "fld_back",
      }],
      ["file", "file", {
        maxFiles: 3, maxBytesPerFile: 1024, allowedMimeTypes: ["text/plain"],
        thumbs: ["100x100"], protected: true,
      }],
      ["json", "json", { rootType: "object", maxSize: 2048, schema: { type: "object" } }],
      ["autoDate", "autoDate", { role: "updatedAt" }],
      ["formula", "formula", { language: "cel-v1", source: "1 + 1", resultType: "number" }],
      ["lookup", "lookup", {
        path: [{ relationFieldId: "fld_customer" }, { relationFieldId: "fld_region" }],
        targetFieldId: "fld_name",
      }],
    ];

    for (const [logicalType, settingsKey, settings] of cases) {
      const field = mutableObject(structuredClone(fixture()));
      field.logicalType = logicalType;
      field[settingsKey] = settings;
      expect(parseFieldDefinitionV2(field).logicalType).toBe(logicalType);
    }
  });

  it("accepts optional lookup aggregation and rejects legacy distinct conflicts", () => {
    const field = mutableObject(fixture());
    field.logicalType = "lookup";
    field.lookup = {
      path: [{ relationFieldId: "fld_customer" }],
      targetFieldId: "fld_amount",
      aggregation: "sum",
    };
    expect(parseFieldDefinitionV2(field).lookup?.aggregation).toBe("sum");

    field.lookup = {
      path: [],
      targetFieldId: "fld_amount",
      aggregation: "countDistinct",
      condition: {
        sourceTableId: "tbl_orders", match: "any", distinct: false,
        rules: [{ sourceFieldId: "fld_amount", operator: "gte", operand: { kind: "constant", value: 1 } }],
      },
    };
    expect(parseFieldDefinitionV2(field).lookup?.aggregation).toBe("countDistinct");

    // legacy：condition.distinct=true 无显式聚合时仍可读回（等价 distinct）。
    field.lookup = {
      path: [],
      targetFieldId: "fld_amount",
      condition: {
        sourceTableId: "tbl_orders", match: "all", distinct: true,
        rules: [{ sourceFieldId: "fld_amount", operator: "is_not_null" }],
      },
    };
    expect(parseFieldDefinitionV2(field).lookup?.condition?.distinct).toBe(true);

    const invalid: MutableJsonObject[] = [
      { path: [{ relationFieldId: "fld_1" }], targetFieldId: "fld_1", aggregation: "median" },
      { path: [{ relationFieldId: "fld_1" }], targetFieldId: "fld_1", aggregate: "sum" },
      {
        path: [], targetFieldId: "fld_1", aggregation: "distinct",
        condition: {
          sourceTableId: "tbl_1", match: "all", distinct: true,
          rules: [{ sourceFieldId: "fld_1", operator: "is_null" }],
        },
      },
    ];
    for (const lookup of invalid) {
      field.lookup = lookup;
      expect(() => parseFieldDefinitionV2(field)).toThrow("field.contract.invalid");
    }
  });

  it("parses rich plans, receipts, migration diagnostics, and recycle-bin definitions", () => {
    const definition = mutableObject(fixture());
    const plan = mutableObject(structuredClone(fixture("field-change-plan.json")));
    plan.before = definition;
    plan.after = definition;
    plan.classes = ["display", "metadata", "constraint", "schema", "migration", "danger"];
    mutableObject(plan.intent).relationPair = {
      reciprocalDisplayName: "订单", reciprocalCardinality: "one",
      sourceDisplayFieldId: "fld_name",
    };
    mutableObject(plan.impact).failures = [{ recordId: "rec_1", reason: "invalid" }];
    mutableObject(plan.impact).dependencies = [{ kind: "view", id: "view_1", name: "Main" }];
    plan.steps = [{ kind: "copy", details: { batchSize: 100 } }];
    plan.warnings = [{ code: "warning", path: "", message: "review", details: { count: 1 } }];
    plan.errors = [{ code: "error", path: "$.value", message: "invalid", details: {} }];
    plan.relatedChanges = [{
      tableId: "tbl_users", fieldId: "fld_back", before: definition, after: definition,
      expectedSchemaRevision: "schema_7",
    }];
    expect(parseFieldChangePlanV2(plan).relatedChanges).toHaveLength(1);

    const receipt = mutableObject(structuredClone(fixture("apply-receipt.json")));
    receipt.definition = definition;
    receipt.related = [{
      tableId: "tbl_users", fieldId: "fld_back", schemaRevision: "schema_8",
      definition,
    }];
    expect(parseFieldApplyReceiptV2(receipt).related).toHaveLength(1);

    const status = mutableObject(structuredClone(fixture("migration-status.json")));
    status.phase = "failed";
    status.error = { code: "copy.failed", path: "", message: "offline", details: {} };
    expect(parseFieldMigrationStatusV2(status).error?.code).toBe("copy.failed");

    const describe = mutableObject(structuredClone(fixture("field-settings-describe.json")));
    describe.definition = null;
    expect(parseFieldSettingsDescribeResultV2(describe).definition).toBeNull();
    expect(parseFieldRecycleBinResultV2({
      contract: "vibetable.schema.v2", fields: [definition],
    }).fields).toHaveLength(1);
  });

  it("rejects malformed primitive, nullable, enum, and optional-spec boundaries", () => {
    const mutations: Array<(field: MutableJsonObject) => void> = [
      field => { field.contract = "v1"; },
      field => { field.logicalType = "password"; },
      field => { field.displayName = 7; },
      field => { mutableObject(field.lifecycle).retiredAt = 7; },
      field => { mutableObject(field.value).required = "yes"; },
      field => { mutableObject(mutableObject(field.value).default).defaultsVersion = -1; },
      field => { mutableObject(mutableObject(field.constraints).range).min = Number.POSITIVE_INFINITY; },
      field => { mutableObject(mutableObject(field.constraints).range).max = {}; },
      field => { mutableObject(mutableObject(field.constraints).length).min = 1.5; },
      field => { mutableObject(mutableObject(field.constraints).domains).only = [7]; },
      field => { mutableObject(field.display).indent = 3; },
      field => { field.select = { options: {} }; field.logicalType = "select"; },
      field => { field.lookup = { path: [], targetFieldId: "fld_1" }; field.logicalType = "lookup"; },
      field => { field.lookup = { path: Array.from({ length: 9 }, () => ({ relationFieldId: "fld_1" })), targetFieldId: "fld_1" }; field.logicalType = "lookup"; },
      field => { field.json = { rootType: "binary", maxSize: 1, schema: {} }; field.logicalType = "json"; },
    ];
    for (const mutate of mutations) {
      const field = mutableObject(structuredClone(fixture()));
      mutate(field);
      expect(() => parseFieldDefinitionV2(field)).toThrow("field.contract.invalid");
    }
    expect(() => parseFieldDefinitionV2(null)).toThrow("expected object");
    expect(() => parseFieldDefinitionV2([])).toThrow("expected object");
  });
});
