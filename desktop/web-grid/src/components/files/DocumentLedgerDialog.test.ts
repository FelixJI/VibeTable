import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { NModal } from "naive-ui";
import type { DocumentEntry } from "@/contracts/documentListPage";
import { getLocale, setLocale } from "@/i18n";
import DocumentLedgerDialog from "./DocumentLedgerDialog.vue";

function entry(index: number, relativePath: string, versionLabel: string): DocumentEntry {
  return {
    documentId: "document-" + index,
    entryHandle: "handle-" + index,
    displayName: relativePath.split("/").at(-1)!,
    relativePath,
    extension: "txt",
    availability: "available",
    mimeType: "text/plain",
    sizeBytes: 12,
    effectiveRevisionCreatedAt: "2026-08-23T00:00:00Z",
    formalVersion: null,
    status: "active",
    effectiveRevisionId: "revision-" + index,
    versionLabel,
    capabilities: [],
  };
}

function element(id: string): HTMLElement {
  const node = document.querySelector<HTMLElement>('[data-testid="document-ledger-' + id + '"]');
  if (!node) throw new Error("Missing ledger element " + id);
  return node;
}

function input(): HTMLInputElement {
  return element("name").querySelector("input")!;
}

function description(): string {
  return element("dialog").textContent ?? "";
}

function enter(options: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options });
  input().dispatchEvent(event);
  return event;
}

async function type(value: string): Promise<void> {
  input().value = value;
  input().dispatchEvent(new Event("input", { bubbles: true }));
  await flushPromises();
}

function disabled(id: string): boolean {
  return element(id).hasAttribute("disabled");
}

describe("DocumentLedgerDialog", () => {
  const mounted: VueWrapper[] = [];
  const priorLocale = getLocale();

  beforeEach(() => setLocale("zh-CN"));
  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    document.body.replaceChildren();
    setLocale(priorLocale);
  });

  async function mountDialog(props: Partial<InstanceType<typeof DocumentLedgerDialog>["$props"]> = {}) {
    const wrapper = mount(DocumentLedgerDialog, {
      attachTo: document.body,
      global: { stubs: { transition: false } },
      props: {
        initialName: "文件台账",
        entries: [entry(1, "合同/0007.一稿.txt", "r5")],
        existingNames: [],
        busy: false,
        blocked: false,
        error: "",
        ...props,
      },
    });
    mounted.push(wrapper);
    await flushPromises();
    return wrapper;
  }

  it("previews all 100 entries with full paths and the exact selected revision labels", async () => {
    const longPath = "华南/" + "深层目录/".repeat(20) + "0007.合同.txt";
    const entries = [
      entry(1, "华东/0007.合同.txt", "r12"),
      entry(2, longPath, "p4"),
      ...Array.from({ length: 98 }, (_, index) => entry(index + 3, "签收/" + index + ".txt", "V2")),
    ];
    const wrapper = await mountDialog({ entries });
    const rows = element("dialog").querySelectorAll<HTMLTableRowElement>('[data-testid="document-ledger-row"]');
    expect(rows).toHaveLength(100);
    expect(Array.from(rows[0]!.cells, cell => cell.textContent)).toEqual(["0007.合同.txt", "华东/0007.合同.txt", "r12"]);
    expect(Array.from(rows[1]!.cells, cell => cell.textContent)).toEqual(["0007.合同.txt", longPath, "p4"]);
    expect(rows[99]?.textContent).toContain("签收/97.txt");
    expect(element("dialog").querySelector('[role="region"]')?.getAttribute("tabindex")).toBe("0");
    expect(description()).toContain("已选 100 份文件");
    expect(description()).toContain("引用固定到所选修订");
    expect(description()).toContain("工作区相对路径和版本按登记时保存");
    expect(description()).toContain("备注");
    expect(wrapper.emitted("confirm")).toBeUndefined();

    setLocale("en-US");
    await flushPromises();
    const headings = element("dialog").querySelectorAll("thead th");
    expect(Array.from(headings, heading => heading.textContent)).toEqual(["File name", "Recorded path", "Recorded version"]);
    expect(description()).toContain("Selected files: 100");
    expect(description()).toContain("Notes");
  });

  it("blocks invalid and exact duplicate names, then confirms the trimmed name with Enter", async () => {
    const wrapper = await mountDialog({ initialName: "Contract ledger", existingNames: ["Contract ledger"] });
    expect(document.activeElement).toBe(input());
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, "Contract ledger".length]);
    expect(disabled("confirm")).toBe(true);

    const invalidNames = [
      ["   ", "请输入新表名称"],
      ["  Contract ledger  ", "已有同名数据表"],
      ["合同\u0080", "不能包含控制字符"],
      ["表".repeat(127) + "📄", "128"],
    ];
    for (const [value, message] of invalidNames) {
      await type(value!);
      expect(description()).toContain(message);
      expect(disabled("confirm")).toBe(true);
      enter();
    }
    expect(wrapper.emitted("confirm")).toBeUndefined();

    await type("表".repeat(126) + "📄");
    expect(disabled("confirm")).toBe(false);
    await type("  contract ledger  ");
    expect(enter({ isComposing: true }).defaultPrevented).toBe(false);
    expect(enter({ repeat: true }).defaultPrevented).toBe(true);
    expect(wrapper.emitted("confirm")).toBeUndefined();
    // If focus returns immediately, the same Enter would click the opener.
    expect(enter().defaultPrevented).toBe(true);
    element("confirm").click();
    expect(wrapper.emitted("confirm")).toEqual([["contract ledger"]]);
  });

  it("shows errors, prevents confirmation while blocked, and locks every close path while busy", async () => {
    const wrapper = await mountDialog({ blocked: true, error: "原件已经更新，请重新选择。" });
    expect(description()).toContain("原件已经更新，请重新选择。");
    expect(disabled("confirm")).toBe(true);
    enter();
    expect(wrapper.emitted("confirm")).toBeUndefined();

    await wrapper.setProps({ busy: true, blocked: false, error: "" });
    expect(description()).not.toContain("原件已经更新，请重新选择。");
    expect(input().disabled).toBe(true);
    expect(disabled("confirm")).toBe(true);
    expect(disabled("cancel")).toBe(true);
    element("confirm").click();
    element("cancel").click();
    wrapper.getComponent(NModal).vm.$emit("update:show", false);
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    expect(wrapper.emitted("confirm")).toBeUndefined();
    expect(wrapper.emitted("close")).toBeUndefined();

    await wrapper.setProps({ busy: false });
    element("cancel").click();
    wrapper.getComponent(NModal).vm.$emit("update:show", false);
    input().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    expect(wrapper.emitted("close")).toHaveLength(3);
    expect(wrapper.emitted("confirm")).toBeUndefined();
  });
});
