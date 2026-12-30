import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { NSelect } from "naive-ui";
import { setWorkspaceV2UiPort } from "@/services/workspaceV2UiPort";
import { useDocumentWorkspaceStore } from "@/stores/documentWorkspaceStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import FileWorkspaceView from "./FileWorkspaceView.vue";

const children = '[data-testid="file-folder-children"]';
const up = '[data-testid="file-folder-up"]';

async function browse(folders: string[]) {
  const session = useWorkspaceSessionStore();
  session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
  session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
  session.writable = true;
  setWorkspaceV2UiPort({ request: vi.fn().mockResolvedValue({ folders }) });
  const store = useDocumentWorkspaceStore();
  const view = mount(FileWorkspaceView, { attachTo: document.body });
  store.setEntries([]);
  await flushPromises();
  const picker = view.findAllComponents(NSelect).find(item => item.classes().includes("destination-folder"))!;
  const choose = async (path: string) => {
    picker.vm.$emit("update:value", path);
    await flushPromises();
  };
  const last = () => view.emitted("intent")?.at(-1)?.[0];
  return { view, picker, store, choose, last };
}

describe("browsing folders in the file workspace", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    setWorkspaceV2UiPort(null);
    document.body.replaceChildren();
  });

  it("navigates child folders with no direct files, imports there and returns to the root", async () => {
    const { view, store, choose, last } = await browse([
      "HT-002", "HT-002/初稿", "HT-002/签章", "HT-002/签章/归档", "HT-0020", "HT-0020/签章",
    ]);
    try {
      await choose("HT-002");
      store.setEntries([]);
      await flushPromises();
      const list = view.get(children);
      expect(list.text()).toContain("初稿");
      expect(list.text()).not.toContain("归档");
      expect(view.text()).not.toContain("这里还没有文件");
      await list.findAll("button").find(b => b.text() === "签章")!.trigger("click");
      expect(last()).toMatchObject({ query: { folder: "HT-002/签章", cursor: null } });
      store.setEntries([]);
      await flushPromises();
      await view.get('[data-testid="document-import"]').trigger("click");
      expect(last()).toMatchObject({ type: "document.importRequested", folder: "HT-002/签章" });
      await view.get(up).trigger("click");
      expect(last()).toMatchObject({ query: { folder: "HT-002" } });
      await view.get(up).trigger("click");
      expect(last()).toMatchObject({ query: { folder: "" } });
      expect(view.find(up).exists()).toBe(false);
      await choose("/");
      expect(last()).toMatchObject({ type: "document.listRequested", query: { cursor: null } });
      expect(last()).not.toHaveProperty("query.folder");
      await view.get('[data-testid="document-import"]').trigger("click");
      expect(last()).toMatchObject({ type: "document.importRequested" });
      expect(last()).not.toHaveProperty("folder");
    } finally { view.unmount(); }
  });

  it.each([false, true])("drops the old page and selection on a folder change (locatingFile=%s)", async locatingFile => {
    const { view, store, choose, last } = await browse(["A", "B"]);
    try {
      store.setQuery("proof");
      await choose("A");
      store.setEntries([{
        availability: "available", capabilities: [], displayName: "proof.txt",
        documentId: "id-a", entryHandle: "old", relativePath: "A/proof.txt",
        extension: "txt", mimeType: "text/plain", sizeBytes: 10,
        effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z", formalVersion: 1, status: "active",
      }]);
      if (locatingFile) await view.setProps({ locatingFile, confirmedDocumentId: "id-a" });
      store.nextCursor = "A-only";
      store.selectAt(0);
      await flushPromises();
      expect(view.text()).toContain("proof.txt");
      await choose("B");
      if (locatingFile) {
        expect(view.emitted("exitLocation")).toHaveLength(1);
        await view.setProps({ locatingFile: false, confirmedDocumentId: null });
      }
      expect(last()).toMatchObject({ query: { folder: "B", cursor: null, filters: [{ value: "proof" }] } });
      expect(store.selectedHandles).toEqual([]);
      expect(store.nextCursor).toBeNull();
      expect(view.text()).not.toContain("proof.txt");
      store.setFailed("timeout");
      await flushPromises();
      expect(view.text()).not.toContain("proof.txt");
    } finally { view.unmount(); }
  });

  it("can choose a distant folder without putting 500 stops before the files", async () => {
    const folders = Array.from({ length: 500 }, (_, i) => "HT-" + String(i + 1).padStart(3, "0"));
    const { view, picker, last, choose } = await browse(folders);
    try {
      expect(view.get(children).text()).toContain("500");
      expect(view.get(children).findAll("button").length).toBeLessThan(20);
      expect(picker.props("filterable")).toBe(true);
      const pages = view.get(children);
      await pages.get('[aria-label="下一页目录"]').trigger("click");
      expect(pages.text()).not.toContain("HT-001");
      expect(pages.text()).toContain("HT-007");
      await pages.get('[aria-label="上一页目录"]').trigger("click");
      expect(pages.text()).toContain("HT-001");
      await choose("HT-480");
      expect(last()).toMatchObject({ query: { folder: "HT-480" } });
      expect(view.find(children).exists()).toBe(false);
    } finally { view.unmount(); }
  });
});
