<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import {
  NAlert,
  NButton,
  NDrawer,
  NDrawerContent,
  NInput,
  NSelect,
  NSpin,
} from "naive-ui";
import type { ColumnSchema, FieldDefinitionV2, MutationRevision, SchemaSnapshotV2 } from "@/contracts";
import type {
  ContentProfile,
  ContentProfileSnapshot,
  RecordDocumentLinkSnapshot,
} from "@/contracts/generated/workbench";
import type { SourceDocument } from "./documentReferenceNavigation";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";
import type { FileRevisionTreeProjection } from "@/contracts/workspaceV2Bridge";
import { useHostBridge } from "@/services/bridgeContext";
import { formatProductDataRevision } from "@/services/tableService";
import { useContentModelService } from "./contentModelService";
import RecordLinkEditor from "./RecordLinkEditor.vue";
import { t } from "@/i18n";

const props = defineProps<{
  show: boolean;
  documentsOnly?: boolean;
  sourceDocument?: SourceDocument;
  primaryDisplayFieldId?: string;
  tableId: string;
  row: Readonly<Record<string, unknown>> | null;
  rowRevision?: MutationRevision | null;
  columns: readonly ColumnSchema[];
  documents: readonly DocumentEntry[];
  documentLabels: Readonly<Record<string, string>>;
  workspaceScope?: string | null;
  revisionTrees?: Readonly<Record<string, FileRevisionTreeProjection>>;
}>();
const emit = defineEmits<{
  close: [];
  saved: [];
  linked: [snapshot: RecordDocumentLinkSnapshot];
  openDocument: [documentId: string, revisionId?: string];
}>();
const bridge = useHostBridge();
const service = useContentModelService();
const loading = ref(false);
const saving = ref(false);
const fieldSelectOpen = ref(false);
const linkMenuOpen = ref(false);
const linkEditor = ref<InstanceType<typeof RecordLinkEditor> | null>(null);
defineExpose({
  sourceWritePending: computed(() => !!linkEditor.value?.sourceWritePending),
  sourceWriteError: computed(() => linkEditor.value?.operationError),
});
const error = ref<string | null>(null);
const schema = shallowRef<SchemaSnapshotV2 | null>(null);
const snapshot = ref<ContentProfileSnapshot | null>(null);
const titleDraft = ref("");
const summaryDraft = ref("");
const bodyDraft = ref("");
type ConfirmedRow = {
  row: Readonly<Record<string, unknown>>;
  revision: number | null;
  receipt?: { values: Readonly<Record<string, unknown>>; baseDigest: unknown };
};
const committed = shallowRef<ConfirmedRow | null>(null);
const titleField = ref<string | null>(null);
const bodyField = ref<string | null>(null);
const summaryField = ref<string | null>(null);
const searchableFields = ref<string[]>([]);
let generation = 0;
onBeforeUnmount(() => { generation += 1; });

const fields = computed<readonly FieldDefinitionV2[]>(() => schema.value?.fields ?? []);
const fieldById = computed(() => {
  const result = new Map<string, FieldDefinitionV2>();
  for (const field of fields.value) result.set(field.identity.fieldId, field);
  return result;
});
const textFields = computed<FieldDefinitionV2[]>(() => {
  const result: FieldDefinitionV2[] = [];
  for (const field of fields.value) {
    if (["text", "editor", "email", "url", "select"].includes(field.logicalType)) {
      result.push(field);
    }
  }
  return result;
});
const bodyFields = computed<FieldDefinitionV2[]>(() => {
  const result: FieldDefinitionV2[] = [];
  for (const field of fields.value) if (field.logicalType === "editor") result.push(field);
  return result;
});
const textOptions = computed(() => textFields.value.map((field) => ({
  label: field.displayName,
  value: field.identity.fieldId,
})));
const bodyOptions = computed(() => bodyFields.value.map((field) => ({
  label: field.displayName,
  value: field.identity.fieldId,
})));
const canLoad = computed(() => props.show && !!props.tableId && props.workspaceScope !== null);
const linkRecordId = computed(() => rowIdentity(props.row));
const linkScope = computed(() => JSON.stringify([
  props.workspaceScope, props.tableId, linkRecordId.value, props.sourceDocument?.documentId, props.sourceDocument?.revisionId,
]));
const profile = computed(() => snapshot.value?.profile ?? null);
const visibleRow = computed(() => {
  if (!props.row && !committed.value?.receipt) return null;
  return committed.value?.row ?? props.row;
});
const recordId = computed(() => rowIdentity(visibleRow.value));
const activeTitle = computed(() => fieldValue(profile.value?.titleFieldId));
const activeSummary = computed(() => fieldValue(profile.value?.summaryFieldId ?? null));
const activeBody = computed(() => fieldValue(profile.value?.bodyFieldId));
// A Lookup refresh can project the same row again while the user is typing.
// Bind the draft to the content and concurrency token seen at edit time.
const recordContent = computed(() => ({
  recordId: linkRecordId.value,
  title: activeTitle.value, summary: activeSummary.value, body: activeBody.value,
  digest: visibleRow.value?.__vibetableDigest,
}));
const draftBase = shallowRef<typeof recordContent.value | null>(null);
const editing = computed(() => draftBase.value !== null);
const draftStale = computed(() => {
  const base = draftBase.value;
  const current = recordContent.value;
  return !!base && (!current.recordId || base.recordId !== current.recordId
    || base.title !== current.title || base.summary !== current.summary
    || base.body !== current.body || base.digest !== current.digest);
});
const documentTitle = computed(() => {
  if (profile.value) return targetLabel(profile.value.titleFieldId);
  const primary = props.columns.find(column => column.fieldId === props.primaryDisplayFieldId);
  return primary ? visibleLabel(primary) : "";
});
const documentSummary = computed(() => {
  if (profile.value) return targetLabel(profile.value.summaryFieldId);
  for (const column of props.columns) {
    const label = visibleLabel(column);
    if (label && label !== documentTitle.value) return `${column.title} · ${label}`;
  }
  return "";
});

function visibleLabel(column: ColumnSchema): string {
  const field = column.fieldId ? fieldById.value.get(column.fieldId) : undefined;
  if (!field || field.identity.physicalName !== column.name || !["text", "number", "select"].includes(field.logicalType)) return "";
  return targetLabel(column.fieldId);
}

function targetLabel(fieldId: string | null | undefined): string {
  const field = fieldId ? fieldById.value.get(fieldId) : undefined;
  if (!field || field.lifecycle.state !== "active" || field.identity.fieldId === profile.value?.bodyFieldId) return "";
  const value = props.row?.[field.identity.physicalName];
  if (field.logicalType === "select") {
    const ids = Array.isArray(value) ? value : [value];
    return field.select?.options.filter(option => option.state === "active" && ids.includes(option.optionId))
      .map(option => option.label).join(", ") ?? "";
  }
  if (!["text", "email", "url", "number"].includes(field.logicalType)) return "";
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value).trim();
  return text.length > 160 ? text.slice(0, 160) + "…" : text;
}

function rowIdentity(row: Readonly<Record<string, unknown>> | null): string | null {
  const value = row?.rowKey ?? row?.id;
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

function fieldValue(fieldId: string | null | undefined): string {
  if (!fieldId || !visibleRow.value) return "";
  const field = fieldById.value.get(fieldId);
  const value = field ? visibleRow.value[field.identity.physicalName] : undefined;
  return value === null || value === undefined ? "" : String(value);
}

function resetDrafts(): void {
  titleDraft.value = activeTitle.value;
  summaryDraft.value = activeSummary.value;
  bodyDraft.value = activeBody.value;
}

function toggleEditing(): void {
  if (saving.value) return;
  draftBase.value = editing.value ? null : recordContent.value;
  resetDrafts();
}

async function load(): Promise<void> {
  if (!canLoad.value) return;
  const request = generation;
  loading.value = true;
  error.value = null;
  try {
    const [definition, loaded] = await Promise.all([
      bridge.request("schema.getTable", { tableId: props.tableId }),
      service.loadProfile(props.tableId),
    ]);
    if (request !== generation) return;
    schema.value = definition;
    snapshot.value = loaded;
    if (loaded) {
      titleField.value = loaded.profile.titleFieldId;
      bodyField.value = loaded.profile.bodyFieldId;
      summaryField.value = loaded.profile.summaryFieldId;
      searchableFields.value = [...loaded.profile.searchableFieldIds];
    } else {
      titleField.value = null;
      bodyField.value = null;
      summaryField.value = null;
      searchableFields.value = [];
    }
    if (!props.documentsOnly) resetDrafts();
  } catch (cause) {
    if (request === generation) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (request === generation) loading.value = false;
  }
}

async function saveProfile(): Promise<void> {
  if (!canLoad.value || saving.value || !titleField.value || !bodyField.value || searchableFields.value.length === 0) return;
  const request = generation;
  saving.value = true;
  error.value = null;
  const next: ContentProfile = {
    contractVersion: "1.0",
    tableId: props.tableId,
    titleFieldId: titleField.value,
    bodyFieldId: bodyField.value,
    summaryFieldId: summaryField.value,
    searchableFieldIds: searchableFields.value,
  };
  try {
    const saved = await service.commitProfile(next, snapshot.value?.revision ?? null);
    if (request !== generation) return;
    snapshot.value = saved;
    resetDrafts();
  } catch (cause) {
    if (request === generation) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (request === generation) saving.value = false;
  }
}

async function saveRecord(): Promise<void> {
  const current = profile.value;
  const definition = schema.value;
  const row = visibleRow.value;
  const id = linkRecordId.value;
  if (!canLoad.value || saving.value || !current || !definition || !row || !id
    || !draftBase.value || draftStale.value) return;
  const request = generation;
  // A reload can clear the row between a write and its receipt. The draft
  // survives that gap, but not a switch to another record (even A → B → A).
  const draft = draftBase.value;
  const stillCurrent = () => request === generation && draft === draftBase.value;
  const values: Record<string, unknown> = {};
  for (const [fieldId, next] of [
    [current.titleFieldId, titleDraft.value],
    [current.bodyFieldId, bodyDraft.value],
    [current.summaryFieldId, summaryDraft.value],
  ] as const) {
    if (!fieldId) continue;
    const field = fieldById.value.get(fieldId);
    if (!field) continue;
    const previous = row[field.identity.physicalName];
    if (String(previous ?? "") !== next) values[field.identity.physicalName] = next;
  }
  if (Object.keys(values).length === 0) {
    draftBase.value = null;
    return;
  }
  const digest = draft.digest;
  saving.value = true;
  error.value = null;
  try {
    const receipt = await service.commitRecord({
      tableId: props.tableId,
      schemaRevision: definition.schemaRevision,
      recordId: id,
      values,
      expectedDigest: typeof digest === "string" ? digest : null,
    });
    if (!stillCurrent()) return;
    const affected = receipt.affectedRows.find((row) => row.recordId === id);
    acceptConfirmedRow({
      row: { ...row, ...values, ...(affected ? { __vibetableDigest: affected.digest } : {}) },
      revision: receiptRevision(receipt.newRevision),
      receipt: { values, baseDigest: digest },
    });
    reconcileCommittedRow();
    draftBase.value = null;
    emit("saved");
  } catch (cause) {
    if (stillCurrent()) error.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    if (request === generation) saving.value = false;
  }
}

// Mask, Escape and the close button all go through this controlled event.
// Keep the drawer mounted while the editor awaits the write receipt.
function onDrawerVisibility(show: boolean): void {
  if (!show && !linkEditor.value?.sourceWritePending) emit("close");
}

watch(() => [canLoad.value, props.workspaceScope, props.tableId], () => {
  generation += 1;
  fieldSelectOpen.value = false;
  linkMenuOpen.value = false;
  saving.value = false;
  loading.value = false;
  draftBase.value = null;
  schema.value = null;
  snapshot.value = null;
  committed.value = null;
  error.value = null;
  void load();
}, { immediate: true });
watch(linkRecordId, id => {
  // A reload can temporarily remove the row. Keep the draft copyable but
  // never transfer it to another record or save without its original target.
  if (id && id !== draftBase.value?.recordId) draftBase.value = null;
}, { flush: "sync" });

function receiptRevision(value: string | null): number | null {
  const revision = Number(value?.slice("data_".length));
  return Number.isSafeInteger(revision) && revision >= 0 && formatProductDataRevision(revision) === value
    ? revision : null;
}

// A restore can have exactly the pre-save digest. Order the receipt and
// reads by table revision, including reads that beat the receipt. A later
// refresh can reset the grid's revision floor, so retain the selected row.
function acceptConfirmedRow(next: ConfirmedRow): void {
  const previous = committed.value;
  if (previous?.revision != null && next.revision !== null) {
    if (next.revision < previous.revision) return;
  } else if (previous?.receipt && !next.receipt
    && next.row.__vibetableDigest === previous.receipt.baseDigest
    && Object.entries(previous.receipt.values).some(([field, value]) => next.row[field] !== value)) {
    return;
  }
  committed.value = next.receipt || next.revision !== null ? next : null;
}

function reconcileCommittedRow(): void {
  const row = props.row;
  if (!row || props.documentsOnly) return;
  if (committed.value && rowIdentity(row) !== rowIdentity(committed.value.row)) {
    committed.value = null;
  } else if (committed.value || (saving.value && draftBase.value)) {
    const page = props.rowRevision;
    const revision = page?.databaseSessionId === "pocketbase" && page.schemaRevision === schema.value?.schemaRevision
      ? page.dataRevision : null;
    acceptConfirmedRow({ row, revision });
  }
  if (!editing.value) resetDrafts();
}

watch([() => props.row, () => props.rowRevision], reconcileCommittedRow, { deep: true });
</script>

<template>
  <NDrawer
    :show="show"
    :width="760"
    :close-on-esc="!fieldSelectOpen && !linkMenuOpen"
    placement="right"
    @update:show="onDrawerVisibility"
  >
    <NDrawerContent closable :title="documentsOnly ? t('recordLinks.title') : profile ? '内容记录' : '配置内容记录'">
      <NSpin v-if="loading" class="content-loading" />
      <NAlert v-if="error" type="error" class="content-alert">{{ error }}</NAlert>
      <NAlert v-if="canLoad && !visibleRow && !editing" type="info" data-testid="content-select-record">{{ t("recordLinks.selectOne") }}</NAlert>
      <section v-if="documentsOnly && canLoad && linkRecordId" class="document-target" data-testid="record-document-target">
        <span>{{ schema?.displayName || tableId }}</span>
        <strong :title="documentTitle">{{ documentTitle || t("views.recordFallback", { id: linkRecordId }) }}</strong>
        <span v-if="documentSummary && documentSummary !== documentTitle" :title="documentSummary">{{ documentSummary }}</span>
        <small v-if="documentTitle">{{ t("views.recordFallback", { id: linkRecordId }) }}</small>
      </section>
      <section v-if="!documentsOnly && canLoad && !loading && !profile && schema" class="profile-config" data-testid="content-profile-config">
        <h3>把现有字段组织成内容页</h3>
        <p>配置只引用 SchemaCore 字段；正文仍保存在当前 PocketBase 记录中。</p>
        <label>
          标题字段
          <NSelect
            v-model:value="titleField"
            data-testid="content-profile-title"
            :options="textOptions"
            @update:show="fieldSelectOpen = $event"
          />
        </label>
        <label>
          正文字段
          <NSelect
            v-model:value="bodyField"
            data-testid="content-profile-body"
            :options="bodyOptions"
            @update:show="fieldSelectOpen = $event"
          />
        </label>
        <label>
          摘要字段
          <NSelect
            v-model:value="summaryField"
            data-testid="content-profile-summary"
            clearable
            :options="textOptions"
            @update:show="fieldSelectOpen = $event"
          />
        </label>
        <label>
          进入搜索的字段
          <NSelect
            v-model:value="searchableFields"
            data-testid="content-profile-searchable"
            multiple
            :options="textOptions"
            @update:show="fieldSelectOpen = $event"
          />
        </label>
        <NButton type="primary" data-testid="content-profile-save" :loading="saving" :disabled="!titleField || !bodyField || !searchableFields.length" @click="saveProfile">保存内容配置</NButton>
      </section>
      <section v-else-if="!documentsOnly && profile" class="content-layout" data-testid="content-record-panel">
        <aside class="field-navigation">
          <strong>字段导航</strong>
          <a v-for="fieldId in profile.searchableFieldIds" :key="fieldId" :href="`#content-${fieldId}`">
            {{ fieldById.get(fieldId)?.displayName ?? fieldId }}
          </a>
        </aside>
        <main class="content-main">
          <template v-if="visibleRow || editing">
            <div v-if="linkRecordId || editing" class="content-actions">
              <NButton size="small" data-testid="content-edit" :disabled="saving" @click="toggleEditing">{{ editing ? '取消编辑' : '编辑内容' }}</NButton>
              <NButton v-if="editing" size="small" type="primary" data-testid="content-record-save" :disabled="draftStale" :loading="saving" @click="saveRecord">保存记录</NButton>
            </div>
            <NAlert v-if="draftStale" type="warning">{{ t(linkRecordId ? "recordLinks.draftStale" : "recordLinks.draftUnavailable") }}</NAlert>
            <NInput v-if="editing" v-model:value="titleDraft" :readonly="saving" size="large" />
            <h1 v-else>{{ activeTitle || `记录 ${recordId}` }}</h1>
            <NInput v-if="editing && profile.summaryFieldId" v-model:value="summaryDraft" :readonly="saving" type="textarea" :autosize="{ minRows: 2, maxRows: 5 }" />
            <p v-else-if="activeSummary" class="content-summary">{{ activeSummary }}</p>
            <NInput v-if="editing" v-model:value="bodyDraft" :readonly="saving" type="textarea" :autosize="{ minRows: 14, maxRows: 32 }" />
            <article v-else class="content-body">{{ activeBody }}</article>

          </template>
        </main>
      </section>
      <NAlert v-if="canLoad && visibleRow && !linkRecordId && !editing" type="info">{{ t("recordLinks.recordUnavailable") }}</NAlert>
      <RecordLinkEditor v-if="canLoad && linkRecordId && (!sourceDocument || (schema && !loading && !error))"
        ref="linkEditor" :key="linkScope"
        :source-document="sourceDocument" @linked="emit('linked', $event)"
        :table-id="tableId" :record-id="linkRecordId" :document-labels="documentLabels" :file-projection="documents"
        :revision-trees="revisionTrees" @open-document="(...args) => emit('openDocument', ...args)"
        @menu="linkMenuOpen = $event" />
    </NDrawerContent>
  </NDrawer>
</template>

<style scoped>
.document-target { display: grid; gap: 4px; color: var(--vt-fg-muted); }
.document-target > * { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.document-target strong { color: var(--vt-fg); font-size: 18px; }
.document-target small { user-select: text; }
.content-loading { display: grid; min-height: 240px; place-items: center; }
.content-alert { margin-bottom: 12px; }
.profile-config { display: grid; max-width: 520px; gap: 14px; padding: 8px 2px; }
.profile-config h3 { margin: 0; font-size: 18px; }
.profile-config p { margin: -8px 0 2px; color: var(--vt-fg-muted); }
.profile-config label { display: grid; gap: 6px; color: var(--vt-fg-secondary); font-size: 12px; font-weight: 600; }
.content-layout { display: grid; grid-template-columns: 138px minmax(0, 1fr); gap: 20px; }
.field-navigation { position: sticky; top: 0; display: flex; align-self: start; flex-direction: column; gap: 5px; padding: 10px; border: 1px solid var(--vt-border); border-radius: 10px; background: var(--vt-bg-subtle); }
.field-navigation strong { margin-bottom: 4px; font-size: 11px; text-transform: uppercase; }
.field-navigation a { overflow: hidden; padding: 4px 5px; color: var(--vt-fg-secondary); font-size: 12px; text-decoration: none; text-overflow: ellipsis; white-space: nowrap; }
.content-main { min-width: 0; }
.content-actions { display: flex; justify-content: flex-end; gap: 6px; margin-bottom: 12px; }
.content-main h1 { margin: 0; font-size: 28px; letter-spacing: -.03em; }
.content-summary { margin: 10px 0 22px; color: var(--vt-fg-muted); font-size: 14px; line-height: 1.55; }
.content-body { min-height: 260px; white-space: pre-wrap; font-size: 15px; line-height: 1.75; }
@media (max-width: 680px) { .content-layout { grid-template-columns: 1fr; } .field-navigation { position: static; flex-direction: row; overflow: auto; } }
</style>
