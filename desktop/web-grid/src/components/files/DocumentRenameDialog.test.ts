import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { NModal } from "naive-ui";
import DocumentRenameDialog from "./DocumentRenameDialog.vue";
import { setLocale } from "@/i18n";

/**
 * DocumentRenameDialog renders NModal, which teleports the card to
 * document.body. Queries go through document.body with real teleport
 * behavior (no stubs) and drive the native input like a user would.
 */
function el(testId: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!node) throw new Error(`no element for ${testId}`);
  return node;
}
function find(testId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}
function input(): HTMLInputElement {
  return el("document-rename-input").querySelector("input")!;
}
const isDisabled = (testId: string) => el(testId).hasAttribute("disabled");
const feedbackText = () => find("document-rename-feedback")?.textContent ?? null;

async function type(value: string): Promise<void> {
  input().value = value;
  input().dispatchEvent(new Event("input", { bubbles: true }));
  await flushPromises();
}

async function press(key: string, isComposing = false): Promise<void> {
  const target = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, isComposing, bubbles: true }));
  await flushPromises();
}

describe("DocumentRenameDialog", () => {
  const mounted: VueWrapper[] = [];
  beforeEach(() => setLocale("zh-CN"));
  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    document.body.replaceChildren();
  });

  async function mountDialog(props: Partial<{ relativePath: string; busy: boolean; error: string }> = {}) {
    const wrapper = mount(DocumentRenameDialog, {
      attachTo: document.body,
      // The default transition stub wraps the card in a custom element, which
      // hides it from NModal's focus trap; real transitions keep the DOM shape
      // of production, so focus assertions stay meaningful.
      global: { stubs: { transition: false } },
      props: { relativePath: "docs/方案.docx", busy: false, error: "", ...props },
    });
    mounted.push(wrapper);
    await flushPromises();
    return wrapper;
  }

  it("shows the original path, locks the extension and emits the full new basename", async () => {
    const wrapper = await mountDialog({ relativePath: "docs/方案.DOCX" });
    expect(el("document-rename-path").textContent).toBe("docs/方案.DOCX");
    expect(input().value).toBe("方案");
    expect(el("document-rename-extension").textContent).toBe(".DOCX");
    expect(document.body.textContent).toContain("扩展名 .DOCX 保持不变");
    expect(isDisabled("document-rename-confirm")).toBe(true);
    expect(feedbackText()).toBeNull();

    // The stem is focused and selected so typing replaces only the name.
    expect(document.activeElement).toBe(input());
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, "方案".length]);

    await type("季度报告.v2");
    expect(feedbackText()).toBeNull();
    expect(isDisabled("document-rename-confirm")).toBe(false);
    el("document-rename-confirm").click();
    expect(wrapper.emitted("rename")).toEqual([["季度报告.v2.DOCX"]]);
    expect(wrapper.emitted("cancel")).toBeUndefined();
  });

  it("confirms on Enter but never while an input method is composing", async () => {
    const wrapper = await mountDialog({ relativePath: "src/main.ts" });
    await type("index");
    await press("Enter", true);
    expect(wrapper.emitted("rename")).toBeUndefined();
    await press("Enter");
    expect(wrapper.emitted("rename")).toEqual([["index.ts"]]);
  });

  it("locks even a leading dot extension so revision copies keep their file type", async () => {
    const wrapper = await mountDialog({ relativePath: "config/.json" });
    expect(input().value).toBe("");
    expect(el("document-rename-extension").textContent).toBe(".json");
    expect(isDisabled("document-rename-confirm")).toBe(true);
    await type("开发");
    el("document-rename-confirm").click();
    expect(wrapper.emitted("rename")).toEqual([["开发.json"]]);
  });

  it("does not turn an extensionless file into a dotfile or add a regular suffix", async () => {
    const wrapper = await mountDialog({ relativePath: "README" });
    expect(find("document-rename-extension")).toBeNull();
    for (const name of [".pdf", "env.local"]) {
      await type(name);
      expect(feedbackText()).toContain("没有扩展名");
      expect(isDisabled("document-rename-confirm")).toBe(true);
      el("document-rename-confirm").click();
    }
    expect(wrapper.emitted("rename")).toBeUndefined();
    await type("说明");
    el("document-rename-confirm").click();
    expect(wrapper.emitted("rename")).toEqual([["说明"]]);
  });

  it("rejects separators, traversal, reserved devices and control characters like the server", async () => {
    const wrapper = await mountDialog({ relativePath: "notes.txt" });
    for (const value of [
      "../notes", "sub/notes", "sub\\notes", "a:b", "a*b?", 'a"b', "a<b>", "a|b", "a\u0001b",
      "CON", "nul", "COM1", "COM¹", "lpt².txt", "CONIN$.txt", "conout$", "CON .txt",
    ]) {
      await type(value);
      expect(feedbackText(), value).toContain("有效的 Windows 文件名");
      expect(isDisabled("document-rename-confirm"), value).toBe(true);
    }
    el("document-rename-confirm").click();
    expect(wrapper.emitted("rename")).toBeUndefined();

    // Legal internal periods, Chinese and spaces are submitted verbatim.
    await type("  会议记录.2026 Q1 ");
    expect(feedbackText()).toBeNull();
    el("document-rename-confirm").click();
    expect(wrapper.emitted("rename")).toEqual([["  会议记录.2026 Q1 .txt"]]);
  });

  it("counts UTF-16 units in the new name including the locked extension", async () => {
    const wrapper = await mountDialog({ relativePath: "docs/报告.txt" });
    const stem = "档".repeat(249) + "📄";
    await type(stem + "甲");
    expect(feedbackText()).toContain("255");
    expect(feedbackText()).toContain("扩展名");
    expect(isDisabled("document-rename-confirm")).toBe(true);
    await press("Enter");
    expect(wrapper.emitted("rename")).toBeUndefined();

    await type(stem);
    expect(feedbackText()).toBeNull();
    await press("Enter");
    expect(wrapper.emitted("rename")).toEqual([[stem + ".txt"]]);
  });

  it("keeps input verbatim: leading spaces survive, trailing period or space is flagged", async () => {
    const wrapper = await mountDialog({ relativePath: "README" });
    await type("README ");
    expect(feedbackText()).toContain("有效的 Windows 文件名");
    await type("README.");
    expect(feedbackText()).toContain("有效的 Windows 文件名");
    await type(" readme");
    expect(feedbackText()).toBeNull();
    el("document-rename-confirm").click();
    expect(wrapper.emitted("rename")).toEqual([[" readme"]]);
  });

  it("matches both lowercase sigmas literally with punctuation in the original name", async () => {
    const wrapper = await mountDialog({ relativePath: "docs/κόσμος+$[1].txt" });
    await type("κόσμοσ+$[1]");
    expect(feedbackText()).toContain("仅改变大小写");
    await press("Enter");
    expect(wrapper.emitted("rename")).toBeUndefined();
    await type("κόσμοσσ1");
    expect(feedbackText()).toBeNull();
    await press("Enter");
    expect(wrapper.emitted("rename")).toEqual([["κόσμοσσ1.txt"]]);
  });

  it("blocks an empty, unchanged or case-only name with clear feedback", async () => {
    const wrapper = await mountDialog({ relativePath: "docs/Report.pdf" });
    expect(feedbackText()).toBeNull();
    await type("Report");
    expect(feedbackText()).toBe("名称没有变化。");
    await type("report");
    expect(feedbackText()).toContain("仅改变大小写");
    await type("   ");
    expect(feedbackText()).toBe("名称不能为空。");
    expect(isDisabled("document-rename-confirm")).toBe(true);
    el("document-rename-confirm").click();
    expect(wrapper.emitted("rename")).toBeUndefined();

    await type("reports");
    expect(feedbackText()).toBeNull();
    el("document-rename-confirm").click();
    expect(wrapper.emitted("rename")).toEqual([["reports.pdf"]]);
  });

  it("busy locks editing, repeating and every close path, while showing the server error", async () => {
    const wrapper = await mountDialog({ busy: true, error: "目标位置已有同名文件或文件夹，请换个名称。" });
    expect(el("document-rename-error").textContent).toContain("同名文件或文件夹");
    expect(input().disabled).toBe(true);
    expect(isDisabled("document-rename-cancel")).toBe(true);
    expect(isDisabled("document-rename-confirm")).toBe(true);
    el("document-rename-confirm").click();
    el("document-rename-cancel").click();
    wrapper.getComponent(NModal).vm.$emit("update:show", false);
    await press("Escape");
    expect(wrapper.emitted("rename")).toBeUndefined();
    expect(wrapper.emitted("cancel")).toBeUndefined();

    await wrapper.setProps({ busy: false, error: "" });
    expect(find("document-rename-error")).toBeNull();
    expect(input().disabled).toBe(false);
    await type("新名称");
    el("document-rename-confirm").click();
    el("document-rename-confirm").click();
    // Each confirmed click is one rename request; busy is the parent's job.
    expect(wrapper.emitted("rename")).toEqual([["新名称.docx"], ["新名称.docx"]]);
  });

  it("cancels through the button, the modal close request and Escape", async () => {
    const wrapper = await mountDialog();
    el("document-rename-cancel").click();
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    wrapper.getComponent(NModal).vm.$emit("update:show", false);
    await press("Escape");
    expect(wrapper.emitted("cancel")).toHaveLength(3);
    expect(wrapper.emitted("rename")).toBeUndefined();
  });
});
