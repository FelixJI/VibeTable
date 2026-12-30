/** The Host's JSON numeric tokens must survive device-local state round trips. */
export class GridStateNumberError extends Error {
  constructor() {
    super("This WebView2 runtime cannot preserve exact JSON numbers. Update WebView2 and reload.");
    this.name = "GridStateNumberError";
  }
}

/** Compare decimal values without rounding either the coefficient or exponent. */
function normalizedDecimal(source: string): string {
  // Both callers supply a numeric token already validated by JSON.parse/stringify.
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source)!;
  const fraction = parts[3] ?? "";
  const digits = (parts[2]! + fraction).replace(/^0+/, "");
  if (!digits) return `${parts[1]}0`;
  const coefficient = digits.replace(/0+$/, "");
  const exponent = BigInt(parts[4] ?? "0") - BigInt(fraction.length)
    + BigInt(digits.length - coefficient.length);
  return `${parts[1]}${coefficient}e${exponent}`;
}

/** Only ordinary document columns carry user JSON, never attachment or computed metadata. */
export function jsonCellFields(columns: readonly unknown[]): Set<string> {
  const names = new Set<string>();
  for (const column of columns) {
    if (!column || typeof column !== "object" || !("name" in column) || typeof column.name !== "string"
      || !("dataType" in column) || column.dataType !== "json") continue;
    if ("kind" in column && column.kind != null && column.kind !== "scalar") continue;
    if ("attachmentPolicy" in column && column.attachmentPolicy != null) continue;
    const display = "display" in column && column.display;
    if (display && typeof display === "object" && "kind" in display && display.kind === "geoPoint") continue;
    names.add(column.name);
  }
  return names;
}

// Only the affected cell becomes unavailable on older runtimes. A rounded
// value must never become a draft, a write guard, or an undo payload.
export const unavailableJsonCell = Object.freeze({
  toJSON(): never { throw new GridStateNumberError(); },
});

function exactNumber(value: number, source?: string): unknown {
  // A rounded Number alone cannot tell us whether even a small integer was exact.
  if (!source) return unavailableJsonCell;
  if (Number.isFinite(value)) {
    const output = JSON.stringify(value);
    if (source === output || normalizedDecimal(source) === normalizedDecimal(output)) return value;
  }
  const rawJSON = (JSON as JSON & { rawJSON?: (source: string) => object }).rawJSON;
  return rawJSON ? rawJSON(source) : unavailableJsonCell;
}

/** Drafts, saved grid state and predicates require all numbers to be available. */
export function parseGridStateJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== "number") return value;
    const exact = exactNumber(value, context?.source);
    if (exact === unavailableJsonCell) throw new GridStateNumberError();
    return exact;
  });
}

/** A single unsupported number in a document must not hide the rest of the page. */
export function parseTableFrameJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" ? exactNumber(value, context?.source) : value);
}

// Deliberately excluded from JSON. An older renderer may still display the
// table but must not use rounded controls to select documents.
export const unverifiedFilterNumbers = Symbol("unverifiedFilterNumbers");

/** Copy reactive query data without changing raw numeric tokens. */
export function cloneGridQuery<T>(query: T): T {
  let exact = false;
  const isRaw = (JSON as JSON & { isRawJSON?: (value: unknown) => boolean }).isRawJSON;
  const text = JSON.stringify(query, (_, value: unknown) => {
    if (isRaw?.(value)) exact = true;
    return value;
  });
  return (exact ? parseGridStateJson(text) : JSON.parse(text)) as T;
}

export function gridStateNumberText(value: unknown): string | null {
  const isRawJSON = (JSON as JSON & { isRawJSON?: (value: unknown) => boolean }).isRawJSON;
  return isRawJSON?.(value) ? JSON.stringify(value) : null;
}
