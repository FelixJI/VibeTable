import { describe, expect, it } from "vitest";
import type { QuerySnapshot, TableQuery } from "@/contracts";
import { recordFileSource } from "./recordFileSource";

describe("record file sources", () => {
  const base: QuerySnapshot = {
    databaseId: "db", snapshotId: "page", digest: "digest", schemaRevision: "v3",
    dataRevision: 20, table: "records", normalizedQuery: {},
  };
  it("matches nested group defaults and snapshots all matching records, never just a page", () => {
    const values = [0, 1];
    const query: TableQuery = {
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
    values.push(2);
    expect(captured?.scope.filters).toMatchObject([{ filters: [{ value: [0, 1] }, { value: false }] }]);
    expect(source({ ...base, normalizedQuery: applied })).toBeNull();
  });

  it("accepts a confirmed unfiltered table and rejects an old filtered snapshot", () => {
    expect(recordFileSource("db:1", "records", "Records", [], {}, base)?.scope)
      .toEqual({ tableId: "records", keyword: "", filters: [] });
    expect(recordFileSource("db:1", "records", "Records", [], {},
      { ...base, normalizedQuery: { keyword: "old" } })).toBeNull();
  });
});
