import { mount, flushPromises } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import RecordFilterLabel from "@/components/files/RecordFilterLabel.vue";
import type { ColumnSchema, FilterExpression, SchemaSnapshot } from "@/contracts";
import { parseGridStateJson } from "@/contracts/gridStateJson";
import type { RecordFileSource } from "./recordFileSource";
import { readFilterLabels, recordFilterLabel, relationFilters, type FilterLookup } from "./recordFilterLabel";

function column(name: string, title: string, patch: Partial<ColumnSchema> = {}): ColumnSchema {
  return { name, title, dataType: "text", editable: false, nullable: true, ...patch };
}
function source(filters: FilterExpression[], fields: ColumnSchema[], keyword = ""): RecordFileSource {
  return { title: "巡检", workspaceScope: "one:1", scope: { tableId: "items", keyword, filters }, fields };
}

describe("confirmed filters in the file browser", () => {
  const area = column("a", "区域");
  const status = column("s", "状态", {
    filterInput: "select", filterOptions: [{ value: "opt_7", label: "已收" }],
  });
  const done = column("d", "办结", { dataType: "boolean" });
  const first = { field: "a", operator: "is_null" as const };
  const second = { field: "s", operator: "eq" as const, value: "opt_7", logic: "OR" as const };
  const third = { field: "d", operator: "eq" as const, value: false };

  it("distinguishes the actual left fold from grouped logic, including child overrides", () => {
    const fields = [area, status, done];
    const left = source([first, second, third], fields, "复查");
    expect(recordFilterLabel(left, new Map())).toBe("搜索“复查” 且 ((区域 为空 或 状态 等于 “已收”) 且 办结 等于 否)");
    const nested = source([first, { groupLogic: "OR", filters: [second, third] }], fields);
    expect(recordFilterLabel(nested, new Map())).toBe("区域 为空 且 (状态 等于 “已收” 或 办结 等于 否)");
  });

  it("keeps JSON keys, literal quotation marks and lossless numeric tokens without relation calls", () => {
    const json = column("f_meta", "读数", { dataType: "json" });
    const current = source([
      { field: "f_meta.压力.值", operator: "between", value: parseGridStateJson("[1.0000000000000001,9007199254740993]") },
      { field: "a", operator: "ne", value: "  “东”  " },
    ], [area, json], "甲” 或 “乙");
    expect(relationFilters(current)).toHaveLength(0);
    expect(recordFilterLabel(current, new Map())).toBe(
      "搜索“甲\\” 或 \\“乙” 且 (读数 → 压力 → 值 介于 1.0000000000000001 至 9007199254740993 且 区域 不等于 “  \\“东\\”  ”)",
    );
  });

  const fields = ["start", "end"].map((name, i) => column(name, i === 0 ? "起点" : "终点", {
    fieldId: "f_" + name, relationId: "rel_" + name, kind: "relation",
  }));
  const paths = source([
    { field: "start.f_name", operator: "contains", value: "南" },
    { field: "end.f_name", operator: "eq", value: "东站" },
    { field: "start", operator: "in", value: ["key1", "key2"] },
    { field: "start", operator: "ne", value: "key1" },
  ], fields);
  function schema(collection: string): SchemaSnapshot {
    return {
      collection, primaryKey: "pk", schemaRevision: "s", permissionRevision: "p", capabilityHash: "c", lookupRevision: "l",
      columns: collection === "items" ? fields : [column("f_name", "站名")],
      normalizedRelations: collection === "items" ? fields.map(({ name }) => ({
        sourceCollection: collection, relationId: "rel_" + name, fieldRef: name, state: "valid", nullable: true,
        relatedCollection: "places", unique: false, kind: "m2o", selfRelation: false, managed: true,
        diagnostics: [], onDelete: "restrict",
      })) : [],
    };
  }
  function service() {
    const listeners = new Set<(table: string) => void>();
    const lookup = {
      onTargetChanged(listener: (table: string) => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      describeCollection: vi.fn(async (name: string) => schema(name)),
      searchTargets: vi.fn(async () => ({ total: 3, items: [
        { collection: "places", itemId: "key1", label: "南站" },
        { collection: "places", itemId: "key2", label: "北站" },
        { collection: "other", itemId: "key2", label: "串表" },
      ] })),
    } satisfies FilterLookup;
    return { ...lookup, listeners, notify: (table: string) => listeners.forEach(listener => listener(table)) };
  }

  it("resolves distinct paths into one table and batches only explicit target IDs", async () => {
    const lookup = service();
    const labels = await readFilterLabels(paths, relationFilters(paths), lookup, () => true);
    expect(recordFilterLabel(paths, labels)).toBe(
      "起点 → 站名 包含 “南” 且 终点 → 站名 等于 “东站” 且 起点 属于 “南站”, “北站” 且 起点 不等于 “南站”",
    );
    expect(lookup.describeCollection.mock.calls).toEqual([["items"], ["places"]]);
    expect(lookup.searchTargets.mock.calls).toEqual([[{ relationId: "rel_start", targetItemIds: ["key1", "key2"] }]]);
  });

  it("does not query target values after a source field was replaced under the same name", async () => {
    const lookup = service();
    lookup.describeCollection.mockResolvedValueOnce({ ...schema("items"), columns: [column("start", "临时")] });
    const labels = await readFilterLabels(paths, relationFilters(paths), lookup, () => true);
    expect(lookup.describeCollection).toHaveBeenCalledTimes(1);
    expect(lookup.searchTargets).not.toHaveBeenCalled();
    expect(recordFilterLabel(paths, labels)).not.toMatch(/key1|f_name|南|东站/);
  });

  it("refreshes only direct target labels and retires an earlier lookup when the target changes again", async () => {
    const lookup = service();
    const direct = source([{ field: "start", operator: "eq", value: "key1" }], fields);
    const wrapper = mount(RecordFilterLabel, { props: { source: direct, lookup, refreshing: false } });
    await flushPromises();
    expect(wrapper.text()).toBe("起点 等于 “南站”");
    lookup.notify("other");
    await flushPromises();
    expect(lookup.describeCollection).toHaveBeenCalledTimes(1);
    expect(lookup.searchTargets).toHaveBeenCalledTimes(1);

    type Result = Awaited<ReturnType<typeof lookup.searchTargets>>;
    const named = (label: string): Result => ({ total: 1, items: [{ collection: "places", itemId: "key1", label }] });
    let finish!: (result: Result) => void;
    lookup.searchTargets.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    lookup.notify("places");
    await flushPromises();
    expect(wrapper.text()).not.toContain("南站");
    lookup.searchTargets.mockResolvedValueOnce(named("北站"));
    lookup.notify("places");
    await flushPromises();
    expect(wrapper.text()).toBe("起点 等于 “北站”");
    finish(named("中转站"));
    await flushPromises();
    expect(wrapper.text()).toBe("起点 等于 “北站”");
    expect(lookup.searchTargets).toHaveBeenCalledTimes(3);
    expect(lookup.searchTargets).toHaveBeenLastCalledWith({ relationId: "rel_start", targetItemIds: ["key1"] });

    lookup.searchTargets.mockRejectedValueOnce(new Error("private"));
    lookup.notify("places");
    await flushPromises();
    expect(wrapper.text()).toContain("请回表核对");
    expect(wrapper.html()).not.toMatch(/北站|南站|中转站|key1|private/);
    wrapper.unmount();
    expect(lookup.listeners.size).toBe(0);
  });

  it("discards a delayed schema and starts no more requests in a replacement workspace", async () => {
    const lookup = service();
    let resolve!: (value: SchemaSnapshot) => void;
    lookup.describeCollection.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    const wrapper = mount(RecordFilterLabel, { props: { source: paths, lookup, refreshing: false } });
    await wrapper.setProps({ source: { ...source([third], [done]), workspaceScope: "two:2" } });
    resolve(schema("items"));
    await flushPromises();
    expect(wrapper.text()).toBe("办结 等于 否");
    expect(lookup.describeCollection).toHaveBeenCalledTimes(1);
    expect(lookup.searchTargets).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("shows a way back when value access is denied, without internal keys or service details", async () => {
    const lookup = service();
    lookup.searchTargets.mockRejectedValueOnce(new Error("private"));
    const wrapper = mount(RecordFilterLabel, { props: { source: paths, lookup, refreshing: false } });
    await flushPromises();
    expect(wrapper.text()).toContain("请回表核对");
    expect(wrapper.html()).not.toMatch(/key1|f_name|private|全部记录/);
    wrapper.unmount();
  });
});
