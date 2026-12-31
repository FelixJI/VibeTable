import { flushPromises, mount } from "@vue/test-utils";
import { NDrawer, NInput, NSelect, NTag } from "naive-ui";
import { createPinia, setActivePinia } from "pinia";
import { useFileExportStore } from "@/composables/useFileTransfers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createHostBridge, type HostBridge, type WebViewLike } from "@/bridge/hostBridge";
import type { DocumentListLoadedPayload, FieldDefinitionV2, LogicalTypeV2, SchemaSnapshotV2 } from "@/contracts";
import type { FileDocumentQuery, FileRevisionTreeProjection } from "@/contracts/workspaceV2Bridge";
import { setWorkspaceV2UiPort, type WorkspaceV2UiPort } from "@/services/workspaceV2UiPort";
import type {
  ContentProfile,
  ContentProfileSnapshot,
  RecordDocumentLinkSnapshot,
} from "@/contracts/generated/workbench";
import { setHostBridgeForTesting } from "@/services/bridgeContext";
import type { DocumentEntry } from "@/stores/documentWorkspaceStore";
import ContentRecordPanel from "./ContentRecordPanel.vue";

const field = (
  fieldId: string,
  physicalName: string,
  displayName: string,
  logicalType: LogicalTypeV2,
): FieldDefinitionV2 => ({
  contract: "vibetable.schema.v2",
  identity: { fieldId, physicalName, providerFieldId: `pb_${fieldId}` },
  displayName,
  help: "",
  logicalType,
  lifecycle: { state: "active", retiredAt: null },
  value: {
    required: false,
    default: { enabled: false, value: null, source: "recommended", defaultsVersion: 1 },
    presence: { mode: "native" },
  },
  constraints: {
    unique: { enabled: false, blankPolicy: "ignoreMissing" },
    range: { min: null, max: null },
    length: { min: null, max: null },
    pattern: { enabled: false, value: "" },
    domains: { only: [], except: [] },
    selection: { min: 0, max: null },
  },
  storage: {
    kind: logicalType === "editor" ? "pocketbase-editor" : "pocketbase-text",
    options: { onlyInt: false, maxSize: 0, convertURLs: false, presentable: true },
  },
  display: {
    kind: logicalType === "editor" ? "editor" : logicalType === "number" ? "number" : "text",
    preset: "default", displayScale: 2, scaleMode: "fixed", trimTrailingZeros: true,
    useGrouping: false, currency: "", percentStorage: "ratio", unit: null,
    precision: "exact", timezone: "local", mode: "plain", trueLabel: "是", falseLabel: "否",
  },
});

const definition: SchemaSnapshotV2 = {
  contract: "vibetable.schema.v2",
  tableId: "articles",
  displayName: "文章",
  kind: "base",
  schemaRevision: "schema-1",
  dataRevision: 1,
  archivePolicy: { mode: "none", fieldId: null, archivedValue: null },
  fields: [
    field("title-id", "title", "标题", "text"),
    field("summary-id", "summary", "摘要", "text"),
    field("body-id", "body", "正文", "editor"),
    field("amount-id", "amount", "金额", "number"),
  ],
  capabilities: [],
};

const profile: ContentProfile = {
  contractVersion: "1.0",
  tableId: "articles",
  titleFieldId: "title-id",
  bodyFieldId: "body-id",
  summaryFieldId: "summary-id",
  searchableFieldIds: ["title-id", "body-id"],
};

const activeDocument: DocumentEntry = {
  documentId: "11111111-1111-4111-8111-111111111111",
  entryHandle: "entry-1",
  displayName: "需求.pdf",
  relativePath: "docs/需求.pdf",
  extension: ".pdf",
  availability: "available",
  mimeType: "application/pdf",
  sizeBytes: 20,
  effectiveRevisionCreatedAt: "2026-08-12T00:00:00Z",
  formalVersion: 1,
  status: "active",
  capabilities: ["history", "diff", "open"],
};
const brokenDocument: DocumentEntry = {
  ...activeDocument,
  documentId: "22222222-2222-4222-8222-222222222222",
  entryHandle: "entry-2",
  displayName: "旧附件.docx",
  relativePath: "missing/旧附件.docx",
  availability: "missing",
  status: "deleted",
  capabilities: ["history"],
};

const pinnedId = "33333333-3333-4333-8333-333333333333";
const effectiveId = "44444444-4444-4444-8444-444444444444";
const versioned: DocumentEntry = {
  ...activeDocument, effectiveRevisionId: effectiveId, versionLabel: "r2", formalVersion: null,
};
// FileDocumentSummary strips the dot and projects the effective revision's MIME.
const upgradedPdf: DocumentEntry = {
  ...versioned, displayName: "proof.pdf", relativePath: "docs/proof.pdf", extension: "pdf",
  mimeType: "text/plain; charset=utf-8", formalVersion: 2, versionLabel: "V2",
};
const tree: FileRevisionTreeProjection = {
  documentId: versioned.documentId, effectiveRevisionId: effectiveId,
  revisions: [pinnedId, effectiveId].map((revisionId, index) => ({
    contractVersion: "2.0", revisionId, documentId: versioned.documentId, parentRevisionId: index ? pinnedId : null,
    revisionOrdinal: index + 1, localSequence: null, formalVersion: index ? null : 1, kind: index ? "autosave" : "formal",
    objectId: "object", contentHash: "hash", size: 20, mimeType: "application/pdf", createdAt: versioned.effectiveRevisionCreatedAt,
    createdBy: "local", deviceId: "device", comment: null, restoredFromRevisionId: null,
  })),
};

function link(
  linkId: string,
  documentId: string,
  revision: string,
): RecordDocumentLinkSnapshot {
  return {
    link: {
      contractVersion: "1.0",
      linkId,
      tableId: "articles",
      recordId: "r1",
      documentId,
      role: "reference",
      order: 0,
    },
    revision,
  };
}

function documentPage(documents: readonly DocumentEntry[], nextCursor: string | null = null): DocumentListLoadedPayload {
  return {
    collection: null, itemId: null, nextCursor, topologyRevision: 1,
    entries: documents.map(document => ({
      ...document, effectiveRevisionId: document.effectiveRevisionId ?? null,
      previewKind: "system", currentRevision: document.versionLabel ?? null, linkType: "workspace",
    })),
  };
}

function host(options: {
  profile?: ContentProfileSnapshot | null;
  documents?: () => readonly DocumentEntry[];
  links?: readonly RecordDocumentLinkSnapshot[];
  failProfile?: string;
  failLink?: string;
  open?: () => Promise<void>;
  transfer?: () => Promise<unknown>;
  failMutation?: string;
  waitForMutation?: Promise<void>;
  newRevision?: string;
  protectTitle?: boolean;
} = {}) {
  let currentProfile = options.profile === undefined
    ? { profile, revision: "profile-1" }
    : options.profile;
  let links = options.links
    ? [...options.links]
    : options.profile
      ? [link("link-broken", brokenDocument.documentId, "link-1")]
      : [];
  const request = vi.fn(async (type: string, payload: Record<string, unknown>) => {
    if (type === "schema.getTable") return definition;
    if (type === "contentProfile.load") {
      if (options.failProfile) throw new Error(options.failProfile);
      return currentProfile ?? { error: { code: "content_profile.not_found", message: "missing" } };
    }
    if (type === "contentProfile.commit") {
      if (options.failProfile) throw new Error(options.failProfile);
      currentProfile = { profile: payload.profile as ContentProfile, revision: "profile-2" };
      return currentProfile;
    }
    if (type === "document.listRequested") {
      const query = payload.query as FileDocumentQuery;
      const documents = options.documents?.() ?? [activeDocument, brokenDocument];
      const matches = (document: DocumentEntry) => {
        const filters = query.filters.map(filter => {
          if (filter.field === "documentId") return document.documentId === filter.value;
          if (filter.field === "status") return document.status === filter.value;
          if (filter.field === "displayName" || filter.field === "relativePath") {
            return document[filter.field].includes(String(filter.value));
          }
          return false;
        });
        return query.logic === "or" ? filters.some(Boolean) : filters.every(Boolean);
      };
      return documentPage(documents.filter(matches));
    }
    if (type === "document.transferRequested" && options.transfer) return options.transfer();
    if (type === "document.openRequested") {
      await options.open?.();
      return { entryHandle: payload.entryHandle, action: "open" };
    }
    if (type === "recordDocumentLink.list") return { items: links.filter(({ link }) =>
      link.tableId === payload.tableId && link.recordId === payload.recordId) };
    if (type === "recordDocumentLink.commit") {
      if (options.failLink) throw new Error(options.failLink);
      const link = payload.link as RecordDocumentLinkSnapshot["link"];
      const next = { link, revision: "link-2" };
      links = payload.expectedRevision === null
        ? [...links, next] : links.map(item => item.link.linkId === link.linkId ? next : item);
      return next;
    }
    if (type === "recordDocumentLink.repair") {
      links = links.map((item) => item.link.linkId === payload.linkId
        ? { ...item, link: { ...item.link, documentId: payload.documentId as string, revisionId: payload.revisionId as string | null }, revision: "link-3" }
        : item);
      return links[0];
    }
    if (type === "recordDocumentLink.delete") {
      links = links.filter((item) => item.link.linkId !== payload.linkId);
      return { linkId: payload.linkId };
    }
    if (type === "mutation.apply") {
      if (options.waitForMutation) await options.waitForMutation;
      if (options.failMutation) throw new Error(options.failMutation);
      const operations = payload.operations as { values: Record<string, unknown> }[];
      if (options.protectTitle && operations.some(operation => Object.hasOwn(operation.values, "title"))) {
        return { error: { code: "mutation.field_protected", message: "field is protected by a plugin" } };
      }
      return {
        contractVersion: "2.0",
        status: "applied",
        changeSetId: "change-1",
        affectedRows: [{
          recordId: "r1",
          operation: "update",
          revision: "row_0002",
          digest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        }],
        computedFields: {},
        newRevision: options.newRevision ?? "data_0002",
        emittedEvents: [],
        warnings: [],
      };
    }
    throw new Error(`unexpected request: ${type}`);
  });
  setHostBridgeForTesting({ request } as unknown as HostBridge);
  return request;
}

function mountPanel(props: Record<string, unknown> = {}, attachTo?: HTMLElement) {
  return mount(ContentRecordPanel, {
    attachTo,
    props: {
      show: true,
      tableId: "articles",
      row: {
        rowKey: "r1",
        __vibetableDigest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        title: "初始标题",
        summary: "初始摘要",
        body: "初始正文",
        amount: 10,
      },
      columns: [],
      documents: [activeDocument, brokenDocument],
      documentLabels: {
        [activeDocument.documentId]: activeDocument.displayName,
        [brokenDocument.documentId]: brokenDocument.displayName,
      },
      ...props,
    },
    global: { stubs: { teleport: true } },
  });
}

function linkControls(panel: ReturnType<typeof mountPanel>) {
  const selector = (name: string) => `[data-testid="content-link-${name}"]`;
  const select = (name: string) => panel.findAllComponents(NSelect).find(node => node.attributes("data-testid") === `content-link-${name}`)!;
  const choose = async (name: string, value: string) => {
    select(name).vm.$emit("update:value", value);
    await flushPromises();
  };
  return { select, choose, selector, get: (name: string) => panel.get(selector(name)) };
}

describe("ContentRecordPanel", () => {
  beforeEach(() => {
    vi.spyOn(crypto, "randomUUID").mockReturnValue("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  });

  afterEach(() => {
    setHostBridgeForTesting(null);
    setWorkspaceV2UiPort(null);
    vi.restoreAllMocks();
  });

  it("does not offer file-origin confirmation when the target profile cannot be read", async () => {
    const request = host({ failProfile: "无法读取记录设置", documents: () => [versioned] });
    const panel = mountPanel({ documentsOnly: true, sourceDocument: { documentId: versioned.documentId, revisionId: null } });
    await flushPromises();
    expect(panel.text()).toContain("无法读取记录设置");
    expect(panel.find('[data-testid="content-link-create"]').exists()).toBe(false);
    expect(request).not.toHaveBeenCalledWith("recordDocumentLink.commit", expect.anything());
    panel.unmount();
  });

  it.each([null, pinnedId])("links from the exact source document with revision %s after explicit confirmation", async revisionId => {
    const other = { ...versioned, documentId: brokenDocument.documentId };
    const request = host({ documents: () => [other, versioned] });
    setWorkspaceV2UiPort({ request: vi.fn(async () => tree) as WorkspaceV2UiPort["request"] });
    const sourceDocument = { documentId: versioned.documentId, revisionId };
    const panel = mountPanel({ documentsOnly: true, sourceDocument, documents: [other] });
    await flushPromises();
    const { get, selector, choose } = linkControls(panel);
    expect(get("source").text()).toContain(versioned.relativePath);
    expect(panel.find(selector("document")).exists()).toBe(false);
    expect(request).not.toHaveBeenCalledWith("recordDocumentLink.commit", expect.anything());
    await choose("role", "source");
    await Promise.all([get("create").trigger("click"), get("create").trigger("click")]);
    await flushPromises();
    const commits = request.mock.calls.filter(([type]) => type === "recordDocumentLink.commit");
    expect(commits).toHaveLength(1);
    const saved = commits[0]![1].link as RecordDocumentLinkSnapshot["link"];
    expect(saved).toMatchObject({ documentId: versioned.documentId, tableId: "articles", recordId: "r1", role: "source" });
    expect(saved.revisionId ?? null).toBe(revisionId);
    expect(panel.emitted("linked")).toEqual([[{ link: saved, revision: "link-2" }]]);
    panel.unmount();
  });

  it.each(["success", "failure"])("guards a sent file-origin write until its %s receipt", async result => {
    const request = host({ documents: () => [versioned] });
    const fallback = request.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    request.mockImplementation(async (method, payload) => {
      if (method === "recordDocumentLink.commit") {
        await pending;
        if (result === "failure") throw new Error("write rejected");
      }
      return fallback(method, payload);
    });
    const sourceDocument = { documentId: versioned.documentId, revisionId: null };
    const panel = mountPanel({ documentsOnly: true, sourceDocument });
    await flushPromises();
    const drawer = panel.getComponent(NDrawer);
    const editor = panel.get('[data-testid="content-record-links"]');
    const { get } = linkControls(panel);
    try {
      await get("create").trigger("click");
      await flushPromises();
      expect(request).toHaveBeenCalledWith("recordDocumentLink.commit", expect.anything());
      expect(editor.attributes("aria-busy")).toBe("true");
      await panel.get(".n-drawer-header__close").trigger("click");
      await panel.get(".n-drawer-mask").trigger("click");
      drawer.vm.$emit("update:show", false);
      expect(panel.emitted("close")).toBeUndefined();
      release();
      await flushPromises();
      expect(editor.attributes("aria-busy")).toBe("false");
      if (result === "success") expect(panel.emitted("linked")).toHaveLength(1);
      else {
        expect(panel.emitted("linked")).toBeUndefined();
        expect(get("error").text()).toContain("write rejected");
      }
      drawer.vm.$emit("update:show", false);
      expect(panel.emitted("close")).toHaveLength(1);
    } finally {
      release();
      panel.unmount();
    }
  });

  it.each([pinnedId, null])("keeps the user's chosen pin after moving a file opened at %s", async revisionId => {
    let available = versioned;
    const request = host({ documents: () => [available] });
    setWorkspaceV2UiPort({ request: vi.fn(async () => tree) as WorkspaceV2UiPort["request"] });
    const sourceDocument = { documentId: versioned.documentId, revisionId };
    const panel = mountPanel({ documentsOnly: true, sourceDocument });
    await flushPromises();
    const { choose, get, select } = linkControls(panel);
    if (!revisionId) await choose("mode", "revision");
    await choose("revision", effectiveId);
    expect(select("revision").props("value")).toBe(effectiveId);
    available = { ...versioned, relativePath: "moved/" + versioned.displayName };
    await get("create").trigger("click");
    await flushPromises();
    expect(request).not.toHaveBeenCalledWith("recordDocumentLink.commit", expect.anything());
    expect(get("error").text()).toContain("原文件已更改");
    expect(get("source").text()).toContain(available.relativePath);
    expect(select("revision").props("value")).toBe(effectiveId);
    await get("create").trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.commit", expect.objectContaining({
      link: expect.objectContaining({ documentId: versioned.documentId, revisionId: effectiveId }),
    }));
    panel.unmount();
  });

  it.each(["refresh", "new grants", "missing pin", "read failure"])(
    "keeps the explicitly chosen revision and role through %s", async change => {
      const request = host({ documents: () => [versioned] });
      let result = tree;
      let fail = false;
      setWorkspaceV2UiPort({ request: vi.fn(async () => {
        if (fail) throw new Error("读取历史失败");
        return result;
      }) as WorkspaceV2UiPort["request"] });
      const sourceDocument = { documentId: versioned.documentId, revisionId: effectiveId };
      const panel = mountPanel({ documentsOnly: true, sourceDocument });
      await flushPromises();
      const { choose, get, select } = linkControls(panel);
      expect(select("revision").props("value")).toBe(effectiveId);
      await choose("revision", pinnedId);
      await choose("role", "supporting");
      if (change === "missing pin") result = { ...tree, revisions: tree.revisions.slice(1) };
      fail = change === "read failure";
      const refresh = () => panel.get('[data-testid="content-links-refresh"]').trigger("click");
      if (change === "new grants") await panel.setProps({ documents: [{ ...versioned, entryHandle: "fresh" }] });
      else await refresh();
      await flushPromises();
      if (fail || change === "missing pin") {
        expect(get("history-error").text()).toContain(fail ? "读取历史失败" : "修订");
        if (!fail) expect(select("revision").props("disabled")).toBe(false);
        expect(get("create").attributes("disabled")).toBeDefined();
        expect(select("revision").props("value")).toBeNull();
        expect(request).not.toHaveBeenCalledWith("recordDocumentLink.commit", expect.anything());
        fail = false;
        result = tree;
        await refresh();
        await flushPromises();
      }
      expect(select("revision").props("value")).toBe(pinnedId);
      expect(select("role").props("value")).toBe("supporting");
      await get("create").trigger("click");
      await flushPromises();
      expect(request).toHaveBeenCalledWith("recordDocumentLink.commit", expect.objectContaining({
        link: expect.objectContaining({ documentId: versioned.documentId, revisionId: pinnedId, role: "supporting" }),
      }));
      panel.unmount();
    },
  );

  it.each(["missing revision", "substitute", "close"])("rejects stale file-origin confirmation on %s", async action => {
    let available = [versioned];
    const request = host({ documents: () => available });
    setWorkspaceV2UiPort({ request: vi.fn(async () => ({ ...tree, revisions: tree.revisions.slice(1) })) as WorkspaceV2UiPort["request"] });
    const sourceDocument = { documentId: versioned.documentId, revisionId: action === "missing revision" ? pinnedId : null };
    const panel = mountPanel({ documentsOnly: true, sourceDocument });
    await flushPromises();
    const { get } = linkControls(panel);
    expect(get("source").text()).toContain(versioned.relativePath);
    if (action === "missing revision") {
      expect(get("create").attributes("disabled")).toBeDefined();
      expect(get("history-error").text()).toContain("修订");
    } else if (action === "substitute") {
      available = [{ ...versioned, documentId: brokenDocument.documentId }];
      await get("create").trigger("click");
      await flushPromises();
      expect(get("error").text()).toContain("原文件");
    } else {
      let finish!: () => void;
      const waiting = new Promise<void>(resolve => { finish = resolve; });
      request.mockImplementationOnce(async () => { await waiting; return documentPage([versioned]); });
      await get("create").trigger("click");
      await panel.setProps({ show: false });
      finish();
      await flushPromises();
    }
    expect(request).not.toHaveBeenCalledWith("recordDocumentLink.commit", expect.anything());
    expect(panel.emitted("linked")).toBeUndefined();
    panel.unmount();
  });

  it("opens linked documents with the chosen record above a long body and no editor controls", async () => {
    const request = host({ links: [link("source", activeDocument.documentId, "rev-1")] });
    const panel = mountPanel({ documentsOnly: true, row: {
      rowKey: "r1", title: "项目交接", summary: "北区验收", body: "正文".repeat(10000),
    } });
    await flushPromises();
    const context = panel.get('[data-testid="record-document-target"]');
    expect(context.text()).toContain("文章");
    expect(context.text()).toContain("项目交接");
    expect(context.text()).toContain("北区验收");
    expect(context.text()).toContain("r1");
    expect(panel.text()).not.toContain("正文正文");
    expect(panel.find('[data-testid="content-edit"]').exists()).toBe(false);
    expect(panel.get('[data-testid="content-record-links"]').text()).toContain(activeDocument.displayName);
    expect(request).toHaveBeenCalledWith("recordDocumentLink.list", { tableId: "articles", recordId: "r1" });
    panel.unmount();
  });

  it("links without a profile by primary display field and never uses the body as a fallback", async () => {
    const request = host({ profile: null });
    const columns = definition.fields.map(field => ({
      fieldId: field.identity.fieldId, name: field.identity.physicalName, title: field.displayName,
      dataType: "text" as const, editable: true, nullable: true,
    }));
    const panel = mountPanel({ documentsOnly: true, columns, primaryDisplayFieldId: "title-id" });
    await flushPromises();
    expect(panel.find('[data-testid="content-profile-config"]').exists()).toBe(false);
    const context = () => panel.get('[data-testid="record-document-target"]').text();
    expect(context()).toContain("初始标题");
    expect(context()).toContain("摘要 · 初始摘要");
    await panel.setProps({ columns: columns.filter(column => column.name !== "summary") });
    expect(context()).not.toContain("初始摘要");
    expect(context()).not.toContain("初始正文");
    await panel.setProps({ columns: [{ ...columns[1], fieldId: "title-id" }] });
    expect(context()).not.toContain("初始标题");
    expect(context()).not.toContain("初始摘要");
    const { choose, get } = linkControls(panel);
    await choose("document", activeDocument.documentId);
    await get("create").trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.commit", expect.objectContaining({
      link: expect.objectContaining({ tableId: "articles", recordId: "r1", documentId: activeDocument.documentId }),
    }));
    await panel.setProps({ primaryDisplayFieldId: "body-id" });
    expect(panel.get('[data-testid="record-document-target"]').text()).toContain("r1");
    expect(panel.text()).not.toContain("初始正文");
    await panel.setProps({ row: null, documentsOnly: false });
    await flushPromises();
    expect(panel.find('[data-testid="content-record-links"]').exists()).toBe(false);
    expect(panel.find('[data-testid="content-profile-config"]').exists()).toBe(true);
    expect(panel.text()).toContain("请先在表格中选择一条记录");
    panel.unmount();
  });

  it("configures a content profile from SchemaCore field identities", async () => {
    const request = host({ profile: null });
    const wrapper = mountPanel();
    await flushPromises();
    expect(wrapper.get('[data-testid="content-profile-config"]').text()).toContain("SchemaCore");
    const selects = wrapper.findAllComponents(NSelect);
    expect(selects[0]!.props("options")).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "标题", value: "title-id" }),
      expect.objectContaining({ label: "正文", value: "body-id" }),
    ]));
    expect(selects[1]!.props("options")).toEqual([
      { label: "正文", value: "body-id" },
    ]);

    selects[0]!.vm.$emit("update:value", "title-id");
    selects[1]!.vm.$emit("update:value", "body-id");
    selects[2]!.vm.$emit("update:value", "summary-id");
    selects[3]!.vm.$emit("update:value", ["title-id", "body-id"]);
    await wrapper.vm.$nextTick();
    await wrapper.findAll("button").find((button) => button.text().includes("保存内容配置"))!.trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("contentProfile.commit", expect.objectContaining({
      profile: profile,
      expectedRevision: null,
    }));
    expect(wrapper.get('[data-testid="content-record-panel"]').text()).toContain("初始标题");
    wrapper.unmount();
  });

  it("loads fresh V1 schema options through the production HostBridge whitelist", async () => {
    const listeners: Array<(event: { readonly data: unknown }) => void> = [];
    const webview: WebViewLike = {
      postMessage(message) {
        const envelope = message as { type: string; requestId: string };
        const payload = envelope.type === "schema.getTable"
          ? {
              ...definition,
              fields: [
                field("title-id", "title", "Title", "text"),
                field("body-id", "body", "Body", "editor"),
              ],
            }
          : envelope.type === "contentProfile.load"
            ? { error: { code: "content_profile.not_found", message: "missing" } }
            : envelope.type === "recordDocumentLink.list"
              ? { items: [] }
              : envelope.type === "document.listRequested" ? documentPage([]) : null;
        queueMicrotask(() => {
          for (const listener of listeners) {
            listener({ data: { type: envelope.type, requestId: envelope.requestId, payload } });
          }
        });
      },
      addEventListener(_type, listener) {
        listeners.push(listener);
      },
      removeEventListener(_type, listener) {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      },
    };
    const bridge = createHostBridge({ webview, timeoutMs: 1_000 });
    bridge.start();
    setHostBridgeForTesting(bridge);

    const wrapper = mountPanel();
    await flushPromises();

    expect(wrapper.find('[data-testid="content-profile-config"]').exists()).toBe(true);
    expect(wrapper.findAllComponents(NSelect)[0]!.props("options")).toEqual([
      { label: "Title", value: "title-id" },
      { label: "Body", value: "body-id" },
    ]);

    wrapper.unmount();
    bridge.stop();
  });

  it("keeps the drawer open while Escape dismisses a field select menu", async () => {
    host({ profile: null });
    const wrapper = mountPanel();
    await flushPromises();

    const drawer = wrapper.getComponent(NDrawer);
    const searchable = wrapper.findAllComponents(NSelect)[3]!;
    expect(drawer.props("closeOnEsc")).toBe(true);

    searchable.vm.$emit("update:show", true);
    await wrapper.vm.$nextTick();
    expect(drawer.props("closeOnEsc")).toBe(false);

    wrapper.findAllComponents(NSelect)[3]!.vm.$emit("update:show", false);
    await wrapper.vm.$nextTick();
    expect(drawer.props("closeOnEsc")).toBe(true);

    wrapper.findAllComponents(NSelect)[3]!.vm.$emit("update:show", true);
    await wrapper.setProps({ show: false });
    expect(drawer.props("closeOnEsc")).toBe(true);
    wrapper.unmount();
  });

  it("edits mapped record fields and creates, repairs, and removes document links", async () => {
    const request = host({ profile: { profile, revision: "profile-1" } });
    const wrapper = mountPanel();
    await flushPromises();
    expect(wrapper.text()).toContain("关联已断开");

    await wrapper.findAll("button").find((button) => button.text().includes("编辑内容"))!.trigger("click");
    const inputs = wrapper.findAllComponents(NInput);
    inputs[0]!.vm.$emit("update:value", "新标题");
    inputs[1]!.vm.$emit("update:value", "新摘要");
    inputs[2]!.vm.$emit("update:value", "新正文");
    await wrapper.findAll("button").find((button) => button.text().includes("保存记录"))!.trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("mutation.apply", expect.objectContaining({
      contractVersion: "2.0",
      tableId: "articles",
      schemaRevision: "schema-1",
      expectedDigest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      operations: [{
        kind: "update",
        recordId: "r1",
        values: {
          title: "新标题",
          body: "新正文",
          summary: "新摘要",
        },
      }],
    }));
    expect(wrapper.emitted("saved")).toHaveLength(1);
    expect(wrapper.get('[data-testid="content-record-panel"]').text()).toContain("新标题");
    expect(wrapper.get('[data-testid="content-record-panel"]').text()).toContain("新正文");
    await wrapper.setProps({ row: null });
    expect(wrapper.get('[data-testid="content-record-panel"]').text()).toContain("新正文");
    expect(wrapper.find('[data-testid="content-edit"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="content-record-links"]').exists()).toBe(false);
    await wrapper.setProps({
      row: {
        rowKey: "r1",
        __vibetableDigest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        title: "新标题",
        summary: "新摘要",
        body: "新正文",
        amount: 10,
      },
    });
    expect(wrapper.get('[data-testid="content-record-panel"]').text()).toContain("新正文");
    await flushPromises();

    let selects = wrapper.findAllComponents(NSelect);
    selects[0]!.vm.$emit("update:value", activeDocument.documentId);
    selects[1]!.vm.$emit("update:value", "source");
    await wrapper.vm.$nextTick();
    await wrapper.findAll("button").find((button) => button.text().includes("建立关联"))!.trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.commit", expect.objectContaining({
      link: expect.objectContaining({ documentId: activeDocument.documentId, role: "source", recordId: "r1" }),
    }));

    selects = wrapper.findAllComponents(NSelect);
    selects[0]!.vm.$emit("update:value", activeDocument.documentId);
    await wrapper.vm.$nextTick();
    await wrapper.findAll("button").find((button) => button.text().includes("重新绑定"))!.trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.repair", expect.objectContaining({
      linkId: "link-broken",
      documentId: activeDocument.documentId,
      expectedRevision: "link-1",
    }));

    await wrapper.findAll("button").find((button) => button.text().includes("移除关联"))!.trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.delete", expect.objectContaining({
      expectedRevision: "link-3",
    }));
    wrapper.unmount();
  });

  it("retains the record draft after a protected field is rejected and saves only the legal changes", async () => {
    const request = host({ protectTitle: true });
    const wrapper = mountPanel();
    await flushPromises();
    await wrapper.findAll("button").find(button => button.text().includes("编辑内容"))!.trigger("click");
    const inputs = wrapper.findAllComponents(NInput);
    inputs[0]!.vm.$emit("update:value", "拒绝的标题");
    inputs[2]!.vm.$emit("update:value", "合法的新正文");
    const save = () => wrapper.get('[data-testid="content-record-save"]').trigger("click");
    await save();
    await flushPromises();

    expect(wrapper.text()).toContain("有字段受插件保护，本次更改未保存。");
    expect(wrapper.emitted("saved")).toBeUndefined();
    expect(inputs[0]!.props("value")).toBe("拒绝的标题");
    expect(inputs[2]!.props("value")).toBe("合法的新正文");
    inputs[0]!.vm.$emit("update:value", "初始标题");
    await save();
    await flushPromises();

    const lastWrite = request.mock.calls.filter(([method]) => method === "mutation.apply").at(-1);
    expect(lastWrite?.[1].operations).toEqual([{ kind: "update", recordId: "r1", values: { body: "合法的新正文" } }]);
    expect(wrapper.emitted("saved")).toHaveLength(1);
    expect(wrapper.text()).toContain("初始标题");
    expect(wrapper.text()).toContain("合法的新正文");
    wrapper.unmount();
  });

  it("keeps the document UUID across move, rename, unmount and reopen without depending on the file page", async () => {
    let currentDocuments = [activeDocument];
    const request = host({
      profile: { profile, revision: "profile-1" },
      links: [link("link-active", activeDocument.documentId, "link-1")],
      documents: () => currentDocuments,
    });
    const firstPanel = mountPanel({ documents: [activeDocument] });
    await flushPromises();

    const activeCard = firstPanel.get('[data-testid="content-link-link-active"]');
    expect(activeCard.text()).toContain(activeDocument.displayName);
    expect(activeCard.text()).toContain("正常");
    await activeCard.get('[data-testid="content-link-open"]').trigger("click");
    expect(firstPanel.emitted("openDocument")).toEqual([[activeDocument.documentId]]);
    firstPanel.unmount();

    const renamed = { ...activeDocument, displayName: "已改名.pdf", relativePath: "其他目录/已改名.pdf" };
    const sameName = { ...activeDocument, documentId: brokenDocument.documentId };
    currentDocuments = [sameName, renamed];
    const reopenedPanel = mountPanel({ documents: [] });
    await flushPromises();
    const card = reopenedPanel.get('[data-testid="content-link-link-active"]');
    expect(card.text()).toContain(renamed.relativePath);
    expect(card.findComponent(NTag).text()).toBe("正常");

    currentDocuments = [sameName];
    await reopenedPanel.get('[data-testid="content-links-refresh"]').trigger("click");
    await flushPromises();
    expect(card.text()).toContain(activeDocument.displayName);
    expect(card.findComponent(NTag).text()).toContain("关联已断开");
    expect(card.get('[data-testid="content-link-open"]').attributes("disabled")).toBeDefined();
    expect(request.mock.calls.some(([method]) => ["recordDocumentLink.commit", "recordDocumentLink.repair"].includes(method))).toBe(false);
    expect(reopenedPanel.emitted("openDocument")).toBeUndefined();
    reopenedPanel.unmount();
  });

  it("keeps a remote filter visible and removable after closing and reopening the picker", async () => {
    host();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const wrapper = mountPanel({ documents: [] }, document.body);
    try {
      await flushPromises();
      const select = wrapper.findAllComponents(NSelect).find(node => node.attributes("data-testid") === "content-link-document")!;
      const picker = wrapper.get('[data-testid="content-link-document"]');
      await picker.get(".n-base-selection").trigger("click");
      await picker.get("input").setValue("missing/");
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      expect(select.props("options")).toEqual([]);
      await picker.get("input").trigger("keydown", { key: "Escape" });
      await picker.get(".n-base-selection").trigger("click");
      const tag = wrapper.findAllComponents(NTag).find(node => node.attributes("data-testid") === "content-link-search")!;
      expect(tag.text()).toContain("missing/");
      tag.vm.$emit("close");
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      expect(select.props("options")).toContainEqual(expect.objectContaining({ value: activeDocument.documentId }));
      expect(wrapper.find('[data-testid="content-link-search"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it("searches and pages existing files by relative path before selecting the exact UUID", async () => {
    const other = { ...activeDocument, documentId: brokenDocument.documentId, relativePath: "其他/需求.pdf" };
    const request = host();
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async (method, payload) => {
      if (method === "document.listRequested") {
        const query = payload.query as FileDocumentQuery;
        if (query.cursor === "candidate-page-2") return documentPage([other]);
        if (query.filters.some(filter => filter.field === "relativePath" && filter.value === "其他/")) {
          return documentPage([], "candidate-page-2");
        }
      }
      return fallback(method, payload);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const wrapper = mountPanel({ documents: [] }, document.body);
    try {
      await flushPromises();
      const picker = wrapper.get('[data-testid="content-link-document"]');
      await picker.get(".n-base-selection").trigger("click");
      await picker.get("input").setValue("其他/");
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      expect(request).toHaveBeenCalledWith("document.listRequested", expect.objectContaining({
        scope: { kind: "global" }, query: expect.objectContaining({ logic: "or", filters: [
          { field: "displayName", operator: "contains", value: "其他/" },
          { field: "relativePath", operator: "contains", value: "其他/" },
        ] }),
      }));
      await wrapper.get('[data-testid="content-link-more-documents"]').trigger("click");
      await flushPromises();
      const select = wrapper.findAllComponents(NSelect).find(node => node.attributes("data-testid") === "content-link-document")!;
      const option = { value: other.documentId, label: `${other.displayName} · ${other.relativePath}` };
      expect(select.props("options")).toEqual([option]);
      expect(select.props("nodeProps")?.(option)).toEqual({ "data-testid": "content-link-document-option", "data-document-id": other.documentId });
      select.vm.$emit("update:value", option.value);
      await wrapper.vm.$nextTick();
      await wrapper.get('[data-testid="content-link-create"]').trigger("click");
      await flushPromises();
      expect(request).toHaveBeenCalledWith("recordDocumentLink.commit", expect.objectContaining({
        link: expect.objectContaining({ documentId: other.documentId, role: "reference" }), expectedRevision: null,
      }));
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it("preserves legacy duplicates and allows distinct roles, updating and removing one link by CAS", async () => {
    const initial = link("ref-1", activeDocument.documentId, "ref-rev");
    const reference = { ...initial, link: { ...initial.link, order: 10_000 } };
    const request = host({ links: [reference, { ...reference, link: { ...reference.link, linkId: "ref-2" }, revision: "legacy-rev" },
      link("broken", brokenDocument.documentId, "broken-rev")] });
    const wrapper = mountPanel();
    const getSelect = (testId: string) => wrapper.findAllComponents(NSelect)
      .find(select => select.attributes("data-testid") === testId)!;
    const create = () => wrapper.get('[data-testid="content-link-create"]').trigger("click");
    const card = (id: string) => wrapper.get(`[data-testid="content-link-${id}"]`);
    await flushPromises();
    const picker = getSelect("content-link-document");
    expect(picker.props("options")).toEqual([{ value: activeDocument.documentId, label: "需求.pdf · docs/需求.pdf" }]);
    picker.vm.$emit("update:value", activeDocument.documentId);
    await wrapper.vm.$nextTick();

    await create();
    await card("broken").get('[data-testid="content-link-repair"]').trigger("click");
    expect(wrapper.get('[data-testid="content-link-error"]').text()).toContain("相同角色");
    expect(request.mock.calls.some(([method]) => ["recordDocumentLink.commit", "recordDocumentLink.repair"].includes(method))).toBe(false);
    expect(card("ref-1").attributes("data-role")).toBe("reference");
    expect(card("ref-2").attributes("data-role")).toBe("reference");

    getSelect("content-link-role").vm.$emit("update:value", "source");
    await create();
    await flushPromises();
    const created = card("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(created.attributes("data-role")).toBe("source");
    expect(created.attributes("data-document-id")).toBe(activeDocument.documentId);
    expect(request.mock.calls.filter(([method]) => method === "recordDocumentLink.commit")).toEqual([
      ["recordDocumentLink.commit", expect.objectContaining({
        link: { ...reference.link, linkId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", role: "source" },
        expectedRevision: null,
      })],
    ]);

    created.getComponent(NSelect).vm.$emit("update:value", "reference");
    await flushPromises();
    expect(wrapper.get('[data-testid="content-link-error"]').text()).toContain("相同角色");
    expect(request.mock.calls.filter(([method]) => method === "recordDocumentLink.commit")).toHaveLength(1);

    created.getComponent(NSelect).vm.$emit("update:value", "output");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.commit", {
      link: { ...reference.link, linkId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", role: "output" },
      expectedRevision: "link-2", idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    expect(card("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa").attributes("data-role")).toBe("output");

    await card("ref-2").get('[data-testid="content-link-delete"]').trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.delete", {
      linkId: "ref-2", expectedRevision: "legacy-rev", idempotencyKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    expect(wrapper.find('[data-testid="content-link-ref-2"]').exists()).toBe(false);
    expect(card("ref-1").attributes("data-role")).toBe("reference");
    wrapper.unmount();
  });

  it("exports fixed evidence with a fresh grant and waits for the host receipt", async () => {
    setActivePinia(createPinia());
    const initial = link("following", versioned.documentId, "cas-1");
    const pinned = { ...initial, link: { ...initial.link, linkId: "fixed", revisionId: pinnedId } };
    let document = versioned;
    let finish!: (value: unknown) => void;
    const response = new Promise<unknown>(resolve => { finish = resolve; });
    const transfer = vi.fn(() => response);
    const request = host({ links: [initial, pinned], documents: () => [document], transfer });
    const panel = mountPanel({ revisionTrees: { [document.documentId]: tree } });
    await flushPromises();
    const { get, selector } = linkControls(panel);
    expect(get("following").find(selector("export-fixed")).exists()).toBe(false);
    document = { ...document, entryHandle: "fresh" };
    const button = get("fixed").get(selector("export-fixed"));
    await button.trigger("click");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("document.transferRequested", {
      action: "exportRevision", entryHandle: "fresh", documentId: document.documentId, revisionId: pinnedId,
    });
    expect(button.attributes("disabled")).toBeDefined();
    await button.trigger("click");
    expect(transfer).toHaveBeenCalledOnce();
    expect(useFileExportStore().pendingCount).toBe(1);
    expect(get("fixed").find(selector("export-outcome")).exists()).toBe(false);
    finish({ action: "exportRevision", entryHandle: "fresh", revisionId: pinnedId, count: 1, fileName: "需求 (V1).pdf" });
    await flushPromises();
    expect(useFileExportStore().pendingCount).toBe(0);
    expect(get("fixed").get(selector("export-outcome")).text()).toContain("需求 (V1).pdf");
    expect(request.mock.calls.some(([method]) => method === "document.openRequested")).toBe(false);
    panel.unmount();
  });

  it.each([
    ["cancel", "已取消"],
    ["conflict", "同名"],
    ["different revision", "无法确认"],
    ["changed link", "关联"],
  ])("keeps a fixed export outcome distinct from success (%s)", async (scenario, expected) => {
    setActivePinia(createPinia());
    const initial = link("fixed", versioned.documentId, "cas-1");
    const pinned = { ...initial, link: { ...initial.link, revisionId: pinnedId } };
    const transfer = vi.fn(async () => {
      if (scenario === "conflict") throw Object.assign(new Error("private-path"), { code: "DOCUMENT_EXPORT_OCCUPIED" });
      const receipt = { action: "exportRevision", entryHandle: "entry-1", revisionId: pinnedId };
      return scenario === "cancel" ? { ...receipt, count: 0, fileName: null }
        : { ...receipt, revisionId: effectiveId, count: 1, fileName: "other.pdf" };
    });
    const request = host({ links: [pinned], documents: () => [versioned], transfer });
    const panel = mountPanel({ revisionTrees: { [versioned.documentId]: tree } });
    await flushPromises();
    if (scenario === "changed link") request.mockResolvedValueOnce({ items: [initial] });
    const { get, selector } = linkControls(panel);
    await get("fixed").get(selector("export-fixed")).trigger("click");
    await flushPromises();
    expect(transfer).toHaveBeenCalledTimes(scenario === "changed link" ? 0 : 1);
    const outcome = get("fixed").get(selector("export-outcome")).text();
    expect(outcome).toContain(expected);
    expect(outcome).not.toMatch(/已导出|private-path|other\.pdf/);
    expect(useFileExportStore().pendingCount).toBe(0);
    panel.unmount();
  });

  it("opens legacy and null targets as effective, but keeps an exact pin through updates, restore and deletion", async () => {
    const initial = link("legacy", versioned.documentId, "cas-1");
    const nullable = { ...initial, link: { ...initial.link, linkId: "nullable", revisionId: null } };
    const pinned = { ...initial, link: { ...initial.link, linkId: "fixed", revisionId: pinnedId } };
    let document = { ...versioned, effectiveRevisionId: pinnedId, versionLabel: "V1" };
    const readTree = vi.fn(async () => tree);
    setWorkspaceV2UiPort({ request: readTree as WorkspaceV2UiPort["request"] });
    const open = vi.fn(async () => {});
    const request = host({ links: [initial, nullable, pinned], documents: () => [document], open });
    const panel = mountPanel({ revisionTrees: { [document.documentId]: tree } });
    const { get, selector } = linkControls(panel);
    const refresh = async () => {
      await panel.get('[data-testid="content-links-refresh"]').trigger("click");
      await flushPromises();
    };
    const openContent = async (id: string) => {
      await get(id).get(selector("open-content")).trigger("click");
      await flushPromises();
    };
    await flushPromises();
    expect(get("fixed").text()).toContain("固定此修订 · V1 · 当前有效");
    expect(get("fixed").get(selector("version")).attributes("data-has-update")).toBe("false");
    const queries = request.mock.calls.filter(([method]) => method === "document.listRequested")
      .map(([, payload]) => (payload.query as FileDocumentQuery).filters);
    expect(queries.filter(filters => filters.some(filter => filter.field === "documentId"))).toEqual([
      [{ field: "documentId", operator: "eq", value: versioned.documentId }],
    ]);
    document = { ...document, effectiveRevisionId: effectiveId, versionLabel: "r2" };
    await refresh();
    for (const id of ["legacy", "nullable"]) {
      expect(get(id).text()).toContain("跟随当前 · r2");
      await openContent(id);
    }
    expect(get("fixed").text()).toContain("固定此修订 · V1 · 已有更新 · 当前有效 r2");
    expect(get("fixed").get(selector("version")).attributes("data-has-update")).toBe("true");
    await openContent("fixed");
    expect(panel.emitted("openDocument")).toBeUndefined();
    await get("fixed").get(selector("open")).trigger("click");
    expect(panel.emitted("openDocument")).toEqual([[versioned.documentId, pinnedId]]);
    document = { ...document, effectiveRevisionId: "55555555-5555-4555-8555-555555555555", versionLabel: "V3", entryHandle: "restored" };
    for (let index = 0; index < 2; index++) {
      await refresh();
      expect(get("fixed").text()).toContain("已有更新 · 当前有效 V3");
      expect(get("fixed").attributes("data-effective-revision-id")).toBe(document.effectiveRevisionId);
      expect(get("fixed").attributes("data-revision-id")).toBe(pinnedId);
      expect(get("legacy").attributes("data-effective-revision-id")).toBe(document.effectiveRevisionId);
      expect(get("legacy").attributes("data-mode")).toBe("follow");
    }
    open.mockRejectedValueOnce(new Error("unreadable"));
    await openContent("fixed");
    expect(get("open-error").text()).toContain("无法打开固定修订");
    expect(get("open-error").text()).toContain("unreadable");
    expect(get("fixed").get(selector("status")).text()).toBe("打开失败");
    document = { ...document, status: "deleted" };
    await refresh();
    expect(get("fixed").attributes("data-revision-id")).toBe(pinnedId);
    expect(get("fixed").text()).toContain("关联已断开");
    expect(get("fixed").get(selector("open-content")).attributes("disabled")).toBeDefined();
    await openContent("fixed");
    expect(request.mock.calls.filter(([method]) => method === "document.openRequested")).toEqual([
      ["document.openRequested", { entryHandle: "entry-1", mode: "effective", documentId: versioned.documentId, revisionId: effectiveId }],
      ["document.openRequested", { entryHandle: "entry-1", mode: "effective", documentId: versioned.documentId, revisionId: effectiveId }],
      ["document.openRequested", { entryHandle: "entry-1", mode: "revision", documentId: versioned.documentId, revisionId: pinnedId }],
      ["document.openRequested", { entryHandle: "restored", mode: "revision", documentId: versioned.documentId, revisionId: pinnedId }],
    ]);
    expect(readTree).not.toHaveBeenCalled();
    expect(request.mock.calls.some(([method]) => ["recordDocumentLink.commit", "recordDocumentLink.repair"].includes(method))).toBe(false);
    panel.unmount();
  });

  it("opens authoritative content without a working copy, but never with only local open permission", async () => {
    const { documentId } = versioned;
    const initial = link("following", documentId, "cas-1");
    const pinned = { ...initial, link: { ...initial.link, linkId: "fixed", revisionId: pinnedId } };
    let document: DocumentEntry = { ...versioned, availability: "missing", capabilities: ["history", "diff", "relink"] };
    const request = host({ links: [initial, pinned], documents: () => [document] });
    const panel = mountPanel();
    const { get, selector, choose } = linkControls(panel);
    await flushPromises();
    expect(panel.find(selector("repair")).exists()).toBe(false);
    for (const [id, mode, revisionId] of [["following", "effective", effectiveId], ["fixed", "revision", pinnedId]] as const) {
      const card = get(id);
      expect(card.get(selector("status")).text()).toContain("本地工作文件缺失");
      document = { ...document, entryHandle: `fresh-${id}` };
      await card.get(selector("open-content")).trigger("click");
      await flushPromises();
      expect(request).toHaveBeenLastCalledWith("document.openRequested", { entryHandle: `fresh-${id}`, mode, documentId, revisionId });
    }
    // The cached grant is not sufficient when the exact requery no longer grants diff.
    document = { ...versioned, capabilities: ["history", "open"] };
    await get("fixed").get(selector("open-content")).trigger("click");
    await flushPromises();
    expect(get("open-error").text()).toContain("无法打开固定修订");
    expect(get("open-error").text()).toContain("未获版本读取授权");
    await panel.get('[data-testid="content-links-refresh"]').trigger("click");
    await flushPromises();
    for (const id of ["following", "fixed"]) {
      expect(get(id).get(selector("status")).text()).toContain("未获版本读取授权");
      expect(get(id).get(selector("open-content")).attributes("disabled")).toBeDefined();
    }
    await choose("document", documentId);
    await choose("mode", "revision");
    expect(get("history-error").text()).toContain("未获版本读取授权");
    expect(get("create").attributes("disabled")).toBeDefined();
    expect(request.mock.calls.filter(([method]) => method === "document.openRequested")).toHaveLength(2);
    panel.unmount();
  });

  it("reauthorizes the exact UUID after later batches and search revoke earlier handles", async () => {
    const first = link("first", versioned.documentId, "cas");
    const more = Array.from({ length: 10 }, (_, i) => ({
      ...versioned, documentId: `11111111-1111-4111-8111-22222222222${i}`,
    }));
    let generation = 0;
    let current = versioned;
    const request = host({
      links: [first, { ...first, link: { ...first.link, linkId: "pin", revisionId: pinnedId } },
        ...more.map((file, index) => link(`other-${index}`, file.documentId, "cas"))],
      documents: () => {
        generation++;
        return [current, ...more].map(file => ({ ...file, entryHandle: `grant-${generation}-${file.documentId}` }));
      },
    });
    const panel = mountPanel();
    const { get, select, selector } = linkControls(panel);
    await flushPromises();
    const batches = request.mock.calls.filter(([method, payload]) => method === "document.listRequested" &&
      (payload.query as FileDocumentQuery).filters[0]?.field === "documentId");
    expect(batches.map(([, payload]) => (payload.query as FileDocumentQuery).limit)).toEqual([10, 1]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      select("document").vm.$emit("search", "需求");
      await vi.advanceTimersByTimeAsync(180);
    } finally {
      vi.useRealTimers();
    }
    expect(request).toHaveBeenLastCalledWith("document.listRequested", expect.objectContaining({
      query: expect.objectContaining({ filters: expect.arrayContaining([expect.objectContaining({ value: "需求" })]) }),
    }));
    await flushPromises();
    const { documentId } = versioned;
    const newer = "55555555-5555-4555-8555-555555555555";
    current = { ...versioned, effectiveRevisionId: newer, versionLabel: "r3" };
    for (const [id, mode, revisionId] of [["first", "effective", newer], ["pin", "revision", pinnedId]] as const) {
      const expectedGrant = `grant-${generation + 1}-${documentId}`;
      await get(id).get(selector("open-content")).trigger("click");
      await flushPromises();
      expect(request.mock.calls.slice(-2)).toEqual([
        ["document.listRequested", { scope: { kind: "global" }, authority: "workspace", query: {
          logic: "and", filters: [{ field: "documentId", operator: "eq", value: documentId }],
          sort: [{ field: "documentId", direction: "asc" }], limit: 1, cursor: null,
        } }],
        ["document.openRequested", { entryHandle: expectedGrant, mode, documentId, revisionId }],
      ]);
      expect(get(id).attributes("data-effective-revision-id")).toBe(newer);
    }
    expect(get("pin").attributes("data-revision-id")).toBe(pinnedId);
    panel.unmount();
  });

  it.each([{ workspaceScope: "workspace-b:2" }, { show: false }, { row: { rowKey: "new" } }])(
    "never uses a fresh grant after panel retirement: %j", async change => {
      const request = host({ documents: () => [versioned], links: [link("first", versioned.documentId, "cas")] });
      const panel = mountPanel({ workspaceScope: "workspace-a:1" });
      await flushPromises();
      let authorize!: (page: DocumentListLoadedPayload) => void;
      const pending = new Promise<DocumentListLoadedPayload>(resolve => { authorize = resolve; });
      request.mockImplementationOnce(() => pending);
      await linkControls(panel).get("open-content").trigger("click");
      expect(request).toHaveBeenLastCalledWith("document.listRequested", expect.objectContaining({
        query: expect.objectContaining({ logic: "and", filters: [{ field: "documentId", operator: "eq", value: versioned.documentId }] }),
      }));
      await panel.setProps(change);
      authorize(documentPage([versioned]));
      await flushPromises();
      expect(request.mock.calls.some(([method]) => method === "document.openRequested")).toBe(false);
      panel.unmount();
    },
  );

  it("preserves follow and locate for unsupported files but blocks fixed targets and opening", async () => {
    const zip = { ...versioned, extension: ".zip", relativePath: "docs/需求.zip", displayName: "需求.zip" };
    const existing = link("existing", zip.documentId, "cas");
    const request = host({ documents: () => [zip, brokenDocument], links: [
      { ...existing, link: { ...existing.link, revisionId: pinnedId } }, link("broken", brokenDocument.documentId, "broken"),
    ] });
    const readTree = vi.fn(async () => tree);
    setWorkspaceV2UiPort({ request: readTree as WorkspaceV2UiPort["request"] });
    const panel = mountPanel();
    const { get, choose, selector } = linkControls(panel);
    await flushPromises();
    const card = get("existing");
    expect(card.get(selector("status")).text()).toContain("不支持此文件类型");
    expect(card.get(selector("open-content")).attributes("disabled")).toBeDefined();
    await card.get(selector("open")).trigger("click");
    expect(panel.emitted("openDocument")).toEqual([[zip.documentId, pinnedId]]);
    await choose("document", zip.documentId);
    expect(get("create").attributes("disabled")).toBeUndefined();
    expect(get("repair").attributes("disabled")).toBeUndefined();
    expect(card.find(selector("change-version")).exists()).toBe(false);
    await choose("mode", "revision");
    expect(get("unsupported").text()).toContain("不支持此文件类型");
    expect(get("create").attributes("disabled")).toBeDefined();
    expect(get("repair").attributes("disabled")).toBeDefined();
    expect(readTree).not.toHaveBeenCalled();
    expect(request.mock.calls.some(([method]) => ["document.openRequested", "recordDocumentLink.commit", "recordDocumentLink.repair"].includes(method))).toBe(false);
    await choose("mode", "follow");
    await get("repair").trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.repair", expect.objectContaining({
      linkId: "broken", documentId: zip.documentId, revisionId: null,
    }));
    panel.unmount();
  });

  it("resolves uncached version numbers for all roles of a file on demand", async () => {
    const initial = link("fixed", versioned.documentId, "cas");
    const pinned = { ...initial, link: { ...initial.link, revisionId: pinnedId } };
    host({ documents: () => [versioned], links: [pinned, {
      ...pinned, link: { ...pinned.link, role: "source", linkId: "also" },
    }] });
    const readTree = vi.fn(async () => tree);
    setWorkspaceV2UiPort({ request: readTree as WorkspaceV2UiPort["request"] });
    const panel = mountPanel();
    const { get, selector } = linkControls(panel);
    await flushPromises();
    expect(readTree).not.toHaveBeenCalled();
    await get("fixed").get(selector("show-version")).trigger("click");
    await flushPromises();
    expect(readTree).toHaveBeenCalledTimes(1);
    for (const id of ["fixed", "also"]) expect(get(id).text()).toContain("固定此修订 · V1");
    panel.unmount();
  });

  it("does not let provisional history shadow admission with the same UUID after refresh", async () => {
    const initial = link("fixed", versioned.documentId, "cas");
    let document = versioned;
    host({ documents: () => [document], links: [{ ...initial, link: { ...initial.link, revisionId: pinnedId } }] });
    const provisional: FileRevisionTreeProjection = { ...tree, revisions: [
      { ...tree.revisions[0]!, revisionOrdinal: 0, localSequence: 7, formalVersion: null }, tree.revisions[1]!,
    ] };
    const readTree = vi.fn(async () => provisional);
    setWorkspaceV2UiPort({ request: readTree as WorkspaceV2UiPort["request"] });
    const panel = mountPanel();
    const { get } = linkControls(panel);
    await flushPromises();
    await get("show-version").trigger("click");
    await flushPromises();
    expect(get("version").text()).toContain("p7");
    document = { ...versioned, effectiveRevisionId: pinnedId, versionLabel: "V1", formalVersion: 1 };
    await panel.get('[data-testid="content-links-refresh"]').trigger("click");
    await flushPromises();
    expect(get("version").text()).toContain("固定此修订 · V1 · 当前有效");
    document = versioned;
    await panel.setProps({ revisionTrees: { [document.documentId]: tree } });
    await panel.get('[data-testid="content-links-refresh"]').trigger("click");
    await flushPromises();
    expect(get("version").text()).toContain("固定此修订 · V1 · 已有更新");
    expect(readTree).toHaveBeenCalledTimes(1);
    panel.unmount();
  });

  it("does not publish late picker history to the card cache after leaving pin mode", async () => {
    const initial = link("fixed", versioned.documentId, "cas");
    host({ documents: () => [versioned], links: [{ ...initial, link: { ...initial.link, revisionId: pinnedId } }] });
    let finish!: (tree: FileRevisionTreeProjection) => void;
    const readTree = vi.fn(() => new Promise<FileRevisionTreeProjection>(resolve => { finish = resolve; }));
    setWorkspaceV2UiPort({ request: readTree as WorkspaceV2UiPort["request"] });
    const panel = mountPanel();
    const { get, choose } = linkControls(panel);
    await flushPromises();
    await choose("document", versioned.documentId);
    await choose("mode", "revision");
    await choose("mode", "follow");
    finish(tree);
    await flushPromises();
    expect(get("version").text()).toContain(pinnedId);
    panel.unmount();
  });

  it("discards a late open failure after switching workspaces with identical links", async () => {
    const initial = link("fixed", versioned.documentId, "cas");
    let failOpen!: (error: Error) => void;
    const pending = new Promise<void>((_resolve, reject) => { failOpen = reject; });
    const request = host({
      links: [{ ...initial, link: { ...initial.link, revisionId: pinnedId } }],
      documents: () => [versioned], open: () => pending,
    });
    const panel = mountPanel({ workspaceScope: "workspace-a:1" });
    const { get } = linkControls(panel);
    await flushPromises();
    await get("open-content").trigger("click");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("document.openRequested", expect.objectContaining({ mode: "revision" }));
    await panel.setProps({ workspaceScope: "workspace-b:2" });
    await flushPromises();
    failOpen(new Error("retired workspace"));
    await flushPromises();
    expect(panel.text()).not.toContain("retired workspace");
    expect(get("open-content").attributes("disabled")).toBeUndefined();
    expect(request.mock.calls.filter(([method]) => method === "document.openRequested")).toHaveLength(1);
    panel.unmount();
  });

  it("selects a historical revision independently of role and CAS, and allows same-role distinct targets", async () => {
    const legacy = link("follow", versioned.documentId, "legacy-cas");
    const existing = { ...legacy, link: { ...legacy.link, linkId: "current", revisionId: effectiveId } };
    const request = host({ documents: () => [versioned], links: [legacy, existing] });
    const readTree = vi.fn(async () => tree);
    setWorkspaceV2UiPort({ request: readTree as WorkspaceV2UiPort["request"] });
    const panel = mountPanel();
    const { get, choose, select, selector } = linkControls(panel);
    await flushPromises();
    await choose("document", versioned.documentId);
    expect(readTree).not.toHaveBeenCalled();
    expect(get("effective").text()).toContain("r2");
    await choose("mode", "revision");
    expect(readTree).toHaveBeenCalledWith({ method: "fileHistory.readTree", params: { documentId: versioned.documentId } });
    expect(get("create").attributes("disabled")).toBeDefined();
    expect(select("revision").props("options")).toEqual([
      { value: pinnedId, label: expect.stringContaining("V1") },
      { value: effectiveId, label: expect.stringContaining("r2 · 自动 · 当前有效") },
    ]);
    await choose("revision", effectiveId);
    await get("create").trigger("click");
    expect(get("error").text()).toContain("相同角色");
    await choose("revision", pinnedId);
    await get("create").trigger("click");
    await flushPromises();
    const createdId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    expect(get(createdId).text()).toContain("固定此修订 · V1");
    const expected = { ...legacy.link, linkId: createdId, revisionId: pinnedId, order: 1 };
    expect(request.mock.calls.filter(([method]) => method === "recordDocumentLink.commit")).toEqual([
      ["recordDocumentLink.commit", expect.objectContaining({ expectedRevision: null, link: expected })],
    ]);
    get(createdId).getComponent(NSelect).vm.$emit("update:value", "source");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.commit", expect.objectContaining({
      expectedRevision: "link-2", link: { ...expected, role: "source" },
    }));
    await choose("mode", "follow");
    await choose("document", versioned.documentId);
    await get("current").get(selector("change-version")).trigger("click");
    expect(get("error").text()).toContain("相同角色");
    await get(createdId).get(selector("change-version")).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.commit", expect.objectContaining({
      expectedRevision: "link-2", link: { ...expected, role: "source", revisionId: null },
    }));
    expect(readTree).toHaveBeenCalledTimes(1);
    panel.unmount();
  });

  it("keeps mismatched follow targets bindable, repairable, locatable and removable, not openable", async () => {
    const { documentId } = upgradedPdf;
    const request = host({ documents: () => [upgradedPdf, brokenDocument], links: [link("broken", brokenDocument.documentId, "old")] });
    const panel = mountPanel();
    const { get, selector, choose, select } = linkControls(panel);
    await flushPromises();
    expect(select("document").props("options")).toContainEqual({ value: documentId, label: expect.stringContaining("仅可定位") });
    await choose("document", documentId);
    expect(get("follow-mime-mismatch").text()).toContain("无法打开版本内容");
    expect(get("follow-mime-mismatch").text()).toContain("仍可创建或修复跟随关联");
    await get("repair").trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.repair", expect.objectContaining({
      linkId: "broken", expectedRevision: "old", documentId, revisionId: null,
    }));
    await choose("document", documentId);
    await choose("role", "source");
    await get("create").trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.commit", expect.objectContaining({
      link: expect.objectContaining({ documentId, role: "source" }), expectedRevision: null,
    }));
    const cards = panel.findAll('.link-card[data-mode="follow"]');
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.get(selector("status")).text()).toContain("格式不匹配，仅可定位");
      expect(card.get(selector("open-content")).attributes("disabled")).toBeDefined();
      expect(card.find(selector("repair")).exists()).toBe(false);
    }
    await get("broken").get(selector("open")).trigger("click");
    expect(panel.emitted("openDocument")).toEqual([[documentId]]);
    await get("broken").get(selector("delete")).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.delete", expect.objectContaining({ linkId: "broken", expectedRevision: "link-3" }));
    expect(request.mock.calls.some(([method]) => method === "document.openRequested")).toBe(false);
    panel.unmount();
  });

  it("rejects an effective MIME change during reauthorization but still opens the pinned UUID", async () => {
    const { documentId } = upgradedPdf;
    const legacy = link("legacy", documentId, "cas");
    const nullable = { ...legacy, link: { ...legacy.link, linkId: "nullable", role: "source", revisionId: null } } as const;
    const pinned = { ...legacy, link: { ...legacy.link, linkId: "fixed", revisionId: pinnedId } };
    let document: DocumentEntry = { ...upgradedPdf, mimeType: "application/pdf", effectiveRevisionId: pinnedId, versionLabel: "V1", formalVersion: 1 };
    const request = host({ documents: () => [document], links: [legacy, nullable, pinned] });
    const panel = mountPanel();
    const { get, selector, choose } = linkControls(panel);
    await flushPromises();
    await choose("document", documentId);
    expect(panel.find(selector("follow-mime-mismatch")).exists()).toBe(false);
    document = { ...upgradedPdf, entryHandle: "new-grant" };
    await get("legacy").get(selector("open-content")).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("document.listRequested", expect.objectContaining({
      query: expect.objectContaining({ logic: "and", filters: [{ field: "documentId", operator: "eq", value: documentId }] }),
    }));
    expect(get("open-error").text()).toContain("只能定位文件，无法打开版本内容");
    expect(get("follow-mime-mismatch").text()).toContain("无法打开版本内容");
    for (const id of ["legacy", "nullable"]) {
      expect(get(id).get(selector("version")).text()).toContain("跟随当前 · V2");
      expect(get(id).get(selector("status")).text()).toContain("格式不匹配，仅可定位");
      expect(get(id).get(selector("open-content")).attributes("disabled")).toBeDefined();
    }
    expect(get("fixed").get(selector("status")).text()).toBe("正常");
    expect(get("fixed").attributes("data-revision-id")).toBe(pinnedId);
    await get("fixed").get(selector("open-content")).trigger("click");
    await flushPromises();
    expect(request.mock.calls.filter(([method]) => method === "document.openRequested")).toEqual([
      ["document.openRequested", { documentId, mode: "revision", revisionId: pinnedId, entryHandle: "new-grant" }],
    ]);
    document = { ...document, effectiveRevisionId: "55555555-5555-4555-8555-555555555555", entryHandle: "restored",
      mimeType: "Application/PDF; version=1.7", formalVersion: 3, versionLabel: "V3" };
    await panel.get('[data-testid="content-links-refresh"]').trigger("click");
    await flushPromises();
    expect(get("nullable").get(selector("status")).text()).toBe("正常");
    expect(get("fixed").attributes("data-revision-id")).toBe(pinnedId);
    await get("nullable").get(selector("open-content")).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("document.openRequested", {
      documentId, mode: "effective", revisionId: document.effectiveRevisionId, entryHandle: "restored",
    });
    panel.unmount();
  });

  it("blocks a text upgrade of a PDF for pin, switch and repair without blocking an older PDF revision", async () => {
    const document = upgradedPdf;
    const mixed = { ...tree, revisions: [tree.revisions[0]!, {
      ...tree.revisions[1]!, mimeType: document.mimeType, formalVersion: 2, kind: "formal" as const,
    }] };
    setWorkspaceV2UiPort({ request: vi.fn(async () => mixed) as WorkspaceV2UiPort["request"] });
    const request = host({ documents: () => [document, brokenDocument], links: [
      link("following", document.documentId, "cas"), link("broken", brokenDocument.documentId, "old"),
    ] });
    const panel = mountPanel();
    const { choose, get, select, selector } = linkControls(panel);
    await flushPromises();
    await choose("document", document.documentId);
    await choose("mode", "revision");
    expect(panel.find(selector("follow-mime-mismatch")).exists()).toBe(false);
    expect(get("mime-mismatch").text()).toContain("内容类型与文件扩展名不匹配");
    expect(select("revision").props("options")).toEqual([
      { value: pinnedId, label: expect.stringContaining("V1") },
      { value: effectiveId, disabled: true, label: expect.stringContaining("格式不匹配，无法固定") },
    ]);
    await choose("revision", effectiveId);
    expect(get("create").attributes("disabled")).toBeDefined();
    expect(get("repair").attributes("disabled")).toBeDefined();
    expect(panel.find(selector("change-version")).exists()).toBe(false);
    await choose("revision", pinnedId);
    expect(get("create").attributes("disabled")).toBeUndefined();
    expect(get("repair").attributes("disabled")).toBeUndefined();
    await get("change-version").trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.commit", expect.objectContaining({
      expectedRevision: "cas", link: expect.objectContaining({ revisionId: pinnedId }),
    }));
    await get("following").get(selector("open-content")).trigger("click");
    await flushPromises();
    expect(request).toHaveBeenLastCalledWith("document.openRequested", {
      mode: "revision", entryHandle: document.entryHandle, documentId: document.documentId, revisionId: pinnedId,
    });
    panel.unmount();
  });

  it("repairs a broken pin only with a newly selected revision belonging to the replacement file", async () => {
    const broken = link("broken-pin", brokenDocument.documentId, "old-cas");
    const request = host({ documents: () => [versioned, brokenDocument], links: [{
      ...broken, link: { ...broken.link, revisionId: "55555555-5555-4555-8555-555555555555" },
    }] });
    setWorkspaceV2UiPort({ request: vi.fn(async () => tree) as WorkspaceV2UiPort["request"] });
    const panel = mountPanel();
    const { choose, get } = linkControls(panel);
    await flushPromises();
    await choose("document", versioned.documentId);
    expect(get("repair").attributes("disabled")).toBeDefined();
    await choose("mode", "revision");
    await choose("revision", "55555555-5555-4555-8555-555555555555");
    expect(get("repair").attributes("disabled")).toBeDefined();
    await choose("revision", pinnedId);
    await get("repair").trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.repair", expect.objectContaining({
      linkId: "broken-pin", documentId: versioned.documentId, revisionId: pinnedId, expectedRevision: "old-cas",
    }));
    expect(get("broken-pin").attributes("data-revision-id")).toBe(pinnedId);
    await get("delete").trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("recordDocumentLink.delete", expect.objectContaining({ linkId: "broken-pin", expectedRevision: "link-3" }));
    expect(request.mock.calls.some(([method]) => method.startsWith("document.") && method !== "document.listRequested")).toBe(false);
    panel.unmount();
  });

  it.each([
    ["record_document_link.document_missing", "documentId", "此文档在当前工作区已不可用"],
    ["record_document_link.document_lookup_failed", "revisionId", "所选修订不存在或不可读"],
    ["record_document_link.document_lookup_failed", "documentId", "document validation failed"],
  ])("clears a rejected pin without retrying as follow: %s / %s", async (code, path, hint) => {
    const request = host({ documents: () => [versioned] });
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async (method, payload) => method === "recordDocumentLink.commit"
      ? { error: { code, path, message: "document validation failed" } }
      : fallback(method, payload));
    setWorkspaceV2UiPort({ request: vi.fn(async () => tree) as WorkspaceV2UiPort["request"] });
    const panel = mountPanel();
    const { choose, get, select } = linkControls(panel);
    await flushPromises();
    await choose("document", versioned.documentId);
    await choose("mode", "revision");
    await choose("revision", pinnedId);
    await get("create").trigger("click");
    await flushPromises();
    expect(get("error").text()).toContain(hint);
    expect(get("create").attributes("disabled")).toBeDefined();
    expect(select("document").props("value")).toBeNull();
    expect(select("mode").props("value")).toBe("revision");
    expect(request.mock.calls.filter(([method]) => method === "recordDocumentLink.commit")).toHaveLength(1);
    panel.unmount();
  });

  it("retires stale history across document, mode and workspace changes and refuses mismatched trees", async () => {
    const other = { ...versioned, documentId: brokenDocument.documentId };
    const request = host({ documents: () => [versioned, other] });
    const pending: Array<(result: FileRevisionTreeProjection) => void> = [];
    const readTree = vi.fn(() => new Promise<FileRevisionTreeProjection>(resolve => pending.push(resolve)));
    setWorkspaceV2UiPort({ request: readTree as WorkspaceV2UiPort["request"] });
    const panel = mountPanel({ workspaceScope: "workspace-a:1" });
    const { choose, get, select } = linkControls(panel);
    await flushPromises();
    await choose("mode", "revision");
    await choose("document", versioned.documentId);
    await choose("document", other.documentId);
    pending[0]!(tree);
    await flushPromises();
    expect(select("revision").props("options")).toEqual([]);
    pending[1]!({ ...tree, documentId: other.documentId }); // foreign revision rows
    await flushPromises();
    expect(get("history-error").text()).toContain("历史不匹配");
    await choose("document", versioned.documentId);
    pending[2]!({ ...tree, effectiveRevisionId: pinnedId });
    await flushPromises();
    expect(get("history-error").text()).toContain("历史不匹配");
    expect(get("create").attributes("disabled")).toBeDefined();
    await choose("mode", "follow");
    await choose("mode", "revision");
    await choose("revision", pinnedId); // stale menu event while no options have loaded
    pending[3]!(tree);
    await flushPromises();
    expect(get("create").attributes("disabled")).toBeDefined();
    await choose("revision", pinnedId);
    expect(get("create").attributes("disabled")).toBeUndefined();
    await choose("document", other.documentId);
    expect(get("create").attributes("disabled")).toBeDefined();
    await panel.setProps({ workspaceScope: "workspace-b:2" });
    await flushPromises();
    await choose("mode", "revision");
    await choose("document", other.documentId);
    pending[4]!(tree);
    await flushPromises();
    expect(select("revision").props("loading")).toBe(true);
    expect(panel.text()).not.toContain("历史不匹配");
    expect(request.mock.calls.some(([method]) => method === "recordDocumentLink.commit")).toBe(false);
    panel.unmount();
    pending[5]!(tree);
    await flushPromises();
  });

  it("refreshes a stale role revision without retrying the write", async () => {
    const initial = link("active", activeDocument.documentId, "stale");
    let current = initial;
    const request = host();
    const fallback = request.getMockImplementation()!;
    request.mockImplementation(async (method, payload) => {
      if (method === "recordDocumentLink.list") return { items: [current] };
      if (method === "recordDocumentLink.commit") {
        current = { ...initial, revision: "fresh", link: { ...initial.link, role: "supporting" } };
        return { error: { code: "record_document_link.edit_conflict", message: "stale revision" } };
      }
      return fallback(method, payload);
    });
    const wrapper = mountPanel();
    await flushPromises();
    const card = wrapper.get('[data-testid="content-link-active"]');
    card.getComponent(NSelect).vm.$emit("update:value", "source");
    await flushPromises();
    expect(wrapper.get('[data-testid="content-link-error"]').text()).toContain("正在刷新");
    expect(card.getComponent(NSelect).props("value")).toBe("supporting");
    expect(request.mock.calls.filter(([method]) => method === "recordDocumentLink.commit")).toHaveLength(1);
    await card.get('[data-testid="content-link-delete"]').trigger("click");
    expect(request).toHaveBeenCalledWith("recordDocumentLink.delete", expect.objectContaining({ linkId: "active", expectedRevision: "fresh" }));
    await flushPromises();
    wrapper.unmount();
  });

  it("retires selections and late writes when another workspace has the same table and record IDs", async () => {
    let documents = [activeDocument];
    const request = host({ documents: () => documents });
    const fallback = request.getMockImplementation()!;
    let finishWrite!: (value: Awaited<ReturnType<typeof fallback>>) => void;
    request.mockImplementation(async (method, payload) => method === "recordDocumentLink.commit"
      ? new Promise(resolve => { finishWrite = resolve; }) : fallback(method, payload));
    const wrapper = mountPanel({ workspaceScope: "workspace-a:1" });
    await flushPromises();
    const pick = () => wrapper.findAllComponents(NSelect).find(node => node.attributes("data-testid") === "content-link-document")!;
    pick().vm.$emit("update:value", activeDocument.documentId);
    await wrapper.vm.$nextTick();
    await wrapper.get('[data-testid="content-link-create"]').trigger("click");
    await wrapper.setProps({ workspaceScope: null });
    expect(wrapper.find('[data-testid="content-record-links"]').exists()).toBe(false);
    documents = [{ ...activeDocument, documentId: brokenDocument.documentId }];
    await wrapper.setProps({ workspaceScope: "workspace-b:2" });
    await flushPromises();
    expect(pick().props("options")).toEqual([{ label: "需求.pdf · docs/需求.pdf", value: brokenDocument.documentId }]);
    pick().vm.$emit("update:value", activeDocument.documentId);
    await wrapper.vm.$nextTick();
    expect(pick().props("value")).toBeNull();
    const callCount = request.mock.calls.length;
    finishWrite({ error: { code: "record_document_link.edit_conflict", message: "stale A" } });
    await flushPromises();
    expect(wrapper.find('[data-testid="content-link-error"]').exists()).toBe(false);
    expect(request.mock.calls).toHaveLength(callCount);
    expect(wrapper.get('[data-testid="content-link-create"]').attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });

  it("handles no selection, close, reload, and stable profile/link failures", async () => {
    host({ profile: { profile, revision: "profile-1" }, failLink: "link.conflict" });
    const wrapper = mountPanel({ row: null });
    await flushPromises();
    expect(wrapper.text()).toContain("请先在表格中选择一条记录");
    wrapper.findComponent(NDrawer).vm.$emit("update:show", false);
    expect(wrapper.emitted("close")).toHaveLength(1);

    await wrapper.setProps({ row: { id: 8, title: null, summary: null, body: null } });
    await flushPromises();
    expect(wrapper.text()).toContain("记录 8");
    const selects = wrapper.findAllComponents(NSelect);
    selects[0]!.vm.$emit("update:value", activeDocument.documentId);
    await wrapper.vm.$nextTick();
    await wrapper.findAll("button").find((button) => button.text().includes("建立关联"))!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("link.conflict");
    wrapper.unmount();

    host({ profile: null, failProfile: "schema.offline" });
    const failed = mountPanel();
    await flushPromises();
    expect(failed.text()).toContain("schema.offline");
    failed.unmount();
  });

  it("keeps an unsaved body through a same-row Lookup projection and writes only the edit", async () => {
    const request = host({ profile: { profile, revision: "profile-1" } });
    const wrapper = mountPanel();
    await flushPromises();
    const row = wrapper.props("row")!;
    await wrapper.get('[data-testid="content-edit"]').trigger("click");
    wrapper.findAllComponents(NInput)[2]!.vm.$emit("update:value", "验收稿 B");
    await wrapper.setProps({ row: { ...row, delivery: "蓝铜到货单" } });
    expect(wrapper.findAllComponents(NInput)[2]!.props("value")).toBe("验收稿 B");
    await wrapper.get('[data-testid="content-record-save"]').trigger("click");
    await flushPromises();
    expect(request).toHaveBeenCalledWith("mutation.apply", expect.objectContaining({
      expectedDigest: row.__vibetableDigest,
      operations: [{ kind: "update", recordId: "r1", values: { body: "验收稿 B" } }],
    }));
    wrapper.unmount();
  });

  it.each(["absent", "restored", "newer", "reject", "other-row", "workspace"])(
    "settles a content save against its original draft across a table reload (%s)", async order => {
      let release!: () => void;
      const waitForMutation = new Promise<void>(resolve => { release = resolve; });
      const request = host({ waitForMutation, ...(order === "reject" ? { failMutation: "write rejected" } : {}) });
      const wrapper = mountPanel({ workspaceScope: "workspace-a:1" });
      await flushPromises();
      const row = wrapper.props("row")!;
      const draft = "确认过的交接说明";
      const save = '[data-testid="content-record-save"]';
      const newer = { ...row, body: "后续修订", __vibetableDigest: "later" };
      await wrapper.get('[data-testid="content-edit"]').trigger("click");
      wrapper.findAllComponents(NInput)[2]!.vm.$emit("update:value", draft);
      await wrapper.get(save).trigger("click");
      await wrapper.setProps({ row: null });
      const inputs = () => wrapper.findAll<HTMLInputElement | HTMLTextAreaElement>(".content-main input, .content-main textarea");
      expect(inputs().map(field => field.element.readOnly)).toEqual([true, true, true]);
      if (order === "restored") await wrapper.setProps({ row: { ...row } });
      if (order === "newer") await wrapper.setProps({ row: newer });
      if (order === "other-row") {
        await wrapper.setProps({ row: { ...row, rowKey: "r2" } });
        await wrapper.setProps({ row });
      }
      if (order === "workspace") await wrapper.setProps({ workspaceScope: "workspace-b:2", row });
      release();
      await flushPromises();
      expect(request.mock.calls.filter(([type]) => type === "mutation.apply")).toHaveLength(1);
      if (order === "other-row" || order === "workspace") {
        expect(wrapper.emitted("saved")).toBeUndefined();
        expect(wrapper.text()).not.toContain(draft);
        expect(wrapper.find(save).exists()).toBe(false);
      } else if (order === "reject") {
        expect(wrapper.emitted("saved")).toBeUndefined();
        expect(wrapper.text()).toContain("write rejected");
        expect(inputs().map(field => field.element.readOnly)).toEqual([false, false, false]);
        await wrapper.setProps({ row });
        expect(wrapper.findAllComponents(NInput)[2]!.props("value")).toBe(draft);
        expect(wrapper.get(save).attributes("disabled")).toBeUndefined();
      } else {
        expect(wrapper.emitted("saved")).toHaveLength(1);
        expect(wrapper.find(save).exists()).toBe(false);
        if (order !== "newer") {
          expect(wrapper.text()).toContain(draft);
          await wrapper.setProps({ row: newer });
        }
        expect(wrapper.text()).toContain(newer.body);
        expect(wrapper.text()).not.toContain(draft);
      }
      wrapper.unmount();
    },
  );

  it.each([
    { order: "before", saved: "data_0002", revision: 2, next: "data_0004" },
    { order: "after", saved: "data_10000", revision: 10000, next: "data_10002" },
  ])("uses the original content and token restored $order the save receipt", async ({ order, saved, revision, next }) => {
    let release!: () => void;
    const waitForMutation = new Promise<void>(resolve => { release = resolve; });
    const mutation = { waitForMutation, newRevision: saved };
    const request = host(mutation);
    const page = (dataRevision: number) => ({
      databaseSessionId: "pocketbase", schemaRevision: definition.schemaRevision, dataRevision,
    });
    const wrapper = mountPanel({ rowRevision: page(revision - 1) });
    await flushPromises();
    const row = wrapper.props("row")!;
    const edit = async (body: string) => {
      await wrapper.get('[data-testid="content-edit"]').trigger("click");
      wrapper.findAllComponents(NInput)[2]!.vm.$emit("update:value", body);
      await wrapper.get('[data-testid="content-record-save"]').trigger("click");
    };
    const body = () => wrapper.get(".content-body").text();
    const restore = () => wrapper.setProps({ row: { ...row }, rowRevision: page(revision + 1) });
    await edit("已保存的正文");
    await wrapper.setProps({ row: null, rowRevision: null });
    if (order === "before") await restore();
    release();
    await flushPromises();
    expect(wrapper.emitted("saved")).toHaveLength(1);
    if (order === "after") {
      // An older page can come back with new Lookup labels before the reread.
      await wrapper.setProps({ row: { ...row, delivery: "新标签" }, rowRevision: page(revision - 1) });
      expect(body()).toBe("已保存的正文");
      await restore();
    }
    expect(body()).toBe(row.body);
    // A delayed projection of the saved value cannot undo a newer restore.
    await wrapper.setProps({
      row: { ...row, body: "已保存的正文", __vibetableDigest: "saved" }, rowRevision: page(revision),
    });
    expect(body()).toBe(row.body);
    mutation.newRevision = next;
    const updated = "基于恢复版本的正文";
    await edit(updated);
    await flushPromises();
    const writes = request.mock.calls.filter(([method]) => method === "mutation.apply");
    expect(writes).toHaveLength(2);
    expect(writes[1]![1].expectedDigest).toBe(row.__vibetableDigest);
    expect(body()).toBe(updated);
    // An inline edit updates the row without replacing its query window.
    await wrapper.setProps({ row: { ...row, body: updated }, rowRevision: page(revision + 2) });
    await wrapper.setProps({ row: { ...row, body: "同页单元格编辑", __vibetableDigest: "edited" } });
    expect(body()).toBe("同页单元格编辑");
    wrapper.unmount();
  });

  it("keeps a recoverable draft without an actionable record during a failed or interrupted refresh", async () => {
    const request = host({ profile: { profile, revision: "profile-1" } });
    const wrapper = mountPanel();
    await flushPromises();
    const row = wrapper.props("row")!;
    await wrapper.get('[data-testid="content-edit"]').trigger("click");
    wrapper.findAllComponents(NInput)[2]!.vm.$emit("update:value", "未保存的验收稿");
    await wrapper.setProps({ row: null });
    expect(wrapper.text()).toContain("原记录暂不可用");
    expect(wrapper.findAllComponents(NInput)[2]!.props("value")).toBe("未保存的验收稿");
    expect(wrapper.findComponent({ name: "RecordLinkEditor" }).exists()).toBe(false);
    const save = wrapper.get('[data-testid="content-record-save"]');
    expect(save.attributes("disabled")).toBeDefined();
    await save.trigger("click");
    expect(request.mock.calls.filter(([name]) => name === "mutation.apply")).toEqual([]);
    await wrapper.setProps({ row: { ...row } });
    expect(wrapper.get('[data-testid="content-record-save"]').attributes("disabled")).toBeUndefined();
    expect(wrapper.findAllComponents(NInput)[2]!.props("value")).toBe("未保存的验收稿");
    await wrapper.setProps({ row: null });
    await wrapper.setProps({ row: { ...row, rowKey: "r2" } });
    expect(wrapper.find('[data-testid="content-record-save"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("does not rebase the draft onto a changed record or carry it into a different selection", async () => {
    const request = host({ profile: { profile, revision: "profile-1" } });
    const wrapper = mountPanel();
    await flushPromises();
    const row = wrapper.props("row")!;
    await wrapper.get('[data-testid="content-edit"]').trigger("click");
    wrapper.findAllComponents(NInput)[2]!.vm.$emit("update:value", "保留原稿");
    const updated = { ...row, title: "另一处已更新", __vibetableDigest: "changed" };
    await wrapper.setProps({ row: updated });
    await wrapper.get('[data-testid="content-record-save"]').trigger("click");
    await flushPromises();
    expect(request.mock.calls.filter(([name]) => name === "mutation.apply")).toEqual([]);
    expect(wrapper.text()).toContain("记录已更新");
    expect(wrapper.findAllComponents(NInput)[2]!.props("value")).toBe("保留原稿");
    await wrapper.setProps({ row: { ...updated, rowKey: "r2", body: "其他记录" } });
    expect(wrapper.find('[data-testid="content-record-save"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("记录已更新");
    expect(wrapper.text()).toContain("其他记录");
    wrapper.unmount();
  });

  it("keeps all content drafts editable when the atomic record mutation conflicts", async () => {
    host({
      profile: { profile, revision: "profile-1" },
      failMutation: "mutation.digest_conflict",
    });
    const wrapper = mountPanel();
    await flushPromises();

    await wrapper.get('[data-testid="content-edit"]').trigger("click");
    const inputs = wrapper.findAllComponents(NInput);
    inputs[0]!.vm.$emit("update:value", "冲突标题");
    inputs[2]!.vm.$emit("update:value", "冲突正文");
    await wrapper.get('[data-testid="content-record-save"]').trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("mutation.digest_conflict");
    expect(wrapper.find('[data-testid="content-record-save"]').exists()).toBe(true);
    expect(wrapper.emitted("saved")).toBeUndefined();
    wrapper.unmount();
  });
});
