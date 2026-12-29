interface TextCell {
  getValue(): unknown;
  getRow(): { normalizeHeight(): void };
}

export type TextCellEditor = (
  cell: TextCell,
  onRendered: (callback: () => void) => void,
  success: (value: string) => boolean | void,
  cancel: () => void,
) => HTMLInputElement | HTMLTextAreaElement;

export function createTextCellEditor(multiline = false): TextCellEditor {
  return (cell, onRendered, success, cancel) => {
    const raw = String(cell.getValue() ?? "");
    // Plain text columns can contain quoted CSV line breaks. An input would
    // strip them, and even a textarea normalizes CR and CRLF to LF.
    const area = multiline || /[\r\n]/u.test(raw) ? document.createElement("textarea") : null;
    const input = area ?? document.createElement("input");
    input.value = raw;
    const initial = input.value;
    input.style.cssText = "display:block;box-sizing:border-box;width:100%;height:100%;padding:4px";
    if (area) area.style.resize = "none";

    const resize = () => {
      if (!area) return;
      area.style.height = "auto";
      area.style.height = Math.min(area.scrollHeight, 240) + "px";
      cell.getRow().normalizeHeight();
    };
    onRendered(() => {
      resize();
      input.focus({ preventScroll: true });
    });
    area?.addEventListener("input", resize);

    let finished = false;
    function finish(discard = false) {
      if (finished) return;
      finished = true;
      // Compare with the browser's initial value. A no-op must leave the
      // authoritative string (including mixed line endings) or null untouched.
      if (discard || input.value === initial) {
        cancel();
        return;
      }
      const endings = raw.match(/\r\n?|\n/gu);
      let index = 0;
      const value = endings
        ? input.value.replaceAll("\n", () => endings[index++] ?? endings[0])
        : input.value;
      if (success(value) === false) finished = false;
      else if (area) cell.getRow().normalizeHeight();
    }

    input.addEventListener("change", () => finish());
    input.addEventListener("blur", () => finish());
    input.addEventListener("keydown", event => {
      if (!(event instanceof KeyboardEvent) || event.isComposing) return;
      if (event.key === "Escape") finish(true);
      else if (event.key === "Enter" && !area) finish();
      else if (event.key === "Home" || event.key === "End"
        || (area && (event.key === "ArrowUp" || event.key === "ArrowDown"))) {
        event.stopPropagation();
      }
    });
    return input;
  };
}
