import type { RecordPin, RecordPinExportReceipt } from "@/contracts";

export interface PinCopy {
  pin: RecordPin;
  references: RecordPin[];
}

// Preserve page order. Numbering, confirmation and receipts all describe
// the same distinct files, even if multiple records reference one version.
export function pinCopies(pins: readonly RecordPin[]): PinCopy[] {
  const copies: PinCopy[] = [];
  for (const pin of pins) {
    const found = copies.find(copy =>
      copy.pin.documentId === pin.documentId && copy.pin.revisionId === pin.revisionId);
    if (found) found.references.push(pin);
    else copies.push({ pin, references: [pin] });
  }
  return copies;
}

export function verifiedDelivery(receipt: unknown, copies: readonly PinCopy[]): receipt is RecordPinExportReceipt {
  if (!receipt || typeof receipt !== "object" || !copies.length) return false;
  const result = receipt as Partial<RecordPinExportReceipt>;
  if (result.action !== "exportRevisions" || typeof result.cancelled !== "boolean"
    || !Array.isArray(result.items) || result.items.length !== copies.length) return false;
  let delivered = 0;
  let uncertain = 0;
  const names = new Set<string>();
  for (const [index, { pin }] of copies.entries()) {
    const item = result.items[index];
    if (!item || item.documentId !== pin.documentId || item.revisionId !== pin.revisionId) return false;
    if (result.cancelled) {
      if (item.status !== "notDelivered" || item.fileName !== null) return false;
      continue;
    }
    const name = item.fileName;
    if (typeof name !== "string" || !name.trim() || /[\\/:\r\n]/.test(name) || names.has(name)) return false;
    names.add(name);
    if (item.status === "delivered") {
      if (index !== delivered) return false;
      delivered++;
    } else if (item.status === "unknown") {
      if (index !== delivered) return false;
      uncertain++;
    } else if (item.status !== "notDelivered") return false;
  }
  if (result.count !== delivered) return false;
  if (result.cancelled || delivered === copies.length) return result.failure === null;
  return (delivered + uncertain > 0) && typeof result.failure === "string" && !!result.failure.trim();
}
