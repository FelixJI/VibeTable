import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOMWrapper, flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { NSelect } from "naive-ui";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";
import { setWorkspaceV2UiPort } from "@/services/workspaceV2UiPort";
import FileWorkspaceView from "./FileWorkspaceView.vue";

const previewOf = (names: string[], state = "available", missingParent = false) => ({
  previewId: "approved", missingParent, targets: names.map(name => ({ name, state })),
});

async function setup() {
  const session = useWorkspaceSessionStore();
  session.configureCapabilities(["workspace.session.v2", "fileHistory.tree.v2"]);
  session.activeWorkspaceId = "11111111-1111-4111-8111-111111111111";
  session.writable = true;
  const review = vi.fn(async (names: string[]) => previewOf(names));
  const apply = vi.fn(async (names: string[]) => ({ count: names.length }));
  const request = vi.fn().mockImplementation(({ method, params }) => {
    if (method === "fileHistory.folders") return Promise.resolve({ folders: ["归档"] });
    if (method === "fileHistory.previewFolders") return review(params.names);
    if (method === "fileHistory.createFolders") return apply(params.names);
    throw Error(method);
  });
  setWorkspaceV2UiPort({ request });
  const view = mount(FileWorkspaceView, { attachTo: document.body, global: { stubs: { transition: false } } });
  await flushPromises();
  const folder = view.findAllComponents(NSelect).find(item => item.classes().includes("destination-folder"))!;
  folder.vm.$emit("update:value", "归档");
  await flushPromises();
  await view.get('[data-testid="file-folder-create"]').trigger("click");
  await flushPromises();
  const modal = new DOMWrapper(document.body);
  const dialog = () => modal.get('[data-testid="folder-dialog"]');
  const submit = () => modal.get<HTMLButtonElement>('[data-testid="folder-submit"]');
  const press = async () => {
    await submit().trigger("click");
    await flushPromises();
  };
  const enter = async (text: string) => {
    await dialog().get('[data-testid="folder-mode"]').trigger("click");
    await dialog().get("textarea").setValue(text);
  };
  return { session, view, request, folder, review, apply, modal, dialog, enter, submit, press };
}

describe("creating sibling folders", () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    setWorkspaceV2UiPort(null);
    document.body.replaceChildren();
  });

  it("preserves a pasted column, shows conflicts and creates only reviewed names under the same parent", async () => {
    const { view, dialog, review, request, folder, press, submit, apply } = await setup();
    try {
      const field = dialog().get("input");
      expect(document.activeElement).toBe(field.element);
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: { getData: () => "001\r\n002\r\n\r\n合同\r\n002\r\nNUL.txt\r\n003\r\n" },
      });
      field.element.dispatchEvent(event);
      await flushPromises();
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(dialog().get("textarea").element);
      expect(dialog().text()).toContain("重复名称");
      expect(dialog().text()).toContain("忽略 1 个空行");
      expect(review).not.toHaveBeenCalled();
      const first = previewOf(["001", "002", "合同", "003"]);
      first.targets[1]!.state = "disk";
      review.mockResolvedValueOnce(first);
      await press();
      expect(review).toHaveBeenCalledWith(["001", "002", "合同", "003"]);
      expect(dialog().text()).toContain("仅在磁盘上");
      expect(dialog().text()).toContain("可创建 3 个，跳过 3 项");
      expect(document.activeElement).toBe(dialog().get("ol").element);
      expect(apply).not.toHaveBeenCalled();
      expect(submit().text()).toContain("创建 3 个文件夹");
      await press();
      expect(request.mock.calls.at(-1)?.[0]).toEqual({
        method: "fileHistory.createFolders",
        params: { folder: "归档", names: ["001", "合同", "003"], previewId: "approved" },
      });
      expect(folder.props("value")).toBe("归档");
      expect(folder.props("options")).toContainEqual({ label: "归档/001", value: "归档/001" });
      expect(view.text()).toContain("新建 3 个文件夹");
    } finally { view.unmount(); }
  });

  it("invalidates an edited list, allows cancellation and refuses a late reply after workspace change", async () => {
    const { session, view, dialog, review, enter, press, apply, submit, modal } = await setup();
    try {
      await enter("甲\n乙");
      await press();
      await dialog().get("textarea").setValue("甲\n丙");
      expect(submit().text()).toContain("核对清单");
      await modal.findAll("button").find(button => button.text() === "取消")!.trigger("click");
      expect(apply).not.toHaveBeenCalled();
      await view.get('[data-testid="file-folder-create"]').trigger("click");
      await flushPromises();
      let finish!: () => void;
      review.mockImplementationOnce(names => new Promise(resolve => { finish = () => resolve(previewOf(names)); }));
      await dialog().get("input").setValue("新目录");
      await press();
      session.activeWorkspaceId = "22222222-2222-4222-8222-222222222222";
      await flushPromises();
      finish();
      await flushPromises();
      expect(apply).not.toHaveBeenCalled();
      expect(modal.find('[data-testid="folder-dialog"]').exists()).toBe(false);
    } finally { view.unmount(); }
  });

  it("requires separate confirmation for a missing parent and a new review after an uncertain result", async () => {
    const { view, dialog, review, apply, press, submit } = await setup();
    try {
      review.mockResolvedValueOnce(previewOf(["单份"], "available", true));
      await dialog().get("input").setValue("单份");
      await press();
      expect(dialog().text()).toContain("同时在磁盘上建立");
      expect(apply).not.toHaveBeenCalled();
      apply.mockRejectedValueOnce(new Error("unconfirmed"));
      await press();
      expect(dialog().get('[role="alert"]').text()).toContain("无法确认");
      review.mockResolvedValueOnce(previewOf(["单份"], "ready"));
      await press();
      expect(dialog().text()).toContain("清单和磁盘中已存在");
      expect(submit().element.disabled).toBe(true);
      expect(apply).toHaveBeenCalledTimes(1);
    } finally { view.unmount(); }
  });

  it("does not promote mismatched responses or read-only previews into writes", async () => {
    const { view, session, review, enter, press, dialog, apply, submit } = await setup();
    try {
      await enter("甲\n乙");
      review.mockResolvedValueOnce(previewOf(["乙", "甲"]));
      await press();
      expect(dialog().get('[role="alert"]').text()).toContain("无法核对");
      await press();
      session.writable = false;
      await flushPromises();
      expect(submit().element.disabled).toBe(true);
      expect(apply).not.toHaveBeenCalled();
    } finally { view.unmount(); }
  });
});
