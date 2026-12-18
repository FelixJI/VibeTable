<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { useHostBridge } from "@/services/bridgeContext";
import { t } from "@/i18n";
import InlineDocumentPreview from "./InlineDocumentPreview.vue";

const props = defineProps<{ handle: string }>();
const bridge = useHostBridge();
const surface = ref<HTMLElement>();
const failed = ref(false);
const shown = ref(false);
let session: string | null = null;
let geometry = "";
let timer = 0;
let frame = 0;
let resize: ResizeObserver | undefined;
let changes: MutationObserver | undefined;

const unsubscribe = bridge.on("document.actionCompleted", result => {
  if (result?.paneExited && result.paneId === session && result.entryHandle === props.handle) {
    retire();
    failed.value = true;
    disconnect();
  }
});

function retire() {
  window.clearTimeout(timer);
  const paneId = session;
  session = null;
  shown.value = false;
  if (paneId) {
    void bridge.request("document.previewRequested", { entryHandle: props.handle, mode: "paneClose", paneId })
      .catch(error => console.warn("Preview pane retired", error));
  }
}

function measure() {
  frame = 0;
  const node = surface.value;
  if (!node || failed.value) return;
  const rect = node.getBoundingClientRect();
  const { innerWidth: width, innerHeight: height } = window;
  // A native child sits above the compositor. Never cover a web dialog or popover.
  if (rect.width < 80 || rect.height < 60 || rect.left < -1 || rect.top < -1 ||
    rect.right > width + 1 || rect.bottom > height + 1) {
    retire();
    failed.value = true;
    disconnect();
    return;
  }
  const covered = document.hidden || Boolean(node.closest("[inert]")) ||
    Array.from(document.querySelectorAll('.n-modal-mask, [role="dialog"], .n-dropdown-menu, .n-base-select-menu, .n-popover'))
      .some(overlay => {
        const box = overlay.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && box.left < rect.right && box.right > rect.left &&
          box.top < rect.bottom && box.bottom > rect.top;
      });
  const bounds = { left: Math.max(0, rect.left / width), top: Math.max(0, rect.top / height),
    right: Math.min(1, rect.right / width), bottom: Math.min(1, rect.bottom / height) };
  const next = covered ? "" : JSON.stringify(bounds);
  if (next === geometry) return;
  geometry = next;
  retire();
  if (covered) return;
  timer = window.setTimeout(async () => {
    const paneId = crypto.randomUUID();
    session = paneId;
    try {
      const reply = await bridge.request("document.previewRequested", {
        entryHandle: props.handle, mode: "pane", paneId, bounds,
      });
      if (session !== paneId) return;
      if (reply && typeof reply === "object" && "paneId" in reply && reply.paneId === paneId
        && "shown" in reply && reply.shown === true) {
        shown.value = true;
        return;
      }
    } catch {
      // The inline reader checks its own host capability, including after a session change.
      if (session !== paneId) return;
    }
    retire();
    failed.value = true;
    disconnect();
  }, 180);
}

function schedule() {
  if (!frame) frame = requestAnimationFrame(measure);
}
function disconnect() {
  resize?.disconnect();
  changes?.disconnect();
  window.removeEventListener("resize", schedule);
  window.removeEventListener("scroll", schedule, true);
  document.removeEventListener("visibilitychange", schedule);
  cancelAnimationFrame(frame);
}

onMounted(() => {
  if (!surface.value || typeof ResizeObserver === "undefined") {
    failed.value = true;
    return;
  }
  resize = new ResizeObserver(schedule);
  resize.observe(surface.value);
  changes = new MutationObserver(schedule);
  changes.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "inert"] });
  window.addEventListener("resize", schedule);
  window.addEventListener("scroll", schedule, true);
  document.addEventListener("visibilitychange", schedule);
  schedule();
});
onBeforeUnmount(() => { unsubscribe(); disconnect(); retire(); });
</script>

<template>
  <InlineDocumentPreview v-if="failed" :handle="handle" mode="inline" />
  <section v-else ref="surface" class="system-pane" :aria-label="t('files.preview.system')">
    <span v-if="!shown" role="status">{{ t("history.loading") }}</span>
  </section>
</template>

<style scoped>
.system-pane { flex: 1; min-height: 0; display: grid; place-items: center; color: var(--vt-fg-muted); }
</style>
