<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { NAlert, NButton, NIcon, NInput, NModal, type InputInst } from "naive-ui";
import { ArrowDown, Search } from "@lucide/vue";
import type { FilePathChange } from "@/contracts/workspaceV2Bridge";
import { useSystemTimeZone } from "@/composables/useSystemTimeZone";
import { currentLocale, t } from "@/i18n";
import { formatRevisionTime } from "@/i18n/formatRevision";
import { requestWorkspaceV2UiAction } from "@/services/workspaceV2UiPort";

const props = defineProps<{
  target: { readonly documentId: string; readonly relativePath: string; readonly effectiveRevisionId?: string } | null;
  initialQuery: string;
}>();
const emit = defineEmits<{ close: []; locate: [item: FilePathChange] }>();
const timeZone = useSystemTimeZone();
const format = computed(() => new Intl.DateTimeFormat(currentLocale.value, {
  year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  second: "2-digit", fractionalSecondDigits: 3, timeZone: timeZone.value,
}));
const input = ref<InputInst | null>(null);
const currentPath = ref<HTMLElement | null>(null);
// No editable field exists in the single-file view. Give the modal a real,
// visible focus target before its focus guard can receive keyboard focus.
watch([input, currentPath], async ([field, heading]) => {
  const target = field ?? heading;
  if (!target) return;
  await nextTick();
  if (target === (input.value ?? currentPath.value)) target.focus();
}, { flush: "post" });
const keyword = ref(props.target ? "" : props.initialQuery.trim());
const query = computed(() => keyword.value.trim());
const rows = shallowRef<readonly FilePathChange[]>([]);
const phase = ref<"idle" | "loading" | "ready" | "failed">("idle");
const incomplete = ref(false);
const older = ref("");
const pages = shallowRef<readonly string[]>([]);
let generation = 0;

function reset(): void {
  generation++;
  phase.value = "idle";
  incomplete.value = false;
  rows.value = [];
  older.value = "";
  pages.value = [];
}

async function search(chain: readonly string[] = [""]): Promise<void> {
  if (phase.value === "loading" || (!props.target && !query.value)) return;
  if (chain.length === 1) reset();
  const request = ++generation;
  // Remember the requested page even if its response never arrives.
  pages.value = chain;
  phase.value = "loading";
  try {
    const result = await requestWorkspaceV2UiAction({
      method: "fileHistory.pathChanges",
      params: { documentId: props.target?.documentId ?? "", keyword: query.value, cursor: chain.at(-1) ?? "" },
    });
    if (request !== generation) return;
    if (props.target && result.items.some(item => item.documentId !== props.target?.documentId
        || item.currentPath !== props.target?.relativePath || item.effectiveRevisionId !== props.target?.effectiveRevisionId)) {
      reset();
      phase.value = "failed";
      return;
    }
    rows.value = result.items;
    older.value = result.nextCursor;
    incomplete.value ||= result.incomplete;
    phase.value = "ready";
  } catch {
    if (request === generation) phase.value = "failed";
  }
}

function enter(event: KeyboardEvent): void {
  if (!event.isComposing && event.keyCode !== 229) void search();
}

watch(query, reset, { flush: "sync" });
onMounted(() => { if (props.target || query.value) void search(); });
onBeforeUnmount(reset);
</script>

<template>
  <NModal :show="true" preset="card" class="path-history-dialog"
    style="width: min(660px, calc(100vw - 32px))"
    :title="t(target ? 'files.paths.title' : 'files.paths.find')"
    :auto-focus="false" @update:show="shown => { if (!shown) emit('close'); }">
    <div class="path-history" data-testid="path-history">
      <template v-if="target">
        <span class="label">{{ t("files.paths.current") }}</span>
        <strong ref="currentPath" tabindex="-1" data-testid="path-current">
          <bdi>{{ target.relativePath }}</bdi>
        </strong>
      </template>
      <template v-else>
        <div class="search-row">
          <NInput ref="input" v-model:value="keyword" clearable data-testid="path-keyword"
            :placeholder="t('files.paths.placeholder')" :input-props="{ 'aria-label': t('files.paths.placeholder') }"
            @keydown.enter="enter" />
          <NButton type="primary" :disabled="!query || phase === 'loading'" data-testid="path-submit" @click="search()">
            <template #icon><NIcon><Search /></NIcon></template>
            {{ t("files.paths.submit") }}
          </NButton>
        </div>
        <span class="label">{{ t("files.paths.scope") }}</span>
      </template>
      <div v-if="phase === 'loading'" role="status">{{ t("files.paths.loading") }}</div>
      <div v-else-if="phase === 'failed'" role="alert" class="actions">
        <span>{{ t(pages.length > 1 ? "files.paths.pageFailed" : "files.paths.failed") }}</span>
        <div class="actions">
          <NButton size="small" data-testid="path-retry" @click="search(pages.length > 1 ? pages : undefined)">
            {{ t("files.retry") }}
          </NButton>
          <NButton v-if="pages.length > 1" size="small" data-testid="path-restart" @click="search()">
            {{ t("files.paths.restart") }}
          </NButton>
        </div>
      </div>
      <template v-else-if="phase === 'ready'">
        <NAlert v-if="incomplete" type="warning" role="alert" data-testid="path-incomplete">
          {{ t("files.paths.incomplete") }}
        </NAlert>
        <ol v-if="rows.length" class="changes" data-testid="path-results">
          <li v-for="(item, i) in rows" :key="i" data-testid="path-change">
            <time :datetime="item.changedAt">
              {{ formatRevisionTime(item.changedAt, format) }}
              <span v-if="item.changeKind !== 'change'">
                · {{ t(item.changeKind === "reactivation" ? "files.paths.reactivated" : "files.paths.snapshot") }}
              </span>
            </time>
            <div class="step">
              <span>{{ t(item.changeKind === "reactivation" ? "files.paths.lastActive" : "files.paths.before") }}</span>
              <bdi>{{ item.previousPath }}</bdi>
            </div>
            <div v-if="item.changeKind !== 'reactivation' && (target || item.nextPath !== item.currentPath)" class="step">
              <span><NIcon :size="12" aria-hidden="true"><ArrowDown /></NIcon>{{ t("files.paths.after") }}</span>
              <bdi>{{ item.nextPath }}</bdi>
            </div>
            <div v-if="!target" class="destination">
              <div class="step">
                <span>{{ t("files.paths.current") }}</span>
                <bdi v-if="item.changeKind === 'reactivation' && item.previousPath === item.currentPath">{{ t("files.paths.sameLocation") }}</bdi>
                <bdi v-else>{{ item.currentPath }}</bdi>
              </div>
              <NButton size="small" data-testid="path-locate" @click="emit('locate', item)">
                {{ t("files.paths.locate") }}
              </NButton>
            </div>
          </li>
        </ol>
        <div v-else-if="older || pages.length > 1" role="status">{{ t("files.paths.pageEmpty") }}</div>
        <div v-else-if="!incomplete" role="status" data-testid="path-empty">
          {{ t(target ? "files.paths.unchanged" : "files.paths.empty") }}
        </div>
        <div v-if="pages.length > 1 || older" class="actions">
          <NButton v-if="pages.length > 1" size="small" data-testid="path-newer" @click="search(pages.slice(0, -1))">
            {{ t("files.paths.newer") }}
          </NButton>
          <NButton v-if="older" size="small" data-testid="path-older" @click="search([...pages, older])">
            {{ t("files.paths.older") }}
          </NButton>
        </div>
      </template>
    </div>
  </NModal>
</template>

<style scoped>
.path-history { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; max-height: 68vh; overflow-y: auto; }
.search-row, .destination, .actions { display: flex; align-items: center; gap: 8px; }
.actions, .destination { justify-content: space-between; flex-wrap: wrap; }
.label, time, .step span { color: var(--vt-fg-secondary); font-size: var(--vt-font-caption); }
.changes { list-style: none; padding: 0; margin: 0; overflow-y: auto; }
li { display: grid; gap: 6px; padding: 12px 8px; border-top: 1px solid var(--vt-border); }
.step { display: flex; align-items: baseline; gap: 12px; }
.step span { display: inline-flex; align-items: center; gap: 2px; min-width: 5em; flex-shrink: 0; }
bdi { white-space: break-spaces; overflow-wrap: anywhere; }
.destination { background: var(--vt-bg-subtle); padding: 6px 8px; border-radius: 6px; }
.destination .step { flex: 1 1 16em; min-width: 0; font-weight: 600; }
</style>
