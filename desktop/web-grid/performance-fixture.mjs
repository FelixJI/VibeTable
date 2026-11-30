import { createPinia, setActivePinia } from "pinia";
import { useDocumentWorkspaceStore } from "./src/stores/documentWorkspaceStore";
import { createApp, h, nextTick } from "vue";
import { TabulatorFull } from "tabulator-tables";
import "tabulator-tables/dist/css/tabulator.min.css";
import DocumentList from "./src/components/files/DocumentList.vue";
import { createGrid } from "./src/grid/createGrid";

const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
async function painted() { await frame(); await frame(); }
const instant = index => new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();

async function gridSample(reference) {
  const host = document.createElement("div");
  host.style.height = "480px";
  document.body.append(host);
  const columns = Array.from({ length: 6 }, (_, i) => ({
    name: "c" + i, title: "Column " + i, dataType: i < 3 ? "datetime" : "text",
    display: i === 1 ? { timezone: "UTC", precision: "minute" } : undefined,
    editable: false, nullable: false,
  }));
  const rows = Array.from({ length: 1000 }, (_, i) => Object.fromEntries([
    ["rowKey", i + 1], ...columns.map(c => [c.name, c.dataType === "datetime" ? instant(i) : "Row " + i]),
  ]));
  const start = performance.now();
  const table = reference ? new TabulatorFull(host, {
    data: rows, layout: "fitColumns", columns: columns.map(c => ({ title: c.title, field: c.name })),
  }) : createGrid(host, { table: "sample", columns, rows, offset: 0, limit: rows.length, totalRows: rows.length, mode: "remote" });
  await new Promise(resolve => table.on("tableBuilt", resolve));
  await painted();
  const open = performance.now() - start;
  const scroll = host.querySelector(".tabulator-tableholder");
  const first = host.querySelector(".tabulator-row")?.textContent;
  const jump = performance.now();
  scroll.scrollTop = scroll.scrollHeight;
  await painted();
  if (!first || first === host.querySelector(".tabulator-row")?.textContent) throw Error("Grid did not scroll");
  const result = { open, jump: performance.now() - jump };
  table.destroy();
  host.remove();
  return result;
}

async function fileSample(count) {
  const host = document.createElement("div");
  host.style.cssText = "height:480px;overflow:auto";
  document.body.append(host);
  const entries = Array.from({ length: count }, (_, i) => ({
    documentId: "id" + i, entryHandle: "h" + i, displayName: i + ".txt", relativePath: "folder/" + i + ".txt",
    extension: "txt", authority: "workspace", availability: "available", mimeType: "text/plain", sizeBytes: i,
    effectiveRevisionCreatedAt: instant(i), formalVersion: 1, status: "active", capabilities: ["open"],
  }));
  const store = useDocumentWorkspaceStore(setActivePinia(createPinia()));
  store.setEntries(entries);
  const app = createApp({ setup: () => () => h(DocumentList, {
    entries: store.visibleEntries, selectedHandles: store.selectedHandles, primaryHandle: store.primaryHandle,
    onSelect: i => store.selectAt(i),
    onSelectAll: () => store.selectAllVisible(),
  }) });
  const start = performance.now();
  app.mount(host);
  await painted();
  const open = performance.now() - start;
  const row = host.querySelector(".document-row");
  const click = performance.now();
  row.click();
  await painted();
  if (row.getAttribute("aria-selected") !== "true") throw Error("Selection missing");
  const select = performance.now() - click;
  const all = performance.now();
  row.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true }));
  await nextTick();
  await painted();
  const selectAll = performance.now() - all;
  if (store.selectedHandles.length !== count) throw Error("Select all incomplete");
  const jumpStart = performance.now();
  host.scrollTop = host.scrollHeight;
  await painted();
  const bounds = host.getBoundingClientRect();
  const lastRow = document.elementFromPoint(bounds.left + 30, bounds.bottom - 5)?.closest(".document-row");
  if (lastRow?.dataset.testid !== "document-row-h" + (count - 1)) throw Error("Last file did not render");
  const jump = performance.now() - jumpStart;
  const refreshStart = performance.now();
  store.setPage(entries.map(e => ({ ...e, entryHandle: e.entryHandle + "b" })), null, 2, false, true);
  const rebind = performance.now() - refreshStart;
  if (store.selectedHandles.length !== count || store.selectedHandles[0] !== "h0b") throw Error("Refresh lost selection");
  await nextTick();
  if (!host.querySelector('[data-testid="document-row-h0b"][aria-selected="true"]')) throw Error("Refresh missing");
  app.unmount();
  host.remove();
  return { open, select, selectAll, jump, rebind };
}

window.sample = async () => ({
  referenceGrid: await gridSample(true), grid: await gridSample(false),
  files100: await fileSample(100), files1000: await fileSample(1000),
});
