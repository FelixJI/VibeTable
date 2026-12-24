import { flushPromises } from "@vue/test-utils";
import { nextTick, ref } from "vue";
import { describe, expect, it, vi } from "vitest";

import type { LookupSourcePageIntent, LookupValueProvenance } from "@/contracts";
import { createLookupProvenanceController } from "./lookupProvenanceController";

const source = (itemId: string): LookupValueProvenance => ({
  collection: "customers",
  collectionLabel: "Customers",
  itemId,
  recordLabel: `Customer ${itemId}`,
  fieldId: "name-id",
  fieldLabel: "Name",
  value: `Customer ${itemId}`,
});

const pageIntent = (hasMore = true): LookupSourcePageIntent => ({
  fieldRef: "customer-name",
  sourceRecordId: "order-1",
  cell: {
    state: "ok",
    value: "Customer one",
    diagnostic: null,
    provenance: [source("one")],
    provenanceTotal: 2,
    provenanceTotalKnown: true,
    provenanceOffset: 0,
    provenanceLimit: 1,
    provenanceHasMore: hasMore,
  },
});

function pendingRecordQuery() {
  let apply!: () => void;
  const completion = new Promise<"applied">(resolve => { apply = () => resolve("applied"); });
  return {
    begin: vi.fn(), active: () => false, ready: () => true, reportFailure: vi.fn(),
    run: vi.fn(() => completion),
    apply,
  };
}

describe("lookup provenance controller", () => {
  it("ignores a page response after the source dialog closes", async () => {
    let resolve!: (value: {
      provenance: LookupValueProvenance[];
      provenanceTotal: number;
      provenanceTotalKnown: boolean;
      provenanceHasMore: boolean;
    }) => void;
    const readPage = vi.fn(() => new Promise<{
      provenance: LookupValueProvenance[];
      provenanceTotal: number;
      provenanceTotalKnown: boolean;
      provenanceHasMore: boolean;
    }>(done => { resolve = done; }));
    const controller = createLookupProvenanceController({
      readPage,
      selectTable: vi.fn(),
      navigateTables: vi.fn(),
      exactQuery: pendingRecordQuery(),
      getCurrentTable: () => null,
      getSchemaContext: () => ({ collection: null, primaryKey: null }),
      getRows: () => [],
      getGrid: () => null,
      getColumns: () => [],
      openContent: vi.fn(),
      openAttachment: vi.fn(),
      reportLocated: vi.fn(),
      reportFiltered: vi.fn(),
      errorMessage: error => String(error),
    });
    await controller.dispatch({ type: "sources.open", page: pageIntent() });
    const pending = controller.dispatch({ type: "sources.loadMore" });
    await controller.dispatch({ type: "sources.close" });
    resolve({
      provenance: [source("two")],
      provenanceTotal: 2,
      provenanceTotalKnown: true,
      provenanceHasMore: false,
    });
    await pending;
    expect(controller.state.items.map(item => item.itemId)).toEqual(["one"]);
    expect(controller.state.show).toBe(false);
  });

  it("ends a failed document navigation and only reads the record on a new request", async () => {
    const schema = ref<{ collection: string | null; primaryKey: string | null; failedCollection?: string }>({
      collection: null, primaryKey: null,
    });
    const reportFailure = vi.fn();
    const run = vi.fn(async () => "retired" as const);
    const controller = createLookupProvenanceController({
      readPage: vi.fn(), selectTable: vi.fn(), navigateTables: vi.fn(),
      getCurrentTable: () => "customers", getSchemaContext: () => schema.value,
      exactQuery: { begin: vi.fn(), active: () => true, ready: () => true, run, reportFailure },
      getRows: () => [], getGrid: () => null, getColumns: () => [],
      openContent: vi.fn(), openAttachment: vi.fn(), reportLocated: vi.fn(),
      reportFiltered: vi.fn(), errorMessage: String,
    });
    const locate = () => controller.dispatch({
      type: "source.locate", target: { source: source("one"), open: "documentReference", fieldId: null },
    });
    await locate();
    schema.value = { collection: null, primaryKey: null, failedCollection: "customers" };
    await nextTick();
    expect(reportFailure).toHaveBeenCalledWith("failed");
    schema.value = { collection: "customers", primaryKey: "id" };
    await nextTick();
    expect(run).not.toHaveBeenCalled();
    await locate();
    expect(run).toHaveBeenCalledWith("id", "one", expect.any(Function), "reference");
    await controller.dispatch({ type: "source.navigate", source: source("two") });
    expect(run).toHaveBeenLastCalledWith("id", "two", expect.any(Function), "reference");
  });

  it("owns cross-table query, grid location, and content opening as one transition", async () => {
    const currentTable = ref<string | null>(null);
    const schema = ref({ collection: null as string | null, primaryKey: null as string | null });
    const rows = ref<readonly Readonly<Record<string, unknown>>[]>([]);
    const grid = ref<unknown>(null);
    const selectTable = vi.fn((collection: string) => { currentTable.value = collection; });
    const exactQuery = pendingRecordQuery();
    const openContent = vi.fn();
    const reportLocated = vi.fn();
    const row = {
      getIndex: () => "one",
      scrollTo: vi.fn(async () => undefined),
      select: vi.fn(),
      getElement: () => document.createElement("div"),
    };
    const controller = createLookupProvenanceController({
      readPage: vi.fn(),
      selectTable,
      navigateTables: vi.fn(),
      exactQuery,
      getCurrentTable: () => currentTable.value,
      getSchemaContext: () => schema.value,
      getRows: () => rows.value,
      getGrid: () => grid.value,
      getColumns: () => [],
      openContent,
      openAttachment: vi.fn(),
      reportLocated,
      reportFiltered: vi.fn(),
      errorMessage: error => String(error),
    });

    await controller.dispatch({
      type: "source.locate",
      target: { source: source("one"), open: "content", fieldId: null },
    });
    schema.value = { collection: "customers", primaryKey: "id" };
    await nextTick();
    expect(selectTable).toHaveBeenCalledWith("customers");
    expect(exactQuery.run).toHaveBeenCalledWith("id", "one", expect.any(Function), "record");

    grid.value = { getRows: vi.fn(() => [row]) };
    rows.value = [{ rowKey: "one" }];
    exactQuery.apply();
    await nextTick();
    await vi.waitFor(() => expect(openContent).toHaveBeenCalledWith("one"));
    expect(row.scrollTo).toHaveBeenCalledWith("center", true);
    expect(reportLocated).toHaveBeenCalledWith(source("one"));
  });

  it("retires pending navigation synchronously before another workspace can match it", async () => {
    const currentTable = ref<string | null>(null);
    const schema = ref({ collection: null as string | null, primaryKey: null as string | null });
    const exactQuery = pendingRecordQuery();
    const controller = createLookupProvenanceController({
      readPage: vi.fn(),
      selectTable: vi.fn((collection: string) => { currentTable.value = collection; }),
      navigateTables: vi.fn(),
      exactQuery,
      getCurrentTable: () => currentTable.value,
      getSchemaContext: () => schema.value,
      getRows: () => [],
      getGrid: () => null,
      getColumns: () => [],
      openContent: vi.fn(),
      openAttachment: vi.fn(),
      reportLocated: vi.fn(),
      reportFiltered: vi.fn(),
      errorMessage: error => String(error),
    });
    await controller.dispatch({ type: "sources.open", page: pageIntent() });
    await controller.dispatch({
      type: "source.locate",
      target: { source: source("one"), open: "content", fieldId: null },
    });

    const retirement = controller.dispatch({ type: "scope.retire" });
    expect(controller.state).toEqual(expect.objectContaining({
      show: false,
      loading: false,
      error: null,
      items: [],
      total: 0,
      totalKnown: true,
      hasMore: false,
    }));
    await retirement;

    schema.value = { collection: "customers", primaryKey: "id" };
    await nextTick();
    expect(exactQuery.run).not.toHaveBeenCalled();
  });

  it("does not open a located source when scope retirement wins the scroll race", async () => {
    const currentTable = ref<string | null>(null);
    const schema = ref({ collection: null as string | null, primaryKey: null as string | null });
    const rows = ref<readonly Readonly<Record<string, unknown>>[]>([]);
    const grid = ref<unknown>(null);
    let finishScroll!: () => void;
    const scrollTo = vi.fn(() => new Promise<void>((resolve) => { finishScroll = resolve; }));
    const openContent = vi.fn();
    const reportLocated = vi.fn();
    const exactQuery = pendingRecordQuery();
    const controller = createLookupProvenanceController({
      readPage: vi.fn(),
      selectTable: vi.fn((collection: string) => { currentTable.value = collection; }),
      navigateTables: vi.fn(),
      exactQuery,
      getCurrentTable: () => currentTable.value,
      getSchemaContext: () => schema.value,
      getRows: () => rows.value,
      getGrid: () => grid.value,
      getColumns: () => [],
      openContent,
      openAttachment: vi.fn(),
      reportLocated,
      reportFiltered: vi.fn(),
      errorMessage: error => String(error),
    });
    await controller.dispatch({
      type: "source.locate",
      target: { source: source("one"), open: "content", fieldId: null },
    });
    schema.value = { collection: "customers", primaryKey: "id" };
    grid.value = {
      getRows: () => [{
        getIndex: () => "one",
        scrollTo,
        select: vi.fn(),
        getElement: () => document.createElement("div"),
      }],
    };
    await nextTick(); // The targeted query precedes its projected rows.
    rows.value = [{ rowKey: "one" }];
    exactQuery.apply();
    await vi.waitFor(() => expect(scrollTo).toHaveBeenCalledOnce());

    await controller.dispatch({ type: "scope.retire" });
    finishScroll();
    await nextTick();

    expect(openContent).not.toHaveBeenCalled();
    expect(reportLocated).not.toHaveBeenCalled();
  });

  it("does not report a filtered source when retired scrolling rejects", async () => {
    const currentTable = ref<string | null>(null);
    const schema = ref({ collection: null as string | null, primaryKey: null as string | null });
    const rows = ref<readonly Readonly<Record<string, unknown>>[]>([]);
    const grid = ref<unknown>(null);
    let rejectScroll!: (error: Error) => void;
    const scrollTo = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectScroll = reject;
    }));
    const reportFiltered = vi.fn();
    const exactQuery = pendingRecordQuery();
    const controller = createLookupProvenanceController({
      readPage: vi.fn(),
      selectTable: vi.fn((collection: string) => { currentTable.value = collection; }),
      navigateTables: vi.fn(),
      exactQuery,
      getCurrentTable: () => currentTable.value,
      getSchemaContext: () => schema.value,
      getRows: () => rows.value,
      getGrid: () => grid.value,
      getColumns: () => [],
      openContent: vi.fn(),
      openAttachment: vi.fn(),
      reportLocated: vi.fn(),
      reportFiltered,
      errorMessage: error => String(error),
    });
    await controller.dispatch({
      type: "source.locate",
      target: { source: source("one"), open: "content", fieldId: null },
    });
    schema.value = { collection: "customers", primaryKey: "id" };
    grid.value = {
      getRows: () => [{
        getIndex: () => "one",
        scrollTo,
        select: vi.fn(),
        getElement: () => document.createElement("div"),
      }],
    };
    await nextTick();
    rows.value = [{ rowKey: "one" }];
    exactQuery.apply();
    await vi.waitFor(() => expect(scrollTo).toHaveBeenCalledOnce());

    await controller.dispatch({ type: "scope.retire" });
    rejectScroll(new Error("workspace A grid disposed"));
    await flushPromises();

    expect(reportFiltered).not.toHaveBeenCalled();
  });
});
