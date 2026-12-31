import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { NModal } from "naive-ui";
import type { RecordPin, RecordPinPage } from "@/contracts";
import RecordPinsDialog from "@/components/files/RecordPinsDialog.vue";
import { createHostBridge } from "@/bridge/hostBridge";
import { setHostBridgeForTesting, useHostBridge } from "@/services/bridgeContext";
import { useDocumentWorkspaceStore, type DocumentEntry } from "@/stores/documentWorkspaceStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { useFileExportStore } from "@/composables/useFileTransfers";
import FileWorkspaceView from "./FileWorkspaceView.vue";

const recordSource = {
  workspaceScope: "scope:1", title: "合同签收", fields: [], labelFields: ["number", "area"],
  scope: { tableId: "receipts", keyword: "签收", filters: [{ field: "area", operator: "eq", value: "东区" }] },
} as const;
const summary = { matchedRecords: 3, linkedRecords: 2, documentCount: 1, version: "set-a" };
const documentId = "11111111-1111-4111-8111-111111111111";
const revisionId = "22222222-2222-4222-8222-222222222222";
const effectiveRevisionId = "33333333-3333-4333-8333-333333333333";
const visible: DocumentEntry = {
  documentId, effectiveRevisionId, entryHandle: "visible", displayName: "金额.json", relativePath: "东区/金额.json",
  extension: "json", mimeType: "application/json", capabilities: ["diff"], sizeBytes: 18, status: "active",
  availability: "available", effectiveRevisionCreatedAt: "2026-09-01T10:00:00Z", formalVersion: 2,
};
const pin: RecordPin = {
  recordId: "rec-1", title: "A-101", summary: "东区签收", role: "source", linkId: "link-1", documentId, revisionId,
  versions: {
    relativePath: visible.relativePath,
    pinned: { revisionId, kind: "formal", formalVersion: 1, revisionOrdinal: 1, localSequence: null },
    effective: { revisionId: effectiveRevisionId, kind: "formal", formalVersion: 2, revisionOrdinal: 2, localSequence: null },
  },
};
const page: RecordPinPage = {
  tableId: "receipts", version: "set-a", topologyRevision: 9, offset: 0, total: 1, items: [pin],
};
const body = () => new DOMWrapper(document.body);
const row = '[data-testid="record-pin"]';
const open = '[data-testid="record-pin-open"]';
const deliver = '[data-testid="record-pin-export"]';

const compare = '[data-testid="record-pin-compare"]';
const comparison = '[data-testid="record-pin-comparison"]';
const sessionId = "44444444-4444-4444-8444-444444444444";
const newerRevisionId = "55555555-5555-4555-8555-555555555555";

function readyDiff(entryHandle: string) {
  return {
    outcome: "ready", failure: null,
    session: {
      contractVersion: "2.0", sessionId, entryHandle, historicalRevisionId: revisionId, effectiveRevisionId,
      format: "text", provider: "builtIn", fidelity: "structural",
      summary: {
        totalChangeGroups: 0, rawRevisionCount: 0, insertions: 0, deletions: 0, replacements: 0,
        moves: 0, formattingChanges: 0, tableChanges: 0, commentChanges: 0, otherChanges: 0,
      },
      coverage: { truncated: false, areas: [{ area: "visibleText", status: "covered" }] },
      warnings: [], canExportComparisonArtifact: false, canOpenComparisonArtifact: false,
    },
  };
}

const emptyDiffPage = { outcome: "ready", failure: null, page: { sessionId, changes: [], nextCursor: null } };
let wrapper: VueWrapper;

async function review(first: unknown, entries: DocumentEntry[] = [visible]) {
  wrapper = mount(FileWorkspaceView, {
    props: { workspaceScope: "scope:1", recordSource },
    // The default transition stub inserts a wrapper between the modal and its focus trap.
    global: { stubs: { transition: false } },
  });
  const store = useDocumentWorkspaceStore();
  store.setPage(entries, null, 9, false, false, summary);
  const request = vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(first);
  await flushPromises();
  expect(request).not.toHaveBeenCalled();
  await wrapper.get('[data-testid="file-record-pins"]').trigger("click");
  await flushPromises();
  return { request, store };
}

describe("fixed versions across matching records", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    wrapper.unmount();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  const select = '[data-testid="record-pin-select"]';
  const preview = '[data-testid="record-pins-preview"]';
  const confirm = '[data-testid="record-pins-confirm"]';
  const back = '[data-testid="record-pins-back"]';
  const copy = '[data-testid="record-pin-copy"]';
  const outcome = '[data-testid="record-pins-outcome"]';
  const selection = {
    recordScope: recordSource.scope, labelFields: recordSource.labelFields, offset: 0, limit: 50,
  };
  const second: RecordPin = {
    ...pin, recordId: "rec-2", linkId: "link-2", revisionId: newerRevisionId,
    versions: { ...pin.versions, pinned: {
      revisionId: newerRevisionId, kind: "autosave", formalVersion: null, revisionOrdinal: 3, localSequence: null,
    } },
  };
  const batch = { ...page, total: 3, items: [pin, second, { ...pin, recordId: "rec-3", linkId: "link-3" }] };
  const done = { documentId, revisionId, status: "delivered", fileName: "金额 (V1).json" };
  const receipt = { action: "exportRevisions", count: 1, items: [done], cancelled: false, failure: null };

  async function selectRows(...indexes: number[]) {
    for (const index of indexes) await body().findAll(select)[index]!.setValue(true);
    await body().get(preview).trigger("click");
    await flushPromises();
  }

  it("groups explicit uses of the same revision, drops unchecked rows and submits only after confirmation", async () => {
    const { request } = await review(batch);
    expect(body().get(preview).attributes("disabled")).toBeDefined();
    const boxes = body().findAll(select);
    expect(boxes).toHaveLength(3);
    for (const [index, box] of boxes.entries()) {
      expect((box.element as HTMLInputElement).checked).toBe(false);
      for (const part of [batch.items[index]!.recordId, visible.relativePath, index === 1 ? "r3" : "V1"]) {
        expect(box.attributes("aria-label")).toContain(part);
      }
    }
    await selectRows(0, 1, 2);
    expect(body().findAll(copy)).toHaveLength(2);
    expect(body().get(copy).text()).toContain("rec-1");
    expect(body().get(copy).text()).toContain("rec-3");
    await body().get(back).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledTimes(1);
    await body().findAll(select)[1]!.setValue(false);
    expect(body().get(preview).text()).toContain("1 份");
    await body().get(preview).trigger("click");
    expect(body().findAll(copy)).toHaveLength(1);
    expect(body().get(copy).text()).not.toContain("rec-2");
    expect(request).toHaveBeenCalledTimes(1);
    request.mockResolvedValueOnce(batch).mockResolvedValueOnce(receipt);
    await body().get(confirm).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenNthCalledWith(2, "document.recordPinsRequested", selection);
    expect(request).toHaveBeenNthCalledWith(3, "document.transferRequested", {
      action: "exportRevisions", query: selection, version: "set-a", topologyRevision: 9,
      selections: [pin, batch.items[2]].map(pin => ({ entryHandle: "visible", pin })),
    });
    expect(body().get(outcome).text()).toContain("已导出 1 份");
    expect(body().get(copy).text()).toContain("金额 (V1).json");
    expect(body().find(confirm).exists()).toBe(false);
    await body().get(back).trigger("click");
    expect(body().get(preview).attributes("disabled")).toBeDefined();
  });

  it("refreshes all handles together for an off-page original and binds the partial receipt to each copy", async () => {
    const other = { ...second, documentId: sessionId, versions: { ...second.versions, relativePath: "西区/金额.json" } };
    const both = { ...page, total: 2, items: [pin, other] };
    const { request } = await review(both);
    await selectRows(0, 1);
    expect(body().findAll(copy).map(c => c.text())).toEqual([
      expect.stringContaining("东区/金额.json"), expect.stringContaining("西区/金额.json"),
    ]);
    let finish!: (reply: unknown) => void;
    request.mockResolvedValueOnce({ nextCursor: null, topologyRevision: 9, entries: [
      { ...visible, entryHandle: "west", documentId: sessionId, relativePath: "西区/金额.json" },
      { ...visible, entryHandle: "east" },
    ] }).mockResolvedValueOnce(both).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await body().get(confirm).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenNthCalledWith(2, "document.listRequested", expect.objectContaining({ query: {
      logic: "and", filters: [{ field: "documentId", operator: "in", value: [documentId, sessionId] }],
      sort: [{ field: "documentId", direction: "asc" }], limit: 2, cursor: null,
    } }));
    expect(request).toHaveBeenNthCalledWith(4, "document.transferRequested", expect.objectContaining({
      selections: [{ entryHandle: "east", pin }, { entryHandle: "west", pin: other }],
    }));
    expect(body().get(confirm).attributes("disabled")).toBeDefined();
    expect(body().get(back).attributes("disabled")).toBeDefined();
    finish({ ...receipt, failure: "DOCUMENT_EXPORT_OCCUPIED", items: [done, {
      documentId: sessionId, revisionId: newerRevisionId, fileName: "金额 (r3).json", status: "notDelivered",
    }] });
    await flushPromises();
    const copies = body().findAll(copy);
    expect(copies[0]!.text()).toContain("已导出");
    expect(copies[1]!.text()).toContain("未导出");
    expect(body().get(outcome).text()).toContain("1 / 2");
    expect(body().get(outcome).text()).not.toContain("未导出文件");
    expect(request).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["cancel", { ...receipt, cancelled: true, count: 0, items: [{ ...done, status: "notDelivered", fileName: null }] }, "已取消"],
    ["mismatch", { ...receipt, items: [{ ...done, revisionId: effectiveRevisionId }] }, "无法确认"],
    ["lost", { ...receipt, items: [] }, "无法确认"],
    ["uncertain", { ...receipt, failure: "DOCUMENT_EXPORT_INTERRUPTED", count: 0, items: [{ ...done, status: "unknown" }] }, "需核实"],
  ] as const)("reports %s without claiming full delivery", async (_, reply, message) => {
    const { request } = await review(page);
    await selectRows(0);
    request.mockResolvedValueOnce(page).mockResolvedValueOnce(reply);
    await body().get(confirm).trigger("click");
    await flushPromises();
    expect(body().get(outcome).text()).toContain(message);
    expect(body().get(outcome).text()).not.toContain("已导出 1 份");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("refuses a changed pin label before a batch could use other bytes", async () => {
    const { request } = await review(page);
    await selectRows(0);
    request.mockResolvedValueOnce({ ...page, items: [{ ...pin, versions: {
      ...pin.versions, pinned: { ...pin.versions.pinned!, formalVersion: 9 },
    } }] });
    await body().get(confirm).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledTimes(2);
    expect(body().find(confirm).exists()).toBe(false);
    expect(body().get('[role="alert"]').text()).toContain("刷新");
  });

  it.each(["DOCUMENT_HANDLE_INVALID", "DOCUMENT_PINS_CHANGED"])(
    "retires a rejected selection and refreshes the table scope (%s)", async code => {
      const { request } = await review(page);
      await selectRows(0);
      request.mockResolvedValueOnce(page).mockRejectedValueOnce(Object.assign(Error("private-path"), { code }));
      await body().get(confirm).trigger("click");
      await flushPromises();
      expect(body().get('[role="alert"]').text()).toContain("刷新");
      expect(body().text()).not.toContain("private-path");
      expect(body().find(confirm).exists()).toBe(false);
      await body().get('[data-testid="record-pins-refresh"]').trigger("click");
      expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({ query: { recordScope: recordSource.scope, cursor: null } });
      expect(request).toHaveBeenCalledTimes(3);
    },
  );

  it("keeps the submitted partial receipt through a list refresh only in the submitting session", async () => {
    const { request, store } = await review(batch);
    await selectRows(0, 1);
    let finish!: (reply: unknown) => void;
    request.mockResolvedValueOnce(batch).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await body().get(confirm).trigger("click");
    await flushPromises();
    expect(useFileExportStore().pendingCount).toBe(2);

    store.renewingGrants = true;
    store.recordSummary = null;
    await flushPromises();
    finish({ ...receipt, failure: "DOCUMENT_PINS_CHANGED", items: [done, {
      documentId, revisionId: newerRevisionId, fileName: "金额 (r3).json", status: "notDelivered",
    }] });
    await flushPromises();
    expect(body().get(outcome).text()).toContain("1 / 2");
    const copies = body().findAll(copy);
    expect(copies[0]!.text()).toContain("金额 (V1).json");
    expect(copies[0]!.text()).toContain("已导出");
    expect(copies[1]!.text()).toContain("金额 (r3).json");
    expect(copies[1]!.text()).toContain("未导出");

    store.setPage([visible], null, 10, false, false, { ...summary, version: "set-b" });
    await flushPromises();
    expect(body().get(outcome).text()).toContain("1 / 2");
    expect(body().find(confirm).exists()).toBe(false);
    expect(body().find('[data-testid="record-pins-refresh"]').exists()).toBe(true);
    expect(request).toHaveBeenCalledTimes(3);

    useWorkspaceSessionStore().sessionEpoch++;
    await flushPromises();
    expect(body().find(outcome).exists()).toBe(false);
    expect(body().find(copy).exists()).toBe(false);
    expect(useFileExportStore().message).toBe("");
  });

  it("does not carry a delivery receipt into a different workspace session", async () => {
    const { request } = await review(page);
    await selectRows(0);
    let finish!: (reply: unknown) => void;
    request.mockResolvedValueOnce(page).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await body().get(confirm).trigger("click");
    await flushPromises();
    expect(useFileExportStore().pendingCount).toBe(1);
    useWorkspaceSessionStore().activeWorkspaceId = sessionId;
    await wrapper.setProps({ workspaceScope: "scope:2" });
    finish(receipt);
    await flushPromises();
    expect(body().find(outcome).exists()).toBe(false);
    expect(useFileExportStore().pendingCount).toBe(0);
    expect(useFileExportStore().message).toBe("");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("does not send an export if the filtered-out document cannot be granted", async () => {
    const { request } = await review(page, []);
    await selectRows(0);
    request.mockResolvedValueOnce({ nextCursor: null, topologyRevision: 9, entries: [] });
    await body().get(confirm).trigger("click");
    await flushPromises();
    expect(body().get('[role="alert"]').text()).toContain("刷新");
    expect(request).toHaveBeenCalledTimes(2);
    expect(body().find(confirm).exists()).toBe(false);
  });

  it("never carries an earlier page selection into the next page", async () => {
    const first = Array.from({ length: 50 }, (_, i) => ({ ...pin, linkId: `a-${i}` }));
    const { request } = await review({ ...page, total: 51, items: first });
    await body().get(select).setValue(true);
    request.mockResolvedValueOnce({ ...page, total: 51, offset: 50 });
    await body().get('[data-testid="record-pins-next"]').trigger("click");
    await flushPromises();
    expect(body().get(preview).attributes("disabled")).toBeDefined();
    expect((body().get(select).element as HTMLInputElement).checked).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("rechecks the exact use on the second page and opens only its fixed bytes with the existing grant", async () => {
    const first = Array.from({ length: 50 }, (_, i) => ({ ...pin, linkId: `other-${i}`, recordId: `record-${i}` }));
    const { request } = await review({ ...page, total: 51, items: first });
    const last = { ...page, total: 51, offset: 50 };
    expect(request).toHaveBeenCalledWith("document.recordPinsRequested", {
      recordScope: recordSource.scope, labelFields: recordSource.labelFields, offset: 0, limit: 50,
    });
    expect(body().findAll(row)).toHaveLength(50);
    request.mockResolvedValueOnce(last).mockResolvedValueOnce(last)
      .mockResolvedValueOnce({ action: "open", entryHandle: "visible" });
    await body().get('[data-testid="record-pins-next"]').trigger("click");
    await flushPromises();
    expect(body().findAll(row)).toHaveLength(1);
    const text = body().get(row).text();
    for (const label of ["A-101", "东区签收", "来源", "东区/金额.json", "固定 V1", "当前 V2"]) expect(text).toContain(label);
    await body().get(open).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenNthCalledWith(3, "document.recordPinsRequested", expect.objectContaining({ offset: 50, limit: 1 }));
    expect(request).toHaveBeenLastCalledWith("document.openRequested", {
      documentId, revisionId, mode: "revision", entryHandle: "visible",
    });
    expect(body().find('[role="alert"]').exists()).toBe(false);
    wrapper.getComponent(RecordPinsDialog).getComponent(NModal).vm.$emit("update:show", false);
    expect(wrapper.emitted("intent")).toHaveLength(1);
  });

  it("names the fixed version on both actions for identical record titles and paths", async () => {
    const draftId = "44444444-4444-4444-8444-444444444444";
    const effective = { ...pin.versions.effective!, revisionOrdinal: 3 };
    const draft: RecordPin = {
      ...pin, linkId: "link-2", recordId: "rec-2", revisionId: draftId,
      versions: {
        ...pin.versions, effective,
        pinned: { revisionId: draftId, kind: "autosave", formalVersion: null, revisionOrdinal: 2, localSequence: null },
      },
    };
    await review({ ...page, total: 2, items: [
      { ...pin, versions: { ...pin.versions, effective } }, draft,
    ] });
    const rows = body().findAll(row);
    for (const action of [open, deliver]) {
      const labels = rows.map(item => item.get(action).attributes("aria-label"));
      expect(labels[0]).toContain("固定 V1");
      expect(labels[1]).toContain("固定 r2");
      for (const label of labels) {
        expect(label).toContain("A-101");
        expect(label).toContain(visible.relativePath);
        expect(label).not.toContain("V2");
      }
    }
  });

  it("exports only the rechecked pin via a fresh off-page grant and waits for the delivery receipt", async () => {
    const { request } = await review(page, []);
    let finish!: (receipt: unknown) => void;
    request.mockResolvedValueOnce({ nextCursor: null, entries: [{ ...visible, entryHandle: "fresh" }] })
      .mockResolvedValueOnce(page)
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await body().get(deliver).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenNthCalledWith(3, "document.recordPinsRequested",
      expect.objectContaining({ offset: 0, limit: 1, recordScope: recordSource.scope }));
    expect(request).toHaveBeenNthCalledWith(4, "document.transferRequested", {
      action: "exportRevision", entryHandle: "fresh", documentId, revisionId,
    });
    expect(body().get(open).attributes("disabled")).toBeDefined();
    expect(body().get(deliver).attributes("disabled")).toBeDefined();
    expect(body().find('[data-testid="record-pin-outcome"]').exists()).toBe(false);
    finish({ action: "exportRevision", entryHandle: "fresh", revisionId, count: 1, fileName: "金额 (V1).json" });
    await flushPromises();
    expect(body().get(row).get('[data-testid="record-pin-outcome"]').text()).toContain("金额 (V1).json");
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("refuses export after a change to the fixed revision, even if the original still exists", async () => {
    const { request } = await review(page);
    const revisionId = "44444444-4444-4444-8444-444444444444";
    request.mockResolvedValueOnce({
      ...page, items: [{ ...pin, revisionId, versions: {
        ...pin.versions, pinned: { ...pin.versions.pinned!, revisionId },
      } }],
    });
    await body().get(deliver).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledTimes(2);
    expect(body().find(deliver).exists()).toBe(false);
    expect(body().get('[role="alert"]').text()).toContain("刷新");
  });

  it("retires the export action and reloads the same table query on an expired handle", async () => {
    const { request } = await review(page);
    request.mockResolvedValueOnce(page)
      .mockRejectedValueOnce(Object.assign(Error("expired"), { code: "DOCUMENT_HANDLE_EXPIRED" }));
    await body().get(deliver).trigger("click");
    await flushPromises();
    expect(body().get('[role="alert"]').text()).toContain("授权已失效");
    expect(body().find(deliver).exists()).toBe(false);
    await body().get('[data-testid="record-pins-refresh"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({ query: { recordScope: recordSource.scope, cursor: null } });
  });

  it.each(["DOCUMENT_HANDLE_EXPIRED", "DOCUMENT_HANDLE_INVALID"])(
    "offers a scoped refresh instead of reusing a stale file grant (%s)", async code => {
      const { request, store } = await review(page);
      request.mockResolvedValueOnce(page).mockRejectedValueOnce(Object.assign(Error("private-path"), { code }));
      await body().get(open).trigger("click");
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(3);
      const warning = body().get('[role="alert"]').text();
      expect(warning).toContain("授权已失效");
      expect(warning).not.toContain("private-path");
      expect(body().find(open).exists()).toBe(false);
      await body().get('[data-testid="record-pins-refresh"]').trigger("click");
      await flushPromises();
      expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({ query: { recordScope: recordSource.scope, cursor: null } });
      expect(store.listPhase).toBe("loading");
      expect(request).toHaveBeenCalledTimes(3);
    },
  );

  it("reauthorizes a filtered-out original before rechecking the pin, then restores the scoped file list", async () => {
    const { request, store } = await review(page, []);
    request.mockResolvedValueOnce({ nextCursor: null, entries: [{ ...visible, entryHandle: "fresh" }] })
      .mockResolvedValueOnce(page).mockRejectedValueOnce(new Error("unreadable revision"));
    await body().get(open).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenNthCalledWith(2, "document.listRequested", expect.objectContaining({
      query: expect.objectContaining({ filters: [{ field: "documentId", operator: "eq", value: documentId }], limit: 1 }),
    }));
    expect(request).toHaveBeenNthCalledWith(3, "document.recordPinsRequested", expect.objectContaining({ offset: 0, limit: 1 }));
    expect(request).toHaveBeenCalledTimes(4);
    expect(request).toHaveBeenLastCalledWith("document.openRequested", { documentId, revisionId, mode: "revision", entryHandle: "fresh" });
    expect(body().get('[role="alert"]').text()).toContain("无法打开固定修订");
    wrapper.getComponent(RecordPinsDialog).getComponent(NModal).vm.$emit("update:show", false);
    await flushPromises();
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({ query: { recordScope: recordSource.scope, cursor: null } });
    expect(store.listPhase).toBe("loading");
  });

  it("keeps unavailable pins and originals distinguishable without any open action", async () => {
    await review({ ...page, total: 2, items: [
      { ...pin, versions: { ...pin.versions, pinned: null } },
      { ...pin, linkId: "link-2", role: "output", versions: { relativePath: null, pinned: null, effective: null } },
    ] });
    const rows = body().findAll(row);
    expect(rows[0]!.text()).toContain("固定版不可用");
    expect(rows[1]!.text()).toContain("原件不可用");
    expect(body().find(select).exists()).toBe(false);
    expect(body().find(deliver).exists()).toBe(false);
    expect(body().find(open).exists()).toBe(false);
    expect(body().find(compare).exists()).toBe(false);
  });

  it("shows zero differences only for a complete, matching empty result", async () => {
    await review({ ...page, total: 0, items: [] });
    expect(body().get('[data-testid="record-pins"]').text()).toContain("没有版本不同");
  });

  it.each([
    { ...page, version: "set-b" }, { ...page, topologyRevision: 10 }, { ...page, items: [] },
    { ...page, items: [pin, pin], total: 2 },
    { ...page, items: [{ ...pin, revisionId: effectiveRevisionId }] },
    { ...page, items: [{ ...pin, versions: { ...pin.versions, pinned: pin.versions.effective } }] },
  ])("rejects an inconsistent initial result %#", async result => {
    const { store } = await review(result);
    expect(body().find(row).exists()).toBe(false);
    expect(body().get('[role="alert"]').text()).toContain("刷新");
    await body().get('[data-testid="record-pins-refresh"]').trigger("click");
    expect(store.recordSummary).toBeNull();
  });

  it.each(["role", "record", "title", "file", "version", "history", "failure", "session", "reload", "labels", "close"])(
    "never opens a stale choice after %s", async change => {
      const { request, store } = await review(page);
      let resolve!: (data: unknown) => void;
      let reject!: (error: Error) => void;
      request.mockReturnValueOnce(new Promise((accept, fail) => { resolve = accept; reject = fail; }));
      await body().get(open).trigger("click");
      if (change === "session") await wrapper.setProps({ workspaceScope: "scope:2" });
      if (change === "labels") await wrapper.setProps({ resolveRecordLabels: () => [] });
      if (change === "reload") {
        store.beginLoad({ clearPage: true });
        store.setPage([], null, 10, false, false, summary);
      }
      if (change === "close") wrapper.getComponent(RecordPinsDialog).getComponent(NModal).vm.$emit("update:show", false);
      if (change === "failure") reject(new Error("interrupted"));
      else resolve({
        ...page, version: change === "version" ? "set-b" : page.version,
        topologyRevision: change === "history" ? 10 : page.topologyRevision,
        items: [{
          ...pin, role: change === "role" ? "output" : pin.role, recordId: change === "record" ? "rec-2" : pin.recordId,
          title: change === "title" ? "A-102" : pin.title, documentId: change === "file" ? effectiveRevisionId : documentId,
        }],
      });
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(2);
      expect(body().find(row).exists()).toBe(false);
      if (change !== "session" && change !== "close") expect(body().get('[role="alert"]').text()).toContain("刷新");
    },
  );

  it("compares the selected pin on the second page and restores focus to its list button", async () => {
    const first = Array.from({ length: 50 }, (_, i) => ({ ...pin, linkId: `other-${i}`, recordId: `record-${i}` }));
    const { request } = await review({ ...page, total: 52, items: first });
    const other = {
      ...pin, linkId: "preceding-link", recordId: "preceding-record", revisionId: newerRevisionId,
      versions: { ...pin.versions, pinned: { ...pin.versions.pinned!, revisionId: newerRevisionId } },
    };
    const secondPage = { ...page, total: 52, offset: 50, items: [other, pin] };
    const checkedPin = { ...page, total: 52, offset: 51 };
    request.mockResolvedValueOnce(secondPage).mockResolvedValueOnce(checkedPin)
      .mockResolvedValueOnce(readyDiff(visible.entryHandle)).mockResolvedValueOnce(emptyDiffPage).mockResolvedValueOnce({});
    await body().get('[data-testid="record-pins-next"]').trigger("click");
    await flushPromises();
    await body().findAll(row)[1]!.get(compare).trigger("click");
    await flushPromises();

    expect(request).toHaveBeenNthCalledWith(3, "document.recordPinsRequested", {
      recordScope: recordSource.scope, labelFields: recordSource.labelFields, offset: 51, limit: 1,
    });
    expect(request).toHaveBeenNthCalledWith(4, "document.diffRequested", {
      entryHandle: visible.entryHandle, historicalRevisionId: revisionId,
      expectedEffectiveRevisionId: effectiveRevisionId, operationId: expect.any(String),
    });
    expect(request).toHaveBeenNthCalledWith(5, "document.diffPageRequested", { sessionId, cursor: null, limit: 50 });
    const panel = body().get(comparison);
    expect(panel.get('[data-testid="diff-result"]').text()).not.toBe("");
    await panel.get('[data-testid="record-pin-return"]').trigger("click");
    await flushPromises();

    expect(request).toHaveBeenNthCalledWith(6, "document.diffCloseRequested", { sessionId });
    expect(request).toHaveBeenCalledTimes(6);
    expect(body().find(comparison).exists()).toBe(false);
    expect(document.activeElement).toBe(body().findAll(row)[1]!.get(compare).element);
  });

  it("rechecks export after returning from comparison and refuses when only the current revision changed", async () => {
    const { request } = await review(page);
    request.mockResolvedValueOnce(page).mockResolvedValueOnce(readyDiff(visible.entryHandle))
      .mockResolvedValueOnce(emptyDiffPage).mockResolvedValueOnce({});
    await body().get(compare).trigger("click");
    await flushPromises();
    const panel = body().get(comparison);
    expect(panel.find('[data-testid="diff-details"]').exists()).toBe(true);
    await panel.get('[data-testid="record-pin-return"]').trigger("click");
    await flushPromises();

    request.mockClear().mockResolvedValueOnce({
      ...page,
      items: [{
        ...pin,
        versions: {
          ...pin.versions,
          effective: { ...pin.versions.effective!, revisionId: newerRevisionId, formalVersion: 3, revisionOrdinal: 3 },
        },
      }],
    });
    await body().get(row).get(deliver).trigger("click");
    await flushPromises();

    expect(request).toHaveBeenCalledWith("document.recordPinsRequested", {
      recordScope: recordSource.scope, labelFields: recordSource.labelFields, offset: 0, limit: 1,
    });
    expect(request).not.toHaveBeenCalledWith("document.transferRequested", expect.anything());
    expect(body().get('[role="alert"]').text()).toContain("文件版本已变化");
    expect(body().find(deliver).exists()).toBe(false);
  });

  it("reauthorizes an original hidden by filters before comparing and closes the resulting session", async () => {
    const { request } = await review(page, []);
    const entryHandle = "fresh";
    request.mockResolvedValueOnce({ nextCursor: null, entries: [{ ...visible, entryHandle }] })
      .mockResolvedValueOnce(page).mockResolvedValueOnce(readyDiff(entryHandle))
      .mockResolvedValueOnce(emptyDiffPage).mockResolvedValueOnce({});
    await body().get(compare).trigger("click");
    await flushPromises();

    expect(request).toHaveBeenNthCalledWith(2, "document.listRequested", expect.objectContaining({
      query: expect.objectContaining({ filters: [{ field: "documentId", operator: "eq", value: documentId }], limit: 1 }),
    }));
    expect(request).toHaveBeenNthCalledWith(3, "document.recordPinsRequested", expect.objectContaining({ offset: 0, limit: 1 }));
    expect(request).toHaveBeenNthCalledWith(4, "document.diffRequested", {
      entryHandle, historicalRevisionId: revisionId, expectedEffectiveRevisionId: effectiveRevisionId,
      operationId: expect.any(String),
    });
    await body().get(comparison).get('[data-testid="diff-close"]').trigger("click");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("document.diffCloseRequested", { sessionId });
    expect(body().find(comparison).exists()).toBe(false);
    expect(document.activeElement).toBe(body().get(compare).element);
  });

  it.each(["DOCUMENT_HANDLE_EXPIRED", "DOCUMENT_HANDLE_INVALID"])(
    "retires a failed comparison and refreshes the record scope for %s", async code => {
      const { request, store } = await review(page);
      request.mockResolvedValueOnce(page).mockRejectedValueOnce(Object.assign(Error("private-path"), { code }));
      await body().get(compare).trigger("click");
      await flushPromises();
      expect(request).toHaveBeenNthCalledWith(3, "document.diffRequested",
        expect.objectContaining({ entryHandle: visible.entryHandle }));
      expect(body().text()).toContain("原件授权已失效");
      expect(body().text()).not.toContain("private-path");
      expect(body().find(comparison).exists()).toBe(false);
      expect(body().find(compare).exists()).toBe(false);
      expect(body().find(deliver).exists()).toBe(false);
      await body().get('[data-testid="record-pins-refresh"]').trigger("click");
      await flushPromises();
      expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
        query: { recordScope: recordSource.scope, cursor: null },
      });
      expect(store.listPhase).toBe("loading");
      expect(request).toHaveBeenCalledTimes(3);
    },
  );

  it("blocks a comparison without a grant and does not open either version", async () => {
    const { request } = await review(page, [{ ...visible, capabilities: [] }]);
    await body().get(compare).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledTimes(1);
    expect(body().get('[role="alert"]').text()).toContain("权限");
    expect(body().find(comparison).exists()).toBe(false);
    await body().get('[data-testid="record-pins-refresh"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
      query: { recordScope: recordSource.scope, cursor: null },
    });
  });

  it("does not announce equality before the first page is verified or after it fails", async () => {
    const { request } = await review(page);
    let finish!: (value: unknown) => void;
    request.mockResolvedValueOnce(page).mockResolvedValueOnce(readyDiff(visible.entryHandle))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce({});
    await body().get(compare).trigger("click");
    await flushPromises();
    const panel = body().get(comparison);
    expect(panel.find('[data-testid="diff-details"]').exists()).toBe(false);
    finish({ outcome: "failure", failure: "stale", page: null });
    await flushPromises();
    expect(panel.get('[data-testid="diff-result"]').text()).toContain("刷新关联原件");
    expect(panel.find('[data-testid="diff-details"]').exists()).toBe(false);
    expect(request).toHaveBeenLastCalledWith("document.diffCloseRequested", { sessionId });
    await panel.get('[data-testid="record-pins-refresh"]').trigger("click");
    expect(wrapper.emitted("intent")?.at(-1)?.[0]).toMatchObject({
      query: { recordScope: recordSource.scope, cursor: null },
    });
    expect(request).toHaveBeenCalledTimes(5);
  });

  it("retires a ready session if the workspace changes while loading the first page", async () => {
    const { request } = await review(page);
    let finish!: (value: unknown) => void;
    request.mockResolvedValueOnce(page).mockResolvedValueOnce(readyDiff(visible.entryHandle))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce({});
    await body().get(compare).trigger("click");
    await flushPromises();
    await wrapper.setProps({ workspaceScope: "scope:2" });
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("document.diffCloseRequested", { sessionId });
    finish(emptyDiffPage);
    await flushPromises();
    expect(body().find(comparison).exists()).toBe(false);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it("does not compare after the pin's current revision changes during recheck", async () => {
    const { request } = await review(page);
    request.mockResolvedValueOnce({
      ...page,
      items: [{
        ...pin, versions: { ...pin.versions, effective: { revisionId: newerRevisionId, kind: "formal",
          formalVersion: 3, revisionOrdinal: 3, localSequence: null } },
      }],
    });
    await body().get(compare).trigger("click");
    await flushPromises();

    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith("document.recordPinsRequested", expect.objectContaining({ offset: 0, limit: 1 }));
    expect(body().find(comparison).exists()).toBe(false);
    expect(body().get('[role="alert"]').text()).toContain("刷新");
  });

  it("ignores an expired grant reply after leaving its comparison", async () => {
    const { request } = await review(page);
    let reject!: (reason: Error) => void;
    request.mockResolvedValueOnce(page)
      .mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }))
      .mockResolvedValueOnce({});
    await body().get(compare).trigger("click");
    await flushPromises();
    await body().get(comparison).get('[data-testid="record-pin-return"]').trigger("click");
    await flushPromises();
    reject(Object.assign(Error("expired"), { code: "DOCUMENT_HANDLE_EXPIRED" }));
    await flushPromises();
    expect(body().find('[data-testid="record-pins-refresh"]').exists()).toBe(false);
    expect(document.activeElement).toBe(body().get(compare).element);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("releases a ready session queued beyond the renderer timeout after returning to the pins", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let receive!: (event: { readonly data: unknown }) => void;
    const postMessage = vi.fn();
    const bridge = createHostBridge({
      timeoutMs: 30_000,
      webview: {
        postMessage,
        addEventListener: (_, listener) => { receive = listener; },
        removeEventListener: vi.fn(),
      },
    });
    bridge.start();
    setHostBridgeForTesting(bridge);
    try {
      const { request } = await review(page);
      request.mockResolvedValueOnce(page);
      await body().get(compare).trigger("click");
      await flushPromises();
      const [start] = postMessage.mock.calls[0]!;
      expect(start.type).toBe("document.diffRequested");
      await vi.advanceTimersByTimeAsync(30_100);
      await body().get(comparison).get('[data-testid="record-pin-return"]').trigger("click");
      await flushPromises();
      receive({ data: { type: "document.diffCompleted", requestId: start.requestId, payload: readyDiff(visible.entryHandle) } });
      await flushPromises();
      expect(postMessage.mock.calls.map(([message]) => message.type)).toEqual([
        "document.diffRequested", "document.diffCancelRequested", "document.diffCloseRequested",
      ]);
      const [cancel] = postMessage.mock.calls[1]!;
      const [close] = postMessage.mock.calls[2]!;
      expect(cancel.payload.operationId).toBe(start.payload.operationId);
      expect(close.payload).toEqual({ sessionId });
      receive({ data: { type: "document.diffCancelCompleted", requestId: cancel.requestId,
        payload: { entryHandle: visible.entryHandle, cancelled: false } } });
      receive({ data: { type: "document.diffCloseCompleted", requestId: close.requestId, payload: { sessionId } } });
      await flushPromises();
      expect(body().find(comparison).exists()).toBe(false);
    } finally {
      bridge.stop();
      setHostBridgeForTesting(null);
      vi.useRealTimers();
    }
  });

  it("cancels a pending comparison and releases a late session without paging it", async () => {
    const { request } = await review(page);
    let resolve!: (data: unknown) => void;
    request.mockResolvedValueOnce(page)
      .mockReturnValueOnce(new Promise(accept => { resolve = accept; }))
      .mockResolvedValueOnce({}).mockResolvedValueOnce({});
    await body().get(compare).trigger("click");
    await flushPromises();
    const operationId = (request.mock.calls[2]?.[1] as { operationId: string }).operationId;
    expect(operationId).toEqual(expect.any(String));
    await body().get(comparison).get('[data-testid="diff-cancel"]').trigger("click");
    await flushPromises();
    expect(request).toHaveBeenNthCalledWith(4, "document.diffCancelRequested", { entryHandle: visible.entryHandle, operationId });
    expect(body().find(comparison).exists()).toBe(false);
    expect(document.activeElement).toBe(body().get(compare).element);

    resolve(readyDiff(visible.entryHandle));
    await flushPromises();
    expect(request).toHaveBeenNthCalledWith(5, "document.diffCloseRequested", { sessionId });
    expect(request).toHaveBeenCalledTimes(5);
    expect(body().find(comparison).exists()).toBe(false);
  });

});
