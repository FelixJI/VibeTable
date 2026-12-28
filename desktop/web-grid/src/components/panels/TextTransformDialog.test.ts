import { afterEach, expect, it } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import TextTransformDialog from "./TextTransformDialog.vue";
import type { TextSelection } from "@/grid/textTransform";

const selection: TextSelection = {
  collection: "contracts", label: "合同清单", title: "合同编号", field: "code", fieldId: "code-id",
  snapshot: {
    table: "contracts", schemaRevision: "s1", dataRevision: 3, databaseId: "d1",
    snapshotId: "q1", digest: "guard", normalizedQuery: {},
  },
  total: 3,
  cells: [
    { rowKey: "a", before: "  ht-001  ", guard: "a-1", position: 1 },
    { rowKey: "c", before: "ht-002", guard: "c-1", position: 3 },
  ],
};

const open = () => mount(TextTransformDialog, {
  // The transition stub wraps modal content, unlike the actual focus trap.
  global: { stubs: { transition: false } },
  attachTo: document.body, props: { selection, checking: false, error: "" },
});
let wrapper: ReturnType<typeof open>;
afterEach(() => wrapper.unmount());

it("keeps keyboard focus in the real script field and rejects an edit that would clear a cell", async () => {
  wrapper = open();
  await flushPromises();
  document.querySelector<HTMLButtonElement>('[data-testid="transform-custom"]')!.click();
  await flushPromises();
  const code = document.querySelector<HTMLTextAreaElement>("#transform-code")!;
  code.focus();
  expect(document.activeElement).toBe(code);
  code.value = '""';
  code.dispatchEvent(new Event("input", { bubbles: true }));
  await flushPromises();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("第 1 格会被清空");
  const submit = document.querySelector<HTMLButtonElement>('[data-testid="transform-confirm"]')!;
  expect(submit.disabled).toBe(true);
  submit.click();
  expect(wrapper.emitted("confirm")).toBeUndefined();
  code.value = 'index.padStart(2, "0") + "-" + value.trim().toUpperCase()';
  code.dispatchEvent(new Event("input", { bubbles: true }));
  await flushPromises();
  expect(document.activeElement).toBe(code);
  expect(submit.disabled).toBe(false);
  submit.click();
  expect(wrapper.emitted("confirm")).toEqual([[[{
    ...selection.cells[0], after: "01-HT-001",
  }, { ...selection.cells[1], after: "02-HT-002" }]]]);
});
