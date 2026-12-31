import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { NSelect } from "naive-ui";
import { BridgeOperationError } from "@/bridge/hostBridge";
import type { DocumentMatchItem } from "@/contracts/documentMatches";
import { matchFields } from "@/content/documentMatches";
import { setHostBridgeForTesting, useHostBridge } from "@/services/bridgeContext";
import DocumentMatchDialog from "./DocumentMatchDialog.vue";

const raw = JSON.parse(readFileSync(resolve(import.meta.dirname,
  "../../../../../contracts/schema-v2/fixtures/field-definition.json"), "utf8"));
function field(id: string, type = "text") {
  return { ...raw, logicalType: type, displayName: id, identity: { ...raw.identity, fieldId: id } };
}
const schema = {
  contract: "vibetable.schema.v2", tableId: "orders", displayName: "订单", schemaRevision: "s",
  kind: "base", dataRevision: 4, archivePolicy: { mode: "none", fieldId: null, archivedValue: null },
  fields: [field("hidden"), field("body", "editor"), field("number"), field("batch")], capabilities: [],
};
const source = {
  title: "订单", workspaceScope: "workspace:3", fields: [],
  scope: { tableId: "orders", keyword: "2026", filters: [{ field: "amount", operator: "eq" as const, value: 0 }] },
};
function candidate(n: number): DocumentMatchItem {
  return {
    recordId: "row-" + n, key: "HT-" + n, state: "ready",
    document: {
      documentId: "doc-" + n, revisionId: "rev-" + n, revisionOrdinal: 3,
      formalVersion: 2, localSequence: null, relativePath: "签收/HT-" + n + ".txt", pinnable: true,
    },
  };
}

const ready = (n: number) => Array.from({ length: n }, (_, i) => candidate(i + 1));
const summary = { matchedRecords: 2, linkedRecords: 0, documentCount: 0, version: "scope-1" };
function result(items = ready(2)) {
  return { tableId: "orders", fieldId: "number", recordVersion: summary.version, fileVersion: "head-1",
    activeDocuments: items.length, items };
}
function pendingResponse() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  return { promise, resolve };
}

const confirmReceipt = { status: "applied", applied: 1, changeSetId: "set-1", emittedEvents: ["event"] };
const get = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
const click = async (id: string) => { get(id).click(); await flushPromises(); };
let wrapper: VueWrapper;

function render(count = 2, fieldIds = ["number", "body"]) {
  const mounted = mount(DocumentMatchDialog, {
    attachTo: document.body, props: { source, summary: { ...summary, matchedRecords: count }, fieldIds, readOnly: false },
    global: { stubs: { transition: false } },
  });
  wrapper = mounted;
  return mounted;
}

describe("matching originals from filtered records", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    wrapper?.unmount();
    vi.restoreAllMocks();
    setHostBridgeForTesting(null);
    document.body.replaceChildren();
  });

  it("intersects visible IDs with active logical text, excluding editor lookalikes", () => {
    expect(matchFields(schema, "orders", ["batch", "body", "number"]).map(item => item.value))
      .toEqual(["batch", "number"]);
  });

  it("never writes on preview, page selection, review or cancellation", async () => {
    const items: DocumentMatchItem[] = [...ready(2), {
      recordId: "r3", key: "HT-3", state: "multipleFiles", fileCount: 2, examplePaths: ["a/HT-3.pdf", "b/HT-3.pdf"],
    }, { recordId: "r4", key: "HT-4", state: "missing" }];
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(schema).mockResolvedValueOnce(result(items));
    render(items.length);
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.previewMatches", {
      recordScope: source.scope, fieldId: "number", recordVersion: summary.version,
    });
    expect(document.querySelectorAll('[data-testid="match-select"]')).toHaveLength(2);
    expect(get("match-review").hasAttribute("disabled")).toBe(true);
    expect(get("document-match").textContent).toContain("b/HT-3.pdf");
    await click("match-select-page");
    await click("match-review");
    expect(document.querySelectorAll('[data-testid="match-row"]')).toHaveLength(2);
    expect(get("document-match").textContent).toContain("V2");
    await click("match-back");
    await click("match-close");
    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("sends only checked identities once and accepts an in-flight notification before the receipt", async () => {
    const gate = pendingResponse();
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(schema)
      .mockResolvedValueOnce(result()).mockReturnValueOnce(gate.promise);
    const modal = render();
    await flushPromises();
    modal.findAllComponents(NSelect)[2]!.vm.$emit("update:value", "pinned");
    await click("match-select");
    await click("match-review");
    get("match-confirm").click();
    get("match-confirm").click();
    await modal.setProps({ summary: null });
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenLastCalledWith("recordDocumentLink.applyMatches", {
      preview: { recordScope: source.scope, fieldId: "number", recordVersion: "scope-1" },
      items: [{ recordId: "row-1", documentId: "doc-1", revisionId: "rev-1" }],
      fileVersion: "head-1", versionMode: "pinned", role: "source", idempotencyKey: expect.any(String),
    });
    gate.resolve(confirmReceipt);
    await flushPromises();
    expect(get("match-done").textContent).toContain("1 条记录");
    expect(modal.emitted("settled")).toHaveLength(1);
  });

  it("keeps the preview readable but blocks writing when access changes before confirmation", async () => {
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(schema).mockResolvedValueOnce(result());
    const modal = render();
    await flushPromises();
    await click("match-select");
    await click("match-review");
    await modal.setProps({ readOnly: true });
    expect(get("document-match").textContent).toContain("工作区只读");
    expect(get("match-confirm").hasAttribute("disabled")).toBe(true);
    await click("match-confirm");
    await click("match-back");
    expect(get("match-row").textContent).toContain("签收/HT-1.txt");
    expect(get("match-select").hasAttribute("disabled")).toBe(true);
    expect(get("match-select-page").hasAttribute("disabled")).toBe(true);
    expect(get("match-review").hasAttribute("disabled")).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("distinguishes an unmatched ID with a leading space from an exact match", async () => {
    const items: DocumentMatchItem[] = [candidate(1), { recordId: "r2", key: " HT-1", state: "missing" }];
    vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(schema).mockResolvedValueOnce(result(items));
    render();
    await flushPromises();
    const keys = Array.from(document.querySelectorAll('[data-testid="match-row"] b'), node => node.textContent);
    expect(keys).toContain('" HT-1"');
    expect(new Set(keys).size).toBe(2);
  });

  it.each([
    ["WORKSPACE_READ_ONLY", "工作区只读", false],
    ["MATCH_PROTECTION_FAILED", "保护快照", false],
    ["workspace.protection_response_invalid", "保护快照", false],
    ["workspace.protection_not_writable", "保护快照", false],
    ["BAD_WORKSPACE_SCOPE", "本次关联请求已被拒绝", false],
    ["BAD_PAYLOAD", "本次关联请求已被拒绝", false],
    ["PRODUCT_DATA_FAILED", "无法确认", true],
    ["workspace.session_stale", "无法确认", true],
    ["REQUEST_TIMEOUT", "无法确认", true],
  ] as const)("handles a host error %s without resubmission", async (code, message, refresh) => {
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(schema)
      .mockResolvedValueOnce(result()).mockRejectedValueOnce(new BridgeOperationError({ code, message: "host" }));
    const modal = render();
    await flushPromises();
    await click("match-select");
    await click("match-review");
    await click("match-confirm");
    expect(get("match-problem").textContent).toContain(message);
    expect(get("match-confirm")).toBeNull();
    expect(Boolean(modal.emitted("settled"))).toBe(refresh);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["write failed", { error: { code: "content_model.persistence_failed", message: "failed" } }, "整批未写入"],
    ["lookup failed", { error: { code: "record_document_link.record_lookup_failed", message: "read" } }, "整批未写入"],
    ["read failed", { error: { code: "record_document_link.read_failed", message: "read" } }, "整批未写入"],
    ["partial", { ...confirmReceipt, applied: 2 }, "无法确认"],
    ["missing", null, "无法确认"],
    ["stale", { error: { code: "record_document_link.match_stale", message: "stale" } }, "可能已变化"],
    ["unreadable", { error: { code: "record_document_link.document_lookup_failed", message: "missing" } }, "整批未写入"],
  ] as const)("retires the entire choice after %s without blind retry", async (_name, response, message) => {
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(schema)
      .mockResolvedValueOnce(result()).mockResolvedValueOnce(response);
    render();
    await flushPromises();
    await click("match-select");
    await click("match-review");
    await click("match-confirm");
    expect(get("match-problem").textContent).toContain(message);
    expect(get("match-confirm")).toBeNull();
    expect(get("match-done")).toBeNull();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("distinguishes a rejected request from an earlier use of the same key", async () => {
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(schema)
      .mockResolvedValueOnce(result()).mockResolvedValueOnce({
        error: { code: "content_model.idempotency_conflict", message: "conflict" },
      });
    const modal = render();
    await flushPromises();
    await click("match-select");
    await click("match-review");
    await click("match-confirm");
    const problem = get("match-problem").textContent;
    expect(problem).toContain("本次关联请求已被拒绝");
    expect(problem).toContain("核对之前的提交");
    expect(problem).not.toContain("整批未写入");
    expect(get("match-confirm")).toBeNull();
    expect(get("match-refresh")).not.toBeNull();
    expect(modal.emitted("settled")).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("retires a pending response when visibility changes", async () => {
    const gate = pendingResponse();
    vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(schema).mockReturnValueOnce(gate.promise);
    const modal = render();
    await flushPromises();
    await modal.setProps({ fieldIds: ["body"] });
    gate.resolve(result());
    await flushPromises();
    expect(get("match-problem").textContent).toContain("可能已变化");
    expect(get("match-select")).toBeNull();
  });

  it("never offers the first page of an incomplete response", async () => {
    vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(schema).mockResolvedValueOnce(result());
    render(52);
    await flushPromises();
    expect(get("match-problem")).not.toBeNull();
    expect(get("match-select")).toBeNull();
  });

  it("starts each review at its summary and returns to the candidates being edited", async () => {
    const request = vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(schema)
      .mockResolvedValueOnce(result(ready(101)));
    render(101);
    await flushPromises();
    await click("match-select-page");
    await click("match-next");
    expect(get("match-row").textContent).toContain("HT-51");
    expect(document.activeElement).toBe(get("match-row").parentElement);
    await click("match-select");
    const dialog = get("document-match");
    dialog.scrollTop = 240;
    await click("match-review");
    expect(dialog.scrollTop).toBe(0);
    expect(document.activeElement).toBe(dialog);
    expect(get("match-review-summary").textContent).toContain("51");
    expect(get("match-row").textContent).toContain("HT-1");
    await click("match-next");
    expect(document.querySelectorAll('[data-testid="match-row"]')).toHaveLength(1);
    expect(get("match-row").textContent).toContain("HT-51");
    await click("match-previous");
    dialog.scrollTop = 150;
    await click("match-back");
    expect(dialog.scrollTop).toBe(0);
    expect(get("match-row").textContent).toContain("HT-51");
    expect(get("match-select").matches(":checked")).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps selections across pages, enforces 100 and releases capacity on deselect", async () => {
    vi.spyOn(useHostBridge(), "request").mockResolvedValueOnce(schema).mockResolvedValueOnce(result(ready(101)));
    render(101);
    await flushPromises();
    await click("match-select-page");
    await click("match-next");
    await click("match-select-page");
    await click("match-next");
    expect(get("match-select").hasAttribute("disabled")).toBe(true);
    expect(get("match-select-page").hasAttribute("disabled")).toBe(true);
    await click("match-previous");
    await click("match-select");
    await click("match-next");
    expect(get("match-select").hasAttribute("disabled")).toBe(false);
    await click("match-select");
    await click("match-review");
    expect(get("match-review-summary").textContent).toContain("100");
  });
});
