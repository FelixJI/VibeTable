import { describe, expect, it } from "vitest";
import { lookupFormatter, normalizeTargets, relationFormatter } from "./relationLookupRenderer";
import type { LookupDefinition, NormalizedRelationDescriptor } from "@/contracts";
import type { DisplaySpec } from "@/contracts/generated/schemaV2";

const columnDisplay: DisplaySpec = {
  kind: "readonly", preset: "", displayScale: 2, scaleMode: "max",
  trimTrailingZeros: true, useGrouping: true, currency: "CNY",
  percentStorage: "ratio", unit: null, precision: "exact", timezone: "system",
  mode: "default", indent: 0, trueLabel: "是", falseLabel: "否",
};

const relation: NormalizedRelationDescriptor = {
  relationId: "orders.contract", fieldRef: "contract", sourceCollection: "orders", kind: "m2o",
  relatedCollection: "contracts",
  unique: false, nullable: true, onDelete: "nullify", preset: "standard", selfRelation: false,
  managed: true, state: "valid", displayTemplate: "{{title}}", diagnostics: [],
};
const lookup: LookupDefinition = {
  lookupId: "orders.price", collection: "orders", fieldKey: "price", displayName: "Price",
  path: [{ relationId: "orders.contract" }], source: { kind: "target_field", fieldRef: "price" },
  outputType: "decimal", outputScale: 2,
  revision: 1, state: "valid", diagnostics: [], dependencies: [],
};

describe("relation / Lookup grid renderers", () => {
  it("renders authority diagnostics in place of stale relation labels and restricted lookup values", () => {
    const diagnostic = { severity: "error" as const, code: "target.unavailable", message: "目标表已不可用" };
    const staleCell = { getValue: () => ({ state: "ok", value: "旧合同", provenance: [] }) };
    const broken = relationFormatter({ ...relation, state: "invalid", diagnostics: [diagnostic] })(staleCell);
    expect(broken.title).toBe(diagnostic.message);
    expect(broken.querySelector(".vt-relation-token")).toBeNull();
    const restricted = lookupFormatter({ ...lookup, state: "restricted", diagnostics: [diagnostic] }, true)(staleCell);
    expect(restricted.querySelector("[title]")?.getAttribute("title")).toBe(diagnostic.message);
    expect(restricted.textContent).not.toContain("旧合同");
    expect(relationFormatter(relation)({ getValue: () => null }).textContent).toBe("—");
  });

  it("formats scalar numeric lookup results through the shared column display (SUM-like)", () => {
    const node = lookupFormatter(lookup, true, null, undefined, undefined, columnDisplay)({
      getValue: () => ({ state: "ok", value: 1234.56789, provenance: [] }),
    });
    expect(node.querySelector(".vt-lookup-text")?.textContent).toBe("1,234.57");
  });

  it("formats numeric list elements per definition outputType and cardinality", () => {
    const list: LookupDefinition = {
      ...lookup,
      lookupId: "orders.prices",
      resultCardinality: "many",
    };
    const node = lookupFormatter(list, true, null, undefined, undefined, columnDisplay)({
      getValue: () => ({
        state: "ok",
        value: [1.5, 1234.56789, 0],
        provenance: [],
      }),
    });
    expect(node.querySelector(".vt-lookup-text")?.textContent)
      .toBe("1.5 · 1,234.57 · 0");
  });

  it("never formats non-numeric lookups even when observed values look numeric", () => {
    const jsonLookup: LookupDefinition = {
      ...lookup,
      lookupId: "orders.payload",
      outputType: "json",
    };
    const node = lookupFormatter(jsonLookup, true, null, undefined, undefined, columnDisplay)({
      getValue: () => ({ state: "ok", value: 1234, provenance: [] }),
    });
    expect(node.querySelector(".vt-lookup-text")?.textContent).toBe("1234");
  });

  it("keeps legacy scalar/list rendering when the definition omits cardinality", () => {
    const legacy: LookupDefinition = { ...lookup };
    const scalar = lookupFormatter(legacy, true, null, undefined, undefined, columnDisplay)({
      getValue: () => ({ state: "ok", value: [12.5, 1.25], provenance: [] }),
    });
    expect(scalar.querySelector(".vt-lookup-text")?.textContent).toBe("12.5 · 1.25");
  });

  it("renders display metadata while retaining raw relation IDs and falling back per target", () => {
    const value = ["v1", "v2", "v3", "v4"];
    const cell = {
      getValue: () => value,
      getRow: () => ({ getData: () => ({
        contract: value,
        __vibetableRelationLabels: { contract: { v1: "Launch", v2: "" } },
      }) }),
    };
    const node = relationFormatter(relation)(cell);
    expect(node.textContent).toBe("Launchv2v3+1");
    expect(value).toEqual(["v1", "v2", "v3", "v4"]);
    expect(node.querySelector(".vt-relation-token")?.getAttribute("title"))
      .toBe("contracts · v1");
  });
  it("renders direct relation values with their authoritative label", () => {
    const node = relationFormatter(relation)({ getValue: () => ({
      collection: "contracts", itemId: "v1", label: "Launch",
    }) });
    expect(node.textContent).toContain("Launch");
  });

  it("formats typed numeric labels with the owning source field's own display spec", () => {
    const percentCurrency: NormalizedRelationDescriptor = {
      ...relation,
      displayFieldInfo: {
        fieldId: "fld_rate", dataType: "decimal",
        display: {
          kind: "number", preset: "percent", displayScale: 1, scaleMode: "fixed",
          trimTrailingZeros: false, useGrouping: true, currency: "",
          percentStorage: "ratio", unit: null, precision: "exact",
          timezone: "local", mode: "default", indent: 0, trueLabel: "是", falseLabel: "否",
        },
      },
      fallbackDisplayFieldInfo: {
        fieldId: "fld_amount", dataType: "decimal",
        display: {
          kind: "number", preset: "currency", displayScale: 2, scaleMode: "fixed",
          trimTrailingZeros: false, useGrouping: true, currency: "CNY",
          percentStorage: "ratio", unit: null, precision: "exact",
          timezone: "local", mode: "default", indent: 0, trueLabel: "是", falseLabel: "否",
        },
      },
    };
    const cell = {
      getValue: () => ["p1", "p2"],
      getRow: () => ({ getData: () => ({
        contract: ["p1", "p2"],
        __vibetableRelationLabels: {
          contract: {
            p1: { value: 0.125, source: "display" },
            // 配置的百分比显示字段为空：回退主字段，并按主字段货币格式渲染。
            p2: { value: 1982, source: "primary" },
          },
        },
      }) }),
    };
    const node = relationFormatter(percentCurrency)(cell);
    expect(node.textContent).toBe("12.5%¥1,982.00");
  });

  it.each([
    ["restricted", "受限"],
    ["invalid", "无效"],
    ["too_expensive", "超出预算"],
  ] as const)("renders %s explicitly", (state, label) => {
    const node = lookupFormatter(lookup, true)({
      getValue: () => ({ state, value: null, provenance: [], diagnostic: { code: state, message: "detail" } }),
    });
    expect(node.textContent).toContain(label);
    expect(node.querySelector(".vt-lookup-state")?.getAttribute("title")).toBe("detail");
  });

  it("renders a missing related source as a per-cell #REF diagnostic", () => {
    const node = lookupFormatter(lookup, true)({
      getValue: () => ({
        state: "invalid",
        value: null,
        provenance: [],
        diagnostic: {
          code: "lookup.value.source_missing",
          message: "关联的来源记录已不存在",
        },
      }),
    });

    expect(node.textContent).toContain("#REF!");
    expect(node.querySelector(".vt-lookup-state")?.getAttribute("title"))
      .toBe("关联的来源记录已不存在");
  });

  it("shows extension absence instead of computing a page-local fallback", () => {
    const node = lookupFormatter(lookup, false, "Lookup 扩展未安装")({ getValue: () => 99 });
    expect(node.textContent).toContain("不可用");
    expect(node.textContent).not.toContain("99");
  });

  it("offers a source-navigation action for authoritative provenance", () => {
    const navigated: Array<{ collection: string; itemId: string }> = [];
    const node = lookupFormatter(lookup, true, null, (source) => {
      navigated.push({ collection: source.collection, itemId: source.itemId });
    })({
      getValue: () => ({
        state: "ok",
        value: "99.00",
        provenance: [
          { collection: "contracts", collectionLabel: "合同", itemId: "c1", recordLabel: "CT-001", fieldId: "fld_amount", fieldLabel: "金额", value: "99.00" },
          { collection: "contracts", collectionLabel: "合同", itemId: "c2", recordLabel: "CT-002", fieldId: "fld_amount", fieldLabel: "金额", value: "101.00" },
        ],
      }),
    });
    const buttons = node.querySelectorAll<HTMLButtonElement>(".vt-lookup-source");
    expect(buttons).toHaveLength(2);
    expect(node.textContent).toContain("合同 · CT-001");
    expect(node.textContent).not.toContain("contracts");
    expect(node.textContent).not.toContain("c1");
    buttons[1]?.click();
    expect(navigated).toEqual([{ collection: "contracts", itemId: "c2" }]);
  });

  it("opens the paged source browser from the remainder action", () => {
    const requested: unknown[] = [];
    const provenance = [
      { collection: "contracts", collectionLabel: "合同", itemId: "c1", recordLabel: "CT-001", fieldId: "fld_amount", fieldLabel: "金额", value: 99 },
    ];
    const node = lookupFormatter(lookup, true, null, undefined, (intent) => {
      requested.push(intent);
    })({
      getValue: () => ({
        state: "ok", value: [99], provenance, provenanceTotal: 10_001,
        provenanceTotalKnown: true,
        provenanceOffset: 0, provenanceLimit: 100, provenanceHasMore: true,
      }),
      getRow: () => ({ getData: () => ({ rowKey: "order-1" }) }),
    });
    const more = node.querySelector<HTMLButtonElement>(".vt-lookup-source-more");
    expect(more?.textContent).toBe("+9998");
    more?.click();
    expect(requested).toEqual([expect.objectContaining({
      sourceRecordId: "order-1", fieldRef: "price",
    })]);
  });

  it("marks an early-stopped multi-hop source count as a lower bound", () => {
    const node = lookupFormatter(lookup, true)({
      getValue: () => ({
        state: "ok",
        value: [99, 101, 103],
        provenance: [
          { collection: "contracts", collectionLabel: "合同", itemId: "c1", recordLabel: "CT-001", fieldId: "fld_amount", fieldLabel: "金额", value: 99 },
          { collection: "contracts", collectionLabel: "合同", itemId: "c2", recordLabel: "CT-002", fieldId: "fld_amount", fieldLabel: "金额", value: 101 },
          { collection: "contracts", collectionLabel: "合同", itemId: "c3", recordLabel: "CT-003", fieldId: "fld_amount", fieldLabel: "金额", value: 103 },
        ],
        provenanceTotal: 4,
        provenanceTotalKnown: false,
        provenanceOffset: 0,
        provenanceLimit: 3,
        provenanceHasMore: true,
      }),
    });
    expect(node.title).toContain("4+");
    expect(node.querySelector(".vt-lookup-source-more")?.textContent).toBe("…");
  });

  it("normalizes a direct relation value without compatibility metadata", () => {
    expect(normalizeTargets({ collection: "tags", itemId: "t1", label: "Tag 1" }))
      .toEqual([{ collection: "tags", itemId: "t1", label: "Tag 1" }]);
  });
});
