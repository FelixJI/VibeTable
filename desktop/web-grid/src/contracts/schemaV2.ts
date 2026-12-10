import type * as Wire from "./generated/schemaV2";

export const SCHEMA_V2_CONTRACT = "vibetable.schema.v2" as const;

export const SCHEMA_V2_LOGICAL_TYPES = [
  "text",
  "editor",
  "number",
  "bool",
  "date",
  "dateTime",
  "time",
  "autoDate",
  "autoNumber",
  "email",
  "url",
  "select",
  "multiSelect",
  "relation",
  "file",
  "geoPoint",
  "json",
  "formula",
  "lookup",
] as const;

export type LogicalTypeV2 = Wire.LogicalType;
export type JsonValueV2 = Wire.JsonValue;
export type FieldIdentityV2 = Wire.FieldIdentity;
export type LifecycleV2 = Wire.Lifecycle;
export type DefaultSpecV2 = Wire.DefaultSpec;
export type PresenceSpecV2 = Wire.PresenceSpec;
export type ValueSpecV2 = Wire.ValueSpec;
export type ConstraintSpecV2 = Wire.ConstraintSpec;
export type StorageSpecV2 = Wire.StorageSpec;
export type DisplaySpecV2 = Wire.DisplaySpec;
export type SelectOptionV2 = Wire.SelectOption;

export const LOOKUP_AGGREGATIONS = [
  "values",
  "distinct",
  "countRecords",
  "countNonEmpty",
  "countDistinct",
  "sum",
  "average",
  "min",
  "max",
] as const;
export type LookupAggregationV2 = (typeof LOOKUP_AGGREGATIONS)[number];

export type LookupSpecV2 = Wire.LookupSpec;

export type FieldDefinitionV2 = Wire.FieldDefinition;
export type RecommendedValuesV2 = Wire.RecommendedValues;
export type FieldDraftV2 = Wire.FieldDraft;
export type CapabilityV2 = Wire.Capability;
export type SchemaSnapshotV2 = Wire.SchemaSnapshot;
export type FormulaValidateRequestV2 = Wire.FormulaValidateRequest;
export type FormulaPreviewRequestV2 = Wire.FormulaPreviewRequest;

export type FieldChangeActionV2 = Wire.FieldChangeIntent["action"];
export type ActorV2 = Wire.Actor;
export type FieldChangeIntentV2 = Wire.FieldChangeIntent;
export type RelatedFieldChangeV2 = Wire.RelatedFieldChange;
export type FieldDiagnosticV2 = Wire.Diagnostic;
export type FieldChangePlanV2 = Wire.FieldChangePlan;
export type FieldApplyReceiptV2 = Wire.ApplyReceipt;
export type FieldMigrationStatusV2 = Wire.MigrationStatus;
export type FieldSettingsDescribeResultV2 = Wire.FieldSettingsDescribeResult;
export type FieldRecycleBinResultV2 = Wire.FieldRecycleBinResult;
export type FieldApplyRequestV2 = Wire.ApplyRequest;

const FIELD_KEYS = [
  "contract",
  "identity",
  "displayName",
  "help",
  "logicalType",
  "lifecycle",
  "value",
  "constraints",
  "storage",
  "display",
  "select",
  "relation",
  "file",
  "json",
  "autoDate",
  "autoNumber",
  "formula",
  "lookup",
] as const;

export function parseFieldDefinitionV2(value: unknown): FieldDefinitionV2 {
  return parseFieldDefinition(value, false);
}

function parseFieldDefinition(
  value: unknown,
  allowUnallocatedSelectOptionIds: boolean,
): FieldDefinitionV2 {
  const field = {
    ...exactObject(value, "$", FIELD_KEYS, FIELD_KEYS.slice(0, 10)),
  };
  for (const key of [
    "select", "relation", "file", "json", "autoDate", "autoNumber", "formula", "lookup",
  ]) {
    if (field[key] === null) delete field[key];
  }
  if (field.contract !== SCHEMA_V2_CONTRACT) fail("$.contract", "unsupported contract");
  if (!SCHEMA_V2_LOGICAL_TYPES.includes(field.logicalType as LogicalTypeV2)) {
    fail("$.logicalType", "unsupported logical type");
  }
  const identity = exactObject(
    field.identity,
    "$.identity",
    ["fieldId", "physicalName", "providerFieldId"],
  );
  const lifecycle = exactObject(
    field.lifecycle,
    "$.lifecycle",
    ["state", "retiredAt"],
  );
  const valueSpec = exactObject(field.value, "$.value", ["required", "default", "presence"]);
  const defaultSpec = exactObject(valueSpec.default, "$.value.default", [
    "enabled", "value", "source", "defaultsVersion",
  ]);
  exactObject(valueSpec.presence, "$.value.presence", [
    "mode", "providerFieldId", "physicalName",
  ], ["mode"]);
  const constraints = exactObject(field.constraints, "$.constraints", [
    "unique", "range", "length", "pattern", "domains", "selection",
  ]);
  const unique = exactObject(
    constraints.unique,
    "$.constraints.unique",
    ["enabled", "blankPolicy"],
  );
  const range = exactObject(constraints.range, "$.constraints.range", ["min", "max"]);
  const length = exactObject(constraints.length, "$.constraints.length", ["min", "max"]);
  const pattern = exactObject(
    constraints.pattern,
    "$.constraints.pattern",
    ["enabled", "value"],
  );
  const domains = exactObject(
    constraints.domains,
    "$.constraints.domains",
    ["only", "except"],
  );
  const selection = exactObject(
    constraints.selection,
    "$.constraints.selection",
    ["min", "max"],
  );
  const storage = exactObject(field.storage, "$.storage", ["kind", "options"]);
  const storageOptions = exactObject(storage.options, "$.storage.options", [
    "onlyInt", "maxSize", "convertURLs", "presentable",
  ]);
  const display = exactObject(field.display, "$.display", [
    "kind", "preset", "displayScale", "scaleMode", "trimTrailingZeros",
    "useGrouping", "currency", "percentStorage", "unit", "precision",
    "timezone", "mode", "indent", "trueLabel", "falseLabel",
    "progressStart", "progressTarget", "ratingMax",
  ], [
    "kind", "preset", "displayScale", "scaleMode", "trimTrailingZeros",
    "useGrouping", "currency", "percentStorage", "unit", "precision",
    "timezone", "mode", "trueLabel", "falseLabel",
  ]);
  expectString(field.displayName, "$.displayName");
  expectString(field.help, "$.help", true);
  expectString(identity.fieldId, "$.identity.fieldId");
  expectString(identity.physicalName, "$.identity.physicalName");
  expectString(identity.providerFieldId, "$.identity.providerFieldId");
  expectEnum(lifecycle.state, "$.lifecycle.state", ["active", "retired"]);
  if (lifecycle.retiredAt !== null) {
    expectString(lifecycle.retiredAt, "$.lifecycle.retiredAt");
  }
  expectBoolean(valueSpec.required, "$.value.required");
  expectBoolean(defaultSpec.enabled, "$.value.default.enabled");
  expectEnum(defaultSpec.source, "$.value.default.source", ["recommended", "user"]);
  expectSafeInteger(defaultSpec.defaultsVersion, "$.value.default.defaultsVersion");
  const presence = valueSpec.presence as Readonly<Record<string, unknown>>;
  expectEnum(presence.mode, "$.value.presence.mode", [
    "companion", "native", "computed",
  ]);
  expectBoolean(unique.enabled, "$.constraints.unique.enabled");
  expectEnum(unique.blankPolicy, "$.constraints.unique.blankPolicy", [
    "ignoreMissing",
  ]);
  expectNullableRangeValue(range.min, "$.constraints.range.min");
  expectNullableRangeValue(range.max, "$.constraints.range.max");
  expectNullableSafeInteger(length.min, "$.constraints.length.min");
  expectNullableSafeInteger(length.max, "$.constraints.length.max");
  expectBoolean(pattern.enabled, "$.constraints.pattern.enabled");
  expectString(pattern.value, "$.constraints.pattern.value", true);
  expectStringArray(domains.only, "$.constraints.domains.only");
  expectStringArray(domains.except, "$.constraints.domains.except");
  expectSafeInteger(selection.min, "$.constraints.selection.min");
  expectNullableSafeInteger(selection.max, "$.constraints.selection.max");
  expectBoolean(storageOptions.onlyInt, "$.storage.options.onlyInt");
  expectBoolean(storageOptions.convertURLs, "$.storage.options.convertURLs");
  expectBoolean(storageOptions.presentable, "$.storage.options.presentable");
  expectSafeInteger(storageOptions.maxSize, "$.storage.options.maxSize");
  expectEnum(storage.kind, "$.storage.kind", [
    "pocketbase-text", "pocketbase-editor", "pocketbase-number",
    "pocketbase-bool", "pocketbase-date", "pocketbase-autodate",
    "pocketbase-email", "pocketbase-url", "pocketbase-select",
    "pocketbase-relation", "pocketbase-file", "pocketbase-geo-point",
    "pocketbase-json", "computed",
  ]);
  expectEnum(display.kind, "$.display.kind", [
    "text", "editor", "number", "bool", "date", "dateTime", "time",
    "email", "url", "select", "relation", "file", "geoPoint", "json",
    "readonly",
  ]);
  expectEnum(display.scaleMode, "$.display.scaleMode", ["max", "fixed"]);
  expectEnum(display.percentStorage, "$.display.percentStorage", [
    "ratio", "percent",
  ]);
  expectEnum(display.precision, "$.display.precision", [
    "exact", "day", "minute", "second", "millisecond",
  ]);
  expectSafeInteger(display.displayScale, "$.display.displayScale");
  for (const key of ["progressStart", "progressTarget"] as const) {
    if (display[key] !== undefined && (typeof display[key] !== "number" || !Number.isFinite(display[key]))) {
      fail(`$.display.${key}`, "expected finite number");
    }
  }
  if (display.ratingMax !== undefined) {
    expectSafeInteger(display.ratingMax, "$.display.ratingMax");
    if ((display.ratingMax as number) < 1 || (display.ratingMax as number) > 10) {
      fail("$.display.ratingMax", "expected integer from 1 to 10");
    }
  }
  if (display.indent !== undefined) {
    expectSafeInteger(display.indent, "$.display.indent");
    if (![0, 2, 4].includes(display.indent as number)) {
      fail("$.display.indent", "expected one of 0, 2, 4");
    }
  }
  validateOptionalFieldSpecs(field, allowUnallocatedSelectOptionIds);
  validateLogicalTypeSpec(field, field.logicalType as LogicalTypeV2);
  return field as unknown as FieldDefinitionV2;
}

export function parseFieldSettingsDescribeResultV2(
  value: unknown,
): FieldSettingsDescribeResultV2 {
  const result = { ...exactObject(value, "$", [
    "contract", "tableId", "fieldId", "schemaRevision", "dataRevision",
    "definition", "capabilities", "recommendedDefaultsVersion",
  ]) };
  expectContract(result.contract, "$.contract");
  expectString(result.tableId, "$.tableId");
  expectString(result.fieldId, "$.fieldId", true);
  expectString(result.schemaRevision, "$.schemaRevision");
  expectSafeInteger(result.dataRevision, "$.dataRevision");
  expectSafeInteger(result.recommendedDefaultsVersion, "$.recommendedDefaultsVersion");
  if (result.definition !== null) {
    result.definition = parseFieldDefinitionV2(result.definition);
  }
  expectArray(result.capabilities, "$.capabilities").forEach(parseCapabilityV2);
  return result as unknown as FieldSettingsDescribeResultV2;
}

export function parseFieldChangePlanV2(value: unknown): FieldChangePlanV2 {
  const plan = { ...exactObject(value, "$", [
    "contract", "planId", "planHash", "expiresAt", "intent", "before", "after",
    "classes", "expectedSchemaRevision", "expectedDataRevision", "impact", "steps",
    "warnings", "errors", "confirmations", "createsMigration", "canApply",
    "relatedChanges",
  ], [
    "contract", "planId", "planHash", "expiresAt", "intent", "before", "after",
    "classes", "expectedSchemaRevision", "expectedDataRevision", "impact", "steps",
    "warnings", "errors", "confirmations", "createsMigration", "canApply",
  ]) };
  expectContract(plan.contract, "$.contract");
  ["planId", "planHash", "expiresAt", "expectedSchemaRevision"].forEach((key) =>
    expectString(plan[key], `$.${key}`));
  parseIntent(plan.intent, "$.intent");
  if (plan.before !== null) plan.before = parseFieldDefinitionV2(plan.before);
  if (plan.after !== null) plan.after = parseFieldDefinitionV2(plan.after);
  expectStringArray(plan.classes, "$.classes");
  (plan.classes as readonly unknown[]).forEach((item, index) =>
    expectEnum(item, `$.classes[${index}]`, [
      "display", "metadata", "constraint", "schema", "migration", "danger",
    ]));
  expectNullableSafeInteger(plan.expectedDataRevision, "$.expectedDataRevision");
  const impact = exactObject(plan.impact, "$.impact", [
    "records", "missing", "ambiguous", "failures", "dependencies",
  ]);
  ["records", "missing", "ambiguous"].forEach((key) =>
    expectSafeInteger(impact[key], `$.impact.${key}`));
  expectArray(impact.failures, "$.impact.failures").forEach((item, index) => {
    const failure = exactObject(item, `$.impact.failures[${index}]`, ["recordId", "reason"]);
    expectString(failure.recordId, `$.impact.failures[${index}].recordId`);
    expectString(failure.reason, `$.impact.failures[${index}].reason`);
  });
  expectArray(impact.dependencies, "$.impact.dependencies").forEach((item, index) => {
    const dependency = exactObject(item, `$.impact.dependencies[${index}]`, [
      "kind", "id", "name",
    ]);
    ["kind", "id", "name"].forEach((key) =>
      expectString(dependency[key], `$.impact.dependencies[${index}].${key}`));
  });
  expectArray(plan.steps, "$.steps").forEach((item, index) => {
    const step = exactObject(item, `$.steps[${index}]`, ["kind", "details"]);
    expectString(step.kind, `$.steps[${index}].kind`);
    exactObject(step.details, `$.steps[${index}].details`, Object.keys(
      step.details as Readonly<Record<string, unknown>>,
    ), []);
  });
  expectArray(plan.warnings, "$.warnings").forEach((item, index) =>
    parseDiagnostic(item, `$.warnings[${index}]`));
  expectArray(plan.errors, "$.errors").forEach((item, index) =>
    parseDiagnostic(item, `$.errors[${index}]`));
  expectStringArray(plan.confirmations, "$.confirmations");
  expectBoolean(plan.createsMigration, "$.createsMigration");
  expectBoolean(plan.canApply, "$.canApply");
  if (plan.relatedChanges !== undefined) {
    expectArray(plan.relatedChanges, "$.relatedChanges").forEach((item, index) => {
      const path = `$.relatedChanges[${index}]`;
      const related = exactObject(item, path, [
        "tableId", "fieldId", "before", "after", "expectedSchemaRevision", "expectedDataRevision",
      ], [
        "tableId", "fieldId", "before", "after", "expectedSchemaRevision",
      ]);
      ["tableId", "fieldId", "expectedSchemaRevision"].forEach(key =>
        expectString(related[key], `${path}.${key}`));
      if (related.before !== null) parseFieldDefinitionV2(related.before);
      if (related.after !== null) parseFieldDefinitionV2(related.after);
      if (related.expectedDataRevision !== undefined) {
        expectSafeInteger(related.expectedDataRevision, `${path}.expectedDataRevision`);
      }
    });
  }
  return plan as unknown as FieldChangePlanV2;
}

export function parseFieldApplyReceiptV2(value: unknown): FieldApplyReceiptV2 {
  const receipt = { ...exactObject(value, "$", [
    "contract", "operationId", "planId", "action", "tableId", "fieldId",
    "schemaRevision", "definition", "migrationJobId", "related",
  ], [
    "contract", "operationId", "planId", "action", "tableId", "fieldId",
    "schemaRevision", "definition", "migrationJobId",
  ]) };
  expectContract(receipt.contract, "$.contract");
  ["operationId", "planId", "action", "tableId", "fieldId", "schemaRevision",
    "migrationJobId"].forEach((key) => expectString(receipt[key], `$.${key}`, key === "migrationJobId"));
  if (receipt.definition !== null) {
    receipt.definition = parseFieldDefinitionV2(receipt.definition);
  }
  if (receipt.related !== undefined) {
    expectArray(receipt.related, "$.related").forEach((item, index) => {
      const path = `$.related[${index}]`;
      const related = exactObject(item, path, [
        "tableId", "fieldId", "schemaRevision", "definition",
      ]);
      ["tableId", "fieldId", "schemaRevision"].forEach(key =>
        expectString(related[key], `${path}.${key}`));
      if (related.definition !== null) parseFieldDefinitionV2(related.definition);
    });
  }
  return receipt as unknown as FieldApplyReceiptV2;
}

export function parseFieldMigrationStatusV2(value: unknown): FieldMigrationStatusV2 {
  const status = exactObject(value, "$", [
    "contract", "jobId", "planId", "phase", "processed", "total", "canCancel",
    "error", "updatedAt",
  ]);
  expectContract(status.contract, "$.contract");
  ["jobId", "planId", "phase", "updatedAt"].forEach((key) =>
    expectString(status[key], `$.${key}`));
  expectEnum(status.phase, "$.phase", [
    "planned", "validating", "ready", "copying", "verifying", "switching",
    "completed", "cancelled", "failed", "cleaning", "rolled_back",
  ]);
  expectSafeInteger(status.processed, "$.processed");
  expectSafeInteger(status.total, "$.total");
  expectBoolean(status.canCancel, "$.canCancel");
  if (status.error !== null) parseDiagnostic(status.error, "$.error");
  return status as unknown as FieldMigrationStatusV2;
}

export function parseSchemaSnapshotV2(value: unknown): SchemaSnapshotV2 {
  const result = { ...exactObject(value, "$", [
    "contract", "tableId", "displayName", "kind", "schemaRevision", "dataRevision",
    "archivePolicy", "fields", "capabilities",
  ]) };
  expectContract(result.contract, "$.contract");
  expectString(result.tableId, "$.tableId");
  expectString(result.displayName, "$.displayName", true);
  expectString(result.schemaRevision, "$.schemaRevision");
  expectEnum(result.kind, "$.kind", ["base", "view"]);
  expectSafeInteger(result.dataRevision, "$.dataRevision");
  const archive = exactObject(result.archivePolicy, "$.archivePolicy", ["mode", "fieldId", "archivedValue"]);
  expectEnum(archive.mode, "$.archivePolicy.mode", ["none", "status", "deletedAt"]);
  if (archive.fieldId !== null) expectString(archive.fieldId, "$.archivePolicy.fieldId", true);
  result.fields = expectArray(result.fields, "$.fields").map(parseFieldDefinitionV2);
  expectArray(result.capabilities, "$.capabilities").forEach(parseCapabilityV2);
  return result as unknown as SchemaSnapshotV2;
}

export function parseFieldRecycleBinResultV2(value: unknown): FieldRecycleBinResultV2 {
  const result = {
    ...exactObject(value, "$", ["contract", "fields"]),
  };
  expectContract(result.contract, "$.contract");
  result.fields = expectArray(result.fields, "$.fields").map(parseFieldDefinitionV2);
  return result as unknown as FieldRecycleBinResultV2;
}

function validateOptionalFieldSpecs(
  field: Record<string, unknown>,
  allowUnallocatedSelectOptionIds = false,
): void {
  if (field.select !== undefined) {
    const select = exactObject(field.select, "$.select", ["options"]);
    if (!Array.isArray(select.options)) fail("$.select.options", "expected array");
    select.options.forEach((option, index) => {
      const path = `$.select.options[${index}]`;
      const item = exactObject(
        option,
        path,
        ["optionId", "label", "color", "order", "state"],
      );
      expectString(item.optionId, `${path}.optionId`, allowUnallocatedSelectOptionIds);
      expectString(item.label, `${path}.label`);
      expectString(item.color, `${path}.color`, true);
      expectSafeInteger(item.order, `${path}.order`);
      expectEnum(item.state, `${path}.state`, ["active", "retired"]);
    });
  }
  if (field.relation !== undefined) {
    const relation = exactObject(field.relation, "$.relation", [
      "targetTableId", "cardinality", "deletePolicy", "displayFieldId",
      "pairId", "reciprocalFieldId",
    ], ["targetTableId", "cardinality", "deletePolicy", "displayFieldId"]);
    ["targetTableId", "cardinality", "deletePolicy", "displayFieldId"].forEach(
      key => expectString(relation[key], `$.relation.${key}`, key === "displayFieldId"),
    );
    expectEnum(relation.cardinality, "$.relation.cardinality", ["one", "many"]);
    expectEnum(relation.deletePolicy, "$.relation.deletePolicy", [
      "setNull", "restrict", "cascade",
    ]);
    if (relation.pairId !== undefined) expectString(relation.pairId, "$.relation.pairId");
    if (relation.reciprocalFieldId !== undefined) {
      expectString(relation.reciprocalFieldId, "$.relation.reciprocalFieldId");
    }
  }
  if (field.file !== undefined) {
    const keys = ["maxFiles", "maxBytesPerFile", "allowedMimeTypes", "thumbs"];
    const rawFile = exactObject(field.file, "$.file", [...keys, "protected"], keys);
    const { protected: historical, ...file } = rawFile;
    if (historical !== undefined) expectBoolean(historical, "$.file.protected");
    field.file = file;
    expectSafeInteger(file.maxFiles, "$.file.maxFiles");
    expectSafeInteger(file.maxBytesPerFile, "$.file.maxBytesPerFile");
    expectStringArray(file.allowedMimeTypes, "$.file.allowedMimeTypes");
    expectStringArray(file.thumbs, "$.file.thumbs");
  }
  if (field.json !== undefined) {
    const json = exactObject(field.json, "$.json", [
      "rootType", "maxSize", "schema",
    ]);
    expectEnum(json.rootType, "$.json.rootType", [
      "any", "object", "array", "string", "number", "boolean", "null",
    ]);
    expectSafeInteger(json.maxSize, "$.json.maxSize");
    exactObject(
      json.schema,
      "$.json.schema",
      Object.keys(json.schema as Readonly<Record<string, unknown>>),
      [],
    );
  }
  if (field.autoNumber !== undefined) {
    const spec = exactObject(field.autoNumber, "$.autoNumber", ["prefix", "start", "width", "dateFormat", "order", "separators"], ["prefix", "start", "width"]);
    if (spec.dateFormat != null && spec.dateFormat !== "yyyyMMdd") fail("$.autoNumber.dateFormat", "unsupported date format");
    if (spec.order !== undefined && (!Array.isArray(spec.order) || spec.order.length !== 3
      || !["prefix", "date", "number"].every(token => (spec.order as unknown[]).includes(token)))) fail("$.autoNumber.order", "invalid segment order");
    if (spec.separators !== undefined && (!Array.isArray(spec.separators) || spec.separators.length > 2
      || spec.separators.some(part => typeof part !== "string" || Array.from(part).length > 8 || /[\0\r\n]/.test(part)))) fail("$.autoNumber.separators", "invalid separators");
    expectString(spec.prefix, "$.autoNumber.prefix", true);
    if (Array.from(spec.prefix as string).length > 64 || /[\0\r\n]/.test(spec.prefix as string)) fail("$.autoNumber.prefix", "invalid prefix");
    expectSafeInteger(spec.start, "$.autoNumber.start");
    expectSafeInteger(spec.width, "$.autoNumber.width");
    if ((spec.start as number) < 1 || (spec.width as number) < 1 || (spec.width as number) > 16) fail("$.autoNumber", "invalid numbering range");
  }
  if (field.autoDate !== undefined) {
    const autoDate = exactObject(field.autoDate, "$.autoDate", ["role"]);
    expectEnum(autoDate.role, "$.autoDate.role", ["createdAt", "updatedAt"]);
  }
  if (field.formula !== undefined) {
    const formula = exactObject(
      field.formula,
      "$.formula",
      ["language", "source", "resultType", "resultElementType"],
      ["language", "source", "resultType"],
    );
    expectEnum(formula.language, "$.formula.language", ["cel-v1", "cel-v2"]);
    if (formula.resultElementType !== undefined) {
      expectEnum(formula.resultElementType, "$.formula.resultElementType", ["number", "bool", "text", "dateTime"]);
      if (formula.language !== "cel-v2" || formula.resultType !== "json") {
        throw new Error("列表元素类型要求 cel-v2 和 json 结果类型");
      }
    } else if (formula.language === "cel-v2" && formula.resultType === "json") {
      throw new Error("cel-v2 列表结果缺少元素类型");
    }
    expectString(formula.source, "$.formula.source");
    expectEnum(
      formula.resultType,
      "$.formula.resultType",
      SCHEMA_V2_LOGICAL_TYPES,
    );
  }
  if (field.lookup !== undefined) {
    const lookup = exactObject(
      field.lookup,
      "$.lookup",
      ["path", "targetFieldId", "condition", "aggregation"],
      ["path", "targetFieldId"],
    );
    const path = expectArray(lookup.path, "$.lookup.path");
    if (lookup.aggregation !== undefined) {
      expectEnum(lookup.aggregation, "$.lookup.aggregation", LOOKUP_AGGREGATIONS);
    }
    if (lookup.condition !== undefined) {
      if (path.length !== 0) fail("$.lookup.path", "condition cannot also use a relation path");
      const condition = exactObject(lookup.condition, "$.lookup.condition", ["sourceTableId", "match", "rules", "distinct"]);
      expectString(condition.sourceTableId, "$.lookup.condition.sourceTableId");
      expectEnum(condition.match, "$.lookup.condition.match", ["all", "any"]);
      expectBoolean(condition.distinct, "$.lookup.condition.distinct");
      // canonical 是顶层 aggregation；legacy distinct=true 只在无显式聚合时读回。
      if (condition.distinct && lookup.aggregation !== undefined) {
        fail("$.lookup.aggregation", "explicit aggregation cannot combine with legacy condition.distinct=true");
      }
      const rules = expectArray(condition.rules, "$.lookup.condition.rules");
      if (!rules.length || rules.length > 50) fail("$.lookup.condition.rules", "expected 1–50 rules");
      rules.forEach((value, index) => {
        const at = `$.lookup.condition.rules[${index}]`;
        const rule = exactObject(value, at, ["sourceFieldId", "operator", "operand"], ["sourceFieldId", "operator"]);
        expectString(rule.sourceFieldId, at + ".sourceFieldId");
        expectEnum(rule.operator, at + ".operator", ["eq", "ne", "gt", "gte", "lt", "lte", "contains", "is_null", "is_not_null"]);
        if (rule.operator === "is_null" || rule.operator === "is_not_null") {
          if (rule.operand !== undefined) fail(at + ".operand", "empty comparison takes no operand");
        } else {
          const operand = exactObject(rule.operand, at + ".operand", ["kind", "fieldId", "value"], ["kind"]);
          expectEnum(operand.kind, at + ".operand.kind", ["field", "constant"]);
          if (operand.kind === "field") {
            expectString(operand.fieldId, at + ".operand.fieldId");
            if (operand.value !== undefined) fail(at + ".operand.value", "field cannot contain a constant");
          } else {
            if (operand.fieldId !== undefined) fail(at + ".operand.fieldId", "constant cannot contain a field");
            if (!(typeof operand.value === "string" || typeof operand.value === "boolean"
              || (typeof operand.value === "number" && Number.isFinite(operand.value)))) {
              fail(at + ".operand.value", "expected finite text, number, or boolean");
            }
          }
        }
      });
    } else if (path.length < 1 || path.length > 8) fail("$.lookup.path", "expected one to eight steps");
    path.forEach((item, index) => {
      const step = exactObject(item, `$.lookup.path[${index}]`, ["relationFieldId"]);
      expectString(step.relationFieldId, `$.lookup.path[${index}].relationFieldId`);
    });
    expectString(lookup.targetFieldId, "$.lookup.targetFieldId");
  }
}

function validateLogicalTypeSpec(
  field: Readonly<Record<string, unknown>>,
  logicalType: LogicalTypeV2,
): void {
  const requiredSpec: Partial<Record<LogicalTypeV2, string>> = {
    select: "select",
    multiSelect: "select",
    relation: "relation",
    file: "file",
    json: "json",
    autoDate: "autoDate",
    autoNumber: "autoNumber",
    formula: "formula",
    lookup: "lookup",
  };
  const expected = requiredSpec[logicalType];
  if (expected && field[expected] === undefined) {
    fail(`$.${expected}`, `required for logicalType ${logicalType}`);
  }
  for (const key of ["select", "relation", "file", "json", "autoDate", "autoNumber", "formula", "lookup"]) {
    if (field[key] !== undefined && key !== expected) {
      fail(`$.${key}`, `not allowed for logicalType ${logicalType}`);
    }
  }
}

function parseCapabilityV2(value: unknown, index: number): void {
  const path = `$.capabilities[${index}]`;
  const capability = exactObject(value, path, [
    "logicalType", "generalSettings", "advancedSettings", "dangerSettings",
    "recommended", "supportsRequired", "supportsDefault", "supportsUnique",
    "needsPresence", "displayPresets", "conversionTargets", "conversionRules",
    "compileStrategy", "userCreatable",
    "filterOperators", "groupable", "summaryOperations", "relationCardinalities",
    "relationDeletePolicies", "lookupMaxDepth", "formulaResultTypeInferred",
    "formulaRelationAggregates",
  ]);
  if (!SCHEMA_V2_LOGICAL_TYPES.includes(capability.logicalType as LogicalTypeV2)) {
    fail(`${path}.logicalType`, "unsupported logical type");
  }
  ["generalSettings", "advancedSettings", "dangerSettings", "displayPresets",
    "conversionTargets", "conversionRules", "filterOperators", "summaryOperations",
    "relationCardinalities", "relationDeletePolicies", "formulaRelationAggregates"].forEach((key) =>
    expectStringArray(capability[key], `${path}.${key}`));
  (capability.conversionTargets as readonly unknown[]).forEach((item, targetIndex) =>
    expectEnum(
      item,
      `${path}.conversionTargets[${targetIndex}]`,
      SCHEMA_V2_LOGICAL_TYPES,
    ));
  ["supportsRequired", "supportsDefault", "supportsUnique", "needsPresence",
    "userCreatable", "groupable", "formulaResultTypeInferred"].forEach((key) =>
    expectBoolean(capability[key], `${path}.${key}`));
  expectSafeInteger(capability.lookupMaxDepth, `${path}.lookupMaxDepth`);
  expectString(capability.compileStrategy, `${path}.compileStrategy`);
  const recommended = exactObject(capability.recommended, `${path}.recommended`, [
    "defaultsVersion", "value", "constraints", "storage", "display", "file", "json",
  ], ["defaultsVersion", "value", "constraints", "storage", "display"]);
  expectSafeInteger(recommended.defaultsVersion, `${path}.recommended.defaultsVersion`);
}

function parseIntent(value: unknown, path: string): void {
  const intent = exactObject(value, path, [
    "action", "tableId", "fieldId", "expectedSchemaRevision", "expectedDataRevision",
    "draft", "actor", "conversionRule", "confirmation", "backupReceipt", "relationPair", "relationPairPatch",
  ], [
    "action", "tableId", "fieldId", "expectedSchemaRevision", "expectedDataRevision",
    "draft", "actor", "conversionRule", "confirmation", "backupReceipt",
  ]);
  ["action", "tableId", "fieldId", "expectedSchemaRevision", "conversionRule",
    "confirmation", "backupReceipt"].forEach((key) =>
    expectString(intent[key], `${path}.${key}`, ["fieldId", "conversionRule", "confirmation", "backupReceipt"].includes(key)));
  expectEnum(intent.action, `${path}.action`, [
    "create", "update", "retire", "restore", "purge", "convert", "backfill",
  ]);
  expectNullableSafeInteger(intent.expectedDataRevision, `${path}.expectedDataRevision`);
  const actor = exactObject(intent.actor, `${path}.actor`, ["id", "kind"]);
  expectString(actor.id, `${path}.actor.id`);
  expectString(actor.kind, `${path}.actor.kind`);
  if (intent.relationPair !== undefined) {
    const pair = exactObject(intent.relationPair, `${path}.relationPair`, [
      "reciprocalDisplayName", "reciprocalCardinality", "sourceDisplayFieldId",
    ]);
    expectString(pair.reciprocalDisplayName, `${path}.relationPair.reciprocalDisplayName`);
    expectEnum(pair.reciprocalCardinality, `${path}.relationPair.reciprocalCardinality`, [
      "one", "many",
    ]);
    expectString(pair.sourceDisplayFieldId, `${path}.relationPair.sourceDisplayFieldId`);
  }
  if (intent.relationPairPatch !== undefined) {
    const patchPath = `${path}.relationPairPatch`;
    const patch = exactObject(intent.relationPairPatch, patchPath, [
      "sourceDisplayName", "reciprocalDisplayName", "sourceCardinality", "reciprocalCardinality",
      "sourceDisplayFieldId", "reciprocalDisplayFieldId", "deletePolicy",
    ], []);
    for (const key of Object.keys(patch)) {
      if (key === "sourceCardinality" || key === "reciprocalCardinality") {
        expectEnum(patch[key], `${patchPath}.${key}`, ["one", "many"]);
      } else if (key === "deletePolicy") {
        expectEnum(patch[key], `${patchPath}.${key}`, ["setNull", "restrict"]);
      } else {
        expectString(patch[key], `${patchPath}.${key}`);
      }
    }
  }
  if (intent.draft !== null) {
    const draft = exactObject(
      intent.draft,
      `${path}.draft`,
      [
        "displayName", "help", "logicalType", "value", "constraints",
        "storage", "display", "select", "relation", "file", "json",
        "autoDate",
  "autoNumber", "formula", "lookup",
      ],
      ["displayName", "help", "logicalType", "value", "constraints", "storage", "display"],
    );
    let definitionFormula = draft.formula;
    if (draft.formula !== undefined) {
      const formula = exactObject(
        draft.formula,
        `${path}.draft.formula`,
        ["language", "source"],
      );
      definitionFormula = { ...formula, resultType: "text" };
    }
    parseFieldDefinition({
      ...draft,
      formula: definitionFormula,
      contract: SCHEMA_V2_CONTRACT,
      identity: {
        fieldId: "fld_contract_validation",
        physicalName: "f_contract_validation",
        providerFieldId: "pb_contract_validation",
      },
      lifecycle: { state: "active", retiredAt: null },
    }, true);
  }
}

function parseDiagnostic(value: unknown, path: string): void {
  const diagnostic = exactObject(value, path, ["code", "path", "message", "details"]);
  ["code", "path", "message"].forEach((key) =>
    expectString(diagnostic[key], `${path}.${key}`, key === "path"));
  if (diagnostic.details === null || typeof diagnostic.details !== "object"
      || Array.isArray(diagnostic.details)) {
    fail(`${path}.details`, "expected object");
  }
}

function exactObject(
  value: unknown,
  path: string,
  allowed: readonly string[],
  required: readonly string[] = allowed,
): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(path, "expected object");
  }
  const object = value as Readonly<Record<string, unknown>>;
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) fail(`${path}.${key}`, "unknown property");
  }
  for (const key of required) {
    if (!(key in object)) fail(`${path}.${key}`, "missing property");
  }
  return object;
}

function expectContract(value: unknown, path: string): void {
  if (value !== SCHEMA_V2_CONTRACT) fail(path, "unsupported contract");
}

function expectString(value: unknown, path: string, allowEmpty = false): void {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    fail(path, "expected string");
  }
}

function expectEnum(
  value: unknown,
  path: string,
  allowed: readonly string[],
): void {
  if (typeof value !== "string" || !allowed.includes(value)) {
    fail(path, `expected one of ${allowed.join(", ")}`);
  }
}

function expectBoolean(value: unknown, path: string): void {
  if (typeof value !== "boolean") fail(path, "expected boolean");
}

function expectSafeInteger(value: unknown, path: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(path, "expected non-negative safe integer");
  }
}

function expectNullableSafeInteger(value: unknown, path: string): void {
  if (value !== null) expectSafeInteger(value, path);
}

function expectNullableRangeValue(value: unknown, path: string): void {
  if (value !== null && typeof value !== "number" && typeof value !== "string") {
    fail(path, "expected number, temporal string, or null");
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    fail(path, "expected finite number");
  }
}

function expectArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, "expected array");
  return value;
}

function expectStringArray(value: unknown, path: string): void {
  expectArray(value, path).forEach((item, index) =>
    expectString(item, `${path}[${index}]`, true));
}

function fail(path: string, message: string): never {
  throw new Error(`field.contract.invalid at ${path}: ${message}`);
}
