import { effectScope, nextTick, ref } from "vue";
import { createPinia, setActivePinia } from "pinia";
import { describe, expect, it, vi } from "vitest";

import type { LookupDefinition, LookupQueryResult, TablePage } from "@/contracts";
import { lookupFormatter } from "@/grid/relationLookupRenderer";
import { useTableStore } from "@/stores/tableStore";
import { useRelationLookupStore } from "@/stores/relationLookupStore";
import {
  createAuthoritativeLookupController,
  type AuthoritativeLookupDependencies,
} from "./authoritativeLookupController";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const lookup: LookupDefinition = {
  lookupId: "orders.price",
  collection: "orders",
  fieldKey: "price",
  displayName: "Price",
  path: [{ relationId: "orders.customer" }],
  source: { kind: "target_field", fieldRef: "customers.price" },
  outputType: "decimal",
  outputScale: 2,
  revision: 1,
  state: "valid",
  diagnostics: [],
  dependencies: [],
};

function result(generation: number, dataRevision = 1): LookupQueryResult {
  return {
    contract: "vibetable.lookup-query.v1",
    collection: "orders",
    requestGeneration: generation,
    schemaRevision: "schema-1",
    permissionRevision: "permission-1",
    lookupRevision: "lookup-1",
    columns: [],
    rows: [{ rowKey: `row-${generation}` }],
    groups: [],
    offset: 0,
    limit: 500,
    filteredRows: 1,
    totalRows: 1,
    snapshot: {
      snapshotId: `snapshot-${generation}`,
      digest: `digest-${generation}`,
      databaseId: "database-1",
      table: "orders",
      dataRevision,
      schemaRevision: "schema-1",
      normalizedQuery: {},
    },
  };
}

describe("authoritativeLookupController", () => {
  it.each(["applied", "keyless", "transport"] as const)(
    "reports whether a real store accepted the Lookup refresh (%s)", async (outcome) => {
      const h = receiptHarness();
      try {
        const refresh = h.controller.refresh();
        const response = result(h.relations.generation);
        if (outcome === "transport") h.pending.reject(new Error("Lookup read failed"));
        else h.pending.resolve({
          ...response,
          rows: outcome === "keyless" ? [{ price: "bad" }] : [{ rowKey: "fresh", price: "12.50" }],
        });
        await expect(refresh).resolves.toBe(outcome === "applied");
        expect(h.table.allRows[0]?.rowKey).toBe(outcome === "applied" ? "fresh" : "original");
        expect(h.reportError).toHaveBeenCalledTimes(outcome === "transport" ? 1 : 0);
      } finally { h.scope.stop(); }
    },
  );

  it.each(["context", "dispose", "table-aba"] as const)(
    "does not accept or report a retired Lookup response (%s)", async (retirement) => {
      for (const fails of [false, true]) {
        const h = receiptHarness();
        try {
          const oldGeneration = h.relations.generation;
          const refresh = h.controller.refresh();
          if (retirement === "context") h.relations.beginContext("orders");
          else if (retirement === "dispose") h.scope.stop();
          else { h.collection.value = "customers"; h.collection.value = "orders"; }
          if (fails) h.pending.reject(new Error("Retired failure"));
          else h.pending.resolve(result(oldGeneration));
          await expect(refresh).resolves.toBe(false);
          expect(h.table.allRows[0]?.rowKey).toBe("original");
          expect(h.reportError).not.toHaveBeenCalled();
        } finally { h.scope.stop(); }
      }
    },
  );

  it("distinguishes an empty ready context from unavailable or unready Lookup state", async () => {
    const h = receiptHarness();
    try {
      h.relations.lookups = [];
      await expect(h.controller.refresh()).resolves.toBe(true);
      const currentSchema = h.relations.schema!;
      h.relations.schema = { ...currentSchema, collection: "customers" };
      await expect(h.controller.refresh()).resolves.toBe(false);
      h.relations.schema = currentSchema;
      h.relations.lookups = [lookup];
      h.relations.capabilities = { ...h.relations.capabilities!, lookupQueryV1: false };
      await expect(h.controller.refresh()).resolves.toBe(false);
      h.relations.beginContext("orders");
      await expect(h.controller.refresh()).resolves.toBe(false);
      expect(h.queryLookups).not.toHaveBeenCalled();
      h.scope.stop();
      await expect(h.controller.refresh()).resolves.toBe(false);
    } finally { h.scope.stop(); }
  });

  it.each([true, false])("使用完整 query 刷新 Lookup/Relation 并丢弃旧 generation（Lookup=%s）", async (hasLookup) => {
    const first = deferred<LookupQueryResult>();
    const second = deferred<LookupQueryResult>();
    const queryLookups = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const acceptResult = vi.fn(() => true);
    const page: TablePage = {
      table: "orders",
      columns: [],
      rows: [{ rowKey: "visible" }],
      offset: 0,
      limit: 500,
      totalRows: 0,
      mode: "remote",
    };
    const dependencies: AuthoritativeLookupDependencies = {
      currentTable: () => "orders",
      tablePage: () => page,
      loadedRows: () => page.rows,
      columns: () => [
        { name: "customer", title: "Customer", fieldId: "fld_customer", kind: "relation", dataType: "text", editable: true, nullable: true },
        { name: "price", title: "Price", fieldId: "fld_price", dataType: "decimal", editable: false, nullable: true },
      ],
      datasetReady: () => true, pageGeneration: () => 0,
      schemaRevision: () => "schema-1",
      dataRevision: () => 1,
      contextGeneration: () => 1,
      relationSchema: () => ({
        collection: "orders",
        primaryKey: "id",
        columns: [],
        normalizedRelations: [],
        schemaRevision: "schema-1",
        permissionRevision: "permission-1",
        capabilityHash: "capability-1",
        lookupRevision: "lookup-1",
      }),
      capabilities: () => ({
        contract: "vibetable.relation-capabilities.v1",
        relationReadV1: true,
        relationEditV1: true,
        lookupQueryV1: true,
      }),
      lookups: () => hasLookup ? [lookup] : [],
      resetContext: vi.fn(),
      loadContext: vi.fn(async () => undefined),
      queryLookups,
      acceptResult,
      clearEditRejection: vi.fn(),
      reportError: vi.fn(),
    };
    const scope = effectScope();
    const controller = scope.run(() => createAuthoritativeLookupController(dependencies))!;
    controller.recordQuery({
      filters: [{ field: "customer", operator: "eq", value: "c1" }],
      sorts: [{ field: "fld_price", direction: "desc" }],
      groups: [{ field: "fld_customer", direction: "asc" }],
      offset: 0,
      limit: 500,
    });

    const oldRefresh = controller.refresh();
    const currentRefresh = controller.refresh();
    first.resolve(result(1));
    await expect(oldRefresh).resolves.toBe(false);
    expect(acceptResult).not.toHaveBeenCalled();
    second.resolve(result(2));
    await expect(currentRefresh).resolves.toBe(true);

    expect(queryLookups).toHaveBeenLastCalledWith({
      collection: "orders",
      fieldRefs: hasLookup ? ["price"] : [],
      query: hasLookup ? {
        filters: [{ field: "customer", operator: "eq", value: "c1" }],
        sorts: [{ field: "price", direction: "desc" }],
        groups: [{ fieldRef: "customer", direction: "asc" }],
        offset: 0,
        limit: 500,
      } : { filters: [{ field: "id", operator: "in", value: ["visible"] }], sorts: [], groups: [], offset: 0, limit: 1 },
    });
    expect(acceptResult).toHaveBeenCalledWith(result(2), 1, !hasLookup);
    scope.stop();
  });

  it("记录新查询意图时立即使旧 refresh 失效，下一次 refresh 使用新查询", async () => {
    const stale = deferred<LookupQueryResult>();
    const current = deferred<LookupQueryResult>();
    const queryLookups = vi.fn()
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(current.promise);
    const acceptResult = vi.fn(() => true);
    const page: TablePage = {
      table: "orders",
      columns: [],
      rows: [],
      offset: 0,
      limit: 500,
      totalRows: 0,
      mode: "remote",
    };
    const dependencies: AuthoritativeLookupDependencies = {
      currentTable: () => "orders",
      tablePage: () => page,
      loadedRows: () => page.rows,
      columns: () => [{
        name: "customer",
        title: "Customer",
        fieldId: "fld_customer",
        dataType: "text",
        editable: true,
        nullable: true,
      }],
      datasetReady: () => true, pageGeneration: () => 0,
      schemaRevision: () => "schema-1",
      dataRevision: () => 1,
      contextGeneration: () => 1,
      relationSchema: () => ({
        collection: "orders",
        primaryKey: "id",
        columns: [],
        normalizedRelations: [],
        schemaRevision: "schema-1",
        permissionRevision: "permission-1",
        capabilityHash: "capability-1",
        lookupRevision: "lookup-1",
      }),
      capabilities: () => ({
        contract: "vibetable.relation-capabilities.v1",
        relationReadV1: true,
        relationEditV1: true,
        lookupQueryV1: true,
      }),
      lookups: () => [lookup],
      resetContext: vi.fn(),
      loadContext: vi.fn(async () => undefined),
      queryLookups,
      acceptResult,
      clearEditRejection: vi.fn(),
      reportError: vi.fn(),
    };
    const scope = effectScope();
    const controller = scope.run(() => createAuthoritativeLookupController(dependencies))!;

    const staleRefresh = controller.refresh();
    controller.recordQuery({
      keyword: "OrchidTin",
      filters: [{ field: "customer", operator: "eq", value: "new-customer" }],
      sorts: [],
      groups: [],
      offset: 0,
      limit: 500,
    });
    stale.resolve(result(1));
    await staleRefresh;

    expect(acceptResult).not.toHaveBeenCalled();

    const currentRefresh = controller.refresh();
    expect(queryLookups).toHaveBeenLastCalledWith(expect.objectContaining({
      query: expect.objectContaining({
        keyword: "OrchidTin",
        filters: [{ field: "customer", operator: "eq", value: "new-customer" }],
      }),
    }));
    current.resolve(result(2));
    await currentRefresh;
    expect(acceptResult).toHaveBeenCalledWith(result(2), 1, false);
    scope.stop();
  });

  it("请求期间本地 data revision 前进时拒绝旧 Lookup 结果", async () => {
    const pending = deferred<LookupQueryResult>();
    const acceptResult = vi.fn(() => true);
    let dataRevision = 1;
    const page: TablePage = {
      table: "orders",
      columns: [],
      rows: [],
      offset: 0,
      limit: 500,
      totalRows: 0,
      mode: "remote",
    };
    const dependencies: AuthoritativeLookupDependencies = {
      currentTable: () => "orders",
      tablePage: () => page,
      loadedRows: () => page.rows,
      columns: () => [{
        name: "price",
        title: "Price",
        fieldId: "fld_price",
        dataType: "decimal",
        editable: false,
        nullable: true,
      }],
      datasetReady: () => true, pageGeneration: () => 0,
      schemaRevision: () => "schema-1",
      dataRevision: () => dataRevision,
      contextGeneration: () => 1,
      relationSchema: () => ({
        collection: "orders",
        primaryKey: "id",
        columns: [],
        normalizedRelations: [],
        schemaRevision: "schema-1",
        permissionRevision: "permission-1",
        capabilityHash: "capability-1",
        lookupRevision: "lookup-1",
      }),
      capabilities: () => ({
        contract: "vibetable.relation-capabilities.v1",
        relationReadV1: true,
        relationEditV1: true,
        lookupQueryV1: true,
      }),
      lookups: () => [lookup],
      resetContext: vi.fn(),
      loadContext: vi.fn(async () => undefined),
      queryLookups: vi.fn(() => pending.promise),
      acceptResult,
      clearEditRejection: vi.fn(),
      reportError: vi.fn(),
    };
    const scope = effectScope();
    const controller = scope.run(() => createAuthoritativeLookupController(dependencies))!;

    const refresh = controller.refresh();
    dataRevision = 2;
    pending.resolve(result(1));
    await refresh;

    expect(acceptResult).not.toHaveBeenCalled();
    scope.stop();
  });

  it("在 controller 边界拒绝旧 groupBy，且不发送降级后的 Lookup 请求", async () => {
    const queryLookups = vi.fn<AuthoritativeLookupDependencies["queryLookups"]>(async () => result(1));
    const reportError = vi.fn();
    const page: TablePage = {
      table: "orders",
      columns: [],
      rows: [],
      offset: 0,
      limit: 500,
      totalRows: 0,
      mode: "remote",
    };
    const dependencies: AuthoritativeLookupDependencies = {
      currentTable: () => "orders",
      tablePage: () => page,
      loadedRows: () => page.rows,
      columns: () => [{
        name: "customer",
        title: "Customer",
        fieldId: "fld_customer",
        dataType: "text",
        editable: true,
        nullable: true,
      }],
      datasetReady: () => true, pageGeneration: () => 0,
      schemaRevision: () => "schema-1",
      dataRevision: () => 1,
      contextGeneration: () => 1,
      relationSchema: () => ({
        collection: "orders",
        primaryKey: "id",
        columns: [],
        normalizedRelations: [],
        schemaRevision: "schema-1",
        permissionRevision: "permission-1",
        capabilityHash: "capability-1",
        lookupRevision: "lookup-1",
      }),
      capabilities: () => ({
        contract: "vibetable.relation-capabilities.v1",
        relationReadV1: true,
        relationEditV1: true,
        lookupQueryV1: true,
      }),
      lookups: () => [lookup],
      resetContext: vi.fn(),
      loadContext: vi.fn(async () => undefined),
      queryLookups,
      acceptResult: vi.fn(() => true),
      clearEditRejection: vi.fn(),
      reportError,
    };
    const scope = effectScope();
    const controller = scope.run(() => createAuthoritativeLookupController(dependencies))!;

    controller.recordQuery({ groupBy: ["customer"] } as never);
    await controller.refresh();

    expect(queryLookups).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalledTimes(1);
    scope.stop();
  });
});

it.each(["applied", "rejected", "context", "table-aba", "dispose"] as const)(
  "reports completion of all loaded label batches and stops retired work (%s)", async (outcome) => {
    const rows = Array.from({ length: 405 }, (_, index) => ({ rowKey: `row-${index}` }));
    const page: TablePage = { table: "orders", columns: [], rows: rows.slice(0, 100), offset: 300, limit: 100, totalRows: 9000, mode: "remote" };
    const collection = ref("orders");
    let contextGeneration = 1;
    const scope = effectScope();
    const lastBatch = deferred<LookupQueryResult>();
    const queryLookups = vi.fn<AuthoritativeLookupDependencies["queryLookups"]>(async (): Promise<LookupQueryResult> => {
      if (queryLookups.mock.calls.length === 2) {
        if (outcome === "context") contextGeneration += 1;
        if (outcome === "table-aba") { collection.value = "customers"; collection.value = "orders"; }
        if (outcome === "dispose") scope.stop();
      }
      return queryLookups.mock.calls.length === 3 ? lastBatch.promise : result(1);
    });
    const acceptResult = vi.fn(() => outcome !== "rejected" || acceptResult.mock.calls.length !== 2);
    const dependencies: AuthoritativeLookupDependencies = {
      currentTable: () => collection.value, tablePage: () => page, loadedRows: () => rows,
      columns: () => [{ name: "customer", title: "Customer", kind: "relation", dataType: "text", editable: true, nullable: true }],
      datasetReady: () => true, pageGeneration: () => 0, schemaRevision: () => "schema-1", dataRevision: () => 1,
      contextGeneration: () => contextGeneration,
      relationSchema: () => ({ collection: "orders", primaryKey: "id", columns: [], normalizedRelations: [], schemaRevision: "schema-1", permissionRevision: "p", capabilityHash: "c", lookupRevision: "l" }),
      capabilities: () => ({ contract: "vibetable.relation-capabilities.v1", relationReadV1: true, relationEditV1: true, lookupQueryV1: true }),
      lookups: () => [], resetContext: vi.fn(), loadContext: vi.fn(async () => undefined), queryLookups, acceptResult, clearEditRejection: vi.fn(), reportError: vi.fn(),
    };
    const controller = scope.run(() => createAuthoritativeLookupController(dependencies))!;
    try {
      controller.recordQuery({ filters: [{ field: "customer", operator: "eq", value: "old-label" }], offset: 300, limit: 100 });
      let settled = false;
      const refreshed = controller.refresh().then((applied) => { settled = true; return applied; });
      if (outcome === "applied") {
        await vi.waitFor(() => expect(queryLookups).toHaveBeenCalledTimes(3));
        expect(settled).toBe(false);
        lastBatch.resolve(result(1));
      }
      await expect(refreshed).resolves.toBe(outcome === "applied");
      const requests = queryLookups.mock.calls.map(call => call[0]);
      expect(requests.map(request => request.query.limit)).toEqual(outcome === "applied" ? [200, 200, 5] : [200, 200]);
      expect(requests.flatMap((request) => {
        const filter = request.query.filters![0]!;
        return "value" in filter ? filter.value : [];
      })).toEqual(rows.slice(0, outcome === "applied" ? 405 : 400).map(row => row.rowKey));
      expect(requests.every(request => request.query.offset === 0 && request.fieldRefs.length === 0)).toBe(true);
      expect(acceptResult).toHaveBeenCalledTimes(outcome === "applied" ? 3 : outcome === "rejected" ? 2 : 1);
      expect(page.offset).toBe(300);
      expect(dependencies.reportError).not.toHaveBeenCalled();
    } finally { scope.stop(); }
  },
);

it.each([false, true])("returns the real label-only store receipt, rejecting the whole keyless batch (%s)", async (keyless) => {
  const h = receiptHarness(true);
  try {
    const originalPage = h.table.pages[0];
    const response = { ...result(h.relations.generation), rows: [{
      id: "original", price: "server", __vibetableRelationLabels: { price: { target: "Fresh" } },
    }] };
    const refresh = h.controller.refresh();
    h.pending.resolve({ ...response, rows: [...response.rows, ...(keyless ? [{ price: "keyless" }] : [])] });
    await expect(refresh).resolves.toBe(!keyless);
    expect(h.queryLookups).toHaveBeenCalledTimes(1);
    if (keyless) {
      expect(h.table.pages[0]).toBe(originalPage);
      expect(h.table.allRows[0]).toEqual({ rowKey: "original", price: null });
      expect(h.table.error).toBe("Lookup query returned a row without a stable key.");
      expect(h.table.applyLookupQueryResult(response, { labelsOnly: true })).toBe(true);
    }
    expect(h.table.error).toBeNull();
    expect(h.table.pages[0]).not.toBe(originalPage);
    expect(h.table.allRows[0]).toMatchObject({ rowKey: "original", price: null,
      __vibetableRelationLabels: { price: { target: "Fresh" } } });
  } finally { h.scope.stop(); }
});
it("does not report label recovery complete when the query capability is unavailable", async () => {
  const h = receiptHarness(true);
  try {
    h.relations.capabilities = { ...h.relations.capabilities!, lookupQueryV1: false };
    await expect(h.controller.refresh()).resolves.toBe(false);
    expect(h.queryLookups).not.toHaveBeenCalled();
  } finally { h.scope.stop(); }
});
it("retires saved-view and exact-record replies at the navigation boundaries", async () => {
  const h = receiptHarness();
  try {
    const saved = { filters: [{ field: "price", operator: "gt" as const, value: 50 }],
      sorts: [{ field: "price", direction: "desc" as const }], offset: 0, limit: 500 };
    const exact = { filters: [{ field: "id", operator: "eq" as const, value: "target" }],
      sorts: [], offset: 0, limit: 1 };
    h.controller.recordQuery(saved);
    const staleSaved = h.controller.refresh();
    expect(h.queryLookups).toHaveBeenLastCalledWith(expect.objectContaining({ query: { ...saved, groups: [] } }));

    h.controller.setQueryOverride(null);
    await expect(h.controller.refresh()).resolves.toBe(false);
    expect(h.queryLookups).toHaveBeenCalledTimes(1);
    h.controller.setQueryOverride(exact);
    const exactReply = deferred<LookupQueryResult>();
    h.queryLookups.mockReturnValueOnce(exactReply.promise);
    const staleExact = h.controller.refresh();
    expect(h.queryLookups).toHaveBeenLastCalledWith(expect.objectContaining({ query: { ...exact, groups: [] } }));
    h.pending.resolve(result(h.relations.generation));
    await expect(staleSaved).resolves.toBe(false);

    h.controller.setQueryOverride(null);
    h.controller.setQueryOverride(undefined);
    h.queryLookups.mockResolvedValueOnce({ ...result(h.relations.generation), rows: [{ rowKey: "restored" }] });
    await expect(h.controller.refresh()).resolves.toBe(true);
    expect(h.queryLookups).toHaveBeenLastCalledWith(expect.objectContaining({ query: { ...saved, groups: [] } }));
    exactReply.resolve({ ...result(h.relations.generation), rows: [{ rowKey: "target" }] });
    await expect(staleExact).resolves.toBe(false);
    expect(h.table.allRows.map(row => row.rowKey)).toEqual(["restored"]);
    expect(h.reportError).not.toHaveBeenCalled();
  } finally { h.scope.stop(); }
});

function receiptHarness(labelsOnly = false) {
  setActivePinia(createPinia());
  const table = useTableStore();
  const relations = useRelationLookupStore();
  const generation = relations.beginContext("orders");
  relations.acceptContext(generation, {
    collection: "orders", primaryKey: "id", columns: [], normalizedRelations: [],
    schemaRevision: "schema-1", permissionRevision: "permission-1",
    capabilityHash: "capability-1", lookupRevision: "lookup-1",
  }, labelsOnly ? [] : [lookup], {
    contract: "vibetable.relation-capabilities.v1",
    relationReadV1: true, relationEditV1: true, lookupQueryV1: true,
  });
  table.setDatasetReady({
    table: "orders", columns: [{
      name: "price", title: "Price", fieldId: "fld_price", dataType: "decimal",
      editable: false, nullable: true, ...(labelsOnly ? { kind: "relation" as const } : {}),
    }], rows: [{ rowKey: "original", price: null }], offset: 0, limit: 500,
    totalRows: 1, mode: "remote",
    revision: { databaseSessionId: "database-1", schemaRevision: "schema-1", dataRevision: 1 },
  });
  const collection = ref("orders");
  const pending = deferred<LookupQueryResult>();
  const queryLookups = vi.fn<AuthoritativeLookupDependencies["queryLookups"]>(() => pending.promise);
  const reportError = vi.fn();
  const scope = effectScope();
  const controller = scope.run(() => createAuthoritativeLookupController({
    currentTable: () => collection.value,
    tablePage: () => table.pages[0] ?? null,
    loadedRows: () => table.allRows,
    columns: () => table.schema,
    datasetReady: () => table.datasetReady,
    pageGeneration: () => table.pageGeneration,
    schemaRevision: () => table.revision?.schemaRevision ?? null,
    dataRevision: () => table.revision?.dataRevision ?? null,
    contextGeneration: () => relations.generation,
    relationSchema: () => relations.schema,
    capabilities: () => relations.capabilities,
    lookups: () => relations.lookups,
    resetContext: () => relations.reset(),
    loadContext: vi.fn(async () => true),
    queryLookups,
    acceptResult: (response, revision, projectionOnly) => relations.acceptLookup(response, revision)
      && table.applyLookupQueryResult(response, { labelsOnly: projectionOnly ?? labelsOnly }),
    clearEditRejection: vi.fn(), reportError,
  }))!;
  return { scope, controller, table, relations, collection, pending, queryLookups, reportError };
}

it.each(["dataset", "page"] as const)("restores source actions after a same-revision raw %s replaces the projection", async (kind) => {
  const h = receiptHarness();
  try {
    const raw = h.table.pages[0]!;
    const value = {
      state: "ok", value: [99],
      provenance: [{ collection: "customers", collectionLabel: "Customers", itemId: "c1", recordLabel: "C1", fieldId: "price", fieldLabel: "Price", value: 99 }],
      provenanceTotal: 101, provenanceTotalKnown: true,
      provenanceOffset: 0, provenanceLimit: 100, provenanceHasMore: true,
    };
    const refresh = h.controller.refresh();
    h.pending.resolve({ ...result(h.relations.generation), rows: [{ rowKey: "original", price: value }] });
    await expect(refresh).resolves.toBe(true);
    const sourceButton = () => lookupFormatter(lookup, true)({
      getValue: () => h.table.allRows[0]?.price,
    }).querySelector(".vt-lookup-source-more");
    expect(sourceButton()?.textContent).toBe("+98");
    if (kind === "dataset") h.table.setDatasetReady({ ...raw, mode: "remote" });
    else h.table.appendPage({ ...raw });
    await vi.waitFor(() => expect(sourceButton()?.textContent).toBe("+98"));
    expect(h.queryLookups).toHaveBeenCalledTimes(2);
  } finally { h.scope.stop(); }
});
it("keeps appended cursor windows instead of refreshing and replacing only the first window", async () => {
  const h = receiptHarness();
  try {
    const first = { ...h.table.pages[0]!, querySnapshot: result(1).snapshot, nextCursor: "second", hasMore: true };
    h.table.setDatasetReady({ ...first, mode: "remote" });
    h.pending.resolve({ ...result(h.relations.generation), rows: [{ rowKey: "original", price: 99 }] });
    await vi.waitFor(() => expect(h.table.allRows[0]?.price).toBe(99));
    const calls = h.queryLookups.mock.calls.length;
    expect(h.table.appendWindow({ ...first, offset: 500, rows: [{ rowKey: "second", price: 100 }], nextCursor: "third" })).toBe(true);
    await nextTick();
    await Promise.resolve();
    await nextTick();
    expect(h.table.allRows.map(row => row.rowKey)).toEqual(["original", "second"]);
    expect(h.table.pages).toHaveLength(2);
    expect(h.table.nextCursor).toBe("third");
    expect(h.queryLookups).toHaveBeenCalledTimes(calls);
  } finally { h.scope.stop(); }
});
it.each(["after second", "after last", "after eviction", "different keys"] as const)(
  "keeps the cursor chain intact when the first Lookup page arrives %s", async timing => {
    const h = receiptHarness();
    try {
      const size = timing === "after eviction" ? 3001 : 1001;
      const windowAt = (offset: number) => ({
        ...h.table.pages[0]!, querySnapshot: result(1).snapshot, mode: "remote" as const,
        offset, totalRows: size + 3, filteredRows: size,
        rows: Array.from({ length: Math.min(500, size - offset) }, (_, i) => ({
          rowKey: "id-" + (offset + i), price: offset + i,
        })),
        nextCursor: offset + 500 < size ? "cursor-" + (offset + 500) : null,
        hasMore: offset + 500 < size,
      });
      const first = windowAt(0);
      h.table.setDatasetReady(first);
      await nextTick();
      expect(h.queryLookups).toHaveBeenCalledTimes(1);
      const append = (offset: number) => {
        expect(h.table.beginNextWindow()).toBe("cursor-" + offset);
        expect(h.table.appendWindow(windowAt(offset))).toBe(true);
      };
      append(500);
      if (timing === "after last") append(1000);
      if (timing === "after eviction") for (let i = 1000; i < 3000; i += 500) append(i);
      const before = h.table.allRows.map(row => row.rowKey);
      const projected = first.rows.map(row => ({ id: row.rowKey, price: -1 }));
      if (timing === "different keys") projected[0]!.id = "id-950";
      h.pending.resolve({
        ...result(h.relations.generation), rows: projected, totalRows: size + 3, filteredRows: size,
      });
      await nextTick();
      await Promise.resolve();
      expect(h.table.allRows.map(row => row.rowKey)).toEqual(before);
      const applied = timing === "after second" || timing === "after last";
      expect(h.table.allRows[0]?.price).toBe(applied ? -1 : timing === "after eviction" ? 500 : 0);
      expect(h.table.allRows.find(row => row.rowKey === "id-950")?.price).toBe(950);
      if (timing === "after eviction") append(3000);
      else if (timing !== "after last") append(1000);
      const retained = timing === "after eviction" ? 1000 : 0;
      expect(h.table.allRows.map(row => row.rowKey)).toEqual(
        Array.from({ length: size - retained }, (_, i) => "id-" + (i + retained)),
      );
      expect(h.table.nextCursor).toBeNull();
      expect(h.table.hasMoreWindows).toBe(false);
      expect(h.queryLookups).toHaveBeenCalledTimes(1);
    } finally { h.scope.stop(); }
  },
);

it("label refresh has its own generation and preserves loaded windows with Lookup definitions", async () => {
  const h = receiptHarness(true);
  try {
    h.relations.lookups = [lookup];
    const first = { ...h.table.pages[0]!, querySnapshot: result(1).snapshot, nextCursor: "second", hasMore: true };
    h.table.setDatasetReady({ ...first, mode: "remote" });
    h.pending.resolve({ ...result(h.relations.generation), rows: [{ rowKey: "original", price: "draft" }] });
    await nextTick();
    await Promise.resolve();
    expect(h.table.appendWindow({ ...first, offset: 500, rows: [{ rowKey: "second", price: "second draft" }], nextCursor: "third" })).toBe(true);
    await nextTick();
    h.relations.openDraft("orders.customer", "original", [{ collection: "customers", itemId: "target", label: "Draft target" }]);
    const viewRead = deferred<LookupQueryResult>();
    const labelsRead = deferred<LookupQueryResult>();
    h.queryLookups.mockImplementationOnce(() => viewRead.promise).mockImplementationOnce(() => labelsRead.promise);
    const viewRefresh = h.controller.refresh();
    const labelsRefresh = h.controller.refreshLabels();
    const lastRequest = h.queryLookups.mock.calls.at(-1)?.[0];
    expect(lastRequest).toMatchObject({ fieldRefs: [], query: { filters: [{ field: "id", operator: "in", value: ["original", "second"] }], limit: 2 } });
    labelsRead.resolve({ ...result(h.relations.generation), rows: [
      { rowKey: "original", price: "stored", __vibetableRelationLabels: { price: { target: { value: "城轨一期", source: "display" } } } },
      { rowKey: "second", price: "stored", __vibetableRelationLabels: { price: { target: { value: 1982, source: "display" } } } },
    ] });
    await expect(labelsRefresh).resolves.toBe(true);
    expect(h.table.pages).toHaveLength(2);
    expect(h.table.nextCursor).toBe("third");
    expect(h.table.allRows.map(row => row.price)).toEqual(["draft", "second draft"]);
    expect(h.table.allRows[1]?.__vibetableRelationLabels).toEqual({ price: { target: { value: 1982, source: "display" } } });
    expect(h.relations.draft?.selected[0]?.label).toBe("Draft target");
    // A separately requested view recomputation keeps its authority to replace
    // rows/order; starting label refresh must not cancel that request.
    viewRead.resolve({ ...result(h.relations.generation), rows: [{ rowKey: "view-result", price: 10 }] });
    await expect(viewRefresh).resolves.toBe(true);
    expect(h.table.allRows[0]?.rowKey).toBe("view-result");
    expect(h.table.allRows).toHaveLength(1);
    expect(h.table.pages).toHaveLength(1);
    expect(h.table.pages[0]).toMatchObject({ nextCursor: null, hasMore: false });
    expect(h.table.beginNextWindow()).toBeNull();
    expect(h.table.hasMoreWindows).toBe(false);
  } finally { h.scope.stop(); }
});
