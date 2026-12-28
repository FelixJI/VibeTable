import { describe, expect, it } from "vitest";
import { parseGridStateJson } from "@/contracts/gridStateJson";
import type { QuerySnapshot, TableQuery } from "@/contracts";
import { recordFileSource, visibleTextFieldIds } from "./recordFileSource";

describe("record file sources", () => {
  const base: QuerySnapshot = {
    databaseId: "db", snapshotId: "page", digest: "digest", schemaRevision: "v3",
    dataRevision: 20, table: "records", normalizedQuery: {},
  };
  it("only suggests visible readable field IDs in display order", () => {
    const text = { title: "项目", dataType: "text" as const, editable: true, nullable: true, kind: "scalar" as const };
    const columns = [
      { ...text, name: "hidden", fieldId: "secret" },
      { ...text, name: "computed", fieldId: "auto", kind: "lookup" as const },
      { ...text, name: "description", fieldId: "third" },
      { ...text, name: "project", fieldId: "topic" },
      { ...text, name: "owner", fieldId: "person" },
    ];
    const source = recordFileSource("db:1", "records", "Records", columns, {}, base,
      ["computed", "owner", "project", "description"]);
    expect(source?.labelFields).toEqual(["person", "topic"]);
    expect(visibleTextFieldIds(columns, ["computed", "owner", "project", "description", "owner"]))
      .toEqual(["person", "topic", "third"]);
    expect(recordFileSource("db:1", "records", "Records", columns, {}, base, [])?.labelFields).toEqual([]);
  });

  it("matches nested group defaults and snapshots all matching records, never just a page", () => {
    const values = [0, 1];
    const sorts = [{ field: "amount", direction: "desc" as const }];
    const query: TableQuery = {
      sorts, groups: [{ field: "sent" }], summaries: [{ field: "amount", function: "max" }],
      keyword: " today ", filters: [{ groupLogic: "OR", filters: [
        { field: "amount", operator: "in", value: values },
        { field: "sent", operator: "eq", value: false },
      ] }],
    };
    const applied = {
      keyword: "today", offset: 500, limit: 500, filters: [
        { groupLogic: "OR", logic: "AND", filters: [
          { field: "amount", operator: "in", value: [0, 1], logic: "AND" },
          { field: "sent", operator: "eq", value: false, logic: "OR" },
        ] },
      ],
    };
    const source = (snapshot: QuerySnapshot | null) => recordFileSource("db:1", "records", "Records", [], query, snapshot);
    expect(source(null)).toBeNull();
    expect(source({ ...base, normalizedQuery: applied, table: "elsewhere" })).toBeNull();
    expect(source({ ...base, normalizedQuery: { ...applied, filters: [] } })).toBeNull();
    const captured = source({ ...base, normalizedQuery: applied });
    expect(captured?.scope).toEqual({ tableId: "records", keyword: "today", filters: query.filters });
    sorts.length = 0;
    expect(captured?.ordering).toEqual({
      sorts: [{ field: "amount", direction: "desc" }],
      groups: [{ field: "sent" }], summaries: [{ field: "amount", function: "max" }],
    });
    values.push(2);
    expect(captured?.scope.filters).toMatchObject([{ filters: [{ value: [0, 1] }, { value: false }] }]);
    expect(source({ ...base, normalizedQuery: applied })).toBeNull();
  });

  it("accepts a condition promoted to first after removing a preceding OR alternative", () => {
    const location = { field: "place", operator: "eq", value: "湖", logic: "OR" } as const;
    const other = { field: "tag", operator: "eq", value: "春", logic: "OR" } as const;
    const query = { filters: [location, other] };
    const source = (logic: string) => recordFileSource("db:1", "records", "相册", [], query, {
      ...base, normalizedQuery: { filters: [{ ...location, logic: "AND" }, { ...other, logic }] },
    });
    expect(source("AND")).toBeNull();
    expect(source("OR")?.scope.filters).toEqual(query.filters);
  });

  it.each(["is_null", "is_not_null"] as const)("matches the saved null placeholder for %s only", operator => {
    const condition = { field: "place", operator };
    const snapshot = { ...base, normalizedQuery: { filters: [condition] } };
    const fromPreset = (value: unknown) => recordFileSource("db:1", "records", "相册", [],
      { filters: [{ ...condition, value }] }, snapshot);
    expect(fromPreset("湖")).toBeNull();
    expect(fromPreset(null)?.scope.filters).toEqual([{ ...condition, value: null }]);
    const valued = { field: "place", operator: "eq" as const };
    expect(recordFileSource("db:1", "records", "相册", [], { filters: [{ ...valued, value: null }] },
      { ...base, normalizedQuery: { filters: [valued] } })).toBeNull();
  });

  it("keeps exact filter numbers distinct in the captured document scope", () => {
    const tokens = "[9007199254740993,1.0000000000000001]";
    const condition = { field: "ref", operator: "in" as const, value: parseGridStateJson(tokens) };
    const query = { filters: [condition] };
    const source = (value: unknown) => recordFileSource("db:1", "records", "相册", [], query,
      { ...base, normalizedQuery: { filters: [{ ...condition, value }] } });
    expect(source([9007199254740992, 1])).toBeNull();
    expect(JSON.stringify(source(condition.value)?.scope.filters)).toContain(tokens);
  });

  it("accepts a confirmed unfiltered table and rejects an old filtered snapshot", () => {
    expect(recordFileSource("db:1", "records", "Records", [], {}, base)?.scope)
      .toEqual({ tableId: "records", keyword: "", filters: [] });
    expect(recordFileSource("db:1", "records", "Records", [], {},
      { ...base, normalizedQuery: { keyword: "old" } })).toBeNull();
  });
});
