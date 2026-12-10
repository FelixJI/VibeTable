import { createSurfaceClient, finishHeadlessRun } from "@vibetable/plugin-sdk";

const client = createSurfaceClient(window.name);
Object.assign(window, {
  qaDocumentDiff: {
    open: client.documentDiff.open,
    page: client.documentDiff.page,
    context: client.documentDiff.context,
    close: client.documentDiff.close,
    finish() {
      client.dispose();
      finishHeadlessRun(window.name, "succeeded", "完成合成修订差异验收");
    },
  },
});
window.addEventListener("pagehide", () => client.dispose(), { once: true });
