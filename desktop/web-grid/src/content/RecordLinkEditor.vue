<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NAlert, NButton, NSelect, NTag } from "naive-ui";
import type { DocumentBridgeEntry as Document, FileRevisionV2 } from "@/contracts";
import type { FileRevisionTreeProjection } from "@/contracts/workspaceV2Bridge";
import type { RecordDocumentLink, RecordDocumentLinkSnapshot } from "@/contracts/generated/workbench";
import { t } from "@/i18n";
import { useFileExportStore, type ExportOutcome } from "@/composables/useFileTransfers";
import { defaultDocumentQuery } from "@/services/documentWorkspaceService";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";
import { ContentModelClientError, FollowMimeMismatchError, useContentModelService } from "./contentModelService";
import { effectiveLabel, hasFollowMimeMismatch, hasRevisionGrant, linkVersions, supportsLinkContent } from "./linkVersions";
import { useLinkTarget } from "./useLinkTarget";
import type { SourceDocument } from "./documentReferenceNavigation";

const props = defineProps<{
  tableId: string;
  recordId: string;
  sourceDocument?: SourceDocument;
  documentLabels: Readonly<Record<string, string>>;
  fileProjection: readonly DocumentEntry[];
  revisionTrees?: Readonly<Record<string, FileRevisionTreeProjection>>;
}>();
const emit = defineEmits<{
  openDocument: [documentId: string, revisionId?: string];
  menu: [open: boolean];
  linked: [snapshot: RecordDocumentLinkSnapshot];
}>();
const service = useContentModelService();
const {
  selectedDocument, mode, modeOptions, selectedRevision, revisionOptions, historyLoading, historyError, target,
} = useLinkTarget(service.listRevisions, rememberHistory, props.sourceDocument);
const localTrees = shallowRef(new Map<string, FileRevisionTreeProjection>());

function rememberHistory(document: Document, revisions: readonly FileRevisionV2[]): void {
  const { documentId, effectiveRevisionId } = document;
  localTrees.value = new Map(localTrees.value).set(documentId, { documentId, effectiveRevisionId, revisions });
}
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
// Closing can still cancel the preflight read. Once sent, the write must
// return its receipt or error before the user can dismiss this drawer.
const sourceWritePending = ref(false);
defineExpose({ sourceWritePending, operationError });
const opening = ref<string | null>(null);
const exporting = ref(false);
const exportResult = ref<(ExportOutcome & { linkId: string }) | null>(null);
const openError = ref<{ linkId: string; message: string } | null>(null);
const versions = computed(() => linkVersions(
  links.value, id => documentsById.value.get(id), id => props.revisionTrees?.[id], localTrees.value,
));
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
const blocked = computed(() => saving.value || opening.value !== null || linksLoading.value || linksError.value !== null);
let disposed = false;
let candidateRequest = 0;
let linkRequest = 0;
let openMenuId: string | null = null;

function option(document: Document) {
  const warning = mode.value === "follow" && hasFollowMimeMismatch(document) ? ` · ${t("recordLinks.followMimeStatus")}` : "";
  return { label: `${document.displayName} · ${document.relativePath}${warning}`, value: document.documentId };
}

function available(document: Document | undefined): boolean {
  // A missing working copy does not break a link to the authority's immutable content.
  return hasRevisionGrant(document) || (document?.status === "active" && ["available", "remote"].includes(document.availability));
}

function targetChanged(previous: Document, fresh: Document): boolean {
  return fresh.effectiveRevisionId !== previous.effectiveRevisionId || fresh.mimeType !== previous.mimeType ||
    fresh.relativePath !== previous.relativePath || fresh.extension !== previous.extension ||
    hasRevisionGrant(fresh) !== hasRevisionGrant(previous);
}

function selectDocument(id: string | null): void {
  if (disposed || saving.value || opening.value !== null || selectedDocument.value?.documentId === id) return;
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
    if (props.sourceDocument) {
      const current = () => !disposed && request === candidateRequest;
      const original = await resolveSource(props.sourceDocument.documentId, current);
      if (!current()) return;
      if (!original) throw new Error(t("recordLinks.originalMissing"));
      selectedDocument.value = original;
      return;
    }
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
    for (const item of page.entries) {
      entries.set(item.documentId, item);
      if (selectedDocument.value?.documentId === item.documentId &&
          (!available(item) || targetChanged(selectedDocument.value, item))) {
        selectedDocument.value = null;
      }
    }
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
  openError.value = null;
  exportResult.value = null;
  linksError.value = null;
  documentsById.value = new Map();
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
    // When confirming one source, only the relation keys are needed to detect duplicates.
    if (props.sourceDocument) return;
    const resolved = await service.resolveDocuments(links.value.map(item => item.link.documentId), isCurrent);
    if (isCurrent()) documentsById.value = resolved;
  } catch (error) {
    if (isCurrent()) fileStatusError.value = errorText(error);
  } finally {
    if (isCurrent()) linksLoading.value = false;
  }
}

function duplicate(next: Pick<RecordDocumentLink, "documentId" | "revisionId" | "role">, except?: string): boolean {
  // Omitted and null both follow effective; preserve legacy duplicates in the list.
  const exists = links.value.some(({ link }) => link.linkId !== except && link.documentId === next.documentId &&
    link.role === next.role && (link.revisionId ?? null) === (next.revisionId ?? null));
  if (exists) operationError.value = t("recordLinks.duplicate");
  return exists;
}

async function mutate(write: () => Promise<unknown>, clearSelection = false): Promise<void> {
  if (blocked.value || disposed) return;
  saving.value = true;
  operationError.value = null;
  try {
    await write();
    if (disposed || props.sourceDocument) return;
    if (clearSelection) selectedDocument.value = null;
    await refreshLinks();
  } catch (error) {
    if (disposed) return;
    if (error instanceof ContentModelClientError && [
      "record_document_link.edit_conflict", "record_document_link.not_found",
      "content_model.edit_conflict", "content_model.not_found",
    ].includes(error.code)) {
      operationError.value = t("recordLinks.conflict");
      selectedDocument.value = null;
      await refreshLinks();
    } else if (error instanceof ContentModelClientError && error.code === "record_document_link.record_missing") {
      operationError.value = t("recordLinks.recordUnavailable");
    } else if (error instanceof ContentModelClientError && [
      "record_document_link.document_missing", "record_document_link.document_lookup_failed",
    ].includes(error.code)) {
      if (error.code === "record_document_link.document_missing") {
        operationError.value = t("recordLinks.documentUnavailable");
      } else {
        operationError.value = error.path === "revisionId" ? t("recordLinks.revisionUnavailable") : error.message;
      }
      resetCandidates();
      await refreshLinks();
    } else if (error instanceof ContentModelClientError && error.code === "record_document_link.duplicate") {
      operationError.value = t("recordLinks.duplicate");
      await refreshLinks();
    } else {
      operationError.value = errorText(error);
    }
  } finally {
    sourceWritePending.value = false;
    if (!disposed) saving.value = false;
  }
}

async function resolveSource(documentId: string, current: () => boolean): Promise<Document | null> {
  const document = (await service.resolveDocuments([documentId], current)).get(documentId);
  return document?.documentId === documentId && document.status === "active" && available(document) ? document : null;
}

async function confirmSourceLink(link: RecordDocumentLink): Promise<void> {
  const shown = selectedDocument.value;
  if (!shown || props.sourceDocument?.documentId !== link.documentId) return;
  const request = candidateRequest;
  const current = () => !disposed && request === candidateRequest && selectedDocument.value === shown;
  const fresh = await resolveSource(link.documentId, current);
  if (!current()) return;
  if (!fresh) {
    selectedDocument.value = null;
    throw new Error(t("recordLinks.originalMissing"));
  }
  if (targetChanged(shown, fresh)) {
    selectedDocument.value = fresh;
    throw new Error(t("recordLinks.originalChanged"));
  }
  sourceWritePending.value = true;
  const saved = await service.commitLink(link);
  if (disposed) return;
  const result = saved?.link;
  if (!saved?.revision || !result || result.linkId !== link.linkId || result.documentId !== link.documentId ||
      result.tableId !== link.tableId || result.recordId !== link.recordId || result.role !== link.role ||
      (result.revisionId ?? null) !== (link.revisionId ?? null)) {
    selectedDocument.value = null;
    throw new Error(t("recordLinks.unverified"));
  }
  emit("linked", saved);
}

function createLink(): void {
  const selection = target.value;
  const role = selectedRole.value;
  if (!selection || blocked.value || duplicate({ ...selection, role })) return;
  const { documentId, revisionId } = selection;
  // The contract caps order at 10,000 and permits ties (resolved by linkId).
  // At capacity reuse the tail rank without rewriting historical links.
  const order = Math.min(10_000, links.value.reduce((next, { link }) => Math.max(next, link.order + 1), 0));
  const link: RecordDocumentLink = {
    contractVersion: "1.0", linkId: crypto.randomUUID(),
    tableId: props.tableId, recordId: props.recordId, documentId, role, order,
    ...(revisionId == null ? {} : { revisionId }),
  };
  void mutate(() => props.sourceDocument ? confirmSourceLink(link) : service.commitLink(link), true);
}

function changeRole(item: RecordDocumentLinkSnapshot, role: Role): void {
  if (!roles.includes(role) || role === item.link.role || blocked.value || fileStatusError.value ||
      !available(documentsById.value.get(item.link.documentId))) return;
  const next = { ...item.link, role };
  if (!duplicate(next, next.linkId)) void mutate(() => service.commitLink(next, item.revision));
}

function canChangeVersion(link: RecordDocumentLink): boolean {
  const document = documentsById.value.get(link.documentId);
  return target.value?.documentId === link.documentId && target.value.revisionId !== (link.revisionId ?? null) &&
    available(document) && supportsLinkContent(document) && (target.value.revisionId == null || hasRevisionGrant(document));
}

function changeVersion(item: RecordDocumentLinkSnapshot): void {
  const selection = target.value;
  if (blocked.value || fileStatusError.value || !selection || !canChangeVersion(item.link)) return;
  const next = { ...item.link, revisionId: selection.revisionId };
  if (!duplicate(next, next.linkId)) void mutate(() => service.commitLink(next, item.revision), true);
}

function canRepair(link: RecordDocumentLink): boolean {
  const selection = target.value;
  return !!selection && selection.documentId !== link.documentId &&
    (link.revisionId == null || selection.revisionId != null);
}

function repair(item: RecordDocumentLinkSnapshot): void {
  const selection = target.value;
  if (!selection || blocked.value || fileStatusError.value || !canRepair(item.link) ||
      available(documentsById.value.get(item.link.documentId)) ||
      duplicate({ ...selection, role: item.link.role }, item.link.linkId)) return;
  void mutate(() => service.repairLink({ ...selection, linkId: item.link.linkId, expectedRevision: item.revision }), true);
}

function locate(link: RecordDocumentLink): void {
  if (disposed || blocked.value || fileStatusError.value || !available(documentsById.value.get(link.documentId))) return;
  if (link.revisionId == null) emit("openDocument", link.documentId);
  else emit("openDocument", link.documentId, link.revisionId);
}

async function showVersion(link: RecordDocumentLink): Promise<void> {
  const document = documentsById.value.get(link.documentId);
  if (disposed || blocked.value || historyLoading.value || !document || !available(document)) return;
  const request = linkRequest;
  opening.value = link.linkId;
  operationError.value = null;
  try {
    const revisions = await service.listRevisions(document);
    if (disposed || request !== linkRequest) return;
    rememberHistory(document, revisions);
    if (!revisions.some(item => item.revisionId === link.revisionId)) {
      operationError.value = t("recordLinks.revisionUnavailable");
    }
  } catch (error) {
    if (!disposed && request === linkRequest) operationError.value = errorText(error);
  } finally {
    if (!disposed) opening.value = null;
  }
}

function canOpenContent(link: RecordDocumentLink): boolean {
  const cached = documentsById.value.get(link.documentId);
  return !blocked.value && !candidateLoading.value && !fileStatusError.value && hasRevisionGrant(cached) &&
    supportsLinkContent(cached) && !hasFollowMimeMismatch(cached, link.revisionId);
}

function rememberAuthorizedDocument(fresh: Document): void {
  // A change discovered at click time also affects other roles and the repair picker.
  documentsById.value = new Map(documentsById.value).set(fresh.documentId, fresh);
  candidates.value = candidates.value.map(item => item.documentId === fresh.documentId ? fresh : item);
  const selected = selectedDocument.value;
  if (selected?.documentId === fresh.documentId && targetChanged(selected, fresh)) {
    selectedDocument.value = fresh;
  }
}

async function exportContent(item: RecordDocumentLinkSnapshot): Promise<void> {
  const { link } = item;
  if (disposed || !link.revisionId || !canOpenContent(link)) return;
  const request = linkRequest;
  const isCurrent = () => !disposed && request === linkRequest && props.tableId === link.tableId &&
    props.recordId === link.recordId && links.value.includes(item);
  if (!isCurrent()) return;
  exporting.value = true;
  opening.value = link.linkId;
  openError.value = null;
  exportResult.value = null;
  try {
    const current = await service.preparePinnedExport(item, isCurrent);
    if (!isCurrent()) return;
    if (!current) {
      exportResult.value = { linkId: link.linkId, type: "error", message: t("recordLinks.exportChanged") };
      return;
    }
    rememberAuthorizedDocument(current.document);
    sourceWritePending.value = true;
    const outcome = await useFileExportStore().submitRevision(
      current.document.entryHandle, link.documentId, current.revisionId,
    );
    if (outcome && isCurrent()) exportResult.value = { linkId: link.linkId, ...outcome };
  } catch {
    if (isCurrent()) exportResult.value = {
      linkId: link.linkId, type: "error",
      message: sourceWritePending.value ? t("files.transfer.exportUnknown") : t("recordLinks.exportUnavailable"),
    };
  } finally {
    if (!disposed) {
      sourceWritePending.value = false;
      exporting.value = false;
      opening.value = null;
    }
  }
}

async function openContent(link: RecordDocumentLink): Promise<void> {
  if (!canOpenContent(link)) return;
  const request = linkRequest;
  // ContentRecordPanel keys this editor by workspace/epoch, table and record.
  // Never launch a second host operation once that scope or the link read retires.
  const isCurrent = () => !disposed && request === linkRequest && props.tableId === link.tableId &&
    props.recordId === link.recordId && links.value.some(item => item.link === link);
  if (!isCurrent()) return;
  opening.value = link.linkId;
  openError.value = null;
  exportResult.value = null;
  try {
    const fresh = await service.openLink(link, isCurrent);
    if (fresh && isCurrent()) rememberAuthorizedDocument(fresh);
  } catch (error) {
    if (!isCurrent()) return;
    if (error instanceof FollowMimeMismatchError) rememberAuthorizedDocument(error.document);
    const hint = t(link.revisionId == null ? "recordLinks.openFailed" : "recordLinks.openPinnedFailed");
    openError.value = { linkId: link.linkId, message: `${hint} ${errorText(error)}` };
  } finally {
    if (!disposed) opening.value = null;
  }
}

function resetCandidates(): void {
  selectedDocument.value = null;
  candidates.value = [];
  candidateCursor.value = null;
  void loadCandidates(null);
}

function refresh(): void {
  if (saving.value || linksLoading.value || opening.value !== null) return;
  operationError.value = null;
  resetCandidates();
  void refreshLinks();
}

// Treat shared file-list changes only as invalidation, not as evidence a UUID is missing.
watch(() => props.fileProjection, () => {
  resetCandidates();
  if (!saving.value) void refreshLinks();
});
onBeforeUnmount(() => {
  disposed = true;
  emit("menu", false);
});
void loadCandidates(null);
void refreshLinks();
</script>

<template>
  <section class="record-links" data-testid="content-record-links" :aria-busy="sourceWritePending">
    <header>
      <div><strong>{{ t("recordLinks.title") }}</strong>
        <small>{{ t(sourceDocument ? "recordLinks.reviewHint" : "recordLinks.hint") }}</small>
      </div>
      <NButton size="tiny" data-testid="content-links-refresh" :disabled="saving || linksLoading || opening !== null" @click="refresh">
        {{ t("recordLinks.refresh") }}
      </NButton>
    </header>
    <NAlert v-if="operationError" type="error" data-testid="content-link-error">{{ operationError }}</NAlert>
    <NAlert v-if="linksError" type="error">{{ t("recordLinks.readFailed") }} {{ linksError }}</NAlert>
    <NAlert v-if="fileStatusError" type="error">{{ t("recordLinks.readFilesFailed") }} {{ fileStatusError }}</NAlert>
    <NAlert v-if="candidateError" type="error">{{ t("recordLinks.readFilesFailed") }} {{ candidateError }}
      <NButton size="tiny" :disabled="opening !== null" @click="loadCandidates(candidateCursor)">{{ t("files.retry") }}</NButton>
    </NAlert>
    <div class="link-create">
      <strong v-if="sourceDocument" class="link-source" data-testid="content-link-source">
        {{ selectedDocument?.relativePath ?? (candidateLoading ? t("recordLinks.loading") : t("recordLinks.originalMissing")) }}
      </strong>
      <NSelect v-else :value="selectedDocument?.documentId ?? null" data-testid="content-link-document"
        filterable remote clearable :options="documentOptions" :loading="candidateLoading" :disabled="saving || opening !== null"
        :node-props="option => ({ 'data-testid': 'content-link-document-option', 'data-document-id': option.value })"
        :aria-label="t('recordLinks.pick')" :placeholder="t('recordLinks.pick')"
        @search="search = $event" @update:value="selectDocument" @update:show="updateMenu('document-picker', $event)" />
      <NSelect v-model:value="selectedRole" data-testid="content-link-role" :options="roleOptions"
        :node-props="option => ({ 'data-testid': 'content-link-role-option', 'data-role': option.value })"
        :disabled="saving" :aria-label="t('recordLinks.role')" @update:show="updateMenu('role-picker', $event)" />
      <NSelect v-model:value="mode" data-testid="content-link-mode" :options="modeOptions"
        :node-props="option => ({ 'data-testid': 'content-link-mode-option', 'data-mode': option.value })"
        :disabled="saving || opening !== null" :aria-label="t('recordLinks.mode')" @update:show="updateMenu('mode-picker', $event)" />
      <NButton data-testid="content-link-create" :loading="sourceWritePending && !exporting" :disabled="blocked || !target" @click="createLink">
        {{ t("recordLinks.create") }}
      </NButton>
    </div>
    <small v-if="selectedDocument" data-testid="content-link-effective">
      {{ t("workspaceV2.fileTree.effective") }} · {{ effectiveLabel(selectedDocument) }}
    </small>
    <NAlert v-if="selectedDocument && !supportsLinkContent(selectedDocument)" type="warning" data-testid="content-link-unsupported">
      {{ t("recordLinks.unsupportedHint") }}
    </NAlert>
    <NAlert v-else-if="mode === 'follow' && hasFollowMimeMismatch(selectedDocument)" type="warning"
      data-testid="content-link-follow-mime-mismatch">
      {{ t("recordLinks.followMimeMismatch") }} {{ t("recordLinks.followMimeHint") }}
    </NAlert>
    <template v-else-if="mode === 'revision' && selectedDocument">
      <NSelect :key="selectedDocument.documentId" v-model:value="selectedRevision" filterable data-testid="content-link-revision"
        :loading="historyLoading" :disabled="saving || historyLoading || !revisionOptions.length" :options="revisionOptions"
        :node-props="option => ({ 'data-testid': 'content-link-revision-option', 'data-revision-id': option.value })"
        :aria-label="t('recordLinks.pickRevision')" :placeholder="t('recordLinks.pickRevision')"
        @update:show="updateMenu('revision-picker', $event)" />
      <NAlert v-if="historyError" type="error" data-testid="content-link-history-error">
        {{ t("recordLinks.historyFailed") }} {{ historyError }}
      </NAlert>
      <NAlert v-else-if="revisionOptions.some(option => option.disabled)" type="warning" data-testid="content-link-mime-mismatch">
        {{ t("recordLinks.mimeMismatchHint") }}
      </NAlert>
    </template>
    <NTag v-if="search.trim()" size="small" :closable="opening === null" data-testid="content-link-search"
      @close="search = ''">{{ t("files.search") }} · {{ search.trim() }}</NTag>
    <NButton v-if="candidateCursor" size="tiny" data-testid="content-link-more-documents"
      :disabled="candidateLoading || saving || opening !== null" @click="loadCandidates(candidateCursor)">{{ t("files.loadMore") }}</NButton>
    <small v-if="linksLoading" role="status">{{ t("recordLinks.loading") }}</small>
    <article v-for="item in sourceDocument ? [] : links" :key="item.link.linkId" class="link-card"
      :data-testid="`content-link-${item.link.linkId}`"
      :data-document-id="item.link.documentId" :data-role="item.link.role"
      :data-effective-revision-id="documentsById.get(item.link.documentId)?.effectiveRevisionId"
      :data-mode="item.link.revisionId == null ? 'follow' : 'revision'" :data-revision-id="item.link.revisionId">
      <div class="link-name">
        <strong>{{ documentsById.get(item.link.documentId)?.displayName ?? documentLabels[item.link.documentId] ?? item.link.documentId }}</strong>
        <small>{{ documentsById.get(item.link.documentId)?.relativePath }}</small>
        <small data-testid="content-link-version" :title="item.link.revisionId ?? undefined"
          :data-has-update="versions.get(item.link.linkId)?.updated">{{ versions.get(item.link.linkId)?.label }}</small>
        <NButton v-if="versions.get(item.link.linkId)?.needsHistory && available(documentsById.get(item.link.documentId))"
          text size="tiny" data-testid="content-link-show-version" :disabled="blocked || historyLoading"
          @click="showVersion(item.link)">{{ t("recordLinks.showVersion") }}</NButton>
      </div>
      <NTag v-if="available(documentsById.get(item.link.documentId)) && hasFollowMimeMismatch(documentsById.get(item.link.documentId), item.link.revisionId)"
        type="warning" size="small" data-testid="content-link-status" :title="t('recordLinks.followMimeMismatch')">
        {{ t("recordLinks.followMimeStatus") }}
      </NTag>
      <NTag v-else-if="openError?.linkId === item.link.linkId" type="error" size="small" data-testid="content-link-status">
        {{ t("recordLinks.unreadable") }}
      </NTag>
      <NTag v-else-if="available(documentsById.get(item.link.documentId)) && !supportsLinkContent(documentsById.get(item.link.documentId))"
        type="warning" size="small" data-testid="content-link-status" :title="t('recordLinks.unsupportedHint')">
        {{ t("recordLinks.unsupported") }}
      </NTag>
      <NTag v-else-if="available(documentsById.get(item.link.documentId)) && !hasRevisionGrant(documentsById.get(item.link.documentId))"
        type="warning" size="small" data-testid="content-link-status">{{ t("recordLinks.noRevisionGrant") }}</NTag>
      <NTag v-else-if="hasRevisionGrant(documentsById.get(item.link.documentId)) && documentsById.get(item.link.documentId)?.availability === 'missing'"
        type="warning" size="small" data-testid="content-link-status">{{ t("recordLinks.workingCopyMissing") }}</NTag>
      <NTag v-else-if="!linksLoading && !linksError && !fileStatusError" data-testid="content-link-status"
        :type="available(documentsById.get(item.link.documentId)) ? 'success' : 'error'" size="small">
        {{ t(available(documentsById.get(item.link.documentId)) ? "recordLinks.active" : "recordLinks.broken") }}
      </NTag>
      <NSelect :value="item.link.role" size="small" data-testid="content-link-edit-role"
        :options="roleOptions" :disabled="blocked || !!fileStatusError || !available(documentsById.get(item.link.documentId))" :aria-label="t('recordLinks.editRole')"
        :node-props="option => ({ 'data-testid': 'content-link-role-option', 'data-role': option.value })"
        @update:value="changeRole(item, $event)" @update:show="updateMenu(`role-${item.link.linkId}`, $event)" />
      <div class="link-actions">
        <NButton size="tiny" data-testid="content-link-open" :disabled="blocked || !!fileStatusError || !available(documentsById.get(item.link.documentId))"
          @click="locate(item.link)">{{ t("recordLinks.locateFile") }}</NButton>
        <NButton size="tiny" data-testid="content-link-open-content" :loading="!exporting && opening === item.link.linkId"
          :disabled="!canOpenContent(item.link)"
          @click="openContent(item.link)">{{ t("recordLinks.openContent") }}</NButton>
        <NButton v-if="item.link.revisionId" size="tiny" data-testid="content-link-export-fixed"
          :loading="exporting && opening === item.link.linkId" :disabled="!canOpenContent(item.link)"
          @click="exportContent(item)">{{ t("recordLinks.exportFixed") }}</NButton>
        <NButton v-if="target && canChangeVersion(item.link)"
          size="tiny" data-testid="content-link-change-version" :disabled="blocked || !!fileStatusError"
          @click="changeVersion(item)">{{ t(target.revisionId == null ? "recordLinks.switchFollow" : "recordLinks.switchPin") }}</NButton>
        <template v-if="!linksLoading && !linksError && !fileStatusError && !available(documentsById.get(item.link.documentId))">
          <small v-if="item.link.revisionId != null">{{ t("recordLinks.repairPinnedHint") }}</small>
          <NButton size="tiny" :title="t('recordLinks.repairHint')" data-testid="content-link-repair"
            :disabled="blocked || !canRepair(item.link)" @click="repair(item)">{{ t("recordLinks.repair") }}</NButton>
        </template>
        <NButton size="tiny" quaternary data-testid="content-link-delete" :disabled="blocked"
          @click="mutate(() => service.deleteLink(item.link.linkId, item.revision))">{{ t("recordLinks.remove") }}</NButton>
      </div>
      <NAlert v-if="exportResult?.linkId === item.link.linkId" class="open-error" :type="exportResult.type"
        data-testid="content-link-export-outcome" role="status">{{ exportResult.message }}</NAlert>
      <NAlert v-if="openError?.linkId === item.link.linkId" class="open-error" type="error"
        data-testid="content-link-open-error">{{ openError.message }}</NAlert>
    </article>
  </section>
</template>

<style scoped>
.record-links { display: grid; gap: 8px; margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--vt-border); }
.record-links header, .link-actions { display: flex; gap: 7px; align-items: center; flex-wrap: wrap; }
.record-links header { justify-content: space-between; }
.record-links header small { display: block; }
.record-links small { color: var(--vt-fg-muted); }
.link-create { display: grid; grid-template-columns: minmax(0, 1fr) 120px 150px auto; gap: 6px; }
.link-source { min-width: 0; overflow-wrap: anywhere; align-self: center; }
.link-name small[data-has-update="true"] { color: var(--vt-color-primary-500); }
.open-error { grid-column: 1 / -1; overflow-wrap: anywhere; }
.link-card { display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(100px, auto); align-items: center; gap: 7px; padding: 8px 9px; border: 1px solid var(--vt-border); border-radius: 8px; }
.link-name { display: grid; min-width: 0; overflow-wrap: anywhere; }
.link-actions { grid-column: 1 / -1; justify-content: flex-end; }
@media (max-width: 680px) { .link-create, .link-card { grid-template-columns: 1fr; } }
</style>
