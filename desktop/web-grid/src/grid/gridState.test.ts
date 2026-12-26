import { describe, expect, it } from "vitest";
import {
  buildRestorePlan,
  defaultGridState,
  isRowIdColumn,
  isRowIdFieldName,
  isStateConflict,
  reconcileState,
} from "./gridState";
import type { ColumnSchema, GridState, FilterExpression } from "@/contracts";

function col(name: string): ColumnSchema {
  return { name, title: name, dataType: "text", editable: false, nullable: true };
}

describe("reconcileState", () => {
  it("preserves compound filter logic and values instead of treating groups as columns", () => {
    const filters: FilterExpression[] = [{ groupLogic: "OR", filters: [
      { field: "amount", operator: "gt", value: 0 },
      { field: "name", operator: "eq", value: "" },
    ] }];
    const restored = reconcileState({ filters }, [col("amount"), col("name")]);
    expect(restored.filters).toEqual(filters);
    expect(buildRestorePlan(restored).headerFilters).toEqual([]);
  });
  it("prunes saved columns no longer in the schema", () => {
    const saved: GridState = {
      columns: [
        { name: "amount", width: 120 },
        { name: "dropped", width: 50 },
      ],
    };
    const reconciled = reconcileState(saved, [col("amount"), col("name")]);
    expect(reconciled.columns.map((c) => c.name)).toEqual(["amount"]);
  });

  it("reports newly-added columns absent from saved state", () => {
    const saved: GridState = {
      columns: [{ name: "amount", width: 120 }],
    };
    const reconciled = reconcileState(saved, [col("amount"), col("name")]);
    expect(reconciled.newlyAdded).toEqual(["name"]);
  });

  it("drops sorts referencing pruned columns", () => {
    const saved: GridState = {
      columns: [],
      sorts: [
        { field: "amount", direction: "desc" },
        { field: "dropped", direction: "asc" },
      ],
    };
    const reconciled = reconcileState(saved, [col("amount")]);
    expect(reconciled.sorts).toEqual([{ field: "amount", direction: "desc" }]);
  });

  it("drops filters referencing pruned columns", () => {
    const saved: GridState = {
      columns: [],
      filters: [
        { field: "amount", operator: "gt", value: 10 },
        { field: "dropped", operator: "eq", value: "x" },
      ],
    };
    const reconciled = reconcileState(saved, [col("amount")]);
    expect(reconciled.filters).toHaveLength(1);
    expect(reconciled.filters[0]).toMatchObject({ field: "amount" });
  });

  it("restores grouped relation and JSON paths after reopening, pruning only deleted roots", () => {
    const place = { field: "place.name", operator: "eq", value: "north" } as const;
    const detail = { field: "detail.address.name", operator: "eq", value: "quay" } as const;
    const removed = { field: "removed.name", operator: "eq", value: "south" } as const;
    const saved: GridState = { filters: [
      { groupLogic: "OR", filters: [place, removed, detail] },
      { groupLogic: "AND", filters: [removed] },
    ] };

    const restored = reconcileState(saved, [
      { ...col("place"), kind: "relation" },
      { ...col("detail"), dataType: "json" },
    ]);
    expect(restored.filters).toEqual([{ groupLogic: "OR", filters: [place, detail] }]);
  });

  it("normalizes a whitespace keyword to null", () => {
    const saved: GridState = { columns: [], keyword: "   " };
    const reconciled = reconcileState(saved, []);
    expect(reconciled.keyword).toBeNull();
  });

  it("keeps a non-empty keyword", () => {
    const saved: GridState = { columns: [], keyword: "abc" };
    const reconciled = reconcileState(saved, []);
    expect(reconciled.keyword).toBe("abc");
  });

  it("defaults density and forcedRemote", () => {
    const saved: GridState = { columns: [] };
    const reconciled = reconcileState(saved, []);
    expect(reconciled.density).toBe("comfortable");
    expect(reconciled.forcedRemote).toBe(false);
  });

  it("preserves density and forcedRemote from saved state", () => {
    const saved: GridState = { columns: [], density: "compact", forcedRemote: true };
    const reconciled = reconcileState(saved, []);
    expect(reconciled.density).toBe("compact");
    expect(reconciled.forcedRemote).toBe(true);
  });
});

describe("buildRestorePlan", () => {
  it("restores explicit saved column order after pruning and appends unordered columns", () => {
    const reconciled = reconcileState(
      {
        columns: [
          { name: "amount", order: 2, width: 180 },
          { name: "removed", order: 0 },
          { name: "name", order: 1, frozen: true },
          { name: "status", order: null, visible: false },
        ],
      },
      [col("status"), col("amount"), col("name"), col("newColumn")],
    );
    const plan = buildRestorePlan(reconciled);
    expect(plan.columnLayout).toEqual([
      { field: "name", visible: true, frozen: true },
      { field: "amount", width: 180, visible: true, frozen: false },
      { field: "status", visible: false, frozen: false },
    ]);
    expect(reconciled.newlyAdded).toEqual(["newColumn"]);
    expect(reconciled.columns.map((column) => column.name)).toEqual(["status", "amount", "name"]);
  });

  it("builds column layout, sorters and header filters", () => {
    const reconciled = reconcileState(
      {
        columns: [{ name: "amount", width: 120, visible: true, frozen: false }],
        sorts: [{ field: "amount", direction: "desc" }],
        filters: [{ field: "status", operator: "eq", value: "open" }],
      },
      [col("amount"), col("status")],
    );
    const plan = buildRestorePlan(reconciled);
    expect(plan.columnLayout).toEqual([
      { field: "amount", width: 120, visible: true, frozen: false },
    ]);
    expect(plan.sorters).toEqual([{ field: "amount", dir: "desc" }]);
    expect(plan.headerFilters).toEqual([{ field: "status", value: "open" }]);
  });

  it("omits width when null/undefined", () => {
    const reconciled = reconcileState(
      { columns: [{ name: "amount" }] },
      [col("amount")],
    );
    const plan = buildRestorePlan(reconciled);
    expect(plan.columnLayout[0]).not.toHaveProperty("width");
  });
});

describe("row id column rule", () => {
  it("identifies the reserved id name regardless of the host projection shape", () => {
    // 真实宿主 ReadColumns 投影：kind=scalar；sidecar：kind=system；旧宿主无 kind。
    expect(isRowIdColumn({ name: "id", kind: "scalar" })).toBe(true);
    expect(isRowIdColumn({ name: "id", kind: "system" })).toBe(true);
    expect(isRowIdColumn({ name: "id" })).toBe(true);
    // 用户字段不是行 ID。
    expect(isRowIdColumn({ name: "f_title", kind: "scalar" })).toBe(false);
    expect(isRowIdColumn({ name: "f_title", kind: "system" })).toBe(false);
    expect(isRowIdFieldName("id")).toBe(true);
    expect(isRowIdFieldName("f_title")).toBe(false);
  });
});

describe("defaultGridState", () => {
  it("returns empty default state", () => {
    const s = defaultGridState();
    expect(s.columns).toEqual([]);
    expect(s.sorts).toEqual([]);
    expect(s.filters).toEqual([]);
    expect(s.density).toBe("comfortable");
    expect(s.forcedRemote).toBe(false);
  });
});

describe("isStateConflict", () => {
  it("returns true when conflict is true", () => {
    expect(isStateConflict({ conflict: true })).toBe(true);
  });

  it("returns false when conflict is false or absent", () => {
    expect(isStateConflict({ conflict: false })).toBe(false);
    expect(isStateConflict({})).toBe(false);
  });
});
