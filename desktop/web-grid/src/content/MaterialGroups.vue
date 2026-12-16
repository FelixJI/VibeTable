<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NAlert, NButton, NCheckbox, NInput, NModal, NSelect, NTag } from "naive-ui";
import type { DocumentBridgeEntry, FileRevisionV2 } from "@/contracts";
import type { MaterialGroup, MaterialGroupSnapshot, MaterialMember } from "@/contracts/generated/workbench";
import { t } from "@/i18n";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";
import { ContentModelClientError, useContentModelService } from "./contentModelService";
import { hasRevisionGrant } from "./linkVersions";
import MaterialMemberPicker from "./MaterialMemberPicker.vue";
import {
  describeMember, materialPurposes, memberKey, needsConfirmation, pairIdentity, sameMember, type MaterialFile,
} from "./materialMembers";

const props = defineProps<{
  anchor: Pick<DocumentEntry, "documentId" | "relativePath">;
  selection: DocumentEntry | null;
  readOnly?: boolean;
}>();
const anchorPath = computed(() => props.selection?.documentId === props.anchor.documentId
  ? props.selection.relativePath : props.anchor.relativePath);
const emit = defineEmits<{
  close: [refreshDocuments: boolean];
  locate: [documentId: string, revisionId: string];
}>();
const service = useContentModelService();
const pageSize = 5;
const offset = ref(0);
const total = ref(0);
const items = shallowRef<readonly MaterialGroupSnapshot[]>([]);
const files = shallowRef(new Map<string, MaterialFile>());
const loading = ref(false);
const saving = ref(false);
const opening = ref<string | null>(null);
const blocked = computed(() => loading.value || saving.value || opening.value !== null);
const panel = ref<HTMLElement | null>(null);
const projectionChanged = ref(false);
const failure = ref("");
const lookupFailure = ref("");
const operationError = ref("");
const success = ref("");
const draft = shallowRef<MaterialGroup | null>(null);
const deleting = shallowRef<MaterialGroupSnapshot | null>(null);
// Capture the CAS base when editing starts, never from a later list refresh.
const original = shallowRef<MaterialGroupSnapshot | null>(null);
const purposes = computed(materialPurposes);
const cards = computed(() => {
  const groups = draft.value ? [{ group: draft.value, snapshot: original.value }] : items.value.map(snapshot => ({ group: snapshot.group, snapshot }));
  return groups.map(({ group, snapshot }) => ({
    group, snapshot,
    rows: group.members.map(member => describeMember(member, files.value.get(member.documentId), !!lookupFailure.value)),
  }));
});
const anchorId = computed(() => !original.value && !draft.value?.members.some(item => item.documentId === props.anchor.documentId)
  ? props.anchor.documentId : undefined);
const confirmPair = computed(() => !!draft.value && needsConfirmation(draft.value.members));
const pair = computed(() => cards.value[0]?.rows.filter(({ member }) => member.representative || member.purpose === "signed"));
const canSave = computed(() => {
  const group = draft.value;
  if (!group || props.readOnly || blocked.value || deleting.value || anchorId.value) return false;
  const length = Array.from(group.title.trim()).length;
  return length > 0 && length <= 120 && group.members.length > 0 && group.members.length <= 32 &&
    group.pairConfirmed === confirmPair.value;
});
let generation = 0;
let queriedFiles = false;
let disposed = false;
onBeforeUnmount(() => { disposed = true; });
watch([success, operationError], ([done, error]) => {
  if (panel.value && (done || error)) panel.value.scrollTop = 0;
}, { flush: "post" });
watch(deleting, target => {
  if (target) panel.value?.querySelector(".delete-confirmation")?.scrollIntoView?.({ block: "nearest" });
}, { flush: "post" });

function close(): void {
  if (saving.value || disposed) return;
  disposed = true;
  // Each cursorless global query retires the file pane's grants. Rebind its own query
  // on dismissal. Locate instead performs its own fresh, exact authority query.
  emit("close", queriedFiles);
}

function clearFeedback(): void {
  success.value = "";
  operationError.value = "";
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function remember(document: DocumentBridgeEntry, revisions?: readonly FileRevisionV2[], historyError?: string): void {
  files.value = new Map(files.value).set(document.documentId, {
    document, revisions: revisions && new Map(revisions.map(item => [item.revisionId, item])), historyError,
  });
}

async function resolveHistory(document: DocumentBridgeEntry, members: readonly MaterialMember[], current: () => boolean): Promise<void> {
  if (!hasRevisionGrant(document) || !document.capabilities.includes("history") || !members.some(member =>
    member.documentId === document.documentId && member.revisionId !== document.effectiveRevisionId)) {
    remember(document);
    return;
  }
  try {
    const revisions = await service.listRevisions(document);
    if (current()) remember(document, revisions);
  } catch (error) {
    if (current()) remember(document, undefined, message(error));
  }
}

async function readPage(start: number): Promise<void> {
  const request = ++generation;
  const current = () => !disposed && request === generation;
  projectionChanged.value = false;
  loading.value = true;
  failure.value = lookupFailure.value = "";
  items.value = [];
  files.value = new Map();
  total.value = 0;
  offset.value = start;
  try {
    const page = await service.listMaterialGroups({ documentId: props.anchor.documentId, offset: start, limit: pageSize });
    if (!current()) return;
    if (start > 0 && start >= page.total) {
      await readPage(Math.max(0, Math.floor((page.total - 1) / pageSize) * pageSize));
      return;
    }
    items.value = page.items;
    total.value = page.total;
    const members = page.items.flatMap(item => item.group.members);
    if (!members.length) return;
    queriedFiles = true;
    const documents = await service.resolveDocuments(members.map(member => member.documentId), current);
    if (!current()) return;
    // Effective labels come from the current projection. Read history once per
    // document with older pins, never by comparing version numbers or paths.
    for (const document of documents.values()) {
      if (!current()) return;
      await resolveHistory(document, members, current);
    }
  } catch (error) {
    if (!current()) return;
    if (items.value.length) lookupFailure.value = message(error);
    else failure.value = message(error);
  } finally {
    if (current()) loading.value = false;
  }
}

function refresh(start: number): void {
  if (disposed || blocked.value || draft.value) return;
  clearFeedback();
  deleting.value = null;
  void readPage(start);
}

function edit(snapshot: MaterialGroupSnapshot | null = null): void {
  if (disposed || blocked.value || props.readOnly || draft.value) return;
  clearFeedback();
  deleting.value = null;
  queriedFiles = true;
  original.value = snapshot;
  draft.value = snapshot?.group ?? {
    contractVersion: "1.0", groupId: crypto.randomUUID(), title: "", members: [], pairConfirmed: false,
  };
}

function resetEditor(): void {
  draft.value = null;
  original.value = null;
  deleting.value = null;
}

function cancelEdit(): void {
  resetEditor();
  clearFeedback();
  if (projectionChanged.value) void readPage(offset.value);
}

function replaceMembers(members: readonly MaterialMember[]): void {
  const group = draft.value;
  if (!group || blocked.value || props.readOnly || deleting.value) return;
  draft.value = {
    ...group, members,
    pairConfirmed: group.pairConfirmed && needsConfirmation(members) && pairIdentity(group.members) === pairIdentity(members),
  };
  clearFeedback();
}

function add(member: MaterialMember, file: DocumentBridgeEntry, revisions: readonly FileRevisionV2[]): void {
  const members = draft.value?.members;
  if (!members || members.length >= 32 || members.some(item => sameMember(item, member))) return;
  remember(file, revisions);
  replaceMembers([...members, member]);
}

function setPurpose(member: MaterialMember, purpose: MaterialMember["purpose"]): void {
  if (draft.value) replaceMembers(draft.value.members.map(item => item === member ? { ...item, purpose } : item));
}

function represent(member: MaterialMember, checked: boolean): void {
  if (draft.value) replaceMembers(draft.value.members.map(item => ({ ...item, representative: checked && item === member })));
}

function remove(member: MaterialMember): void {
  if (!draft.value) return;
  if (draft.value.members.length === 1 && original.value) deleting.value = original.value;
  else replaceMembers(draft.value.members.filter(item => item !== member));
}

async function write(removeGroup = false): Promise<void> {
  if (disposed || blocked.value || props.readOnly) return;
  const group = draft.value;
  const target = deleting.value;
  if (removeGroup ? !target : !canSave.value) return;
  clearFeedback();
  saving.value = true;
  try {
    if (removeGroup && target) await service.deleteMaterialGroup(target.group.groupId, target.revision);
    else if (group) await service.commitMaterialGroup({ ...group, title: group.title.trim() }, original.value?.revision ?? null);
    if (disposed) return;
    success.value = t(removeGroup ? "materials.deleted" : "materials.saved");
    const start = !removeGroup && !original.value ? 0 : offset.value;
    resetEditor();
    await readPage(start);
  } catch (error) {
    if (disposed) return;
    const code = error instanceof Error && "code" in error ? error.code : null;
    if (!removeGroup && code === "content_model.not_found") {
      // A missing group on commit fails CAS. A missing pin can be corrected in this draft.
      const index = error instanceof ContentModelClientError && error.path?.match(/^group\.members\[(\d+)\]$/)?.[1];
      const member = index && group?.members[Number(index)];
      const path = member && (files.value.get(member.documentId)?.document.relativePath ?? member.documentId);
      operationError.value = [path, t("materials.unavailable")].filter(Boolean).join(" · ");
    } else if (code === "content_model.edit_conflict" || code === "content_model.not_found") {
      operationError.value = t("materials.conflict");
      resetEditor();
      await readPage(offset.value);
    } else {
      operationError.value = `${t("materials.writeFailed")} ${message(error)}`;
    }
  } finally {
    if (!disposed) saving.value = false;
    if (!disposed && !draft.value && projectionChanged.value) void readPage(offset.value);
  }
}

async function open(member: MaterialMember): Promise<void> {
  if (disposed || blocked.value || draft.value) return;
  const request = generation;
  const current = () => !disposed && generation === request;
  clearFeedback();
  opening.value = memberKey(member);
  try {
    const fresh = await service.openLink(member, current);
    if (!fresh || !current()) return;
    const prior = files.value.get(member.documentId);
    if (prior?.document.effectiveRevisionId !== fresh.effectiveRevisionId) {
      await resolveHistory(fresh, items.value.flatMap(item => item.group.members), current);
      if (!current()) return;
    } else {
      files.value = new Map(files.value).set(member.documentId, { ...prior, document: fresh });
    }
    success.value = t("materials.opened");
  } catch (error) {
    if (current()) operationError.value = `${t("recordLinks.openPinnedFailed")} ${message(error)}`;
  } finally {
    if (current()) opening.value = null;
  }
}

// A shared list refresh is invalidation, not evidence that an off-page member is missing.
watch(() => props.selection, () => {
  if (disposed) return;
  if (draft.value || saving.value) {
    projectionChanged.value = true;
    return;
  }
  opening.value = null;
  deleting.value = null;
  void readPage(offset.value);
});
void readPage(0);
</script>

<template>
  <NModal :show="true" preset="card" :title="t('materials.title')" class="material-dialog"
    :closable="!saving" :mask-closable="!draft && !saving" :close-on-esc="!draft && !saving"
    @update:show="visible => { if (!visible) close(); }">
    <section ref="panel" class="materials" data-testid="material-groups" :aria-busy="blocked">
      <header>
        <strong>{{ anchorPath }}</strong>
        <div v-if="!draft" class="actions">
          <NButton size="small" data-testid="material-refresh" :disabled="blocked" @click="refresh(offset)">{{ t("files.refresh") }}</NButton>
          <NButton size="small" type="primary" data-testid="material-group-new" :disabled="blocked || readOnly || !!failure"
            @click="edit()">{{ t("materials.new") }}</NButton>
        </div>
      </header>
      <small>{{ t("materials.hint") }}</small>
      <small v-if="readOnly">{{ t("materials.readOnly") }}</small>
      <NAlert v-if="success" type="success" role="status" data-testid="material-success">{{ success }}</NAlert>
      <NAlert v-if="projectionChanged" type="warning" role="status" data-testid="material-changed">{{ t("materials.changed") }}</NAlert>
      <NAlert v-if="operationError" type="error" role="alert" data-testid="material-error">{{ operationError }}</NAlert>
      <NAlert v-if="failure" type="error" role="alert">{{ t("materials.readFailed") }} {{ failure }}</NAlert>
      <NAlert v-if="lookupFailure" type="warning" role="alert">{{ t("recordLinks.readFilesFailed") }} {{ lookupFailure }}</NAlert>
      <p v-if="loading" role="status">{{ t("materials.loading") }}</p>
      <p v-else-if="!draft && !failure && !total" data-testid="material-empty">{{ t("materials.empty") }}</p>
      <template v-else>
        <article v-for="{ group, rows, snapshot } in cards" :key="group.groupId" data-testid="material-group"
          :data-group-id="group.groupId" :data-pair-confirmed="group.pairConfirmed">
          <NInput v-if="draft" data-testid="material-group-title" :value="group.title" :maxlength="120" show-count
            :placeholder="t('materials.name')" :input-props="{ 'aria-label': t('materials.name') }" :disabled="blocked || readOnly || !!deleting"
            @update:value="value => draft = { ...group, title: value }" />
          <header v-else>
            <strong>{{ group.title }}</strong>
            <div class="actions">
              <NButton size="tiny" data-testid="material-group-edit" :disabled="blocked || readOnly || !!lookupFailure"
                @click="edit(snapshot)">{{ t("materials.edit") }}</NButton>
              <NButton size="tiny" type="error" secondary data-testid="material-group-delete" :disabled="blocked || readOnly"
                @click="deleting = snapshot">{{ t("materials.delete") }}</NButton>
            </div>
          </header>
          <div v-for="row in rows" :key="memberKey(row.member)" class="member" data-testid="material-member"
            :data-document-id="row.member.documentId" :data-revision-id="row.member.revisionId"
            :data-purpose="row.member.purpose" :data-representative="row.member.representative" :data-updated="row.updated">
            <div class="identity">
              <strong :title="row.member.documentId">{{ row.path }}</strong>
              <small :title="row.member.revisionId" data-testid="material-version">
                {{ t("recordLinks.pin") }} · {{ row.version }}<template v-if="row.current"> · {{ t("workspaceV2.fileTree.effective") }}</template>
              </small>
              <small v-if="row.updated" class="warning" data-testid="material-review">{{ t("materials.review", { version: row.effective }) }}</small>
              <small :class="{ warning: row.warning }" data-testid="material-status">{{ row.status }}</small>
            </div>
            <div v-if="draft" class="actions">
              <NSelect size="small" class="purpose" data-testid="material-edit-purpose"
                :options="row.unavailable ? purposes.filter(option => option.value !== 'signed' || row.member.purpose === 'signed') : purposes" :value="row.member.purpose"
                :aria-label="t('materials.purpose')" :disabled="blocked || readOnly || !!deleting"
                :node-props="option => ({ 'data-testid': 'material-purpose-option', 'data-purpose': option.value })"
                @update:value="setPurpose(row.member, $event)" />
              <NCheckbox data-testid="material-representative" :checked="row.member.representative"
                :disabled="blocked || readOnly || !!deleting || (row.unavailable && !row.member.representative)"
                @update:checked="represent(row.member, $event)">{{ t("materials.representative") }}</NCheckbox>
              <NButton size="tiny" :disabled="blocked || readOnly || !!deleting" data-testid="material-remove"
                @click="remove(row.member)">{{ t("materials.remove") }}</NButton>
            </div>
            <div v-else class="actions">
              <NTag size="small" :type="row.member.purpose === 'signed' ? 'warning' : 'default'">{{ t(`materials.purpose.${row.member.purpose}`) }}</NTag>
              <NTag v-if="row.member.representative" size="small" type="info">{{ t("materials.representative") }}</NTag>
              <NButton size="tiny" data-testid="material-locate" :disabled="blocked || !row.canLocate"
                @click="emit('locate', row.member.documentId, row.member.revisionId)">{{ t("recordLinks.locateFile") }}</NButton>
              <NButton size="tiny" data-testid="material-open" :disabled="blocked || !row.canOpen" :loading="opening === memberKey(row.member)"
                @click="open(row.member)">{{ t("materials.open") }}</NButton>
            </div>
          </div>
          <template v-if="draft">
            <MaterialMemberPicker v-if="group.members.length < 32" :key="anchorId" :anchor-id="anchorId" :members="group.members"
              :disabled="blocked || !!readOnly || !!deleting" @add="add" />
            <small v-else>{{ t("materials.full") }}</small>
            <div v-if="confirmPair" class="pair-review">
              <div v-for="item in pair" :key="memberKey(item.member)">
                <strong>{{ t(item.member.representative ? "materials.representative" : "materials.purpose.signed") }}</strong>
                · {{ item.path }} · {{ item.version }}
              </div>
              <NCheckbox data-testid="material-pair-confirm" :checked="group.pairConfirmed"
                :disabled="blocked || readOnly || !!deleting" @update:checked="value => draft = { ...group, pairConfirmed: value }">
                {{ t("materials.confirm") }}
              </NCheckbox>
            </div>
          </template>
          <small v-else-if="group.pairConfirmed" data-testid="material-confirmed">{{ t("materials.confirmed") }}</small>
          <NAlert v-if="deleting?.group.groupId === group.groupId" class="delete-confirmation" type="warning">
            {{ t("materials.deleteHint") }}
            <div class="actions">
              <NButton size="small" :disabled="blocked" @click="deleting = null">{{ t("common.cancel") }}</NButton>
              <NButton size="small" type="error" data-testid="material-delete-confirm" :disabled="blocked || readOnly"
                @click="write(true)">{{ t("materials.delete") }}</NButton>
            </div>
          </NAlert>
        </article>
      </template>
    </section>
    <template #footer>
      <div v-if="draft" class="actions">
        <NButton size="small" :disabled="blocked" data-testid="material-cancel" @click="cancelEdit">{{ t("common.cancel") }}</NButton>
        <NButton size="small" type="primary" data-testid="material-group-save" :disabled="!canSave" :loading="saving"
          @click="write()">{{ t("common.save") }}</NButton>
      </div>
      <div v-else class="actions">
        <small v-if="total">{{ t("recordLinks.range", { first: offset + 1, last: offset + items.length, total }) }}</small>
        <NButton v-if="offset > 0" size="small" data-testid="material-prev" :disabled="blocked"
          @click="refresh(Math.max(0, offset - pageSize))">{{ t("recordLinks.previous") }}</NButton>
        <NButton v-if="offset + pageSize < total" size="small" data-testid="material-next" :disabled="blocked"
          @click="refresh(offset + pageSize)">{{ t("recordLinks.next") }}</NButton>
        <NButton size="small" data-testid="material-close" :disabled="saving" @click="close">{{ t("common.close") }}</NButton>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
:global(.material-dialog) { width: min(740px, 94vw); }
.pair-review { display: grid; gap: 6px; padding: 8px 0; border-top: 1px solid var(--vt-border); }
.materials { display: grid; gap: 10px; max-height: 65vh; overflow: auto; overflow-wrap: anywhere; }
.materials header, .actions, .member { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.materials header, .member { justify-content: space-between; }
.actions { justify-content: flex-end; }
.materials article { display: grid; gap: 10px; padding: 12px; border: 1px solid var(--vt-border); border-radius: var(--vt-radius-lg); }
.materials strong { font-weight: 550; }
.member { padding-top: 8px; border-top: 1px solid var(--vt-border); }
.identity { display: grid; flex: 1 1 230px; min-width: 0; }
.materials small { color: var(--vt-fg-muted); }
.materials .warning { color: var(--vt-color-warning); }
.purpose { width: 145px; }
</style>
