// A table selection supersedes any in-flight correlated query, even if the
// first page is already visible. After a snapshot, preset loading can also
// defer the start of that query until the new view is ready.
export function drainCorrelatedQueryReloads(page, restored = null) {
  return page.waitForFunction(
    expected => {
      const diagnostics = window.__vibetableE2EBridgeDiagnostics;
      const pending = diagnostics?.pending;
      if (!pending) throw new Error("bridge query-reload drain requires the diagnostics pending ledger");
      if (expected) {
        const active = document.querySelector('.table-row .table-select[aria-current="page"]');
        if (diagnostics.workspaceSession?.sessionEpoch !== expected.sessionEpoch
          || active?.closest(".table-row")?.dataset.tableId !== expected.tableId
          || !document.querySelector('[data-testid="view-query-controls"][aria-busy="false"]')) return false;
      }
      return Object.values(pending).every(request => request.requestType !== "table.queryRequested");
    },
    restored,
    { timeout: 60_000 },
  );
}
