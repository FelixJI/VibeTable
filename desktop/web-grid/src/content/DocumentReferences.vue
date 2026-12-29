<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NButton } from "naive-ui";
import type { RecordDocumentReference } from "@/contracts/generated/workbench";
import { t } from "@/i18n";
import type { FileRevisionTreeProjection } from "@/contracts/workspaceV2Bridge";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";
import ReferenceDetailPicker from "./ReferenceDetailPicker.vue";
import type { ReferenceDetail, ReferencePageAnchor, ReferenceVersionScope } from "./documentReferenceNavigation";
import { referenceImpact, sameReferenceImpact } from "./referenceImpact";
import { useContentModelService } from "./contentModelService";
import { hasFollowMimeMismatch, hasRevisionGrant, linkVersions, supportsLinkContent } from "./linkVersions";

const props = defineProps<{
  documentId: string;
  entry: DocumentEntry | null;
  workspaceScope: string;
  preview: boolean;
  revisionTree?: FileRevisionTreeProjection | null;
  referencePage?: ReferencePageAnchor | null;
  pending?: boolean;
}>();
const emit = defineEmits<{
  locateRecord: [tableId: string, recordId: string, anchor: ReferencePageAnchor];
  referenceSettled: [anchor: ReferencePageAnchor];
}>();
const service = useContentModelService();
const pageSize = 20;
const offset = ref(0);
const versionScope = ref<ReferenceVersionScope>();
const detail = shallowRef<ReferenceDetail>();
const detailName = ref<string | null>(null);
const choosingDetail = ref(false);
const position = computed(() => ({
  offset: offset.value,
  ...(versionScope.value ? { versionScope: versionScope.value } : {}),
  ...(detail.value ? { detail: detail.value } : {}),
}));
defineExpose({ position });
const impact = shallowRef<ReturnType<typeof referenceImpact>>(null);
const scopes = ["all", "follow", "pinned"] as const;
const showScopes = ref(false);
function selectScope(scope: typeof scopes[number]): void {
  const next = scope === "all" ? undefined : scope;
  if (next === versionScope.value) return;
  versionScope.value = next;
  void readPage(0);
}
const total = ref(0);
const items = shallowRef<readonly RecordDocumentReference[]>([]);
const hasDetailTable = computed(() => items.value.some(item => item.link.tableId === detail.value?.tableId));

function chooseDetail(next?: ReferenceDetail): void {
  detail.value = next;
  void readPage(offset.value);
}
const loading = ref(false);
const localTrees = shallowRef<ReadonlyMap<string, FileRevisionTreeProjection>>();
// During a selection change the old page can outlive its document for one update.
const versions = computed(() => linkVersions(items.value,
  id => props.entry?.documentId === id ? props.entry : undefined,
  () => props.revisionTree, localTrees.value));
const missingVersions = computed(() => items.value.some(({ link }) => versions.value.get(link.linkId)?.needsHistory));
const historyUnavailable = ref(false);

// History owns its own read. In preview one tree supplies all older pins on this file.
watch([() => props.workspaceScope, () => props.documentId, () => props.entry?.effectiveRevisionId],
  () => { localTrees.value = undefined; }, { flush: "sync" });
watch(() => {
  const entry = props.entry;
  return props.preview && !props.pending && !loading.value && entry?.status === "active"
    && entry.documentId === props.documentId && entry.capabilities.includes("history") && missingVersions.value
    ? entry : null;
}, async (entry, _, onCleanup) => {
  historyUnavailable.value = false;
  if (!entry?.effectiveRevisionId) return;
  let current = true;
  onCleanup(() => { current = false; });
  const { documentId, effectiveRevisionId } = entry;
  try {
    const revisions = await service.listRevisions(entry);
    if (!current) return;
    localTrees.value = new Map([[documentId, { documentId, effectiveRevisionId, revisions }]]);
    // A provisional pin (pN) can still gain a permanent number on refresh.
    // Its current label is verified as long as the revision is in this tree.
    if (missingVersions.value) {
      const present = new Set(revisions.map(revision => revision.revisionId));
      historyUnavailable.value = items.value.some(({ link }) => link.revisionId != null
        && !present.has(link.revisionId) && versions.value.get(link.linkId)?.needsHistory);
    }
  } catch {
    if (current) historyUnavailable.value = true;
  }
});

const failure = ref<string | null>(null);
// A return anchor marks exactly one freshly read row. Any later read clears
// both, so manual paging never replays the mark or the notice.
const currentLinkId = ref<string | null>(null);
const moved = ref(false);
const expired = shallowRef<{ linkId: string; useChanged: boolean } | null>(null);
const section = ref<HTMLElement | null>(null);
let generation = 0;
let appliedAnchor: ReferencePageAnchor | null = null;

// The anchor carries the offset the reader left from; a caller with another
// page size must still land on the page that contains it.
function anchorOffset(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value / pageSize) * pageSize) : 0;
}

function pageAnchor({ linkId, tableId, recordId }: RecordDocumentReference["link"]): ReferencePageAnchor {
  return { workspaceScope: props.workspaceScope, documentId: props.documentId, linkId, tableId, recordId, ...position.value };
}

// The names are a read-time plain-text projection. Blank or malformed values
// fall back explicitly, and an unavailable record never shows its last known
// title or summary; the link identity stays the only stable reference.
function displayText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text || null;
}

const rows = computed(() => items.value.map(item => {
  const available = item.recordAvailable === true;
  const table = displayText(item.tableDisplayName);
  const title = available ? displayText(item.recordTitle) : null;
  const summary = available ? displayText(item.recordSummary) : null;
  return {
    item,
    showIdentity: !title || !table,
    available,
    tableLabel: table ?? t("recordLinks.referenceTableUnnamed"),
    title: title ?? t("recordLinks.referenceRecordUntitled"),
    summary: summary && summary !== title ? summary : null,
    showDetail: available && item.link.tableId === detail.value?.tableId && !!detailName.value,
  };
}));

const opening = shallowRef<{ item: RecordDocumentReference } | null>(null);
const openFailure = shallowRef<{ item: RecordDocumentReference; message: string } | null>(null);

function retireOpen(): void {
  opening.value = null;
  openFailure.value = null;
}

watch([() => props.pending, () => props.entry?.entryHandle, () => props.entry?.effectiveRevisionId],
  retireOpen, { flush: "sync" });

async function openReference(item: RecordDocumentReference, index: number): Promise<void> {
  const entry = props.entry;
  if (!entry || props.pending || loading.value || opening.value || expired.value || item.recordAvailable !== true) return;
  const request = generation;
  const ticket = { item };
  const current = () => request === generation && opening.value === ticket;
  opening.value = ticket;
  openFailure.value = null;
  try {
    await service.openReference(item, entry, offset.value + index, versionScope.value ?? "all", current, page => {
      if (page && sameReferenceImpact(page, total.value, impact.value)) return;
      // Drop the entire stale snapshot. Retain only the scope and offset for
      // explicit refresh, and the ID to associate any open error with its use.
      expired.value = { linkId: item.link.linkId, useChanged: page === null };
      items.value = [];
      total.value = 0;
      impact.value = null;
      currentLinkId.value = null;
      moved.value = false;
    });
  } catch (error) {
    if (!current()) return;
    const hint = t(item.link.revisionId == null ? "recordLinks.openFailed" : "recordLinks.openPinnedFailed");
    openFailure.value = { item, message: `${hint} ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    if (current()) opening.value = null;
  }
}

async function readPage(nextOffset: number, anchor?: ReferencePageAnchor): Promise<void> {
  const request = ++generation;
  retireOpen();
  loading.value = true;
  expired.value = null;
  choosingDetail.value = false;
  detailName.value = null;
  impact.value = null;
  failure.value = null;
  offset.value = nextOffset;
  currentLinkId.value = null;
  moved.value = false;
  let loaded = false;
  try {
    const documentId = props.documentId;
    const scope = versionScope.value;
    const selected = detail.value;
    const load = (start: number) => service.listLinksByDocument({
      documentId, offset: start, limit: pageSize, versionScope: scope ?? "all",
      ...(selected ? { detailTableId: selected.tableId, detailFieldId: selected.fieldId } : {}),
    });
    let page = await load(nextOffset);
    if (request !== generation) return;
    if (anchor?.linkId && anchor.locateCreated) {
      const linkId = anchor.linkId;
      // listByDocument is ordered by logical_id (the link ID). A new UUID may
      // land on any page. Bound the search by the initial total even during edits.
      let low = 0;
      let high = Math.ceil(page.total / pageSize) - 1;
      while (low <= high && !page.items.some(item => item.link.linkId === linkId)) {
        const first = page.items[0]?.link.linkId;
        const last = page.items.at(-1)?.link.linkId;
        if (!first || linkId < first) high = Math.min(high, nextOffset / pageSize - 1);
        else if (last && linkId > last) low = nextOffset / pageSize + 1;
        else break;
        if (low > high) break;
        nextOffset = Math.floor((low + high) / 2) * pageSize;
        page = await load(nextOffset);
        if (request !== generation) return;
      }
      offset.value = nextOffset;
    }
    if (nextOffset > 0 && nextOffset >= page.total) {
      // A concurrent unlink may have removed the last page.
      await readPage(Math.max(0, Math.floor((page.total - 1) / pageSize) * pageSize), anchor);
      return;
    }
    impact.value = referenceImpact(page, scope);
    showScopes.value = impact.value !== null;
    items.value = page.items;
    detailName.value = selected ? displayText(page.detailFieldName) : null;
    total.value = page.total;
    loaded = true;
  } catch (error) {
    if (request !== generation) return;
    items.value = [];
    total.value = 0;
    failure.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (request === generation) {
      loading.value = false;
      if (anchor) emit("referenceSettled", anchor);
    }
  }
  // Only a page that was actually read may settle an anchor; a failed read
  // keeps the read error and must not claim the link moved.
  if (loaded && anchor) settle(anchor);
}

// The anchored page is reread, never restored from memory. The mark goes to
// the exact link only when this read still contains it; otherwise the reader
// is told once that its position changed and no other link borrows the mark.
function settle(anchor: ReferencePageAnchor): void {
  if (anchor.linkId === null) return;
  const { linkId, documentId, tableId, recordId } = anchor;
  if (!items.value.some(({ link }) => link.linkId === linkId && link.documentId === documentId
    && link.tableId === tableId && link.recordId === recordId)) {
    moved.value = true;
    return;
  }
  currentLinkId.value = linkId;
}

// A read can finish before the material's new grant lets us render the list.
watch([section, currentLinkId], ([container, linkId]) => {
  if (!container || !linkId) return;
  const row = container.querySelector<HTMLElement>('[aria-current="true"]');
  if (!row) return;
  // Scroll only the list container so the row is visible; focus stays put.
  const bounds = container.getBoundingClientRect();
  const target = row.getBoundingClientRect();
  if (target.top < bounds.top || target.height > bounds.height) container.scrollTop += target.top - bounds.top;
  else if (target.bottom > bounds.bottom) container.scrollTop += target.bottom - bounds.bottom;
}, { flush: "post" });

// Retire an in-flight read the moment the context changes, before any render.
watch([() => props.workspaceScope, () => props.documentId], () => { generation += 1; }, { flush: "sync" });
// Props settle together here: a return that changes the document and the
// anchor in one update reads the anchored page once instead of a wasted first page.
watch([() => props.workspaceScope, () => props.documentId, () => props.referencePage], () => {
  items.value = [];
  total.value = 0;
  showScopes.value = false;
  const anchor = props.referencePage;
  if (anchor && anchor !== appliedAnchor && anchor.workspaceScope === props.workspaceScope && anchor.documentId === props.documentId) {
    appliedAnchor = anchor;
    versionScope.value = anchor.versionScope;
    detail.value = anchor.detail;
    void readPage(anchorOffset(anchor.offset), anchor);
    return;
  }
  versionScope.value = undefined;
  detail.value = undefined;
  void readPage(0);
}, { immediate: true });
onBeforeUnmount(() => { generation += 1; });
</script>

<template>
  <section v-if="entry" class="document-references" :aria-label="t('recordLinks.references')" data-testid="document-references">
    <div v-if="showScopes || versionScope" class="reference-scopes" role="group" :aria-label="t('recordLinks.versionScope')">
      <button v-for="scope in scopes" :key="scope" type="button" :data-testid="'reference-scope-' + scope"
        :aria-pressed="scope === (versionScope ?? 'all')" @click="selectScope(scope)">
        {{ t(`recordLinks.scope.${scope}`) }} <b v-if="impact">{{ impact[scope] }}</b>
      </button>
    </div>
    <p v-if="impact" class="reference-impact" data-testid="reference-impact" role="status">
      {{ versionScope === "follow" ? t("recordLinks.impactFollow", { count: impact.followRecordCount })
        : versionScope === "pinned" ? t("recordLinks.impactPinned", { count: impact.pinnedRecordCount })
        : t("recordLinks.impactAll", { count: impact.recordCount, follow: impact.followRecordCount }) }}
    </p>
    <div class="reference-pager">
      <span v-if="!failure && !loading && total" role="status" data-testid="document-references-count">
        {{ t("recordLinks.range", { first: offset + 1, last: offset + items.length, total }) }}
      </span>
      <NButton v-if="offset > 0 && !expired" size="tiny" data-testid="document-references-prev" :disabled="loading"
        @click="readPage(Math.max(0, offset - pageSize))">{{ t("recordLinks.previous") }}</NButton>
      <NButton v-if="offset + pageSize < total" size="tiny" data-testid="document-references-next" :disabled="loading"
        @click="readPage(offset + pageSize)">{{ t("recordLinks.next") }}</NButton>
      <NButton v-if="!loading && items.some(item => item.recordAvailable)" size="tiny" data-testid="reference-choose-detail"
        :disabled="!!opening" :aria-expanded="choosingDetail" @click="choosingDetail = !choosingDetail">
        {{ t(choosingDetail ? "common.cancel" : detail ? "recordLinks.detail.change" : "recordLinks.detail.choose") }}
      </NButton>
      <NButton v-if="detail" size="tiny" quaternary data-testid="reference-clear-detail" :disabled="loading"
        @click="chooseDetail()">{{ t("recordLinks.detail.clear") }}</NButton>
      <NButton size="tiny" data-testid="document-references-refresh" :disabled="loading" @click="readPage(offset)">{{ t("recordLinks.refresh") }}</NButton>
    </div>
    <ReferenceDetailPicker v-if="choosingDetail" class="reference-list" :items="items" :selected="detail" @choose="chooseDetail" />
    <div v-show="!choosingDetail" ref="section" class="reference-list" data-testid="reference-list">
      <p v-if="detail && !loading && !failure && !detailName && hasDetailTable" role="status" data-testid="reference-detail-unavailable">
        {{ t("recordLinks.detail.unavailable") }}
      </p>
      <p v-else-if="detail && !loading && !failure && total && !hasDetailTable" role="status">{{ t("recordLinks.detail.otherPage") }}</p>
      <p v-if="moved" role="status" class="reference-moved" data-testid="document-reference-moved">{{ t("recordLinks.referenceMoved") }}</p>
      <p v-if="historyUnavailable" role="status" data-testid="document-reference-history-error">
        {{ t("recordLinks.referenceVersionFailed") }}
      </p>
      <p v-if="loading" role="status">{{ t("recordLinks.loading") }}</p>
      <p v-else-if="failure" role="alert" data-testid="document-references-error">{{ t("recordLinks.readFailed") }} {{ failure }}</p>
      <div v-else-if="expired" data-testid="document-reference" :data-link-id="expired.linkId">
        <p v-if="openFailure" class="open-failure" data-testid="document-reference-open-error" role="alert">{{ openFailure.message }}</p>
        <p v-if="!expired.useChanged || !openFailure" class="reference-moved" role="status">{{ t("recordLinks.referencesOutdated") }}</p>
      </div>
      <p v-else-if="total === 0" data-testid="document-references-empty">
        {{ versionScope === "follow" ? t("recordLinks.noFollow") : versionScope === "pinned" ? t("recordLinks.noPinned") : t("recordLinks.noReferences") }}
      </p>
      <ul v-else>
        <li v-for="(row, index) in rows" :key="row.item.link.linkId" data-testid="document-reference"
          :data-link-id="row.item.link.linkId" :data-table-id="row.item.link.tableId"
          :data-record-id="row.item.link.recordId" :data-role="row.item.link.role"
          :data-mode="row.item.link.revisionId == null ? 'follow' : 'revision'" :data-revision-id="row.item.link.revisionId"
          :aria-current="row.item.link.linkId === currentLinkId ? 'true' : undefined">
          <div class="reference-body">
            <div v-if="row.available" class="reference-heading">
              <strong class="reference-title" data-testid="document-reference-title">{{ row.title }}</strong>
              <small v-if="row.showDetail" class="reference-detail" data-testid="reference-detail-value">
                {{ detailName }} · {{ displayText(row.item.recordDetail) ?? t("recordLinks.detail.blank") }}
              </small>
            </div>
            <strong v-else class="reference-title reference-unavailable" data-testid="document-reference-unavailable">
              {{ t("recordLinks.recordUnavailable") }}
            </strong>
            <small data-testid="document-reference-table">{{ row.tableLabel }} · {{ t(`recordLinks.role.${row.item.link.role}`) }}</small>
            <small data-testid="document-reference-version" :title="row.item.link.revisionId ?? undefined"
              :data-has-update="versions.get(row.item.link.linkId)?.updated">{{ versions.get(row.item.link.linkId)?.label }}</small>
            <small v-if="row.summary" class="reference-summary" :title="row.summary" data-testid="document-reference-summary">{{ row.summary }}</small>
            <small v-if="!supportsLinkContent(entry)" data-testid="document-reference-unsupported">{{ t("recordLinks.unsupported") }}</small>
            <small v-else-if="hasFollowMimeMismatch(entry, row.item.link.revisionId)" data-testid="document-reference-mime-mismatch">
              {{ t("recordLinks.followMimeMismatch") }}
            </small>
            <small v-else-if="row.available && !hasRevisionGrant(entry)">{{ t("recordLinks.noRevisionGrant") }}</small>
            <small v-if="openFailure?.item === row.item" class="open-failure" data-testid="document-reference-open-error" role="alert">
              {{ openFailure.message }}
            </small>
            <details class="reference-identity" :open="row.showIdentity" data-testid="document-reference-identity">
              <summary>{{ t("recordLinks.referenceShowIds") }}</summary>
              <dl class="reference-ids" data-testid="document-reference-ids">
                <dt>{{ t("recordLinks.referenceTableId") }}</dt><dd>{{ row.item.link.tableId }}</dd>
                <dt>{{ t("recordLinks.referenceRecordId") }}</dt><dd>{{ row.item.link.recordId }}</dd>
              </dl>
            </details>
          </div>
          <div class="reference-actions">
            <NButton size="tiny" data-testid="document-reference-locate" :disabled="!row.available"
              @click="emit('locateRecord', row.item.link.tableId, row.item.link.recordId, pageAnchor(row.item.link))">{{ t("recordLinks.locateRecord") }}</NButton>
            <NButton v-if="row.available && hasRevisionGrant(entry) && supportsLinkContent(entry)
                && !hasFollowMimeMismatch(entry, row.item.link.revisionId)" size="tiny" secondary
              data-testid="document-reference-open" :disabled="pending || !!opening" :loading="opening?.item === row.item"
              @click="openReference(row.item, index)">
              {{ t(row.item.link.revisionId == null ? "recordLinks.openEffective" : "recordLinks.openPin") }}
            </NButton>
          </div>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.document-references {
  display: flex; flex: 0 1 auto; flex-direction: column; max-height: 46%; overflow: auto;
  padding: 8px 16px; border-bottom: 1px solid var(--vt-border);
}
.reference-scopes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; }
.reference-scopes button {
  padding: 4px; border: 1px solid var(--vt-border); border-radius: var(--vt-radius-md);
  background: transparent; font: inherit; font-size: var(--vt-font-caption); color: var(--vt-fg-secondary);
  cursor: pointer; overflow-wrap: anywhere;
}
.reference-scopes button:hover { background: var(--vt-color-primary-50); }
.reference-scopes button[aria-pressed="true"] {
  font-weight: 600; color: var(--vt-fg); background: var(--vt-color-primary-50); border-color: var(--vt-color-primary-500);
}
.reference-scopes button:focus-visible { outline: 2px solid var(--vt-color-primary-500); outline-offset: 1px; }
.reference-impact { color: var(--vt-fg); font-size: var(--vt-font-caption); }
.reference-pager { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; }
.reference-pager span { margin-right: auto; color: var(--vt-fg-secondary); font-size: var(--vt-font-caption); }
.reference-list { overflow: auto; min-height: min(66px, 10vh); overflow-wrap: anywhere; }
.document-references p { margin: 4px 0; }
.document-references ul { display: grid; gap: 5px; margin: 5px 0; padding: 0; list-style: none; }
.document-references li { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; padding: 7px 8px; border: 1px solid var(--vt-border); border-radius: var(--vt-radius-md); }
.document-references li[aria-current="true"] { border-color: var(--vt-color-primary-500); }
.reference-actions { display: grid; flex: none; gap: 5px; margin-top: 1px; }
.reference-moved { color: var(--vt-color-warning); }
.reference-body { display: grid; flex: 1 1 auto; gap: 1px; min-width: 0; overflow-wrap: anywhere; }
.reference-heading { display: flex; align-items: baseline; flex-wrap: wrap; gap: 1px 8px; }
.reference-title { font-weight: 550; color: var(--vt-fg); }
.reference-unavailable { font-weight: 500; color: var(--vt-color-danger); }
.document-references li small { color: var(--vt-fg-secondary); font-size: var(--vt-font-caption); }
.document-references li .reference-detail { color: var(--vt-fg); font-weight: 500; }
.document-references .open-failure { color: var(--vt-color-danger); }
.reference-summary { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.reference-identity { margin-top: 2px; font-size: var(--vt-font-caption); color: var(--vt-fg-secondary); }
.reference-identity summary { cursor: pointer; width: fit-content; }
.reference-ids { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 0 6px; margin: 2px 0 0; }
.reference-ids dt { color: var(--vt-fg-muted); }
.reference-ids dd { margin: 0; color: var(--vt-fg-secondary); user-select: text; }
</style>
