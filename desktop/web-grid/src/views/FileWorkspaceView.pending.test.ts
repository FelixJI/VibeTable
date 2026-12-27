import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileDocumentSummary, PendingFileChange } from "@/contracts/workspaceV2Bridge";
import { setWorkspaceV2UiPort } from "@/services/workspaceV2UiPort";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { useWorkspaceProtectionStore } from "@/stores/workspaceProtectionStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import FileWorkspaceView from "./FileWorkspaceView.vue";

const name = "保修单003.json";
function original(index: number, folder: string): FileDocumentSummary {
  return {
    contractVersion: "2.0",
    documentId: `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`,
    effectiveRevisionId: `22222222-2222-4222-8222-${String(index).padStart(12, "0")}`,
    relativePath: `${folder}/${name}`, displayName: name, extension: "json",
    mimeType: "application/json", sizeBytes: 10, status: "active",
    formalVersion: index, effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z",
  };
}
const old = original(1, "往年/书房");
const current = original(2, "今年/书房");
const unrelated = { ...original(3, "卧室"), displayName: "保修单004.json", relativePath: "卧室/保修单004.json" };
const change: PendingFileChange = {
  changeId: "33333333-3333-4333-8333-333333333333",
  relativePath: "新收/保修单003.json", missing: false, observedHash: "observed", observedSize: 10,
  candidateDocumentIds: [old.documentId, current.documentId], reason: "ambiguous",
  createdAt: "2026-08-12T00:00:00Z", updatedAt: "2026-08-12T00:00:00Z",
};
function page(...documents: FileDocumentSummary[]) {
  return { documents, topologyRevision: 8, nextCursor: null };
}

function review(visible = [unrelated], pending = change) {
  const store = useDocumentWorkspaceStore();
  const protection = useWorkspaceProtectionStore();
  const session = useWorkspaceSessionStore();
  session.activeWorkspaceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  session.sessionEpoch = 5;
  const read = vi.fn().mockResolvedValue(page(old, current));
  setWorkspaceV2UiPort({ request: read });
  if (visible[0] === unrelated) store.setQuery("004");
  protection.setPendingFileChanges([pending]);
  protection.operationError = "earlier warning";
  const wrapper = mount(FileWorkspaceView, {
    global: { stubs: { teleport: true, transition: false } },
  });
  store.setPage(visible.map(item => ({
    ...item, entryHandle: item.documentId, capabilities: [], availability: "available",
  })), "keep-this-cursor", 7, false);
  store.selectAt(0);
  const open = () => wrapper.get('[data-testid="pending-file-change-alert"] button').trigger("click");
  const button = (action: string) => wrapper.get<HTMLButtonElement>(`[data-testid="pending-${action}-${pending.changeId}"]`);
  const radio = (item: FileDocumentSummary) => wrapper.get<HTMLInputElement>(`input[type=radio][value="${item.documentId}"]`);
  const decisions = () => wrapper.emitted("workspaceV2Action") ?? [];
  return { store, protection, session, wrapper, read, open, button, radio, decisions };
}

describe("pending file originals", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    setWorkspaceV2UiPort(null);
    document.body.replaceChildren();
  });

  it.each([
    { label: "all", visible: [old, current] },
    { label: "one visible", visible: [old] },
    { label: "filtered out", visible: [unrelated] },
  ])(
    "requires a path choice independent of the browser page ($label)",
    async ({ visible }) => {
      const { store, protection, wrapper, read, open, button, radio, decisions } = review(visible);
      const query = store.query;
      const entries = store.entries;
      await open();
      expect(read).not.toHaveBeenCalled();
      expect(button("move").element.disabled).toBe(true);
      await button("load").trigger("click");
      await flushPromises();
      expect(read).toHaveBeenCalledExactlyOnceWith({
        method: "fileHistory.queryDocuments", purpose: "pendingCandidates",
        params: expect.objectContaining({
          filters: [{ field: "documentId", operator: "in", value: change.candidateDocumentIds }],
          limit: 2, cursor: null,
        }),
      });
      for (const item of [old, current]) {
        const input = radio(item);
        expect(input.element.checked).toBe(false);
        expect(input.element.labels?.[0]?.textContent).toContain(item.relativePath);
        expect(input.element.labels?.[0]?.textContent).toContain(`V${item.formalVersion}`);
      }
      expect(button("move").element.disabled).toBe(true);
      expect(button("copy").element.disabled).toBe(true);
      expect(decisions()).toEqual([]);
      expect(store.entries).toBe(entries);
      expect(store.primaryEntry).toBe(entries[0]);
      expect(store.query).toBe(query);
      expect(store.nextCursor).toBe("keep-this-cursor");
      expect(protection.operationError).toBe("earlier warning");
      expect(wrapper.emitted("intent")).toHaveLength(1);
      await radio(current).setValue();
      read.mockResolvedValueOnce(page(current));
      await button("copy").trigger("click");
      await flushPromises();
      expect(read.mock.calls[1]?.[0].params.filters[0].value).toEqual([current.documentId]);
      expect(decisions()).toEqual([[{
        method: "fileHistory.applyPendingChange",
        params: {
          changeId: change.changeId, action: "copy", documentId: current.documentId,
          expectedEffectiveRevisionId: current.effectiveRevisionId,
        },
      }]]);
      wrapper.unmount();
    },
  );

  it("withholds stale actions while reloading and offers an in-place read-only retry", async () => {
    const { wrapper, open, protection, decisions } = review();
    await open();
    protection.pendingRefresh = "loading";
    await flushPromises();
    expect(wrapper.find(`[data-testid="pending-new-${change.changeId}"]`).exists()).toBe(false);
    protection.pendingRefresh = "failed";
    await flushPromises();
    const retry = wrapper.get<HTMLButtonElement>('[data-testid="pending-refresh-retry"]');
    await retry.trigger("click");
    expect(decisions()).toEqual([[{ method: "fileHistory.listPendingChanges", params: {} }]]);
    const lease = protection.beginOperation("fileHistory.listPendingChanges")!;
    await flushPromises();
    expect(retry.element.disabled).toBe(true);
    const replacement = { ...change, changeId: current.documentId, candidateDocumentIds: [current.documentId] };
    protection.setPendingFileChanges([replacement]);
    protection.finishOperation(lease);
    await flushPromises();
    expect(wrapper.find('[data-testid="pending-refresh-retry"]').exists()).toBe(false);
    expect(wrapper.find(`[data-testid="pending-new-${replacement.changeId}"]`).exists()).toBe(true);
    expect(wrapper.find(`[data-testid="pending-new-${change.changeId}"]`).exists()).toBe(false);
    expect(decisions()).toHaveLength(1);
    const notice = wrapper.get(".pending-changes-modal [role=alert]").text();
    await wrapper.get(`[data-testid="pending-new-${replacement.changeId}"]`).trigger("click");
    expect(decisions()).toHaveLength(2);
    expect(wrapper.get(".pending-changes-modal [role=alert]").text()).not.toBe(notice);
    wrapper.unmount();
  });

  it("rejects unrelated replies and forged choices, and never treats a partial page as a unique original", async () => {
    const { wrapper, read, open, button, radio, decisions } = review();
    read.mockResolvedValueOnce(page(old, unrelated)).mockResolvedValueOnce(page(current));
    await open();
    await button("load").trigger("click");
    await flushPromises();
    expect(wrapper.find("input[type=radio]").exists()).toBe(false);
    expect(button("move").element.disabled).toBe(true);
    expect(button("new").element.disabled).toBe(false);
    expect(button("dismiss").element.disabled).toBe(false);
    await button("load").trigger("click");
    await flushPromises();
    expect(button("copy").element.disabled).toBe(true);
    const input = radio(current);
    input.element.value = unrelated.documentId;
    await input.setValue();
    expect(button("move").element.disabled).toBe(true);
    await button("move").trigger("click");
    expect(decisions()).toEqual([]);
    wrapper.unmount();
  });

  it("pages by bounded ID batches, clears the old selection and checks the last original once on double click", async () => {
    const project = Array.from({ length: 21 }, (_, i) => original(i + 5, `项目/移交/${i}`));
    const candidateDocumentIds = project.map(item => item.documentId);
    const { wrapper, read, open, button, radio, decisions } = review([unrelated], { ...change, candidateDocumentIds });
    const last = project.at(-1)!;
    let complete!: (reply: ReturnType<typeof page>) => void;
    read.mockResolvedValueOnce(page(...project.slice(0, 20).reverse()))
      .mockResolvedValueOnce(page(last))
      .mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    await open();
    await button("load").trigger("click");
    await flushPromises();
    expect(read.mock.calls[0]![0].params.filters[0].value).toEqual(candidateDocumentIds.slice(0, 20));
    expect(wrapper.findAll("input[type=radio]")).toHaveLength(20);
    await radio(project[1]!).setValue();
    await button("next").trigger("click");
    await flushPromises();
    expect(read.mock.calls[1]![0].params.filters[0].value).toEqual([last.documentId]);
    expect(radio(last).element.checked).toBe(false);
    expect(button("move").element.disabled).toBe(true);
    await radio(last).setValue();
    await Promise.all([button("move").trigger("click"), button("move").trigger("click")]);
    expect(read).toHaveBeenCalledTimes(3);
    expect(button("copy").element.disabled).toBe(true);
    expect(decisions()).toEqual([]);
    complete(page(last));
    await flushPromises();
    expect(decisions()).toEqual([[{
      method: "fileHistory.applyPendingChange",
      params: {
        changeId: change.changeId, action: "move", documentId: last.documentId,
        expectedEffectiveRevisionId: last.effectiveRevisionId,
      },
    }]]);
    wrapper.unmount();
  });

  it("requires a fresh choice after a revision or path change, deletion or failed check", async () => {
    const { wrapper, read, open, button, radio, decisions } = review();
    await open();
    for (const changed of [
      { ...current, effectiveRevisionId: unrelated.effectiveRevisionId },
      { ...current, relativePath: "移交/新名.json" },
      { ...current, status: "deleted" as const },
      null,
    ]) {
      await button("load").trigger("click");
      await flushPromises();
      expect(radio(current).element.checked).toBe(false);
      await radio(current).setValue();
      if (changed) read.mockResolvedValueOnce(page(changed));
      else read.mockRejectedValueOnce(new Error("offline"));
      await button("move").trigger("click");
      await flushPromises();
      expect(button("copy").element.disabled).toBe(true);
      expect(wrapper.get(".original-tools [role=alert]").text()).toContain("重新查询");
      expect(decisions()).toEqual([]);
    }
    await button("new").trigger("click");
    expect(decisions()).toEqual([[{
      method: "fileHistory.applyPendingChange",
      params: { changeId: change.changeId, action: "new", documentId: null, expectedEffectiveRevisionId: null },
    }]]);
    wrapper.unmount();
  });

  it("ignores late reads after a refreshed pending change and allows an explicit retry of a hidden single", async () => {
    const { wrapper, protection, read, open, button, decisions } = review([unrelated], { ...change, missing: true });
    let complete!: (reply: ReturnType<typeof page>) => void;
    read.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }))
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValue(page(current));
    await open();
    expect(button("delete").element.disabled).toBe(true);
    await button("load").trigger("click");
    protection.setPendingFileChanges([{ ...change, missing: true, candidateDocumentIds: [current.documentId] }]);
    await wrapper.vm.$nextTick();
    await button("load").trigger("click");
    await flushPromises();
    expect(button("delete").element.disabled).toBe(true);
    await button("load").trigger("click");
    await flushPromises();
    complete(page(old, current));
    await flushPromises();
    expect(wrapper.text()).toContain(current.relativePath);
    expect(wrapper.text()).not.toContain(old.relativePath);
    expect(wrapper.find("input[type=radio]").exists()).toBe(false);
    await button("delete").trigger("click");
    await flushPromises();
    expect(decisions()).toEqual([[{
      method: "fileHistory.applyPendingChange",
      params: {
        changeId: change.changeId, action: "delete", documentId: current.documentId,
        expectedEffectiveRevisionId: current.effectiveRevisionId,
      },
    }]]);
    wrapper.unmount();
  });

  it.each(["dismiss dialog", "replace pending item", "advance session", "refresh revision"])(
    "drops an outstanding confirmation on %s", async scenario => {
      const { wrapper, store, session, protection, read, open, button, radio, decisions } = review([old, current]);
      await open();
      await button("load").trigger("click");
      await flushPromises();
      await radio(current).setValue();
      let complete!: (reply: ReturnType<typeof page>) => void;
      read.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
      await button("copy").trigger("click");
      expect(read).toHaveBeenCalledTimes(2);
      if (scenario === "dismiss dialog") {
        await wrapper.get(".pending-changes-modal .modal-actions button").trigger("click");
        await open();
      } else if (scenario === "replace pending item") {
        protection.setPendingFileChanges([{ ...change, updatedAt: "2026-08-13T00:00:00Z" }]);
      } else if (scenario === "advance session") {
        session.sessionEpoch++;
      } else {
        store.setEntries([{ ...store.entries[1]!, effectiveRevisionId: unrelated.effectiveRevisionId }]);
      }
      complete(page(current));
      await flushPromises();
      expect(decisions()).toEqual([]);
      if (scenario !== "advance session") expect(button("copy").element.disabled).toBe(true);
      expect(protection.operationError).toBe("earlier warning");
      wrapper.unmount();
    },
  );

  it("does not rebind an already visible unique original to a replacement revision", async () => {
    const { wrapper, open, button, decisions, store } = review([old], { ...change, candidateDocumentIds: [old.documentId] });
    await open();
    expect(button("move").element.disabled).toBe(false);
    store.setEntries([{ ...store.entries[0]!, effectiveRevisionId: unrelated.effectiveRevisionId }]);
    await wrapper.vm.$nextTick();
    expect(button("move").element.disabled).toBe(true);
    await button("move").trigger("click");
    expect(decisions()).toEqual([]);
    wrapper.unmount();
  });
});
