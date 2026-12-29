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

it("counts only changed cells against the single-write limit and keeps the preview available", async () => {
  const cells = Array.from({ length: 1001 }, (_, i) => ({
    rowKey: `r${i}`, before: i === 1000 ? " KEEP " : ` ht-${i} `, position: i + 1, guard: `g${i}`,
  }));
  wrapper = open();
  await wrapper.setProps({ selection: { ...selection, cells, total: cells.length + 1 } });
  await flushPromises();
  const submit = document.querySelector<HTMLButtonElement>('[data-testid="transform-confirm"]')!;
  expect(document.querySelector('[data-testid="transform-counts"]')?.textContent).toContain("更改 1001 格");
  expect(document.querySelectorAll('[data-testid="transform-changes"] tbody tr')).toHaveLength(20);
  expect(submit.disabled).toBe(true);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("1,000");
  submit.click();
  expect(wrapper.emitted("confirm")).toBeUndefined();

  // Switching modes now leaves the last nonblank value unchanged.
  document.querySelector<HTMLButtonElement>('[data-testid="transform-upper"]')!.click();
  await flushPromises();
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(submit.disabled).toBe(false);
  submit.click();
  const confirmed = wrapper.emitted<[Array<{ rowKey: string }>]>("confirm");
  expect(confirmed).toHaveLength(1);
  expect(confirmed?.[0][0].map(cell => cell.rowKey)).toEqual(cells.slice(0, 1000).map(cell => cell.rowKey));
});

it("returns focus to each comparison page without stealing it from the script editor", async () => {
  const cells = Array.from({ length: 27 }, (_, i) => ({
    rowKey: `r${i}`, before: `  ht-${i + 1}  `, position: i + 1, guard: `g${i}`,
  }));
  wrapper = open();
  await wrapper.setProps({ selection: { ...selection, cells, total: cells.length } });
  await flushPromises();
  const review = () => document.querySelector<HTMLElement>('[role="region"]')!;
  async function turn(label: string, first: number) {
    const button = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!;
    button.focus();
    expect(document.activeElement).toBe(button);
    button.click();
    await flushPromises();
    expect(review().querySelector("tbody th")?.textContent).toBe(String(first));
    expect(document.activeElement).toBe(review());
    expect(review().scrollTop).toBe(0);
  }

  review().scrollTop = 120;
  await turn("下一页", 21);
  expect(review().textContent).toContain("ht-27");
  await turn("上一页", 1);
  document.querySelector<HTMLButtonElement>('[data-testid="transform-custom"]')!.click();
  await turn("下一页", 21);
  const code = document.querySelector<HTMLTextAreaElement>("#transform-code")!;
  code.focus();
  code.value = "value.toUpperCase()";
  code.dispatchEvent(new Event("input", { bubbles: true }));
  await flushPromises();
  expect(review().querySelector("tbody th")?.textContent).toBe("1");
  expect(document.activeElement).toBe(code);
  expect(wrapper.emitted("confirm")).toBeUndefined();
});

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
