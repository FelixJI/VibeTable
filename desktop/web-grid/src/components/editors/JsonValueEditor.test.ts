import { unavailableJsonCell } from "@/contracts/gridStateJson";
import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import JsonValueEditor from "./JsonValueEditor.vue";

describe("JsonValueEditor", () => {
  it("explains why an unrepresentable cell cannot be edited", () => {
    const wrapper = mount(JsonValueEditor, { props: { modelValue: unavailableJsonCell } });
    expect(wrapper.find("textarea").exists()).toBe(false);
    expect(wrapper.get('[role="alert"]').text()).toContain("WebView2");
  });

  it("pretty prints the current value without changing its JSON shape", () => {
    const wrapper = mount(JsonValueEditor, {
      props: { modelValue: { nested: [1, true, null] } },
    });
    expect(wrapper.get("textarea").element.value).toContain('"nested": [');
  });

  it("keeps invalid text visible and points to the JSON field error", async () => {
    const wrapper = mount(JsonValueEditor, { props: { modelValue: {} } });
    await wrapper.get("textarea").setValue('{"broken":');
    expect(wrapper.get('[data-testid="json-editor-error"]').text()).toContain("JSON");
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    expect(wrapper.emitted("validityChanged")?.at(-1)).toEqual([false]);
  });

  it("emits the parsed value rather than a JSON string", async () => {
    const wrapper = mount(JsonValueEditor, { props: { modelValue: null } });
    await wrapper.get("textarea").setValue('{"source":"import","count":2}');
    expect(wrapper.emitted("update:modelValue")?.at(-1)?.[0]).toEqual({
      source: "import",
      count: 2,
    });
    expect(wrapper.emitted("validityChanged")?.at(-1)).toEqual([true]);
  });

  it("retains numeric identifiers while editing an unrelated property", async () => {
    const wrapper = mount(JsonValueEditor, { props: { modelValue: {} } });
    const source = '{"items":[9007199254740993,"9007199254740993",1.0000000000000001],"memo":"签收"}';
    const input = wrapper.get("textarea");
    await input.setValue(source);
    const parsed = wrapper.emitted("update:modelValue")?.at(-1)?.[0];
    expect(JSON.stringify(parsed)).toBe(source);
    await wrapper.setProps({ modelValue: parsed });
    expect(input.element.value).toContain("9007199254740993,");
    expect(input.element.value).toContain("1.0000000000000001");
    await input.setValue(input.element.value.replace("签收", "已核对"));
    expect(JSON.stringify(wrapper.emitted("update:modelValue")?.at(-1)?.[0])).toBe(source.replace("签收", "已核对"));
  });

  it("retains the draft and disallows saving when the engine would round it", async () => {
    const wrapper = mount(JsonValueEditor, { props: { modelValue: null } });
    const source = '{"item":9007199254740993}';
    vi.stubGlobal("JSON", { parse: JSON.parse, stringify: JSON.stringify });
    try {
      const input = wrapper.get("textarea");
      await input.setValue(source);
      expect(input.element.value).toBe(source);
      expect(wrapper.emitted("validityChanged")?.at(-1)).toEqual([false]);
      expect(wrapper.emitted("update:modelValue")).toBeUndefined();
      expect(wrapper.get('[role="alert"]').text()).toMatch(/精确|精度|WebView2/);
      await input.setValue('{"item":"9007199254740993"}');
      expect(wrapper.emitted("validityChanged")?.at(-1)).toEqual([true]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders a server field-path error next to the editor", () => {
    const wrapper = mount(JsonValueEditor, {
      props: {
        modelValue: {},
        serverError: "不符合 JSON Schema",
        errorPath: "fields[2].constraints.jsonSchema",
      },
    });
    expect(wrapper.get('[data-testid="json-editor-server-error"]').text())
      .toContain("fields[2].constraints.jsonSchema");
  });
});
