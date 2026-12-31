import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { useDocumentWorkspaceStore, type DocumentEntry } from "@/stores/documentWorkspaceStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";
import { useTableAdminService } from "@/services/tableAdminService";
import { setWorkspaceV2UiPort } from "@/services/workspaceV2UiPort";
import { useHostBridge } from "@/services/bridgeContext";
import FileWorkspaceView from "./FileWorkspaceView.vue";

function source(relativePath: string, index: number): DocumentEntry {
  const suffix = String(index).padStart(12, "0");
  return {
    documentId: "aaaa1111-1111-4111-8111-" + suffix,
    effectiveRevisionId: "bbbb1111-1111-4111-8111-" + suffix,
    entryHandle: "grant-" + index, availability: "available", capabilities: ["history", "diff"],
    displayName: relativePath.split("/").at(-1)!, relativePath, extension: "txt", mimeType: "text/plain",
    sizeBytes: 10, effectiveRevisionCreatedAt: "2026-12-20T00:00:00Z", status: "active",
    formalVersion: index === 1 ? null : 1, versionLabel: index === 1 ? "r8" : "V1",
  };
}

const element = (id: string) => new DOMWrapper(document.querySelector<HTMLElement>(`[data-testid="document-ledger-${id}"]`)!);
const submit = () => element("confirm").element as HTMLButtonElement;
const catalog = { tables: ["tbl_new"], displayNames: { tbl_new: "合同台账" }, createdTableId: "tbl_new" };
async function setup() {
  const session = useWorkspaceSessionStore();
  session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
  session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
  session.sessionEpoch = 7;
  session.writable = true;
  const files = ["华东/001.txt", "华南/001.txt", "未选.txt"].map(source);
  const store = useDocumentWorkspaceStore();
  const workspace = useWorkspaceStore();
  const request = vi.spyOn(useHostBridge(), "request").mockResolvedValue(catalog);
  const tables = useTableAdminService();
  setWorkspaceV2UiPort({ request: vi.fn().mockResolvedValue({ folders: [] }) });
  const wrapper = mount(FileWorkspaceView, {
    attachTo: document.body, global: { stubs: { transition: false } },
    props: { workspaceScope: "work:7", createFromDocuments: tables.createFromDocuments },
  });
  store.setEntries(files);
  await flushPromises();
  store.selectAt(1);
  store.selectAt(0, { toggle: true });
  await flushPromises();
  const open = async () => {
    await wrapper.get('[data-testid="file-create-ledger"]').trigger("click");
    await flushPromises();
  };
  return { wrapper, session, files, store, workspace, request, open };
}

describe("creating a ledger from selected documents", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    vi.restoreAllMocks();
    setWorkspaceV2UiPort(null);
    document.body.replaceChildren();
  });

  it("previews without writing and navigates once to the authority's table with just the reviewed pins", async () => {
    const { wrapper, files, workspace, request, open } = await setup();
    try {
      await open();
      expect(element("dialog").text()).toContain("华南/001.txt");
      expect(element("dialog").text()).not.toContain("未选");
      await element("cancel").trigger("click");
      await flushPromises();
      expect(request).not.toHaveBeenCalled();
      await open();
      await element("name").get("input").setValue("  合同台账  ");
      submit().click();
      submit().click();
      await flushPromises();
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith("tableAdmin.createFromDocumentsRequested", {
        displayName: "合同台账",
        documentSource: { language: "zh-CN", items: files.slice(0, 2).map(file => ({
          documentId: file.documentId, expectedRevisionId: file.effectiveRevisionId,
          expectedPath: file.relativePath, versionLabel: file.versionLabel,
        })) },
      });
      expect(workspace.displayNames).toEqual(catalog.displayNames);
      expect(wrapper.emitted("openLedger")).toEqual([["tbl_new"]]);
    } finally { wrapper.unmount(); }
  });

  it("keeps the preview fixed and prevents a changed selection, unsupported file or 101 files from slipping through", async () => {
    const { wrapper, store, files, request, open } = await setup();
    try {
      await open();
      store.selectAt(2);
      await flushPromises();
      expect(submit().disabled).toBe(true);
      expect(element("dialog").text()).toContain("华东/001.txt");
      await element("cancel").trigger("click");
      store.setEntries([{ ...files[0]!, mimeType: "application/zip" }]);
      store.selectAt(0);
      await flushPromises();
      await open();
      expect(wrapper.text()).toContain("华东/001.txt");
      expect(wrapper.text()).toContain("固定版本");
      store.setEntries(Array.from({ length: 101 }, (_, i) => source(i + ".txt", i)));
      store.selectAllVisible();
      await flushPromises();
      await open();
      expect(wrapper.text()).toContain("100");
      expect(store.selectedHandles.length).toBe(101);
      expect(request).not.toHaveBeenCalled();
    } finally { wrapper.unmount(); }
  });

  it("checks the selected path's UTF-8 byte limit before opening the ledger", async () => {
    const { wrapper, store, request, open } = await setup();
    try {
      const folder = ("文".repeat(82) + "/").repeat(20);
      const fits = folder + "a".repeat(56) + ".txt";
      const over = folder + "b".repeat(57) + ".txt";
      expect(new TextEncoder().encode(fits)).toHaveLength(5000);
      expect(new TextEncoder().encode(over)).toHaveLength(5001);
      store.setEntries([source(fits, 0), source(over, 1)]);
      store.selectAllVisible();
      await flushPromises();
      await open();
      expect(document.querySelector('[data-testid="document-ledger-dialog"]')).toBeNull();
      expect(wrapper.text()).toContain("第 2 项");
      expect(wrapper.text()).toContain("缩短路径");
      expect(wrapper.text()).toContain("取消选择");
      expect(store.selectedHandles).toHaveLength(2);
      expect(request).not.toHaveBeenCalled();

      store.selectAt(0);
      await flushPromises();
      await open();
      expect(element("dialog").text()).toContain(fits);
      expect(submit().disabled).toBe(false);
      expect(request).not.toHaveBeenCalled();
    } finally { wrapper.unmount(); }
  });

  it("lets users correct a name conflict but blocks resubmission after an unconfirmed result", async () => {
    const { wrapper, request, open } = await setup();
    try {
      request.mockRejectedValueOnce(Object.assign(new Error(), { code: "TABLE_NAME_DUPLICATE" }))
        .mockResolvedValueOnce({ ...catalog, createdTableId: "tbl_other" });
      await open();
      submit().click();
      await flushPromises();
      expect(element("dialog").text()).toContain("同名");
      expect(submit().disabled).toBe(true);
      await element("name").get("input").setValue("合同台账");
      submit().click();
      await flushPromises();
      expect(element("dialog").text()).toContain("查看");
      expect(submit().disabled).toBe(true);
      expect(request).toHaveBeenCalledTimes(2);
      expect(wrapper.emitted("openLedger")).toBeUndefined();
    } finally { wrapper.unmount(); }
  });

  it.each([
    ["TABLE_DOCUMENT_SOURCE_CHANGED", "重新选择"],
    ["TABLE_DOCUMENT_PIN_UNAVAILABLE", "无法读取"],
  ])("holds a stale preview after %s and prevents writes in read-only mode", async (code, message) => {
    const { wrapper, request, session, open } = await setup();
    try {
      session.writable = false;
      await flushPromises();
      expect(wrapper.get<HTMLButtonElement>('[data-testid="file-create-ledger"]').element.disabled).toBe(true);
      session.writable = true;
      await flushPromises();
      request.mockRejectedValueOnce(Object.assign(new Error(), { code }));
      await open();
      submit().click();
      await flushPromises();
      expect(element("dialog").text()).toContain(message);
      expect(submit().disabled).toBe(true);
      expect(request).toHaveBeenCalledTimes(1);
      expect(wrapper.emitted("openLedger")).toBeUndefined();
    } finally { wrapper.unmount(); }
  });

  it("keeps an unconfirmed ledger visible across preview dismissal and file view remount", async () => {
    const { wrapper, request, session, open, workspace, store } = await setup();
    try {
      request.mockRejectedValueOnce(Object.assign(new Error(), { code: "SCHEMA_LIFECYCLE_TIMEOUT" }));
      await open();
      await element("name").get("input").setValue("合同台账");
      submit().click();
      await flushPromises();
      await element("cancel").trigger("click");
      await flushPromises();
      expect(wrapper.text()).toContain("合同台账");
      expect(wrapper.text()).toContain("重新打开工作区");
      expect(workspace.collections).toEqual([]);
      await open();
      expect(document.querySelector('[data-testid="document-ledger-dialog"]')).toBeNull();
    } finally { wrapper.unmount(); }
    const next = mount(FileWorkspaceView, {
      attachTo: document.body, global: { stubs: { transition: false } },
      props: { workspaceScope: "work:7", createFromDocuments: useTableAdminService().createFromDocuments },
    });
    try {
      store.setEntries([source("华东/001.txt", 0)]);
      store.selectAt(0);
      await flushPromises();
      const create = () => next.get<HTMLButtonElement>('[data-testid="file-create-ledger"]');
      expect(next.text()).toContain("合同台账");
      expect(create().element.disabled).toBe(true);
      expect(request).toHaveBeenCalledTimes(1);

      session.sessionEpoch++;
      workspace.setCollections([{ collection: "tbl_new" }], catalog.displayNames);
      await flushPromises();
      expect(create().element.disabled).toBe(false);
      await create().trigger("click");
      await flushPromises();
      await element("name").get("input").setValue("合同台账");
      expect(element("dialog").text()).toContain("同名");
      expect(submit().disabled).toBe(true);
      expect(request).toHaveBeenCalledTimes(1);
    } finally { next.unmount(); }
  });

  it.each([false, true])("guards an interrupted ledger after a failed switch (late reply: %s)", async lateReply => {
    const { wrapper, session, request, open, workspace } = await setup();
    try {
      let resolve!: (value: typeof catalog) => void;
      request.mockReturnValueOnce(new Promise<typeof catalog>(done => { resolve = done; }));
      await open();
      await element("name").get("input").setValue("合同台账");
      submit().click();
      expect(session.beginSwitch("22222222-2222-4222-8222-222222222222")).toBe(true);
      session.failSwitch("PROTECTION_FAILED");
      await flushPromises();
      const create = () => wrapper.get<HTMLButtonElement>('[data-testid="file-create-ledger"]');
      expect(create().element.disabled).toBe(true);
      expect(wrapper.text()).toContain("尚未确认「合同台账」");
      expect(wrapper.text()).toContain("重新打开工作区");
      expect(request).toHaveBeenCalledTimes(1);
      if (!lateReply) {
        session.sessionEpoch++;
        await flushPromises();
        expect(create().element.disabled).toBe(false);
        expect(workspace.collections).toEqual([]);
        expect(request).toHaveBeenCalledTimes(1);
        return;
      }
      resolve(catalog);
      await flushPromises();
      expect(workspace.displayNames).toEqual(catalog.displayNames);
      expect(wrapper.emitted("openLedger")).toBeUndefined();
      expect(wrapper.text()).toContain("已创建");
      expect(wrapper.text()).toContain("合同台账");
      expect(create().element.disabled).toBe(false);
    } finally { wrapper.unmount(); }
  });

  it("retires an outstanding confirmation when the workspace is reopened", async () => {
    const { wrapper, session, request, open, workspace } = await setup();
    try {
      let resolve!: (value: typeof catalog) => void;
      request.mockReturnValueOnce(new Promise<typeof catalog>(done => { resolve = done; }));
      await open();
      await element("name").get("input").setValue("合同台账");
      submit().click();
      expect(request).toHaveBeenCalledTimes(1);
      session.sessionEpoch++;
      resolve(catalog);
      await flushPromises();
      expect(workspace.collections).toEqual([]);
      expect(wrapper.emitted("openLedger")).toBeUndefined();
      expect(document.querySelector('[data-testid="document-ledger-dialog"]')).toBeNull();
    } finally { wrapper.unmount(); }
  });
});
