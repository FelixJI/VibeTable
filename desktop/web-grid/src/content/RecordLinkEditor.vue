<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NAlert, NButton, NSelect, NTag } from "naive-ui";
import type { DocumentListLoadedPayload } from "@/contracts";
import type { RecordDocumentLink, RecordDocumentLinkSnapshot } from "@/contracts/generated/workbench";
import { t } from "@/i18n";
import { defaultDocumentQuery } from "@/services/documentWorkspaceService";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";
import { ContentModelClientError, useContentModelService } from "./contentModelService";

const props = defineProps<{
  tableId: string;
  recordId: string;
  documentLabels: Readonly<Record<string, string>>;
  fileProjection: readonly DocumentEntry[];
}>();
const emit = defineEmits<{
  openDocument: [documentId: string];
  menu: [open: boolean];
}>();
const service = useContentModelService();
type Document = DocumentListLoadedPayload["entries"][number];
type Role = RecordDocumentLink["role"];
const roles: readonly Role[] = ["reference", "source", "supporting", "output"];
const roleOptions = computed(() => roles.map(value => ({ label: t(`recordLinks.role.${value}`), value })));

const links = shallowRef<readonly RecordDocumentLinkSnapshot[]>([]);
const documentsById = shallowRef<ReadonlyMap<string, Document>>(new Map());
const linksLoading = ref(false);
const linksError = ref<string | null>(null);
const fileStatusError = ref<string | null>(null);
const operationError = ref<string | null>(null);
const saving = ref(false);
const selectedDocument = shallowRef<Document | null>(null);
const selectedRole = ref<Role>("reference");
const search = ref("");
const candidates = shallowRef<readonly Document[]>([]);
const candidateCursor = ref<string | null>(null);
const candidateLoading = ref(false);
const candidateError = ref<string | null>(null);
const documentOptions = computed(() => {
  const options = candidates.value.filter(available).map(option);
  const selection = selectedDocument.value;
  return selection && !options.some(item => item.value === selection.documentId)
    ? [option(selection), ...options]
    : options;
});
const blocked = computed(() => saving.value || linksLoading.value || linksError.value !== null);
let disposed = false;
let candidateRequest = 0;
let linkRequest = 0;
let openMenuId: string | null = null;

function option(document: Document) {
  return { label: `${document.displayName} · ${document.relativePath}`, value: document.documentId };
}

function available(document: Document | undefined): boolean {
  return document?.status === "active" && ["available", "remote"].includes(document.availability);
}

function selectDocument(id: string | null): void {
  if (selectedDocument.value?.documentId === id) return;
  selectedDocument.value = candidates.value.find(item => item.documentId === id && available(item)) ?? null;
}

function updateMenu(menuId: string, open: boolean): void {
  if (open) openMenuId = menuId;
  else if (openMenuId === menuId) openMenuId = null;
  emit("menu", openMenuId !== null);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function loadCandidates(cursor: string | null): Promise<void> {
  if (disposed) return;
  const request = ++candidateRequest;
  candidateLoading.value = true;
  candidateError.value = null;
  const needle = search.value.trim();
  const query = defaultDocumentQuery("", cursor);
  try {
    const page = await service.listDocuments(needle ? {
      ...query,
      logic: "or",
      filters: [
        { field: "displayName", operator: "contains", value: needle },
        { field: "relativePath", operator: "contains", value: needle },
      ],
    } : query);
    if (disposed || request !== candidateRequest) return;
    const entries = new Map((cursor === null ? [] : candidates.value).map(item => [item.documentId, item]));
    for (const item of page.entries) entries.set(item.documentId, item);
    candidates.value = [...entries.values()];
    candidateCursor.value = page.nextCursor;
  } catch (error) {
    if (!disposed && request === candidateRequest) candidateError.value = errorText(error);
  } finally {
    if (!disposed && request === candidateRequest) candidateLoading.value = false;
  }
}

watch(search, (_needle, _previous, onCleanup) => {
  candidateRequest += 1;
  candidates.value = [];
  candidateCursor.value = null;
  candidateLoading.value = true;
  candidateError.value = null;
  const timer = setTimeout(() => void loadCandidates(null), 180);
  onCleanup(() => clearTimeout(timer));
}, { flush: "sync" });

async function refreshLinks(): Promise<void> {
  const request = ++linkRequest;
  const isCurrent = () => !disposed && request === linkRequest;
  linksLoading.value = true;
  linksError.value = null;
  fileStatusError.value = null;
  try {
    const { items } = await service.listLinks(props.tableId, props.recordId);
    if (!isCurrent()) return;
    links.value = items;
  } catch (error) {
    if (isCurrent()) {
      linksError.value = errorText(error);
      linksLoading.value = false;
    }
    return;
  }
  try {
    // Resolve by exact UUID, including documents outside the file page's current query.
    // Keep queries bounded and avoid duplicate requests for links with different roles.
    const ids = [...new Set(links.value.map(item => item.link.documentId))];
    const resolved = new Map<string, Document>();
    for (let offset = 0; offset < ids.length; offset += 10) {
      const batch = ids.slice(offset, offset + 10);
      const page = await service.listDocuments({
        logic: "or",
        filters: batch.map(value => ({ field: "documentId", operator: "eq", value })),
        sort: [{ field: "documentId", direction: "asc" }],
        limit: batch.length,
        cursor: null,
      });
      if (!isCurrent()) return;
      for (const item of page.entries) if (batch.includes(item.documentId)) resolved.set(item.documentId, item);
    }
    documentsById.value = resolved;
  } catch (error) {
    if (isCurrent()) fileStatusError.value = errorText(error);
  } finally {
    if (isCurrent()) linksLoading.value = false;
  }
}

function duplicate(documentId: string, role: Role, except?: string): boolean {
  // tableId/recordId are fixed by the list query. Do not collapse legacy duplicates.
  return links.value.some(({ link }) => link.linkId !== except && link.documentId === documentId && link.role === role);
}

async function mutate(write: () => Promise<unknown>, clearSelection = false): Promise<void> {
  if (blocked.value || disposed) return;
  saving.value = true;
  operationError.value = null;
  try {
    await write();
    if (disposed) return;
    if (clearSelection) selectedDocument.value = null;
    await refreshLinks();
  } catch (error) {
    if (disposed) return;
    if (error instanceof ContentModelClientError && [
      "record_document_link.edit_conflict", "record_document_link.not_found",
      "content_model.edit_conflict", "content_model.not_found",
    ].includes(error.code)) {
      operationError.value = t("recordLinks.conflict");
      await refreshLinks();
    } else if (error instanceof ContentModelClientError && error.code === "record_document_link.record_missing") {
      operationError.value = t("recordLinks.recordUnavailable");
    } else if (error instanceof ContentModelClientError && error.code === "record_document_link.document_missing") {
      operationError.value = t("recordLinks.documentUnavailable");
      selectedDocument.value = null;
      await refreshLinks();
      if (!disposed) void loadCandidates(null);
    } else if (error instanceof ContentModelClientError && error.code === "record_document_link.duplicate") {
      operationError.value = t("recordLinks.duplicate");
      await refreshLinks();
    } else {
      operationError.value = errorText(error);
    }
  } finally {
    if (!disposed) saving.value = false;
  }
}

function createLink(): void {
  const document = selectedDocument.value;
  const role = selectedRole.value;
  if (!document || !available(document) || blocked.value) return;
  if (duplicate(document.documentId, role)) {
    operationError.value = t("recordLinks.duplicate");
    return;
  }
  // The contract caps order at 10,000 and permits ties (resolved by linkId).
  // At capacity reuse the tail rank without rewriting historical links.
  const order = Math.min(10_000, links.value.reduce((next, { link }) => Math.max(next, link.order + 1), 0));
  void mutate(() => service.commitLink({
    contractVersion: "1.0", linkId: crypto.randomUUID(),
    tableId: props.tableId, recordId: props.recordId, documentId: document.documentId, role, order,
  }), true);
}

function changeRole(item: RecordDocumentLinkSnapshot, role: Role): void {
  if (!roles.includes(role) || role === item.link.role || blocked.value || fileStatusError.value ||
      !available(documentsById.value.get(item.link.documentId))) return;
  if (duplicate(item.link.documentId, role, item.link.linkId)) {
    operationError.value = t("recordLinks.duplicate");
    return;
  }
  void mutate(() => service.commitLink({ ...item.link, role }, item.revision));
}

function repair(item: RecordDocumentLinkSnapshot): void {
  const document = selectedDocument.value;
  if (!document || !available(document) || document.documentId === item.link.documentId || blocked.value) return;
  if (duplicate(document.documentId, item.link.role, item.link.linkId)) {
    operationError.value = t("recordLinks.duplicate");
    return;
  }
  void mutate(() => service.repairLink(item.link.linkId, document.documentId, item.revision), true);
}

function openDocument(documentId: string): void {
  if (!blocked.value && !fileStatusError.value && available(documentsById.value.get(documentId))) emit("openDocument", documentId);
}

function refresh(): void {
  if (saving.value || linksLoading.value) return;
  selectedDocument.value = null;
  void loadCandidates(null);
  void refreshLinks();
}

// Treat shared file-list changes only as invalidation, not as evidence a UUID is missing.
watch(() => props.fileProjection, () => { if (!saving.value) void refreshLinks(); });
onBeforeUnmount(() => {
  disposed = true;
  emit("menu", false);
});
void loadCandidates(null);
void refreshLinks();
</script>

<template>
  <section class="record-links" data-testid="content-record-links">
    <header>
      <div><strong>{{ t("recordLinks.title") }}</strong><small>{{ t("recordLinks.hint") }}</small></div>
      <NButton size="tiny" data-testid="content-links-refresh" :disabled="saving || linksLoading" @click="refresh">
        {{ t("recordLinks.refresh") }}
      </NButton>
    </header>
    <NAlert v-if="operationError" type="error" data-testid="content-link-error">{{ operationError }}</NAlert>
    <NAlert v-if="linksError" type="error">{{ t("recordLinks.readFailed") }} {{ linksError }}</NAlert>
    <NAlert v-if="fileStatusError" type="error">{{ t("recordLinks.readFilesFailed") }} {{ fileStatusError }}</NAlert>
    <NAlert v-if="candidateError" type="error">{{ t("recordLinks.readFilesFailed") }} {{ candidateError }}
      <NButton size="tiny" @click="loadCandidates(candidateCursor)">{{ t("files.retry") }}</NButton>
    </NAlert>
    <div class="link-create">
      <NSelect :value="selectedDocument?.documentId ?? null" data-testid="content-link-document"
        filterable remote clearable :options="documentOptions" :loading="candidateLoading" :disabled="saving"
        :node-props="option => ({ 'data-testid': 'content-link-document-option', 'data-document-id': option.value })"
        :aria-label="t('recordLinks.pick')" :placeholder="t('recordLinks.pick')"
        @search="search = $event" @update:value="selectDocument" @update:show="updateMenu('document-picker', $event)" />
      <NSelect v-model:value="selectedRole" data-testid="content-link-role" :options="roleOptions"
        :node-props="option => ({ 'data-testid': 'content-link-role-option', 'data-role': option.value })"
        :disabled="saving" :aria-label="t('recordLinks.role')" @update:show="updateMenu('role-picker', $event)" />
      <NButton data-testid="content-link-create" :disabled="blocked || !selectedDocument" @click="createLink">
        {{ t("recordLinks.create") }}
      </NButton>
    </div>
    <NTag v-if="search.trim()" size="small" closable data-testid="content-link-search"
      @close="search = ''">{{ t("files.search") }} · {{ search.trim() }}</NTag>
    <NButton v-if="candidateCursor" size="tiny" data-testid="content-link-more-documents"
      :disabled="candidateLoading || saving" @click="loadCandidates(candidateCursor)">{{ t("files.loadMore") }}</NButton>
    <small v-if="linksLoading" role="status">{{ t("recordLinks.loading") }}</small>
    <article v-for="item in links" :key="item.link.linkId" class="link-card"
      :data-testid="`content-link-${item.link.linkId}`"
      :data-document-id="item.link.documentId" :data-role="item.link.role">
      <div class="link-name">
        <strong>{{ documentsById.get(item.link.documentId)?.displayName ?? documentLabels[item.link.documentId] ?? item.link.documentId }}</strong>
        <small>{{ documentsById.get(item.link.documentId)?.relativePath }}</small>
      </div>
      <NTag v-if="!linksLoading && !linksError && !fileStatusError" :type="available(documentsById.get(item.link.documentId)) ? 'success' : 'error'" size="small">
        {{ t(available(documentsById.get(item.link.documentId)) ? "recordLinks.active" : "recordLinks.broken") }}
      </NTag>
      <NSelect :value="item.link.role" size="small" data-testid="content-link-edit-role"
        :options="roleOptions" :disabled="blocked || !!fileStatusError || !available(documentsById.get(item.link.documentId))" :aria-label="t('recordLinks.editRole')"
        :node-props="option => ({ 'data-testid': 'content-link-role-option', 'data-role': option.value })"
        @update:value="changeRole(item, $event)" @update:show="updateMenu(`role-${item.link.linkId}`, $event)" />
      <div class="link-actions">
        <NButton size="tiny" data-testid="content-link-open" :disabled="blocked || !!fileStatusError || !available(documentsById.get(item.link.documentId))"
          @click="openDocument(item.link.documentId)">{{ t("recordLinks.locateFile") }}</NButton>
        <NButton v-if="!linksLoading && !linksError && !fileStatusError && !available(documentsById.get(item.link.documentId))" size="tiny"
          :title="t('recordLinks.repairHint')" data-testid="content-link-repair"
          :disabled="saving || !selectedDocument || selectedDocument.documentId === item.link.documentId"
          @click="repair(item)">{{ t("recordLinks.repair") }}</NButton>
        <NButton size="tiny" quaternary data-testid="content-link-delete" :disabled="blocked"
          @click="mutate(() => service.deleteLink(item.link.linkId, item.revision))">{{ t("recordLinks.remove") }}</NButton>
      </div>
    </article>
  </section>
</template>

<style scoped>
.record-links { display: grid; gap: 8px; margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--vt-border); }
.record-links header, .link-actions { display: flex; gap: 7px; align-items: center; flex-wrap: wrap; }
.record-links header { justify-content: space-between; }
.record-links header small { display: block; }
.record-links small { color: var(--vt-fg-muted); }
.link-create { display: grid; grid-template-columns: minmax(0, 1fr) 120px auto; gap: 6px; }
.link-card { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(100px, auto); align-items: center; gap: 7px; padding: 8px 9px; border: 1px solid var(--vt-border); border-radius: 8px; }
.link-name { display: grid; min-width: 0; overflow-wrap: anywhere; }
.link-actions { grid-column: 1 / -1; justify-content: flex-end; }
@media (max-width: 680px) { .link-create, .link-card { grid-template-columns: 1fr; } }
</style>
