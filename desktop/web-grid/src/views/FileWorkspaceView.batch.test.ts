import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { useDocumentWorkspaceStore, type DocumentEntry } from "@/stores/documentWorkspaceStore";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { setWorkspaceV2UiPort } from "@/services/workspaceV2UiPort";
import { useHostBridge } from "@/services/bridgeContext";
import FileWorkspaceView from "./FileWorkspaceView.vue";

function source(relativePath: string, n: number): DocumentEntry {
  return {
    documentId: "id-" + n, entryHandle: "handle-" + n, effectiveRevisionId: "rev-" + n,
    availability: "available", capabilities: ["unlink"], displayName: relativePath.split("/").at(-1)!,
    relativePath, extension: "txt", mimeType: "text/plain", sizeBytes: 10,
    effectiveRevisionCreatedAt: "2026-12-20T00:00:00Z", formalVersion: 1, status: "active",
  };
}

async function setup(paths = ["项目/南/草稿甲.TXT", "项目/南/草稿乙.txt"]) {
  const session = useWorkspaceSessionStore();
  session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
  session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
  session.writable = true;
  const files = paths.map(source);
  const store = useDocumentWorkspaceStore();
  const clipboard = vi.spyOn(useHostBridge(), "request");
  const preview = vi.fn(async () => ({
    targets: files.map(({ documentId }) => ({ documentId, duplicate: false, occupied: false })),
  }));
  const organize = vi.fn(async () => ({ count: files.length }));
  const request = vi.fn().mockImplementation(async ({ method }) => {
    if (method === "fileHistory.folders") return { folders: ["项目/南"] };
    if (method === "fileHistory.previewMoves") return preview();
    if (method === "fileHistory.organize") return organize();
    throw Error(method);
  });
  setWorkspaceV2UiPort({ request });
  const wrapper = mount(FileWorkspaceView, {
    attachTo: document.body, global: { stubs: { transition: false } },
  });
  // Complete the listing requested on mount before using its grants.
  store.setEntries(files);
  await flushPromises();
  // Deliberately select backwards. The displayed list owns the numbering.
  store.selectAt(1);
  store.selectAt(0, { toggle: true });
  await flushPromises();
  const open = () => wrapper.get('[data-testid="file-batch-rename"]').trigger("click");
  const dialog = () => new DOMWrapper(document.querySelector<HTMLElement>('[data-testid="file-move-dialog"]')!);
  const submit = () => new DOMWrapper(document.querySelector<HTMLButtonElement>('[data-testid="file-move-submit"]')!);
  const names = () => dialog().findAll<HTMLInputElement>(".move-input input").map(input => input.element.value);
  return { wrapper, session, store, files, request, clipboard, preview, organize, open, dialog, submit, names };
}

describe("in-place batch rename", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    vi.restoreAllMocks();
    setWorkspaceV2UiPort(null);
    document.body.replaceChildren();
  });

  it("numbers a subfolder selection in list order, undoes, edits a script and commits only the displayed names", async () => {
    const { wrapper, open, submit, dialog, names, clipboard, request, organize } = await setup();
    try {
      await open();
      await flushPromises();
      expect(dialog().get(".move-destination strong").text()).toBe("项目/南");
      expect(submit().element.disabled).toBe(true);
      await dialog().get('[data-testid="batch-number"]').trigger("click");
      expect(names()).toEqual(["001-草稿甲", "002-草稿乙"]);
      await dialog().get('[data-testid="batch-undo"]').trigger("click");
      expect(names()).toEqual(["草稿甲", "草稿乙"]);
      await dialog().get('[data-testid="batch-folder"]').trigger("click");
      expect(names()).toEqual(["南-草稿甲", "南-草稿乙"]);
      await vi.waitFor(() => expect(submit().element.disabled).toBe(false));
      await dialog().get('[data-testid="batch-script"]').trigger("click");
      expect(dialog().get(".rule-sample").text()).toContain("001-草稿甲.TXT");
      expect(dialog().get<HTMLInputElement>(".move-input input").element.readOnly).toBe(true);
      await dialog().get("textarea").setValue("stem.unknown()");
      expect(dialog().find(".rule-sample").exists()).toBe(false);
      await dialog().get('[data-testid="batch-fill"]').trigger("click");
      expect(dialog().get("#batch-error").text()).toContain("不支持");
      expect(names()).toEqual(["南-草稿甲", "南-草稿乙"]);
      expect(submit().element.disabled).toBe(true);
      await dialog().get("textarea").setValue('index + "-" + stem.replaceAll("草稿", "定稿")');
      await dialog().get('[data-testid="batch-fill"]').trigger("click");
      expect(names()).toEqual(["1-定稿甲", "2-定稿乙"]);
      expect(dialog().get<HTMLInputElement>(".move-input input").element.readOnly).toBe(false);
      expect(submit().element.disabled).toBe(true);
      await dialog().get('[data-document-id="id-1"] input').setValue("另存乙");
      await vi.waitFor(() => expect(submit().element.disabled).toBe(false));
      expect(organize).not.toHaveBeenCalled();
      submit().element.click();
      submit().element.click();
      await flushPromises();
      expect(organize).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith({ method: "fileHistory.organize", params: {
        folder: "项目/南", entries: [
          { documentId: "id-0", expectedPath: "项目/南/草稿甲.TXT", expectedRevisionId: "rev-0", targetName: "1-定稿甲.TXT" },
          { documentId: "id-1", expectedPath: "项目/南/草稿乙.txt", expectedRevisionId: "rev-1", targetName: "另存乙.txt" },
        ],
      } });
      expect(clipboard).not.toHaveBeenCalledWith("document.transferRequested", expect.anything());
      expect(wrapper.text()).toContain("已重命名 2 个文件");
    } finally { wrapper.unmount(); }
  });

  it("never treats a mixed search, missing permission or a read-only workspace as a rename destination", async () => {
    const { wrapper, session, store, open, preview, organize, files } = await setup(["甲.txt", "南/乙.txt"]);
    try {
      expect(wrapper.text()).toContain("同一文件夹");
      await open();
      store.setEntries([files[0]!, { ...source("乙.txt", 1), capabilities: [] }]);
      store.selectAllVisible();
      await flushPromises();
      expect(wrapper.text()).toContain("仅可批量改名");
      session.writable = false;
      await flushPromises();
      expect(wrapper.find('[data-testid="file-batch-rename"]').exists()).toBe(false);
      expect(preview).not.toHaveBeenCalled();
      expect(organize).not.toHaveBeenCalled();
    } finally { wrapper.unmount(); }
  });

  it("blocks stale approval after a new draft and rejects a replacement source at confirmation", async () => {
    const { wrapper, store, files, open, submit, dialog, preview, organize } = await setup(["甲.txt", "乙.txt"]);
    try {
      let resolveOld!: (result: Awaited<ReturnType<typeof preview>>) => void;
      preview.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
      await open();
      await flushPromises();
      await dialog().get('[data-testid="batch-number"]').trigger("click");
      const targets = files.map(({ documentId }, i) => ({ documentId, duplicate: false, occupied: i === 1 }));
      preview.mockResolvedValueOnce({ targets });
      await vi.waitFor(() => expect(dialog().text()).toContain("目标已有同名文件"));
      resolveOld({ targets: targets.map(target => ({ ...target, occupied: false })) });
      await flushPromises();
      expect(submit().element.disabled).toBe(true);
      await dialog().get('[data-document-id="id-1"] input').setValue("新名");
      await vi.waitFor(() => expect(submit().element.disabled).toBe(false));
      store.setEntries([files[0]!, { ...files[1]!, effectiveRevisionId: "new-version" }]);
      store.selectAllVisible();
      await submit().trigger("click");
      await flushPromises();
      expect(organize).not.toHaveBeenCalled();
      expect(wrapper.text()).toContain("所选文件或版本已变化");
    } finally { wrapper.unmount(); }
  });

  it("retires drafts and ignores a late receipt when the workspace changes", async () => {
    const { wrapper, session, open, submit, dialog, organize } = await setup();
    try {
      let respond!: (result: { count: number }) => void;
      organize.mockReturnValueOnce(new Promise(resolve => { respond = resolve; }));
      await open();
      await dialog().get('[data-testid="batch-number"]').trigger("click");
      await vi.waitFor(() => expect(submit().element.disabled).toBe(false));
      await submit().trigger("click");
      expect(organize).toHaveBeenCalledTimes(1);
      session.sessionEpoch++;
      respond({ count: 2 });
      await flushPromises();
      expect(document.querySelector('[data-testid="file-move-dialog"]')).toBeNull();
      expect(wrapper.text()).not.toContain("已重命名");
    } finally { wrapper.unmount(); }
  });

  it("refreshes a lost race for the target, then stops on an incomplete receipt", async () => {
    const { wrapper, open, submit, dialog, preview, organize } = await setup(["甲.txt", "乙.txt"]);
    try {
      await open();
      await flushPromises();
      await dialog().get('[data-testid="batch-number"]').trigger("click");
      await vi.waitFor(() => expect(submit().element.disabled).toBe(false));
      organize.mockRejectedValueOnce(Object.assign(Error("conflict"), { code: "filehistory.path_conflict" }));
      await submit().trigger("click");
      await flushPromises();
      expect(dialog().text()).toContain("目标名称刚被占用");
      expect(preview).toHaveBeenCalledTimes(3);
      organize.mockResolvedValueOnce({ count: 1 });
      await submit().trigger("click");
      await flushPromises();
      expect(organize).toHaveBeenCalledTimes(2);
      expect(wrapper.text()).toContain("无法确认改名结果");
      expect(document.querySelector('[data-testid="file-move-submit"]')).toBeNull();
    } finally { wrapper.unmount(); }
  });
});
